// One short-lived PC grant, for one already connected peer and one shared
// root conversation. Neither pairing nor audio selection confers write access.
import { randomBytes } from 'node:crypto';
import { codexThreadId, openCodex } from './codex.js';
import { openDesktop } from './codex-desktop.js';

const GRANT_MS = 15 * 60_000;
const TICKET_MS = 90_000;
const nonce = () => randomBytes(16).toString('hex');

/**
 * @typedef {{id:string,deviceId:string}} Peer
 * @typedef {{peerId:string,sessionId:string,turnId:string,label:string,daemonId:string,kind?:string}} Binding
 * @typedef {{sessionId:string,grantId:string,label:string,expiresAt:number,queued?:boolean}} Access
 * @typedef {import('./codex.js').ReplyTarget} Target
 * @typedef {import('./codex.js').Receipt|'pending'} Outcome
 * @typedef {{requestId:string,view:Target,expiresAt:number}} Ticket
 * @typedef {{inspect:()=>Promise<Target|null>,close:()=>void,send:ReturnType<typeof import('./codex-desktop.js').desktopSession>['send']}} Session
 * @typedef {{access:Access,deviceId:string,peerId:string,daemonId:string,key:string,session:Session,
 *    ticket:Ticket|null,busy:boolean,queued:boolean,timer:ReturnType<typeof setTimeout>}} Grant
 *
 * @param {{now:()=>number,resolve:(deviceId:string,key:string)=>Binding|null,
 *   verifyDaemon:(id:string)=>Promise<boolean | (()=>boolean)>,notify:(peerId:string,access:Access|null)=>void,open?:typeof openCodex,desktop?:typeof openCodex}} options
 */
