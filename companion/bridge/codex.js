// Existing interactive root threads only. No resume, fork, terminal input, or
// approval methods are part of this adapter.
import { openProxy } from './codex-proxy.js';

/** @typedef {{mode:string,turnId:string}} ReplyTarget */
/** @typedef {'accepted'|'rejected'|'unknown'} Receipt */
/** @param {string} sessionKey */
export function codexThreadId(sessionKey) {
  return (
    /^codex:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(
      sessionKey
    )?.[1] ?? null
  );
}

/** @param {string} threadId @param {import('./codex-proxy.js').CodexRpc} rpc */
export function codexSession(threadId, rpc) {
  /** @returns {Promise<ReplyTarget|null>} */
  async function inspect() {
    const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false });
    if (
      thread?.id !== threadId ||
      thread.sessionId !== threadId ||
      thread.ephemeral !== false ||
      thread.parentThreadId !== null ||
      thread.forkedFromId !== null
    )
      return null;
    const { type, activeFlags } = thread.status;
    if (
      type !== 'idle' &&
      !(type === 'active' && Array.isArray(activeFlags) && activeFlags.length === 0)
    )
      return null;
    const { data } = await rpc.call('thread/turns/list', {
      threadId,
      limit: 1,
      itemsView: 'notLoaded',
      sortDirection: 'desc',
    });
    const last = data?.[0];
    if (
      typeof last?.id !== 'string' ||
      !last.id ||
      last.status !== (type === 'idle' ? 'completed' : 'inProgress')
    )
      return null;
    return { mode: type === 'idle' ? 'start' : 'steer', turnId: last.id };
  }

  /**
   * Inspect again just before dispatch. Once a write starts, loss of its
   * acknowledgement is ambiguous and must never trigger a retry.
   * @param {ReplyTarget} expected @param {string} text @param {()=>boolean|Promise<boolean>} allowed
   * @param {()=>boolean} [canSend]
   * @returns {Promise<Receipt>}
   */
  async function send(expected, text, allowed, canSend = () => true) {
    if (!(await allowed())) return 'rejected';
    const current = await inspect().catch(() => null);
    if (
      !current ||
      current.mode !== expected.mode ||
      current.turnId !== expected.turnId ||
      !canSend()
    )
      return 'rejected';
    const input = [{ type: 'text', text }];
    try {
      if (current.mode === 'steer') {
        const r = await rpc.call('turn/steer', { threadId, expectedTurnId: current.turnId, input });
        return r?.turnId === current.turnId ? 'accepted' : 'unknown';
      }
      const { turn } = await rpc.call('turn/start', { threadId, input });
      return typeof turn?.id === 'string' &&
        turn.id &&
        turn.id !== current.turnId &&
        turn.status === 'inProgress'
        ? 'accepted'
        : 'unknown';
    } catch {
      return 'unknown';
    }
  }
  return { inspect, send, close: rpc.close };
}

/** @param {string} threadId @param {()=>void} disconnected @param {AbortSignal} [signal] */
export async function openCodex(threadId, disconnected, signal) {
  return codexSession(threadId, await openProxy(disconnected, signal));
}
