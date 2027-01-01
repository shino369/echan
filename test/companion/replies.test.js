import { describe, test, expect, vi } from 'vitest';
import { createReplies } from '../../companion/bridge/replies.js';
import { parseClientMessage } from '../../companion/bridge/protocol.js';

const key = 'codex:01234567-1234-1234-1234-abcdefabcdef';
const peer = { deviceId: 'phone', id: 'ws-1' };
const other = { deviceId: 'other', id: 'ws-2' };
const actual = { mode: 'start', turnId: 'turn-1' };
const parsed = (/** @type {Record<string,unknown>} */ m) =>
  parseClientMessage(JSON.stringify({ v: 1, ...m }));
const sample = {
  type: 'reply.send',
  requestId: 'a'.repeat(32),
  grantId: 'b'.repeat(32),
  sessionId: 's1',
  mode: 'start',
  text: 'テスト',
};

test('reply protocol accepts only bounded, deliberate plain text with an opaque binding', () => {
  for (const msg of [
    sample,
    { ...sample, mode: 'queue' },
    { ...sample, type: 'reply.prepare' },
    { type: 'reply.status', requestId: sample.requestId },
  ]) {
    expect(parsed(msg).ok).toBe(true);
  }
  for (const change of [
    { sessionId: 1 },
    { sessionId: key },
    { sessionId: '' },
    { grantId: undefined },
    { grantId: 'foo' },
    { grantId: 5 },
    { text: ' ' },
    { text: [] },
    { text: 'a'.repeat(2001) },
    { text: 'a\u0000b' },
    { text: 'a\u001b' },
    { text: '\ud800' },
    { mode: 'auto' },
    { requestId: undefined },
    { requestId: 'x' },
    { type: 'reply.status', requestId: undefined },
  ])
    expect(parsed({ ...sample, ...change }).ok).toBe(false);
  for (const prepareId of ['x', 42])
    expect(parsed({ ...sample, type: 'reply.prepare', prepareId }).ok).toBe(false);
  const r = parsed({ ...sample, cmd: 'never', threadId: key });
  expect(r.ok && r.message).toEqual({ v: 1, ...sample });
});

function fixture() {
  const now = vi.fn(() => 1000);
  const current = {
    peerId: peer.id,
    sessionId: 's1',
    daemonId: 'daemon-1',
    turnId: actual.turnId,
    kind: 'stop',
    label: 'probe · codex',
  };
  const resolve = vi.fn((/** @type {string} */ device, /** @type {string} */ target) =>
    device === peer.deviceId && target === key ? { ...current } : null
  );
  const inspect = vi.fn(
    /** @returns {Promise<import('../../companion/bridge/codex.js').ReplyTarget|null>} */ async () =>
      actual
  );
  const close = vi.fn();
  const send = vi.fn(
    /** @type {ReturnType<typeof import('../../companion/bridge/codex-desktop.js').desktopSession>['send']} */ (
      async (_expected, _text, allowed) => ((await allowed()) ? 'accepted' : 'rejected')
    )
  );
  const open = vi.fn(async (/** @type {string} */ _id, /** @type {()=>void} */ _onClose) => ({
    inspect,
    send,
    close,
  }));
  const notify = vi.fn();
  const verifyDaemon = vi.fn(
    /** @returns {Promise<boolean | (() => boolean)>} */
    async (/** @type {string} */ _id) => true
  );
  const desktop = vi.fn(open.getMockImplementation());
  const gate = createReplies({ now, resolve, open, desktop, notify, verifyDaemon });
  const allow = () => gate.allow(peer.deviceId, key);
  async function prepare() {
    expect((await allow()).ok).toBe(true);
    const a = gate.access(peer);
    if (!a) throw Error('missing access');
    const ready = await gate.prepare(peer, a);
    if (!ready) throw Error('missing ticket');
    return { ...ready, text: '続けて' };
  }
  return {
    gate,
    desktop,
    open,
    send,
    verifyDaemon,
    current,
    close,
    now,
    resolve,
    inspect,
    notify,
    allow,
    prepare,
  };
}

