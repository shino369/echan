import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { openStdio } from './codex-stdio.js';

/**
 * @typedef {import('./codex-proxy.js').CodexRpc} Rpc
 * @typedef {import('./codex.js').Receipt} Receipt
 * @typedef {import('./codex.js').ReplyTarget} Target
 * @typedef {(pending?:boolean)=>boolean|Promise<boolean>} Allowed
 */

/** @param {unknown} input @param {string} text */
function matches(input, text) {
  return (
    Array.isArray(input) &&
    input.length === 1 &&
    input[0]?.type === 'text' &&
    input[0].text === text
  );
}

/**
 * A queue acknowledgement is not delivery. Look for the submitted client ID
 * in the original thread. Never resume a thread or submit a second time.
 * @param {string} threadId
 * @param {Rpc} rpc
 * @param {()=>Promise<Rpc>} recover
 * @param {number} [timeout]
 * @param {number} [interval]
 */
export function desktopSession(threadId, rpc, recover, timeout = 15000, interval = 700) {
  const stop = new AbortController();
  /** @type {Promise<Receipt>|null} */
  let flight = null;
  /** @param {Rpc} client */
  async function queue(client) {
    const page = await client.call('thread/queue/list', { threadId, limit: 20 });
    if (!Array.isArray(page?.data) || page.nextCursor !== null) throw Error('Incomplete queue');
    return page.data;
  }
  /** @returns {Promise<Target|null>} */
  async function inspect() {
    const { data } = await rpc.call('thread/list', {
      includedThreadIds: [threadId],
      archived: false,
      currentAccountOnly: true,
      limit: 1,
      modelProviders: [],
    });
    const thread = data[0];
    if (
      data.length !== 1 ||
      thread?.id !== threadId ||
      thread.sessionId !== threadId ||
      thread.originator !== 'Codex Desktop' ||
      thread.ephemeral !== false ||
      thread.attachedToThreadId !== null ||
      thread.forkedFromId !== null ||
      thread.parentThreadId !== null ||
      thread.status?.type !== 'notLoaded'
    )
      return null;
    const pending = await queue(rpc).catch(() => null);
    if (!pending || pending.length) return null;
    const turns = await rpc.call('thread/turns/list', {
      threadId,
      limit: 1,
      sortDirection: 'desc',
      itemsView: 'notLoaded',
    });
    const last = turns.data[0];
    if (last?.status !== 'completed' || typeof last.id !== 'string' || !last.id) return null;
    return { mode: 'queue', turnId: last.id };
  }

  /** @param {Target} expected @param {string} text @param {Allowed} allowed @param {()=>boolean} canSend @returns {Promise<Receipt>} */
  async function deliver(expected, text, allowed, canSend) {
    if (!(await allowed())) return 'rejected';
    const current = await inspect().catch(() => null);
    if (
      !current ||
      current.turnId !== expected.turnId ||
      expected.mode !== 'queue' ||
      !canSend() ||
      stop.signal.aborted
    )
      return 'rejected';
    const clientUserMessageId = randomUUID();
    /** @type {string|null} */
    let acknowledgedId = null;
    const input = [{ type: 'text', text, text_elements: [] }];
    /** @param {any} row */
    const ours = (row) =>
      row?.clientUserMessageId === clientUserMessageId &&
      (acknowledgedId === null || row.id === acknowledgedId) &&
      matches(row.input, text) &&
      typeof row.id === 'string' &&
      !!row.id;

    /** @param {Rpc} client @returns {Promise<Receipt|null>} */
    async function received(client) {
      const { data } = await client.call('thread/items/list', {
        threadId,
        sortDirection: 'desc',
        limit: 12,
        deferImages: true,
      });
      const candidates = data.filter(
        (/** @type {any} */ entry) =>
          entry.item?.type === 'userMessage' && entry.item.clientId === clientUserMessageId
      );
      if (!candidates.length) return null;
      // A duplicate must stay ambiguous even if one copy leaves this page.
      return candidates.length === 1 && matches(candidates[0].item.content, text)
        ? 'accepted'
        : 'unknown';
    }

    /** @param {Rpc} client @returns {Promise<Receipt>} */
    async function withdraw(client) {
      // An edit or a different request inside the same queue is not ours.
      const entries = (await queue(client)).filter(
        (/** @type {any} */ row) => row?.clientUserMessageId === clientUserMessageId
      );
      if (entries.length > 1) return 'unknown';
      if (entries.length === 1 && ours(entries[0])) {
        const result = await client.call('thread/queue/delete', {
          threadId,
          queuedSubmissionId: entries[0].id,
        });
        if (result?.deleted === true) return 'rejected';
      }
      return (await received(client)) ?? 'unknown';
    }

    const deadline = Date.now() + timeout;
    try {
      const ack = await rpc.call('thread/queue/add', { threadId, input, clientUserMessageId });
      const row = ack?.queuedSubmission;
      if (typeof row?.id === 'string' && row.id) acknowledgedId = row.id;
      if (ours(row)) {
        while (!stop.signal.aborted && Date.now() < deadline) {
          if (!(await queue(rpc)).some(ours)) {
            const outcome = await received(rpc);
            if (outcome) return outcome;
          }
          if (!(await allowed(true))) break;
          const ms = Math.min(interval, deadline - Date.now());
          if (ms > 0) await wait(ms, undefined, { signal: stop.signal });
        }
      }
    } catch {
      // A failed RPC can still have inserted the message. Resolve by ID below.
    }
    try {
      return await withdraw(rpc);
    } catch {
      // If the original connection died, try once with a fresh read/withdraw
      // connection. No user content or command-line input is sent on recovery.
      const cleanup = await recover().catch(() => null);
      if (!cleanup) return 'unknown';
      try {
        return await withdraw(cleanup).catch(() => /** @type {const} */ ('unknown'));
      } finally {
        cleanup.close();
      }
    }
  }
  /** @param {Target} view @param {string} text @param {Allowed} allowed @param {()=>boolean} [canSend] @returns {Promise<Receipt>} */
  async function send(view, text, allowed, canSend = () => true) {
    if (flight || stop.signal.aborted) return 'rejected';
    flight = deliver(view, text, allowed, canSend);
    try {
      return await flight;
    } finally {
      flight = null;
    }
  }
  async function close() {
    stop.abort();
    if (flight) await flight.catch(() => {});
    rpc.close();
  }
  return { inspect, send, close };
}

/** @param {string} threadId @param {()=>void} disconnected @param {AbortSignal} [signal] */
export async function openDesktop(threadId, disconnected, signal) {
  return desktopSession(threadId, await openStdio(disconnected, signal), () => openStdio(() => {}));
}