export function createReplies({
  now,
  resolve,
  notify,
  verifyDaemon,
  open = openCodex,
  desktop = openDesktop,
}) {
  /** @type {Set<Promise<unknown>>} */
  const closing = new Set();
  async function shutdown() {
    clear();
    await Promise.allSettled(closing);
  }
  /** @type {Grant|null} */
  let grant = null;
  let revision = 0;
  /** @type {{valid:()=>boolean,controller:AbortController}|null} */
  let opening = null;
  // Only non-sensitive outcomes survive reconnect, for bounded status queries.
  /** @type {Map<string,{deviceId:string,outcome:Outcome}>} */
  const receipts = new Map();
  function clear() {
    revision++;
    const attempt = opening;
    opening = null;
    attempt?.controller.abort();
    const g = grant;
    if (!g) return;
    grant = null;
    clearTimeout(g.timer);
    const closed = Promise.resolve(g.session.close());
    closing.add(closed);
    void closed.then(
      () => closing.delete(closed),
      () => closing.delete(closed)
    );
    notify(g.peerId, null);
  }
  /** @param {Grant} g */
  function live(g) {
    if (g !== grant || now() >= g.access.expiresAt) return null;
    const binding = resolve(g.deviceId, g.key);
    return binding?.peerId === g.peerId &&
      binding.daemonId === g.daemonId &&
      binding.sessionId === g.access.sessionId
      ? binding
      : null;
  }
  /** @param {Grant} g @param {string} turnId */
  function matchesTurn(g, turnId) {
    const b = live(g);
    return b?.turnId === turnId && (!g.queued || b.kind === 'stop');
  }
  function refresh() {
    if ((opening && !opening.valid()) || (grant && !live(grant))) clear();
  }
  /** @param {Peer} peer */
  function access(peer) {
    refresh();
    return grant && grant.peerId === peer.id && grant.deviceId === peer.deviceId
      ? grant.access
      : null;
  }
  /** @param {string} deviceId @param {string} key @param {AbortSignal} [signal] @param {boolean} [queued] */
  async function allow(deviceId, key, signal, queued = false) {
    const threadId = codexThreadId(key);
    const binding = resolve(deviceId, key);
    if (!threadId || !binding || (queued && binding.kind !== 'stop'))
      return {
        ok: false,
        error: 'Connect the device and share an observed Codex session first.',
      };
    clear();
    const rev = revision;
    const disconnected = () => {
      if (rev === revision) clear();
    };
    const valid = () => {
      const current = resolve(deviceId, key);
      return (
        current?.peerId === binding.peerId &&
        current.daemonId === binding.daemonId &&
        current.sessionId === binding.sessionId &&
        current.turnId === binding.turnId &&
        (!queued || current.kind === 'stop')
      );
    };
    const controller = new AbortController();
    opening = { valid, controller };
    signal?.addEventListener('abort', disconnected, { once: true });
    const timeout = setTimeout(disconnected, 13000);
    // Do not overlap a replacement grant with a still-pending withdrawal.
    if (closing.size) await Promise.allSettled(closing);
    const session =
      rev !== revision || signal?.aborted || !valid()
        ? null
        : await (queued ? desktop : open)(threadId, disconnected, controller.signal).catch(
            () => null
          );
    const view = session && rev === revision && (await session.inspect().catch(() => null));
    const verified =
      view && rev === revision && (await verifyDaemon(binding.daemonId).catch(() => false));
    clearTimeout(timeout);
    signal?.removeEventListener('abort', disconnected);
    if (rev === revision) opening = null;
    if (
      !session ||
      !view ||
      (view.mode === 'queue') !== queued ||
      !verified ||
      (typeof verified === 'function' && !verified()) ||
      rev !== revision ||
      signal?.aborted ||
      !valid() ||
      binding.turnId !== view.turnId
    ) {
      session?.close();
      return {
        ok: false,
        error: queued
          ? 'Codex Desktop needs a shared, completed root conversation with an empty queue.'
          : 'Codex CLI session unavailable, changed or awaiting input.',
      };
    }
    const a = {
      grantId: nonce(),
      sessionId: binding.sessionId,
      label: binding.label,
      ...(queued ? { queued: true } : {}),
      expiresAt: now() + GRANT_MS,
    };
    const timer = setTimeout(disconnected, GRANT_MS);
    timer.unref();
    grant = {
      access: a,
      queued,
      key,
      deviceId,
      peerId: binding.peerId,
      daemonId: binding.daemonId,
      session,
      timer,
      busy: false,
      ticket: null,
    };
    notify(binding.peerId, a);
    return { ok: true, expiresAt: a.expiresAt };
  }
  /** @param {Peer} peer @param {import('./protocol.js').ReplyBinding} request */
  function match(peer, request) {
    const a = access(peer);
    return a && request.grantId === a.grantId && request.sessionId === a.sessionId ? grant : null;
  }
  /** @param {Peer} peer @param {import('./protocol.js').ReplyBinding & {acceptsQueue?:boolean}} request */
  async function prepare(peer, request) {
    const g = match(peer, request);
    if (!g || g.busy || (g.queued && !request.acceptsQueue)) return null;
    g.busy = true;
    g.ticket = null;
    try {
      const view = await g.session.inspect().catch(() => null);
      if (!view || (view.mode === 'queue') !== g.queued || !matchesTurn(g, view.turnId))
        return null;
      const requestId = nonce();
      g.ticket = { view, requestId, expiresAt: Math.min(now() + TICKET_MS, g.access.expiresAt) };
      return {
        sessionId: g.access.sessionId,
        grantId: g.access.grantId,
        mode: view.mode,
        validForMs: Math.max(0, g.ticket.expiresAt - now()),
        requestId,
      };
    } finally {
      g.busy = false;
    }
  }
  /** @param {string} deviceId @param {string} requestId @returns {Outcome} */
  function status(deviceId, requestId) {
    const receipt = receipts.get(requestId);
    return receipt?.deviceId === deviceId ? receipt.outcome : 'unknown';
  }
  /**
   * @param {Peer} peer @param {Omit<import('./protocol.js').ReplyMsg,'type'|'v'>} request
   * @returns {Promise<Outcome>}
   */
  async function submit(peer, request) {
    const { requestId, mode, text } = request;
    if (receipts.has(requestId)) return status(peer.deviceId, requestId);
    const g = match(peer, request);
    const ticket = g?.ticket;
    if (!g || !ticket || ticket.requestId !== requestId || ticket.view.mode !== mode)
      return 'rejected';
    g.ticket = null;
    g.busy = true;
    /** @type {{deviceId:string,outcome:Outcome}} */
    const receipt = { deviceId: peer.deviceId, outcome: 'pending' };
    receipts.set(requestId, receipt);
    if (receipts.size > 64) receipts.delete([...receipts.keys()][0]);
    let connected = () => true;
    try {
      if (now() >= ticket.expiresAt) {
        receipt.outcome = 'rejected';
        return receipt.outcome;
      }
      const canSend = () =>
        connected() && now() < ticket.expiresAt && matchesTurn(g, ticket.view.turnId);
      const allowed = async (pending = false) => {
        if (g !== grant) return false;
        const verified = await verifyDaemon(g.daemonId).catch(() => false);
        if (g !== grant) return false;
        if (typeof verified === 'function') connected = verified;
        if (!verified || !connected() || !live(g)) {
          clear();
          return false;
        }
        // An already submitted message has spent its ticket. Its grant
        // still has to be valid for the duration of the queue wait.
        return pending || canSend();
      };
      receipt.outcome = await g.session.send(ticket.view, text, allowed, canSend);
    } catch {
      receipt.outcome = 'unknown';
    } finally {
      g.busy = false;
      if (g === grant && !connected()) clear();
    }
    return receipt.outcome;
  }
  return { allow, clear, refresh, access, prepare, submit, status, shutdown };
}