describe('one local, device and session scoped reply grant', () => {
  test('only an observed Stop can grant, prepare, or submit a Desktop message', async () => {
    const { gate, inspect, current, desktop } = fixture();
    const yes = () => gate.allow(peer.deviceId, key, undefined, true);
    inspect.mockResolvedValue({ mode: 'queue', turnId: actual.turnId });
    current.kind = 'post_tool';
    expect((await yes()).ok).toBe(false);
    expect(desktop).not.toHaveBeenCalled();
    current.kind = 'stop';
    expect((await yes()).ok).toBe(true);
    const access = gate.access(peer);
    if (!access) throw Error('grant');
    const prepare = () => gate.prepare(peer, { ...access, acceptsQueue: true });
    current.kind = 'pre_tool';
    expect(await prepare()).toBeNull();
    current.kind = 'stop';
    const ready = await prepare();
    if (!ready) throw Error('ticket');
    current.kind = 'post_tool';
    expect(await gate.submit(peer, { ...ready, text: 'blocked' })).toBe('rejected');
    gate.clear();
  });
  test('waiting on a dispatched message uses the grant lifetime, not the spent confirmation ticket', async () => {
    const { gate, inspect, send, now } = fixture();
    inspect.mockResolvedValue({ mode: 'queue', turnId: actual.turnId });
    expect((await gate.allow(peer.deviceId, key, undefined, true)).ok).toBe(true);
    const access = gate.access(peer);
    if (!access) throw Error('grant');
    const ticket = await gate.prepare(peer, { ...access, acceptsQueue: true });
    if (!ticket) throw Error('ticket');
    now.mockReturnValue(90999);
    send.mockImplementationOnce(async (_view, _text, allowed) => {
      if (!(await allowed())) return 'rejected';
      now.mockReturnValue(91001);
      return (await allowed(true)) ? 'accepted' : 'rejected';
    });
    expect(await gate.submit(peer, { ...ticket, text: 'one' })).toBe('accepted');
    gate.clear();
  });
  test('a replacement grant waits for the former session to drain', async () => {
    const { gate, inspect, desktop, close } = fixture();
    const drained = Promise.withResolvers();
    inspect.mockResolvedValue({ mode: 'queue', turnId: actual.turnId });
    const enable = () => gate.allow(peer.deviceId, key, undefined, true);
    expect((await enable()).ok).toBe(true);
    close.mockReturnValueOnce(drained.promise);
    const next = enable();
    await Promise.resolve();
    expect(desktop).toHaveBeenCalledOnce();
    expect(gate.access(peer)).toBeNull();
    drained.resolve(undefined);
    expect((await next).ok).toBe(true);
    expect(desktop).toHaveBeenCalledTimes(2);
    gate.clear();
  });
  test('Desktop requires an explicit PC grant and a client that understands delayed delivery', async () => {
    const { gate, desktop, open, inspect, send, close } = fixture();
    const q = { mode: 'queue', turnId: actual.turnId };
    inspect.mockResolvedValue(q);
    expect((await gate.allow(peer.deviceId, key)).ok).toBe(false);
    expect(desktop).not.toHaveBeenCalled();
    expect((await gate.allow(peer.deviceId, key, undefined, true)).ok).toBe(true);
    expect(desktop).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    const grant = gate.access(peer);
    if (!grant) throw Error('missing access');
    expect(await gate.prepare(peer, grant)).toBeNull();
    const ticket = await gate.prepare(peer, { ...grant, acceptsQueue: true });
    if (!ticket) throw Error('missing ticket');
    expect(ticket.mode).toBe('queue');
    expect(await gate.submit(peer, { ...ticket, mode: 'start', text: 'unsafe' })).toBe('rejected');
    expect(send).not.toHaveBeenCalled();
    expect(await gate.submit(peer, { ...ticket, text: 'confirmed' })).toBe('accepted');
    await gate.shutdown();
    expect(close).toHaveBeenCalledTimes(2);
  });
  test('a queue grant cannot silently change to a direct send or survive a turn change', async () => {
    const { gate, inspect, current, close } = fixture();
    expect((await gate.allow(peer.deviceId, key, undefined, true)).ok).toBe(false);
    inspect.mockResolvedValue({ mode: 'queue', turnId: actual.turnId });
    expect((await gate.allow(peer.deviceId, key, undefined, true)).ok).toBe(true);
    const grant = gate.access(peer);
    if (!grant) throw Error('missing access');
    inspect.mockResolvedValueOnce(actual);
    expect(await gate.prepare(peer, { ...grant, acceptsQueue: true })).toBeNull();
    const ticket = await gate.prepare(peer, { ...grant, acceptsQueue: true });
    if (!ticket) throw Error('missing ticket');
    current.turnId = 'different';
    expect(await gate.submit(peer, { ...ticket, text: 'check' })).toBe('rejected');
    gate.clear();
    expect(close).toHaveBeenCalledTimes(2);
  });
  test('loss of the verified daemon between consent and the Codex write rejects the ticket', async () => {
    const { gate, prepare, send, verifyDaemon } = fixture();
    const ticket = await prepare();
    let connected = true;
    verifyDaemon.mockResolvedValueOnce(() => connected);
    send.mockImplementationOnce(async (_target, _text, allowed, canSend) => {
      expect(await allowed()).toBe(true);
      connected = false;
      return canSend?.() ? 'accepted' : 'rejected';
    });
    expect(await gate.submit(peer, ticket)).toBe('rejected');
    expect(gate.access(peer)).toBeNull();
    gate.clear();
  });

  test('checks the live daemon before allowing and at dispatch even without a new hook', async () => {
    const { gate, allow, prepare, verifyDaemon, close } = fixture();
    verifyDaemon.mockRejectedValueOnce(Error('daemon gone'));
    expect((await allow()).ok).toBe(false);
    const ticket = await prepare();
    verifyDaemon.mockResolvedValueOnce(false);
    expect(await gate.submit(peer, ticket)).toBe('rejected');
    expect(verifyDaemon).toHaveBeenLastCalledWith('daemon-1');
    expect(gate.access(peer)).toBeNull();
    expect(close).toHaveBeenCalled();
  });
  test('starts off, never opens a provider for unapproved or unrelated inputs', async () => {
    const { gate, open, resolve } = fixture();
    expect(gate.access(peer)).toBeNull();
    expect(await gate.prepare(peer, sample)).toBeNull();
    expect(await gate.submit(peer, sample)).toBe('rejected');
    expect(await gate.allow('other', key)).toMatchObject({ ok: false });
    expect(await gate.allow('phone', 'agy:abc')).toMatchObject({ ok: false });
    resolve.mockReturnValueOnce(null);
    expect(await gate.allow('phone', key)).toMatchObject({ ok: false });
    expect(open).not.toHaveBeenCalled();
  });
  test('permission only reaches its peer, does not expose the host or turn IDs', async () => {
    const { gate, prepare, notify, open, close } = fixture();
    const ticket = await prepare();
    expect(open).toHaveBeenCalledWith(key.slice(6), expect.any(Function), expect.any(AbortSignal));
    expect(JSON.stringify([ticket, notify.mock.calls])).not.toMatch(/turn-1|01234567/);
    expect(gate.access(other)).toBeNull();
    expect(gate.access({ ...peer, id: 'replacement' })).toBeNull();
    expect(await gate.prepare(other, ticket)).toBeNull();
    expect(await gate.prepare(peer, { ...ticket, grantId: 'expired' })).toBeNull();
    expect(await gate.submit(other, ticket)).toBe('rejected');
    expect(await gate.submit(peer, { ...ticket, sessionId: 's2' })).toBe('rejected');
    expect(await gate.submit(peer, { ...ticket, mode: 'steer' })).toBe('rejected');
    expect(await gate.submit(peer, { ...ticket, requestId: 'fake' })).toBe('rejected');
    expect(await gate.submit(peer, ticket)).toBe('accepted');
    expect(gate.status(other.deviceId, ticket.requestId)).toBe('unknown');
    expect(gate.status(peer.deviceId, ticket.requestId)).toBe('accepted');
    gate.clear();
    expect(close).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenLastCalledWith(peer.id, null);
    expect(gate.access(peer)).toBeNull();
  });
  test('one ticket is consumed before dispatch, suppressing concurrent and late duplicates', async () => {
    const { gate, prepare, send } = fixture();
    const ticket = await prepare();
    const first = gate.submit(peer, ticket);
    const duplicate = gate.submit(peer, ticket);
    const next = gate.prepare(peer, ticket);
    expect(await duplicate).toBe('pending');
    expect(await next).toBeNull();
    expect(await first).toBe('accepted');
    expect(await gate.submit(peer, ticket)).toBe('accepted');
    expect(send).toHaveBeenCalledOnce();
    gate.clear();
    expect(await gate.submit(peer, ticket)).toBe('accepted');
    expect(send).toHaveBeenCalledOnce();
  });
  test.each(['explicit', 'turn', 'disconnect', 'unshare', 'remap', 'expiry', 'proxy'])(
    'checks permission immediately before write after %s',
    async (reason) => {
      const { gate, prepare, current, resolve, open, send, now } = fixture();
      const ticket = await prepare();
      const write = Promise.withResolvers();
      send.mockImplementationOnce(async (_expected, _text, allowed) => {
        await write.promise;
        return (await allowed()) ? 'accepted' : 'rejected';
      });
      const result = gate.submit(peer, ticket);
      if (reason === 'explicit') gate.clear();
      if (reason === 'turn') current.turnId = 'turn-2';
      if (reason === 'disconnect') current.peerId = 'replacement';
      if (reason === 'unshare') resolve.mockReturnValue(null);
      if (reason === 'remap') current.sessionId = 's2';
      if (reason === 'expiry') now.mockReturnValue(901000);
      if (reason === 'proxy') open.mock.calls[0][1]();
      write.resolve(null);
      expect(await result).toBe('rejected');
      gate.refresh();
      if (reason !== 'turn') expect(gate.access(peer)).toBeNull();
      gate.clear();
    }
  );
  test('stale turn, expired ticket, unknown submission and replaced tickets never auto send', async () => {
    const { gate, prepare, inspect, send, now } = fixture();
    const ticket = await prepare();
    inspect.mockResolvedValueOnce(null);
    expect(await gate.prepare(peer, ticket)).toBeNull();
    expect(await gate.submit(peer, ticket)).toBe('rejected');
    const ready = await gate.prepare(peer, ticket);
    if (!ready) throw Error('no ticket');
    now.mockReturnValue(125000);
    expect(await gate.submit(peer, { ...ready, text: 'late' })).toBe('rejected');
    expect(gate.status(peer.deviceId, ready.requestId)).toBe('rejected');
    expect(gate.status(other.deviceId, ready.requestId)).toBe('unknown');
    expect(send).not.toHaveBeenCalled();
    const again = await gate.prepare(peer, ticket);
    if (!again) throw Error('no ticket');
    send.mockRejectedValueOnce(Error('lost response'));
    expect(await gate.submit(peer, { ...again, text: 'test' })).toBe('unknown');
    expect(await gate.submit(peer, { ...again, text: 'test' })).toBe('unknown');
    expect(send).toHaveBeenCalledOnce();
    gate.clear();
  });
  test('a delayed opening cannot restore a revoked grant', async () => {
    const { allow, gate, close } = fixture();
    const pending = allow();
    gate.clear();
    expect((await pending).ok).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    expect(gate.access(peer)).toBeNull();
  });

  test('unsharing during a pending allow permanently invalidates that request', async () => {
    const { gate, allow, resolve, current, inspect } = fixture();
    const waiting = Promise.withResolvers();
    inspect.mockImplementationOnce(async () => {
      await waiting.promise;
      return actual;
    });
    const request = allow();
    await vi.waitFor(() => expect(inspect).toHaveBeenCalled());
    resolve.mockReturnValue(null);
    gate.refresh();
    resolve.mockReturnValue(current);
    waiting.resolve(null);
    expect((await request).ok).toBe(false);
    expect(gate.access(peer)).toBeNull();
  });

  test('the same session and turn from a new daemon require new permission', async () => {
    const { gate, prepare, current, close } = fixture();
    const ticket = await prepare();
    current.daemonId = 'daemon-2';
    gate.refresh();
    expect(await gate.submit(peer, ticket)).toBe('rejected');
    expect(close).toHaveBeenCalledOnce();
  });
  test('a delayed preparation never follows another peer or a different turn', async () => {
    const { prepare, gate, current } = fixture();
    const ticket = await prepare();
    const pending = gate.prepare(peer, ticket);
    expect(await gate.prepare(peer, ticket)).toBeNull();
    current.turnId = 'turn-2';
    expect(await pending).toBeNull();
    gate.clear();
  });
  test('rejects unreachable, incompatible, unbound or changed targets', async () => {
    const { allow, gate, open, inspect, current } = fixture();
    open.mockRejectedValueOnce(Error('no daemon'));
    expect((await allow()).ok).toBe(false);
    inspect.mockRejectedValueOnce(Error('unsupported'));
    expect((await allow()).ok).toBe(false);
    inspect.mockResolvedValueOnce(null);
    expect((await allow()).ok).toBe(false);
    current.turnId = 'unmatched';
    expect((await allow()).ok).toBe(false);
    expect(gate.access(peer)).toBeNull();
  });
  test('does not revive older grants after replacement, expires on a timer', async () => {
    vi.useFakeTimers();
    try {
      const { prepare, allow, gate, close, open } = fixture();
      const ticket = await prepare();
      await allow();
      open.mock.calls[0][1]();
      expect(gate.access(peer)?.grantId).not.toBe(ticket.grantId);
      expect(await gate.submit(peer, ticket)).toBe('rejected');
      await vi.advanceTimersByTimeAsync(900000);
      expect(gate.access(peer)).toBeNull();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
