import { expect, test, vi } from 'vitest';
import { desktopSession } from '../../companion/bridge/codex-desktop.js';

const id = '01a2b243-1b50-7c53-aff6-0226da12ae56';
const text = '続けてね。';
const target = { mode: 'queue', turnId: 'old' };
const root = {
  id,
  sessionId: id,
  attachedToThreadId: null,
  parentThreadId: null,
  forkedFromId: null,
  ephemeral: false,
  originator: 'Codex Desktop',
  status: { type: 'notLoaded' },
};
const allow = () => true;
test('after a lost acknowledgement never guess between two copies of the client ID', async () => {
  const { session, ctx, rpc } = fixture();
  ctx.error = true;
  ctx.ambiguous = true;
  expect(await session.send(target, text, allow)).toBe('unknown');
  expect(rpc.call.mock.calls.some(([m]) => m === 'thread/queue/delete')).toBe(false);
  expect(ctx.queue).toHaveLength(2);
});
test('a duplicate receipt stays ambiguous when the older item leaves the recent history page', async () => {
  const { ctx, session } = fixture(55);
  ctx.deliver = true;
  ctx.duplicate = true;
  ctx.slide = true;
  expect(await session.send(target, text, allow)).toBe('unknown');
  expect(ctx.count).toBe(1);
});

test('does the remote grant check before the final Desktop read, then checks the local grant synchronously', async () => {
  const { session, ctx } = fixture();
  ctx.deliver = true;
  const stale = async () => {
    ctx.last = { id: 'new', status: 'inProgress' };
    return true;
  };
  expect(await session.send(target, text, stale)).toBe('rejected');
  ctx.last = { id: 'old', status: 'completed' };
  expect(await session.send(target, text, allow, () => false)).toBe('rejected');
  expect(ctx.count).toBe(0);
});
test('a replacement queue row with the same client id and body is not the acknowledged submission', async () => {
  const { session, ctx, added, rpc } = fixture();
  const result = session.send(target, text, allow);
  await added;
  ctx.queue = [{ ...ctx.entry, id: 'replacement' }];
  await session.close();
  expect(await result).toBe('unknown');
  expect(rpc.call.mock.calls.some(([m]) => m === 'thread/queue/delete')).toBe(false);
});
test('ambiguous duplicate client IDs cannot prove exactly one user input', async () => {
  const { ctx, session } = fixture(15);
  ctx.deliver = true;
  ctx.duplicate = true;
  expect(await session.send(target, text, allow)).toBe('unknown');
  expect(ctx.count).toBe(1);
});

