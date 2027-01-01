import { describe, expect, test, vi } from 'vitest';
import { codexSession, codexThreadId } from '../../companion/bridge/codex.js';

const thread = '01a2b243-1b50-7c53-aff6-0226da12ae56';
const turn = '01a2b243-1b50-7c53-aff6-0226da12ae57';
const view = { mode: 'start', turnId: turn };
const meta = {
  id: thread,
  sessionId: thread,
  ephemeral: false,
  parentThreadId: null,
  forkedFromId: null,
  status: { type: 'idle' },
};

function fixture() {
  /** @type {import('../../companion/bridge/codex-proxy.js').CodexRpc['call']} */
  const answer = async (method) => {
    if (method === 'thread/read') return { thread: meta };
    if (method === 'thread/turns/list') return { data: [{ id: turn, status: 'completed' }] };
    if (method === 'turn/start') return { turn: { id: 'next', status: 'inProgress' } };
    throw Error('not supported');
  };
  const call = vi.fn(answer);
  const client = { call, close: vi.fn() };
  return { call, client, target: codexSession(thread, client) };
}

describe('Codex reply adapter', () => {
  test('only maps explicit, canonical Codex UUID keys', () => {
    expect(codexThreadId('codex:' + thread)).toBe(thread);
    for (const key of [
      'codex:',
      'codex:other',
      'claude:' + thread,
      'codex:' + thread + '\n',
      'codex:' + thread + ':subagent',
      's1',
      '--help',
    ])
      expect(codexThreadId(key)).toBeNull();
  });
  test('reads the latest turn without loading transcripts and sends exactly one text item', async () => {
    const { target, call, client } = fixture();
    expect(await target.inspect()).toEqual(view);
    expect(call).toHaveBeenCalledWith('thread/read', { threadId: thread, includeTurns: false });
    expect(call).toHaveBeenCalledWith('thread/turns/list', {
      threadId: thread,
      itemsView: 'notLoaded',
      sortDirection: 'desc',
      limit: 1,
    });
    expect(await target.send(view, '続けて', () => true)).toBe('accepted');
    expect(call).toHaveBeenLastCalledWith('turn/start', {
      threadId: thread,
      input: [{ type: 'text', text: '続けて' }],
    });
    expect(call.mock.calls.filter(([method]) => method.startsWith('turn/'))).toHaveLength(1);
    target.close();
    expect(client.close).toHaveBeenCalledOnce();
  });
  test('steers only a matching active turn and refuses a mismatched acknowledgement', async () => {
    const { target, call } = fixture();
    const active = { mode: 'steer', turnId: turn };
    for (const ack of [turn, 'other']) {
      call
        .mockResolvedValueOnce({ thread: { ...meta, status: { type: 'active', activeFlags: [] } } })
        .mockResolvedValueOnce({ data: [{ id: turn, status: 'inProgress' }] })
        .mockResolvedValueOnce({ turnId: ack });
      expect(await target.send(active, '追加', () => true)).toBe(
        ack === turn ? 'accepted' : 'unknown'
      );
      expect(call).toHaveBeenLastCalledWith('turn/steer', {
        threadId: thread,
        expectedTurnId: turn,
        input: [{ type: 'text', text: '追加' }],
      });
    }
  });
  test.each([
    { id: 'other' },
    { sessionId: 'other' },
    { forkedFromId: 'parent' },
    { forkedFromId: undefined },
    { parentThreadId: undefined },
    { parentThreadId: 'parent' },
    { ephemeral: true },
    { status: { type: 'notLoaded' } },
    { status: { type: 'systemError' } },
    { status: { type: 'active' } },
    { status: { type: 'active', activeFlags: ['waitingOnApproval'] } },
    { status: { type: 'active', activeFlags: ['waitingOnUserInput'] } },
  ])('blocks unverified or non-interactive targets %j', async (patch) => {
    const { target, call } = fixture();
    call.mockResolvedValueOnce({ thread: { ...meta, ...patch } });
    expect(await target.inspect()).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
  });
  test.each([
    [],
    [{ id: turn, status: 'inProgress' }],
    [{ status: 'completed' }],
    [{ id: turn, status: 'failed' }],
  ])('rejects inconsistent turn metadata %#', async (...data) => {
    const { target, call } = fixture();
    call.mockResolvedValueOnce({ thread: meta }).mockResolvedValueOnce({ data });
    expect(await target.inspect()).toBeNull();
  });
  test('rechecks the grant and turn after async work, and never switches modes automatically', async () => {
    const { target, call } = fixture();
    expect(await target.send(view, 'a', () => false)).toBe('rejected');
    expect(await target.send({ ...view, turnId: 'old' }, 'a', () => true)).toBe('rejected');
    expect(await target.send({ ...view, mode: 'steer' }, 'a', () => true)).toBe('rejected');
    call.mockRejectedValueOnce(Error('offline'));
    expect(await target.send(view, 'a', () => true)).toBe('rejected');
    call.mockResolvedValueOnce({ thread: { ...meta, id: 'other' } });
    expect(await target.send(view, 'a', () => true)).toBe('rejected');
    expect(call.mock.calls.every(([m]) => m.startsWith('thread/'))).toBe(true);
  });
  test('checks the latest turn after verifying the daemon and checks consent after inspection', async () => {
    const { target, call } = fixture();
    const allowed = async () => {
      call
        .mockResolvedValueOnce({ thread: meta })
        .mockResolvedValueOnce({ data: [{ id: 'later', status: 'completed' }] });
      return true;
    };
    expect(await target.send(view, 'reply', allowed)).toBe('rejected');
    expect(
      await target.send(
        view,
        'reply',
        () => true,
        () => false
      )
    ).toBe('rejected');
    expect(call.mock.calls.some(([method]) => method.startsWith('turn/'))).toBe(false);
  });
  test('does not retry a submission after a lost or invalid acknowledgement', async () => {
    const { target, call } = fixture();
    for (const ack of [
      null,
      { turn: { id: 'next', status: 'failed' } },
      { turn: { id: 42, status: 'inProgress' } },
      { turn: { id: turn, status: 'inProgress' } },
      { turn: {} },
      { turn: { status: 'inProgress' } },
    ]) {
      call
        .mockResolvedValueOnce({ thread: meta })
        .mockResolvedValueOnce({ data: [{ id: turn, status: 'completed' }] });
      if (ack) call.mockResolvedValueOnce(ack);
      else call.mockRejectedValueOnce(Error('timeout'));
      expect(await target.send(view, 'a', () => true)).toBe('unknown');
    }
    expect(call.mock.calls.filter(([m]) => m === 'turn/start')).toHaveLength(6);
  });
});