function fixture(ms = 80) {
  /** @type {any} */
  const ctx = {
    thread: root,
    last: { id: 'old', status: 'completed' },
    queue: [],
    items: [],
    count: 0,
  };
  const added = Promise.withResolvers();
  /** @type {import('../../companion/bridge/codex-proxy.js').CodexRpc['call']} */
  const reply = async (method, params) => {
    const p = /** @type {any} */ (params);
    expect(p.threadId ?? p.includedThreadIds?.[0]).toBe(id);
    switch (method) {
      case 'thread/list':
        return { data: ctx.thread ? [ctx.thread] : [] };
      case 'thread/turns/list':
        return { data: [ctx.last] };
      case 'thread/queue/list':
        return { data: ctx.queue, nextCursor: ctx.more ?? null };
      case 'thread/queue/add': {
        const entry = { id: 'our-id', clientUserMessageId: p.clientUserMessageId, input: p.input };
        ctx.count++;
        ctx.entry = entry;
        if (!ctx.deliver) ctx.queue.push(entry);
        else
          ctx.items = [
            {
              turnId: 'next',
              item: {
                type: 'userMessage',
                clientId: p.clientUserMessageId,
                content: p.input,
                ...ctx.patch,
              },
            },
          ];
        if (ctx.duplicate) ctx.items.push({ ...ctx.items[0], turnId: 'duplicate' });
        added.resolve(true);
        if (ctx.ambiguous)
          ctx.queue = [
            { ...entry, input: [{ type: 'text', text: 'edited' }] },
            { ...entry, id: 'replacement' },
          ];
        if (ctx.error) throw Error('ack lost');
        return { queuedSubmission: ctx.badAck ? null : entry };
      }
      case 'thread/queue/delete':
        if (ctx.onDelete) return ctx.onDelete();
        expect(p.queuedSubmissionId).toBe('our-id');
        ctx.queue = ctx.queue.filter((/** @type {any} */ e) => e.id !== 'our-id');
        return { deleted: true };
      case 'thread/items/list':
        if (ctx.slide && !ctx.moved) {
          ctx.moved = true;
          const page = ctx.items;
          ctx.items = ctx.items.slice(0, 1);
          return { data: page };
        }
        return { data: ctx.items };
      default:
        throw Error('unexpected RPC');
    }
  };
  const rpc = { call: vi.fn(reply), close: vi.fn() };
  const recover = vi.fn(async () => ({ call: reply, close: vi.fn() }));
  const session = desktopSession(id, rpc, recover, ms, 5);
  return { session, rpc, recover, ctx, added: added.promise };
}
test('binds an unarchived Desktop root to its most recent completed turn and confirms a user item', async () => {
  const { session, rpc, ctx } = fixture();
  expect(await session.inspect()).toEqual(target);
  expect(rpc.call).toHaveBeenCalledWith(
    'thread/list',
    expect.objectContaining({
      includedThreadIds: [id],
      archived: false,
      currentAccountOnly: true,
      limit: 1,
    })
  );
  ctx.deliver = true;
  expect(await session.send(target, text, allow)).toBe('accepted');
  expect(ctx.entry.clientUserMessageId).toMatch(/^[a-f0-9-]{36}$/);
  expect(ctx.entry.input).toEqual([{ type: 'text', text, text_elements: [] }]);
  expect(ctx.count).toBe(1);
  expect(
    rpc.call.mock.calls
      .map(([m]) => m)
      .every((m) => m.startsWith('thread/') && m !== 'thread/resume')
  ).toBe(true);
  await session.close();
  expect(rpc.close).toHaveBeenCalledOnce();
});
test.each([
  { id: 'other' },
  { sessionId: null },
  { attachedToThreadId: 'parent' },
  { parentThreadId: 'parent' },
  { forkedFromId: undefined },
  { ephemeral: true },
  { originator: 'codex_cli_rs' },
  { status: { type: 'active' } },
  { status: { type: 'systemError' } },
])('blocks an unverified Desktop destination %j', async (patch) => {
  const { ctx, session } = fixture();
  ctx.thread = { ...root, ...patch };
  expect(await session.inspect()).toBeNull();
});
test('refuses unavailable roots, active or interrupted turns, queues and stale confirmations', async () => {
  const { ctx, session } = fixture();
  for (const last of [
    null,
    { id: 'old', status: 'interrupted' },
    { id: 'old', status: 'inProgress' },
    { id: '', status: 'completed' },
  ]) {
    ctx.last = last;
    expect(await session.inspect()).toBeNull();
  }
  ctx.last = { id: 'old', status: 'completed' };
  ctx.queue = [{}];
  expect(await session.inspect()).toBeNull();
  ctx.queue = [];
  ctx.more = 'more';
  expect(await session.inspect()).toBeNull();
  ctx.more = null;
  expect(await session.send({ ...target, mode: 'start' }, text, allow)).toBe('rejected');
  expect(await session.send({ ...target, turnId: 'stale' }, text, allow)).toBe('rejected');
  expect(await session.send(target, text, () => false)).toBe('rejected');
  ctx.thread = null;
  expect(await session.send(target, text, allow)).toBe('rejected');
  expect(ctx.count).toBe(0);
});
test('withdraws exactly the unchanged unsent item after the deadline, leaving other messages intact', async () => {
  const { ctx, session, rpc, added } = fixture(28);
  const result = session.send(target, text, allow);
  await added;
  ctx.queue.unshift({ id: 'theirs', input: ctx.entry.input, clientUserMessageId: 'not-us' });
  expect(await result).toBe('rejected');
  expect(ctx.queue.map((/** @type {any} */ i) => i.id)).toEqual(['theirs']);
  expect(rpc.call).toHaveBeenCalledWith('thread/queue/delete', {
    threadId: id,
    queuedSubmissionId: 'our-id',
  });
  expect(ctx.count).toBe(1);
});
test('revocation interrupts the wait and drains withdrawal before closing', async () => {
  const { ctx, session, added, rpc } = fixture(15000);
  const result = session.send(target, text, allow);
  await added;
  expect(await session.send(target, text, allow)).toBe('rejected');
  await session.close();
  expect(await result).toBe('rejected');
  expect(ctx.queue).toHaveLength(0);
  expect(ctx.count).toBe(1);
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(await session.send(target, text, allow)).toBe('rejected');
});
test('never removes a user edit, even after revocation', async () => {
  const { ctx, session, rpc, added } = fixture();
  const result = session.send(target, text, allow);
  await added;
  ctx.queue[0] = { ...ctx.entry, input: [{ type: 'text', text: 'edited' }] };
  await session.close();
  expect(await result).toBe('unknown');
  expect(ctx.queue).toHaveLength(1);
  expect(rpc.call.mock.calls.some(([m]) => m.endsWith('/delete'))).toBe(false);
});
test.each([
  { clientId: 'other' },
  { type: 'agentMessage' },
  { content: [{ type: 'text', text: 'other' }] },
  { content: [] },
])('a missing queue row without a matching user item is ambiguous %j', async (patch) => {
  const { ctx, session } = fixture(10);
  ctx.deliver = true;
  ctx.patch = patch;
  expect(await session.send(target, text, allow)).toBe('unknown');
  expect(ctx.count).toBe(1);
});
test('a lost add acknowledgement can still be resolved without sending again', async () => {
  const { ctx, session } = fixture();
  ctx.deliver = true;
  ctx.error = true;
  expect(await session.send(target, text, allow)).toBe('accepted');
  expect(ctx.count).toBe(1);
});
test('a malformed ack is never success and the unique pending item is still withdrawn', async () => {
  const { session, ctx } = fixture();
  ctx.badAck = true;
  expect(await session.send(target, text, allow)).toBe('rejected');
  expect(ctx.queue).toHaveLength(0);
});
test('resolves a race with consumption from the exact history item', async () => {
  const { ctx, session } = fixture(0);
  ctx.onDelete = () => {
    ctx.queue = [];
    ctx.items = [
      {
        turnId: 'next',
        item: {
          type: 'userMessage',
          clientId: ctx.entry.clientUserMessageId,
          content: ctx.entry.input,
        },
      },
    ];
    return { deleted: false };
  };
  expect(await session.send(target, text, allow)).toBe('accepted');
});
test('attempts one cleanup connection after transport loss but never resubmits', async () => {
  const { session, ctx, rpc, recover, added } = fixture();
  const result = session.send(target, text, allow);
  await added;
  rpc.call.mockRejectedValue(Error('offline'));
  await session.close();
  expect(await result).toBe('rejected');
  expect(ctx.count).toBe(1);
  expect(recover).toHaveBeenCalledOnce();
});
test('reports unknown if the queue and cleanup transport are both unavailable', async () => {
  const { session, ctx, rpc, recover, added } = fixture();
  const result = session.send(target, text, allow);
  await added;
  rpc.call.mockRejectedValue(Error('gone'));
  recover.mockRejectedValue(Error('gone'));
  await session.close();
  expect(await result).toBe('unknown');
  expect(ctx.count).toBe(1);
});
