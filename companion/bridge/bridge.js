// Companion bridge coordinator: loopback HTTPS/single-WSS server + user-only daemon IPC +
// pairing auth + bounded inbox + paced PCM streaming + routeGen handoff with disconnect->Hold.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { request } from '../../src/shared/client.js';
import { daemonSocketPath } from '../../src/shared/paths.js';
import { changeShares, normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import {
  loadCompanionPolicy,
  saveCompanionPolicy,
  transitionCompanionRoute,
} from '../../src/daemon/companion-store.js';
import {
  clearCookieHeader,
  createAuthStore,
  extractTokenFromRequest,
  isAllowedOrigin,
  sessionCookieHeader,
} from './auth.js';
import { createInbox, DEFAULT_INBOX_LIMITS } from './inbox.js';
import { startCompanionIpcServer } from './ipc.js';
import {
  chunkPcm,
  encodeAudioFrame,
  parseClientMessage,
  PCM_CHUNK_BYTES,
  PROTOCOL_VERSION,
} from './protocol.js';
import { acceptWebSocket } from './ws.js';
import { createReplies } from './replies.js';
import { codexThreadId } from './codex.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const WEB_ROOT = path.resolve(HERE, '../web');
const MAX_AUTH_JSON_BYTES = 16 * 1024;
// Bound one ordered peer's backlog independently of the shared inbox.
// A maximum of 4096 PCM chunks is 32 MiB of audio. Control items count too.
const MAX_PACER_ITEMS = 4096;

const MIME = new Map(
  Object.entries({
    '.html': 'text/html;charset=utf-8',
    '.js': 'text/javascript;charset=utf-8',
    '.css': 'text/css;charset=utf-8',
    '.json': 'application/json;charset=utf-8',
    '.webmanifest': 'application/manifest+json;charset=utf-8',
    '.wasm': 'application/wasm',
    '.p2lrt': 'application/octet-stream',
  })
);

const MODEL_FILES = new Set(['rig.json', 'rig.p2lrt', 'p2l.js', 'p2l_runtime.wasm']);

/** @param {http.ServerResponse} res @param {number} status @param {Record<string, unknown>} body @param {Record<string, string>} [extraHeaders] */
function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json;charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(body));
}

/** @param {http.IncomingMessage} req @returns {Promise<Record<string, any> | null>} */
async function readJsonBody(req) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_AUTH_JSON_BYTES) return null;
      parts.push(chunk);
    }
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.concat(parts).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Starts the Companion Bridge (HTTP/WSS + user-only daemon IPC).
 * @param {{
 *   policyFile: string,
 *   devicesFile: string,
 *   ipcSocketPath: string,
 *   ipcToken: string,
 *   modelDir?: string | null,
 *   host?: string,
 *   port?: number,
 *   publicOrigin?: string | null,
 *   secureCookie?: boolean,
 *   paceMs?: number | null,
 *   heartbeatMs?: number,
 *   streamIdleMs?: number,
 *   inboxOptions?: Parameters<typeof createInbox>[0],
 *   wsOptions?: Parameters<typeof acceptWebSocket>[3],
 *   now?: () => number,
 *   daemonIpcPath?: string,
 *   verifyDaemon?: (id:string) => Promise<boolean | (()=>boolean)>,
 *   openCodex?: typeof import('./codex.js').openCodex,
 *   openDesktop?: typeof import('./codex.js').openCodex,
 *   log: (line: string) => void,
 *   onExit?: () => void,
 * }} options
 */
export async function startCompanionBridge({
  policyFile,
  devicesFile,
  ipcSocketPath,
  ipcToken,
  modelDir = null,
  host = '127.0.0.1',
  port = 0,
  publicOrigin = null,
  secureCookie = true,
  paceMs = null,
  heartbeatMs = 5000,
  streamIdleMs = 120_000,
  inboxOptions = {},
  wsOptions = {},
  now = Date.now,
  openCodex,
  openDesktop,
  daemonIpcPath = daemonSocketPath({ token: ipcToken }),
  verifyDaemon = async (id) => {
    let connected = () => false;
    const res = await request({
      socketPath: daemonIpcPath,
      token: ipcToken,
      path: '/v1/status',
      timeoutMs: 1500,
      observeConnection: (check) => {
        connected = check;
      },
    });
    return res.status === 200 && res.json?.daemonId === id && connected;
  },
  log,
  onExit,
}) {
  const epoch = `boot-${randomBytes(4).toString('hex')}`;
  const auth = createAuthStore(devicesFile, { now });
  const inbox = createInbox({ ...inboxOptions, now });
  const memoryLimit = inboxOptions.maxBytes ?? DEFAULT_INBOX_LIMITS.maxBytes;
  // An explicit Hold or a policy restored from disk never opts into collection.
  // Only a dropped paired phone can create this in-memory authorization.
  /** @type {{device:string,routeGen:number,collecting:boolean}|null} */
  let interrupted = null;
  /** @param {unknown} key @param {number} gen */
  function mayRetain(key, gen) {
    return (
      interrupted !== null &&
      interrupted.routeGen === gen &&
      policy.routeGen === gen &&
      policy.enabled &&
      policy.route === 'hold' &&
      policy.desiredRoute === 'phone' &&
      typeof key === 'string' &&
      policy.sharedSessions.includes(key) &&
      (policy.selectionMode === 'all-shared' || policy.selectedSession === key)
    );
  }

  // Load initial persisted policy (if absent, start enabled=true on route=pc without leaking).
  const initialLoaded = loadCompanionPolicy(policyFile, { phoneConnected: false });
  let policy = initialLoaded.present
    ? initialLoaded.policy
    : normalizeCompanionPolicy({ enabled: true, route: 'pc', desiredRoute: 'pc', routeGen: 0 });
  if (!initialLoaded.present) {
    saveCompanionPolicy(policyFile, policy);
  }

  /**
   * @typedef {{streamId:number,routeGen:number,generation:string,sessionId:string,rate:number,itemId?:string}} StreamInfo
   * @typedef {{
   *   kind:'begin', streamId:number, sessionId:string, info:StreamInfo,
   * } | {
   *   kind:'line',streamId:number, message:Record<string,unknown>,
   * } | {
   *   kind: 'audio',
   *   streamId: number,
   *   generation: string,
   *   routeGen: number,
   *   rate: number,
   *   payloadBytes: number,
   *   frame: Buffer,
   * } | {
   *   kind: 'end',
   *   streamId: number,
   *   generation: string,
   *   routeGen: number,
   *   sessionId: string,
   *   totalSamples: number,
   *   itemId?: string,
   *   replay?: boolean,
   * }} QueuedAudioItem
   * @typedef {{
   *   id: string,
   *   deviceId: string,
   *   deviceName: string,
   *   ws: import('./ws.js').WebSocketPeer,
   *   seq: number,
   *   seenReq: Set<string>,
   *   slowDropped: Set<string>,
   *   muted: Set<string>,
   *   names: Map<string,string>,
   *   orderedPlayback: boolean,
   *   listenIds: Map<string,string>,
   *   playback: {streamId:number, routeGen:number, sessionId:string, generation:string, replay:boolean, sent:number,heard:number} | null,
   *   audioQueue: QueuedAudioItem[],
   *   burstRemaining: Map<number, number>,
   *   paceTimer: ReturnType<typeof setTimeout> | null,
   *   alive: boolean,
   * }} PeerConn
   */
  /** @type {Set<PeerConn>} */
  const peers = new Set();
  /** @type {Map<string, { sessionId: string, harness: string, label: string, kind: string, at: number,muteId?:string }>} */
  const sessionStates = new Map();
  // Private tray discovery is separate from phone-visible state. Only the
  // bridge edits the current allow-list, even when a menu is already open.
  /** @type {Map<string,string>} */
  const candidates = new Map();
  // These identifiers stay inside private IPC. Re-enabling an old key or
  // unmuting one device must never revive a previously admitted delivery.
  /** @type {Map<string,{id:string, audio:number}>} */
  const shareIds = new Map();
  let captionRevision = 0;
  // Only the bridge interprets this private admission ID. State, voice and text
  // have progressively narrower lifetimes. A selection change never revokes state.
  /** @param {string} key */
  function admissionId(key) {
    const share = shareIds.get(key);
    return share && `${share.id}:${share.audio}:${captionRevision}`;
  }
  /** @param {PeerConn} peer @param {string} key */
  const listener = (peer, key) => peer.listenIds.get(key) ?? peer.id;
  /** @param {{sessionKey?:unknown,shareId?:string}} msg @param {'state'|'audio'|'text'} scope */
  function currentShare(msg, scope) {
    if (msg.shareId === undefined) return true;
    if (typeof msg.sessionKey !== 'string' || typeof msg.shareId !== 'string') return false;
    const share = shareIds.get(msg.sessionKey);
    if (!share) return false;
    const [id, audio, revision] = msg.shareId.split(':');
    return (
      share.id === id &&
      (scope === 'state' ||
        (audio === String(share.audio) &&
          (scope === 'audio' || revision === String(captionRevision))))
    );
  }

  /** @param {import('../../src/daemon/companion.js').ShareCandidate} entry */
  function observeSession({ key, label }) {
    candidates.delete(key);
    candidates.set(key, label);
    if (candidates.size > 64) candidates.delete(candidates.keys().next().value ?? '');
    if (
      policy.enabled &&
      policy.autoShareNew &&
      !policy.sharedSessions.includes(key) &&
      !policy.excludedSessions.includes(key)
    ) {
      updatePolicy({ sharedSessions: [...policy.sharedSessions, key] });
    }
  }

  /** @param {Record<string,unknown>} body */
  function editSharing({ key, enabled }) {
    if (typeof enabled !== 'boolean') return { ok: false, error: 'invalid sharing choice' };
    if (key === undefined) {
      // Turning this on must leave already visible, unchecked rows private.
      const excludedSessions = enabled
        ? changeShares(policy, policy.sharedSessions, candidates.keys()).excludedSessions
        : policy.excludedSessions;
      return {
        ok: true,
        policy: updatePolicy({
          autoShareNew: enabled,
          excludedSessions,
          ...(enabled && !policy.selectedSession && { selectionMode: 'all-shared' }),
        }),
      };
    }
    if (typeof key !== 'string' || (!candidates.has(key) && !policy.sharedSessions.includes(key)))
      return { ok: false, error: 'unknown session' };
    const shared = new Set(policy.sharedSessions);
    if (enabled) shared.add(key);
    else shared.delete(key);
    return {
      ok: true,
      policy: updatePolicy({
        sharedSessions: [...shared],
        ...(!enabled && { excludedSessions: [key] }),
        ...(enabled && !policy.selectedSession && { selectionMode: 'all-shared' }),
      }),
    };
  }
  /** @type {Map<string, string>} host sessionKey -> current opaque sessionId (s1, s2, ...) */
  const keyToSessionId = new Map();
  /** @type {Map<string, Set<string>>} host sessionKey -> all opaque sessionIds ever assigned */
  const keyToAllSessionIds = new Map();
  /** @type {Map<string, string>} opaque sessionId -> host sessionKey */
  const sessionIdToKey = new Map();
  // Never include the real turn ID in the public session state or inbox.
  /** @type {Map<string,{turnId:string,daemonId:string}>} */
  const codexTurns = new Map();
  /** @type {string|null} */
  let activeDaemon = null;
  const replies = createReplies({
    verifyDaemon,
    open: openCodex,
    desktop: openDesktop,
    now,
    resolve(deviceId, key) {
      if (!policy.enabled || !policy.sharedSessions.includes(key)) return null;
      // A local administrative write can race an IPC failure. Never grant
      // more than the intersection of the current and persisted policies.
      const disk = loadCompanionPolicy(policyFile);
      if (!disk.ok || !disk.policy.enabled || !disk.policy.sharedSessions.includes(key))
        return null;
      const peer = [...peers].find((p) => p.deviceId === deviceId && p.ws.readyState === 1);
      const sessionId = keyToSessionId.get(key);
      if (!peer || !sessionId || sessionIdToKey.get(sessionId) !== key) return null;
      const state = sessionStates.get(sessionId);
      const origin = codexTurns.get(sessionId);
      if (!state || state.harness !== 'codex' || state.kind === 'approval' || !origin) return null;
      return { peerId: peer.id, sessionId, label: state.label, kind: state.kind, ...origin };
    },
    notify(peerId, access) {
      const peer = [...peers].find((p) => p.id === peerId);
      if (!peer) return;
      const sent = sendControl(
        peer,
        { type: 'reply.access', access },
        access === null ? { bypassBackpressure: true } : undefined
      );
      if (!sent && access === null) peer.ws.terminate('reply revocation unavailable');
    },
  });
  let streamSeq = 0;

  /**
   * Active incoming daemon speech streams keyed by daemon generation ID.
   * @type {Map<string, { streamId: number, sessionId: string, routeGen: number, rate: number, seq: number, lines: import('./inbox.js').InboxLine[], chunks: Buffer[], totalSamples: number, dropped: boolean,inboxKey:string|null,quiet:Set<string>, idle?:NodeJS.Timeout, captions:boolean }>}
   */
  const liveStreams = new Map();
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let inboxDeadline;
  function discardOffline() {
    clearTimeout(inboxDeadline);
    for (const [id, st] of liveStreams) if (st.inboxKey) liveStreams.delete(id);
  }
  function retireSpeech() {
    discardOffline();
    for (const st of liveStreams.values()) clearTimeout(st.idle);
    liveStreams.clear();
    for (const peer of peers) stopPeerPacer(peer);
  }
  /** @param {string} key */
  function selected(key) {
    return policy.selectionMode === 'all-shared' || policy.selectedSession === key;
  }

  /** @param {{sessionKey?:unknown,routeGen?:number,inboxOnly?:boolean,shareId?:string}} msg */
  function acceptsSpeech(msg) {
    if (!currentShare(msg, 'audio')) return false;
    if (msg.inboxOnly) return msg.routeGen !== undefined && mayRetain(msg.sessionKey, msg.routeGen);
    if (
      typeof msg.sessionKey === 'string' &&
      (!policy.sharedSessions.includes(msg.sessionKey) || !selected(msg.sessionKey))
    )
      return false;
    return (
      policy.route !== 'hold' && (msg.routeGen === undefined || msg.routeGen === policy.routeGen)
    );
  }

  const staticFiles = new Map([
    ['/', path.join(WEB_ROOT, 'index.html')],
    ['/app.js', path.join(WEB_ROOT, 'app.js')],
    ['/reply.js', path.join(WEB_ROOT, 'reply.js')],
    ['/src/shared/reply-text.js', path.join(REPO_ROOT, 'src/shared/reply-text.js')],
    ['/style.css', path.join(WEB_ROOT, 'style.css')],
    ['/manifest.webmanifest', path.join(WEB_ROOT, 'manifest.webmanifest')],
    ['/motions.json', path.join(REPO_ROOT, 'motions.json')],
    ['/src/renderer/avatar.js', path.join(REPO_ROOT, 'src', 'renderer', 'avatar.js')],
    ...[
      'chunks',
      'emma-vowels',
      'lipsync',
      'mixer',
      'motions',
      'procedural',
      'protocol',
      'timeline',
    ].map(
      (n) =>
        /** @type {[string, string]} */ ([
          `/src/shared/${n}.js`,
          path.join(REPO_ROOT, 'src', 'shared', `${n}.js`),
        ])
    ),
  ]);

  /** @param {string} sessionId */
  function retireSession(sessionId) {
    sessionStates.delete(sessionId);
    codexTurns.delete(sessionId);
    // Drop stale controls before advertising a replacement. A remapped key
    // still owns its earlier inbox items until the PC withdraws the share.
    for (const peer of [...peers]) {
      if (peer.playback?.sessionId === sessionId) clearPeerStream(peer, peer.playback.streamId);
      if (
        !sendControl(peer, { type: 'session.retired', sessionId }) ||
        !sendControl(peer, { type: 'inbox.page', items: publicInbox() })
      )
        peer.ws.terminate('stale session mapping');
      else pumpPeerAudio(peer);
    }
  }

  /** @param {unknown} sessionId @param {unknown} sessionKey */
  function recordSessionMapping(sessionId, sessionKey) {
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      typeof sessionKey !== 'string' ||
      !sessionKey
    )
      return;
    const previousSelection = publicSelectedSession();
    const prevKey = sessionIdToKey.get(sessionId);
    if (prevKey && prevKey !== sessionKey) {
      if (keyToSessionId.get(prevKey) === sessionId) keyToSessionId.delete(prevKey);
      keyToAllSessionIds.get(prevKey)?.delete(sessionId);
      purgeAudio(sessionId);
      retireSession(sessionId);
    }
    const priorId = keyToSessionId.get(sessionKey);
    keyToSessionId.set(sessionKey, sessionId);
    if (priorId && priorId !== sessionId) {
      inbox.remapSession(priorId, sessionId);
      retireSession(priorId);
    }
    let all = keyToAllSessionIds.get(sessionKey);
    if (!all) {
      all = new Set();
      keyToAllSessionIds.set(sessionKey, all);
    }
    all.add(sessionId);
    sessionIdToKey.set(sessionId, sessionKey);
    replies.refresh();
    // A saved selection may acquire its public ID after the phone's initial hello.
    if (publicSelectedSession() !== previousSelection) {
      for (const peer of peers) sendSnapshot(peer);
    }
  }

  /** @returns {string[] | null} */
  function allowedSessionIds() {
    if (policy.sharedSessions.length === 0) {
      return sessionIdToKey.size > 0 ? [] : null;
    }
    /** @type {string[]} */
    const out = [];
    for (const key of policy.sharedSessions) {
      const opaque = keyToSessionId.get(key);
      if (opaque) out.push(opaque);
      else out.push(key);
    }
    return out;
  }

  /** @returns {string | null} */
  function publicSelectedSession() {
    if (!policy.selectedSession) return null;
    return keyToSessionId.get(policy.selectedSession) ?? null;
  }

  function publicSessions() {
    return [...sessionStates.values()].filter((s) => {
      const hostKey = sessionIdToKey.get(s.sessionId);
      return !hostKey || policy.sharedSessions.includes(hostKey);
    });
  }

  /** @param {string | null} [sessionId] */
  function publicInbox(sessionId = null) {
    return inbox.list({
      sessionId,
      allowedSessions: allowedSessionIds(),
      includeText: policy.captions,
    });
  }

  /** @param {PeerConn} peer @param {Record<string, unknown>} msg @param {{ bypassBackpressure?: boolean }} [opts] */
  function sendControl(peer, msg, opts) {
    if (peer.ws.readyState !== 1) return false;
    return peer.ws.sendJson({ v: PROTOCOL_VERSION, epoch, seq: ++peer.seq, ...msg }, opts);
  }

  /** @param {Record<string, unknown>} msg @param {{ bypassBackpressure?: boolean }} [opts] */
  function broadcastControl(msg, opts) {
    for (const peer of peers) {
      if (msg.type === 'route') {
        if (!sendControl(peer, msg, { bypassBackpressure: true }))
          peer.ws.terminate('route unavailable');
      } else sendControl(peer, msg, opts);
    }
  }

  /** @param {PeerConn} peer @param {number} streamId */
  function clearPeerStream(peer, streamId) {
    const playing = peer.playback?.streamId === streamId;
    if (playing) peer.playback = null;
    peer.burstRemaining.delete(streamId);
    for (let i = peer.audioQueue.length - 1; i >= 0; i--) {
      if (peer.audioQueue[i].streamId === streamId) peer.audioQueue.splice(i, 1);
    }
    if ((playing || !peer.audioQueue.length) && peer.paceTimer) {
      clearTimeout(peer.paceTimer);
      peer.paceTimer = null;
    }
  }

  /** @param {PeerConn} peer @param {{streamId:number, generation:string, routeGen:number, sessionId:string}} stream */
  function cancelOnPeer(peer, { streamId, generation, routeGen, sessionId }) {
    clearPeerStream(peer, streamId);
    if (
      !sendControl(
        peer,
        { type: 'speech.cancel', streamId, generation, routeGen, sessionId },
        { bypassBackpressure: true }
      )
    )
      peer.ws.terminate('cancel unavailable');
  }

  /** @param {string} generation */
  function cancelStream(generation) {
    const st = liveStreams.get(generation);
    if (!st) return;
    liveStreams.delete(generation);
    clearTimeout(st.idle);
    if (st.inboxKey) {
      clearTimeout(inboxDeadline);
      return;
    }
    for (const peer of peers) {
      peer.slowDropped.delete(generation);
      if (!st.quiet.has(peer.id)) cancelOnPeer(peer, { ...st, generation });
      pumpPeerAudio(peer);
    }
  }

  // speech.end can already be on a paused phone when the user withdraws a share.
  /** @param {string} sessionId */
  function purgeAudio(sessionId) {
    inbox.purgeSession(sessionId);
    for (const [gen, st] of liveStreams) {
      if (st.sessionId === sessionId) cancelStream(gen);
    }
    for (const peer of peers) {
      if (peer.playback?.sessionId === sessionId) cancelOnPeer(peer, peer.playback);
      for (const end of [...peer.audioQueue]) {
        if (end.kind === 'end' && end.sessionId === sessionId) cancelOnPeer(peer, end);
      }
      pumpPeerAudio(peer);
    }
  }

  /** @param {PeerConn} peer @param {QueuedAudioItem} item */
  function enqueueAudio(peer, item) {
    // The largest replay fills every PCM slot before the first pump.
    const limit = MAX_PACER_ITEMS + (item.kind === 'end' ? 1 : 0);
    if (peer.audioQueue.length >= limit) {
      peer.ws.terminate('audio queue full');
      return;
    }
    peer.audioQueue.push(item);
  }

  /** @param {PeerConn} peer */
  function stopPeerPacer(peer) {
    if (peer.paceTimer) {
      clearTimeout(peer.paceTimer);
      peer.paceTimer = null;
    }
    peer.playback = null;
    peer.audioQueue.length = 0;
    peer.burstRemaining.clear();
  }

  /**
   * Paces binary PCM chunks to a peer: flushes an initial 3-chunk pre-buffer immediately, then
   * paces subsequent chunks at ~50% of audio duration so long replies never burst past the
   * socket write buffer. Slow consumers get an un-dropped `speech.cancel` (bypassBackpressure).
   * @param {PeerConn} peer
   */
  function pumpPeerAudio(peer) {
    if (peer.paceTimer || peer.ws.readyState !== 1) return;
    while (peer.ws.readyState === 1 && peer.audioQueue.length > 0) {
      const item = peer.audioQueue[0];
      if (item.kind === 'begin') {
        if (peer.playback) return;
        peer.audioQueue.shift();
        const key = sessionIdToKey.get(item.sessionId);
        if (
          !key ||
          keyToSessionId.get(key) !== item.sessionId ||
          !policy.sharedSessions.includes(key) ||
          (policy.selectionMode !== 'all-shared' && policy.selectedSession !== key) ||
          peer.muted.has(key) ||
          item.info.routeGen !== policy.routeGen
        ) {
          clearPeerStream(peer, item.streamId);
          continue;
        }
        if (!beginPlayback(peer, item.info)) return;
        continue;
      }
      if (item.kind === 'line') {
        peer.audioQueue.shift();
        sendControl(peer, policy.captions ? item.message : { ...item.message, text: null });
        continue;
      }
      if (item.kind === 'end') {
        peer.audioQueue.shift();
        peer.burstRemaining.delete(item.streamId);
        if (!peer.slowDropped.delete(item.generation)) {
          const sent = sendControl(peer, {
            type: 'speech.end',
            streamId: item.streamId,
            generation: item.generation,
            routeGen: item.routeGen,
            sessionId: item.sessionId,
            totalSamples: item.totalSamples,
            ...(item.itemId ? { itemId: item.itemId } : {}),
          });
          if (!sent && peer.playback?.streamId === item.streamId)
            peer.ws.terminate('playback end unavailable');
        }
        continue;
      }
      // Credit follows the handset's audio head. A stalled or paused player
      // cannot overrun its PCM queue, including during long live utterances.
      const playback = peer.playback;
      if (playback && playback.sent - playback.heard + item.payloadBytes / 2 > item.rate * 5)
        return;
      const ok = peer.ws.sendBinary(item.frame);
      if (!ok) {
        clearPeerStream(peer, item.streamId);
        peer.slowDropped.add(item.generation);
        const live = liveStreams.get(item.generation);
        if (live) live.dropped = true;
        sendControl(
          peer,
          {
            type: 'speech.cancel',
            streamId: item.streamId,
            generation: item.generation,
            routeGen: item.routeGen,
            reason: 'slow-consumer',
          },
          { bypassBackpressure: true }
        );
        continue;
      }
      peer.audioQueue.shift();
      if (playback) playback.sent += item.payloadBytes / 2;
      const burst = peer.burstRemaining.get(item.streamId) ?? 3;
      if (burst > 1) {
        peer.burstRemaining.set(item.streamId, burst - 1);
        continue;
      }
      peer.burstRemaining.set(item.streamId, 0);
      if (peer.audioQueue.length > 0 && peer.audioQueue[0].kind === 'audio') {
        const delayMs =
          paceMs !== null
            ? paceMs
            : Math.max(10, Math.floor((item.payloadBytes / ((item.rate || 24000) * 2)) * 500));
        peer.paceTimer = setTimeout(() => {
          peer.paceTimer = null;
          pumpPeerAudio(peer);
        }, delayMs);
        peer.paceTimer.unref?.();
        return;
      }
    }
  }

  /** @param {PeerConn} peer @param {string} sessionId */
  function muteState(peer, sessionId) {
    const key = sessionIdToKey.get(sessionId);
    const muteId = sessionStates.get(sessionId)?.muteId;
    return key && muteId && keyToSessionId.get(key) === sessionId
      ? { muteId, muted: peer.muted.has(key), nickname: peer.names.get(key) ?? '' }
      : {};
  }

  /** @param {PeerConn} peer @param {import('./protocol.js').MuteMsg|import('./protocol.js').NameMsg} msg */
  function setSessionPreference(peer, msg) {
    const { sessionId, muteId } = msg;
    const key = sessionIdToKey.get(sessionId);
    // s1 can be recycled after a daemon restart. A tap on an old row
    // must never affect the session that inherited the same opaque ID.
    if (
      !peers.has(peer) ||
      !key ||
      !policy.sharedSessions.includes(key) ||
      muteState(peer, sessionId).muteId !== muteId
    ) {
      sendControl(peer, { type: 'error', error: 'unknown or unshared session' });
      return;
    }
    if (msg.type === 'session.name') {
      const names = new Map(peer.names);
      if (msg.name) names.set(key, msg.name);
      else names.delete(key);
      try {
        if (!auth.saveNames(peer.deviceId, names)) throw Error('device revoked');
      } catch {
        sendControl(peer, { type: 'error', error: 'cannot save name' });
        return;
      }
      peer.names = names;
      if (
        !sendControl(
          peer,
          { type: 'session.named', sessionId, muteId, name: msg.name },
          { bypassBackpressure: true }
        )
      )
        peer.ws.terminate('session name unavailable');
      return;
    }
    const { muted } = msg;
    const next = new Set(peer.muted);
    if (muted) next.add(key);
    else next.delete(key);
    try {
      if (!auth.saveMuted(peer.deviceId, next)) throw Error('device revoked');
    } catch {
      sendControl(peer, { type: 'error', error: 'cannot save mute' });
      return;
    }
    peer.muted = next;
    if (muted) {
      peer.listenIds.set(key, randomBytes(12).toString('hex'));
      // Do not stop another session's pacer or a user-requested replay.
      // Once silenced a stream stays silent, even if unmuted mid-sentence.
      for (const st of liveStreams.values()) {
        if (st.inboxKey || sessionIdToKey.get(st.sessionId) !== key) continue;
        st.quiet.add(peer.id);
        clearPeerStream(peer, st.streamId);
      }
      for (const item of [...peer.audioQueue]) {
        if (item.kind === 'end' && sessionIdToKey.get(item.sessionId) === key && !item.replay)
          clearPeerStream(peer, item.streamId);
      }
      if (peer.playback?.sessionId === sessionId && !peer.playback.replay) peer.playback = null;
      if (!peer.playback && !peer.audioQueue.length && !peer.burstRemaining.size)
        stopPeerPacer(peer);
    }
    // A tiny, reliable acknowledgement changes only the requested row. A
    // lost update could leave already buffered automatic audio playing.
    if (
      !sendControl(
        peer,
        { type: 'session.muted', sessionId, muteId, muted },
        { bypassBackpressure: true }
      )
    )
      peer.ws.terminate('mute state unavailable');
    pumpPeerAudio(peer);
  }

  /** @param {PeerConn} peer */
  function sendSnapshot(peer) {
    const sent = sendControl(peer, {
      type: 'snapshot',
      route: policy.route,
      desiredRoute: policy.desiredRoute,
      routeGen: policy.routeGen,
      selectionMode: policy.selectionMode,
      selectedSession: publicSelectedSession(),
      captions: policy.captions,
      sessions: publicSessions().map(({ muteId: _, ...session }) => ({
        ...session,
        ...muteState(peer, session.sessionId),
      })),
      reply: replies.access(peer),
      inbox: publicInbox(),
    });
    if (!sent) peer.ws.terminate('policy update unavailable');
  }

  /** @param {import('../../src/daemon/companion.js').CompanionRoute} nextRoute @param {{ force?: boolean }} [opts] */
  function setRoute(nextRoute, { force = false } = {}) {
    const res = transitionCompanionRoute(policyFile, nextRoute, {
      phoneConnected: peers.size > 0,
      force,
    });
    policy = res.policy;
    if (res.ok) {
      interrupted = null;
      retireSpeech();
      broadcastControl({
        type: 'route',
        route: policy.route,
        desiredRoute: policy.desiredRoute,
        routeGen: policy.routeGen,
      });
    }
    return res;
  }

  /** @param {Partial<import('../../src/daemon/companion.js').CompanionPolicy>} patch */
  function updatePolicy(patch) {
    const prevShared = new Set(policy.sharedSessions);
    const previousSelection = policy.selectedSession;
    const previousMode = policy.selectionMode;
    const previousCaptions = policy.captions;
    const nextMerged = normalizeCompanionPolicy({ ...policy, ...patch, enabled: true });
    if (patch.sharedSessions) {
      nextMerged.excludedSessions = changeShares(
        policy,
        nextMerged.sharedSessions,
        patch.excludedSessions
      ).excludedSessions;
    }
    if (
      nextMerged.selectedSession &&
      (nextMerged.sharedSessions.length > 0 || patch.sharedSessions) &&
      !nextMerged.sharedSessions.includes(nextMerged.selectedSession)
    ) {
      nextMerged.selectedSession = null;
    }
    // Adding a session cannot invalidate another session's in-flight inbox
    // entry. Fence withdrawals even before their first frame has arrived.
    const nextShared = new Set(nextMerged.sharedSessions);
    const scopeChanged =
      interrupted &&
      (policy.selectedSession !== nextMerged.selectedSession ||
        policy.selectionMode !== nextMerged.selectionMode ||
        policy.captions !== nextMerged.captions ||
        policy.sharedSessions.some((key) => !nextShared.has(key)));
    if (scopeChanged) nextMerged.routeGen = policy.routeGen + 1;
    policy = saveCompanionPolicy(policyFile, nextMerged);
    if (policy.captions !== previousCaptions) captionRevision++;
    if (scopeChanged && interrupted) {
      interrupted.routeGen = policy.routeGen;
      discardOffline();
    }
    // Invalidate in-flight admissions even if the same session is selected again before dispatch.
    if (previousMode !== policy.selectionMode || previousSelection !== policy.selectedSession) {
      for (const [key, share] of shareIds) if (!selected(key)) share.audio++;
    }
    for (const [gen, stream] of liveStreams) {
      const key = sessionIdToKey.get(stream.sessionId);
      if (key && !selected(key)) cancelStream(gen);
      else if (!policy.captions) {
        stream.captions = false;
        for (const line of stream.lines) line.text = null;
      }
    }
    // Purge history for any session removed from shared scope (Design §3.4), matching both
    // raw keys and mapped opaque session IDs (s1, s2, ...).
    for (const removed of prevShared) {
      if (!nextShared.has(removed)) {
        shareIds.delete(removed);
        for (const peer of peers) peer.listenIds.delete(removed);
        inbox.purgeSession(removed);
        sessionStates.delete(removed);
        const allIds = keyToAllSessionIds.get(removed);
        if (allIds) {
          for (const opaque of allIds) {
            purgeAudio(opaque);
            sessionStates.delete(opaque);
            codexTurns.delete(opaque);
          }
        }
      }
    }
    replies.refresh();
    for (const peer of peers) {
      const playing = peer.playback;
      if (playing && !playing.replay) {
        const key = sessionIdToKey.get(playing.sessionId);
        if (key && !selected(key)) cancelOnPeer(peer, playing);
      }
      for (const item of [...peer.audioQueue]) {
        if (
          item.kind === 'begin' &&
          policy.selectionMode !== 'all-shared' &&
          policy.selectedSession !== sessionIdToKey.get(item.sessionId)
        )
          clearPeerStream(peer, item.streamId);
        // A Web peer has no playback slot. Its queued end outlives the producer.
        if (item.kind === 'end' && !item.replay && peer.burstRemaining.has(item.streamId)) {
          const key = sessionIdToKey.get(item.sessionId);
          if (key && !selected(key)) cancelOnPeer(peer, item);
        }
        if (item.kind === 'line' && !policy.captions) item.message.text = null;
      }
      sendSnapshot(peer);
      pumpPeerAudio(peer);
    }
    return policy;
  }

  /** @param {string} deviceId */
  function revokeDevice(deviceId) {
    const ok = auth.revokeDevice(deviceId);
    if (interrupted?.device === deviceId) {
      interrupted = null;
      discardOffline();
    }
    if (!ok) return false;
    for (const peer of [...peers]) {
      if (peer.deviceId === deviceId) {
        stopPeerPacer(peer);
        sendControl(
          peer,
          { type: 'revoked', reason: 'device revoked' },
          { bypassBackpressure: true }
        );
        // close() can run the disconnect handler synchronously.
        peers.delete(peer);
        peer.ws.close(4001, 'revoked');
      }
    }
    if (peers.size === 0 && policy.route === 'phone') {
      const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
      policy = held.policy;
      retireSpeech();
    }
    if (!auth.listDevices().some((d) => d.revokedAt === null)) {
      inbox.clear();
    }
    replies.refresh();
    return true;
  }

  /** @param {PeerConn} peer
   * @param {StreamInfo} info */
  function beginPlayback(peer, info) {
    const { streamId, routeGen, sessionId, itemId } = info;
    const ordered = peer.orderedPlayback;
    if (ordered)
      peer.playback = {
        streamId,
        sessionId,
        routeGen,
        generation: info.generation,
        replay: Boolean(itemId),
        sent: 0,
        heard: 0,
      };
    const sent = sendControl(peer, {
      type: 'speech.begin',
      ...info,
      codec: 'pcm_s16le',
      ...(ordered && { orderedPlayback: true }),
      ...(itemId && { replay: true }),
    });
    if (ordered && !sent) peer.ws.terminate('playback start unavailable');
    return sent;
  }

  /**
   * Streams one stored inbox item to a single requesting peer with a fresh streamId/generation.
   * Uses the per-peer pacer so long replays do not overflow the socket write buffer.
   * @param {PeerConn} peer @param {import('./inbox.js').InboxEntry} entry
   */
  function streamReplayToPeer(peer, entry) {
    stopPeerPacer(peer);
    for (const [gen, stream] of liveStreams) if (!stream.inboxKey) peer.slowDropped.add(gen);
    const streamId = ++streamSeq;
    const generation = `replay-${streamId}`;
    const routeGen = policy.routeGen;
    if (
      !beginPlayback(peer, {
        streamId,
        generation,
        routeGen,
        sessionId: entry.sessionId,
        rate: entry.rate,
        itemId: entry.id,
      })
    )
      return;
    for (const line of entry.lines) {
      sendControl(peer, {
        type: 'speech.line',
        streamId,
        generation,
        routeGen,
        sessionId: entry.sessionId,
        offset: line.offset,
        text: policy.captions ? line.text : null,
        ...(line.tag ? { tag: line.tag } : {}),
        ...(line.cue !== undefined ? { cue: line.cue } : {}),
      });
    }
    peer.burstRemaining.set(streamId, 3);
    let seq = 0;
    const chunks = chunkPcm(/** @type {Buffer} */ (entry.pcm), PCM_CHUNK_BYTES);
    for (const chunk of chunks) {
      enqueueAudio(peer, {
        kind: 'audio',
        streamId,
        generation,
        routeGen,
        rate: entry.rate,
        payloadBytes: chunk.length,
        frame: encodeAudioFrame({ routeGen, streamId, seq: seq++, payload: chunk }),
      });
    }
    enqueueAudio(peer, {
      kind: 'end',
      streamId,
      generation,
      routeGen,
      sessionId: entry.sessionId,
      totalSamples: entry.totalSamples,
      itemId: entry.id,
      replay: true,
    });
    pumpPeerAudio(peer);
  }

  /** @param {PeerConn} peer @param {string} rawText */
  function handleClientMessage(peer, rawText) {
    if (!peers.has(peer) || peer.ws.readyState !== 1) return;
    const parsed = parseClientMessage(rawText);
    if (!parsed.ok) {
      sendControl(peer, { type: 'error', error: parsed.error });
      return;
    }
    const msg = parsed.message;
    // Reply submissions use the server's single-use request ID, not seenReq.
    if (msg.type === 'reply.prepare') {
      void replies
        .prepare(peer, msg)
        .then((ticket) =>
          sendControl(
            peer,
            ticket
              ? { type: 'reply.ready', ...ticket, prepareId: msg.prepareId }
              : { type: 'reply.unavailable', grantId: msg.grantId, prepareId: msg.prepareId }
          )
        );
      return;
    }
    if (msg.type === 'reply.send') {
      void replies
        .submit(peer, msg)
        .then((outcome) =>
          sendControl(peer, { type: 'reply.result', requestId: msg.requestId, outcome })
        );
      return;
    }
    if (msg.type === 'reply.status') {
      sendControl(peer, {
        type: 'reply.result',
        requestId: msg.requestId,
        outcome: replies.status(peer.deviceId, msg.requestId),
      });
      return;
    }
    if ('requestId' in msg && msg.requestId) {
      if (peer.seenReq.has(msg.requestId)) return;
      peer.seenReq.add(msg.requestId);
      if (peer.seenReq.size > 128) {
        const first = peer.seenReq.values().next().value;
        if (first) peer.seenReq.delete(first);
      }
    }
    switch (msg.type) {
      case 'speech.progress':
      case 'speech.release': {
        const current = peer.playback;
        if (!current || current.streamId !== msg.streamId || current.routeGen !== msg.routeGen)
          break;
        if (msg.type === 'speech.release') clearPeerStream(peer, msg.streamId);
        else if (msg.samples > current.heard && msg.samples <= current.sent)
          current.heard = msg.samples;
        else break;
        pumpPeerAudio(peer);
        break;
      }
      case 'hello':
        peer.orderedPlayback = msg.orderedPlayback === true;
        sendControl(peer, {
          type: 'welcome',
          codec: 'pcm_s16le',
          device: { id: peer.deviceId, name: peer.deviceName },
          modelAvailable: Boolean(modelDir),
        });
        sendSnapshot(peer);
        break;
      case 'session.name':
      case 'session.mute':
        setSessionPreference(peer, msg);
        break;
      case 'subscribe': {
        /** @type {Partial<import('../../src/daemon/companion.js').CompanionPolicy>} */
        const patch = {};
        if (msg.selectionMode !== undefined) patch.selectionMode = msg.selectionMode;
        if (msg.captions !== undefined) patch.captions = msg.captions;
        if (msg.sessionId !== undefined) {
          if (msg.sessionId === null) {
            patch.selectedSession = null;
          } else {
            const hostKey = sessionIdToKey.get(msg.sessionId);
            if (
              !hostKey ||
              keyToSessionId.get(hostKey) !== msg.sessionId ||
              !policy.sharedSessions.includes(hostKey)
            ) {
              sendControl(peer, { type: 'error', error: 'unknown or unshared session' });
              return;
            }
            patch.selectedSession = hostKey;
          }
        }
        try {
          updatePolicy(patch);
        } catch {
          sendControl(peer, { type: 'error', error: 'cannot save subscription' });
          sendSnapshot(peer);
        }
        break;
      }
      case 'route.request': {
        const res = setRoute(msg.route);
        if (!res.ok) sendControl(peer, { type: 'error', error: res.error });
        break;
      }
      case 'inbox.list':
        sendControl(peer, {
          type: 'inbox.page',
          items: publicInbox(msg.sessionId ?? null),
        });
        break;
      case 'played':
        inbox.markPlayed(msg.itemId);
        sendControl(peer, { type: 'inbox.page', items: publicInbox() });
        break;
      case 'replay': {
        const res = inbox.getForReplay(msg.itemId, { allowedSessions: allowedSessionIds() });
        if (!res.ok) {
          sendControl(peer, { type: 'unavailable', itemId: msg.itemId, reason: res.reason });
          return;
        }
        streamReplayToPeer(peer, res.entry);
        break;
      }
      case 'stop':
        // Stops playback on the requesting device only (Design §2.2).
        stopPeerPacer(peer);
        for (const [gen, st] of liveStreams) {
          if (st.inboxKey) continue;
          peer.slowDropped.add(gen);
          sendControl(
            peer,
            {
              type: 'speech.cancel',
              streamId: st.streamId,
              generation: gen,
              routeGen: st.routeGen,
            },
            { bypassBackpressure: true }
          );
        }
        break;
    }
  }

  let actualPort = port;
  let configuredOrigin = publicOrigin;
  const expectedOrigin = () => configuredOrigin ?? `http://${host}:${actualPort}`;

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function handleHttp(req, res) {
    const origin = expectedOrigin();
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'"
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'POST' && urlPath === '/api/pair/claim') {
      if (!isAllowedOrigin(req, origin, { requireOrigin: true })) {
        return sendJson(res, 403, { ok: false, error: 'forbidden origin' });
      }
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: 'invalid body' });
      const resClaim = auth.claimPairing({ code: body.code, deviceName: body.deviceName });
      return sendJson(res, resClaim.ok ? 200 : 400, resClaim);
    }

    if (req.method === 'POST' && urlPath === '/api/pair/exchange') {
      if (!isAllowedOrigin(req, origin, { requireOrigin: true })) {
        return sendJson(res, 403, { ok: false, error: 'forbidden origin' });
      }
      const body = await readJsonBody(req);
      if (!body || typeof body.claimId !== 'string') {
        return sendJson(res, 400, { ok: false, error: 'invalid claimId' });
      }
      const tok = auth.takeApprovedToken(body.claimId);
      if (!tok) {
        if (auth.hasPendingClaim(body.claimId)) {
          return sendJson(res, 202, { ok: false, pending: true });
        }
        return sendJson(res, 410, { ok: false, expired: true, error: 'pairing expired' });
      }
      return sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': sessionCookieHeader(tok, { secure: secureCookie }) }
      );
    }

    if (req.method === 'GET' && urlPath === '/api/me') {
      const dev = auth.verifyToken(extractTokenFromRequest(req));
      if (!dev) {
        return sendJson(
          res,
          401,
          { ok: false, error: 'unauthorized' },
          { 'Set-Cookie': clearCookieHeader({ secure: secureCookie }) }
        );
      }
      return sendJson(res, 200, { ok: true, device: dev });
    }

    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });

    if (urlPath.startsWith('/model/')) {
      const dev = auth.verifyToken(extractTokenFromRequest(req));
      if (!dev) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      const name = urlPath.slice('/model/'.length);
      if (!modelDir || !MODEL_FILES.has(name)) {
        res.writeHead(404).end();
        return;
      }
      try {
        const data = await readFile(path.join(modelDir, name));
        res.writeHead(200, {
          'Content-Type': MIME.get(path.extname(name)),
          'Cache-Control': 'private, max-age=600',
        });
        res.end(data);
      } catch {
        res.writeHead(404).end();
      }
      return;
    }

    const filePath = staticFiles.get(urlPath);
    if (!filePath) {
      res.writeHead(404).end();
      return;
    }
    try {
      const data = await readFile(filePath);
      res.writeHead(200, {
        'Content-Type': MIME.get(path.extname(filePath)),
        'Cache-Control': 'no-store',
      });
      res.end(data);
    } catch {
      res.writeHead(404).end();
    }
  }

  const httpServer = http.createServer((req, res) => {
    void handleHttp(req, res).catch((err) => {
      log(`companion http error: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
      else res.destroy();
    });
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath !== '/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!isAllowedOrigin(req, expectedOrigin(), { requireOrigin: true })) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const dev = auth.verifyToken(extractTokenFromRequest(req));
    if (!dev) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    const ws = acceptWebSocket(req, socket, head, wsOptions);
    if (!ws) return;
    /** @type {PeerConn} */
    const peer = {
      id: randomBytes(6).toString('hex'),
      deviceId: dev.id,
      deviceName: dev.name,
      muted: auth.muted(dev.id),
      names: auth.names(dev.id),
      orderedPlayback: false,
      listenIds: new Map(),
      playback: null,
      ws,
      seq: 0,
      seenReq: new Set(),
      slowDropped: new Set(),
      audioQueue: [],
      burstRemaining: new Map(),
      paceTimer: null,
      alive: true,
    };
    // Add the new connection before replacing any older socket from the same device so a clean
    // reload/reconnect does not falsely drop peers.size to 0 and trigger Hold.
    peers.add(peer);
    if (interrupted) interrupted.collecting = false;
    for (const prev of [...peers]) {
      if (prev !== peer && prev.deviceId === dev.id) {
        stopPeerPacer(prev);
        peers.delete(prev);
        prev.ws.close(4000, 'replaced');
      }
    }
    replies.refresh();
    log(`companion ws connected: ${dev.name} (${dev.id})`);

    ws.onPong(() => {
      peer.alive = true;
    });
    ws.onMessage((data, isBinary) => {
      peer.alive = true;
      if (isBinary) {
        ws.close(1008, 'unexpected client binary frame');
        return;
      }
      handleClientMessage(peer, /** @type {string} */ (data));
    });
    ws.onClose(() => {
      stopPeerPacer(peer);
      if (!peers.delete(peer)) return;
      replies.refresh();
      log(`companion ws closed: ${dev.name} (${dev.id})`);
      if (peers.size === 0 && policy.route === 'phone') {
        const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
        policy = held.policy;
        retireSpeech();
        interrupted =
          held.ok && inbox.enabled
            ? { routeGen: policy.routeGen, device: peer.deviceId, collecting: true }
            : null;
        log(`companion: phone disconnected -> hold (routeGen ${policy.routeGen})`);
      }
    });
  });

  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      for (const peer of [...peers]) {
        if (!peer.alive) {
          log(`companion ws heartbeat timeout: ${peer.deviceName} (${peer.deviceId})`);
          peer.ws.terminate('heartbeat timeout');
          continue;
        }
        if (peer.ws.ping()) peer.alive = false;
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => resolve(undefined));
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (httpServer.address());
  actualPort = addr.port;

  // Start user-only IPC server for daemon + local PC CLI.
  const ipc = await startCompanionIpcServer({
    socketPath: ipcSocketPath,
    token: ipcToken,
    handlers: {
      getPolicy: (candidate) => {
        if (candidate) {
          observeSession(candidate);
          if (policy.sharedSessions.includes(candidate.key) && !shareIds.has(candidate.key))
            shareIds.set(candidate.key, { id: randomBytes(12).toString('hex'), audio: 0 });
        }
        // Only the private producer sees session keys. A quiet delivery to
        // a busy phone needs no playback slot on that phone.
        const listeners = [...peers].filter((p) => p.orderedPlayback);
        const playing = listeners.filter((p) => p.playback);
        return {
          orderedPlayback: listeners.length > 0,
          queueAvailable: listeners.every(
            (p) => p.audioQueue.length < MAX_PACER_ITEMS / 2 && p.burstRemaining.size < 64
          ),
          ...(candidate && {
            shareId: admissionId(candidate.key),
            audience: [...peers]
              .filter((p) => !p.muted.has(candidate.key))
              .map((p) => listener(p, candidate.key)),
          }),
          busyKeys: playing.length
            ? policy.sharedSessions.filter((key) => playing.some((p) => !p.muted.has(key)))
            : [],
          policy,
          connected: peers.size > 0,
          mutedKeys: [...new Set([...peers].flatMap((p) => [...p.muted]))].filter((key) =>
            policy.sharedSessions.includes(key)
          ),
          bufferOffline:
            interrupted?.collecting === true &&
            interrupted.routeGen === policy.routeGen &&
            policy.route === 'hold' &&
            peers.size === 0,
        };
      },
      onState: (ev) => {
        if (!currentShare(ev, 'state')) return;
        // The daemon owns the entire session registry, not just this event's ID.
        if (typeof ev.daemonId === 'string' && ev.daemonId && ev.daemonId !== activeDaemon) {
          activeDaemon = ev.daemonId;
          discardOffline();
          codexTurns.clear();
          replies.clear();
        }
        if (typeof ev.sessionKey === 'string' && !policy.sharedSessions.includes(ev.sessionKey))
          return;
        recordSessionMapping(ev.sessionId, ev.sessionKey);
        if (ev.sessionId) {
          if (
            ev.harness === 'codex' &&
            typeof ev.codexTurn === 'string' &&
            ev.codexTurn &&
            typeof ev.daemonId === 'string' &&
            ev.daemonId &&
            ev.sessionKey === sessionIdToKey.get(ev.sessionId)
          ) {
            codexTurns.set(ev.sessionId, { turnId: ev.codexTurn, daemonId: ev.daemonId });
          } else codexTurns.delete(ev.sessionId);
          // Snapshots follow event order, including repeat visits to a session.
          const prior = sessionStates.get(ev.sessionId);
          sessionStates.delete(ev.sessionId);
          sessionStates.set(ev.sessionId, {
            sessionId: ev.sessionId,
            muteId: ev.sessionKey ? (prior?.muteId ?? randomBytes(16).toString('hex')) : undefined,
            harness: String(ev.harness),
            label: String(ev.label),
            kind: String(ev.kind),
            at: Number(ev.at),
          });
        }
        replies.refresh();
        const { sessionId, harness, label, kind, routeGen, at } = ev;
        for (const peer of peers)
          sendControl(peer, {
            type: 'state',
            sessionId,
            harness,
            label,
            kind,
            routeGen,
            at,
            ...muteState(peer, sessionId),
          });
      },
      onCaption: (ev) => {
        if (!acceptsSpeech(ev)) return;
        recordSessionMapping(ev.sessionId, ev.sessionKey);
        const lines = Array.isArray(ev.lines) ? ev.lines : [];
        const captions = policy.captions && currentShare(ev, 'text');
        /** @type {Array<{ offset: number, text: string | null, tag: string | null }>} */
        const safeLines = lines.map((/** @type {any} */ l) => ({
          offset: 0,
          text: captions && typeof l.text === 'string' ? l.text : null,
          tag: typeof l.tag === 'string' ? l.tag : null,
        }));
        inbox.add({
          sessionId: String(ev.sessionId),
          status: 'caption-only',
          rate: 0,
          lines: safeLines,
          pcm: null,
          totalSamples: 0,
        });
        if (ev.inboxOnly) {
          broadcastControl({ type: 'inbox.page', items: publicInbox() });
          return;
        }
        const safeEv = { ...ev };
        delete safeEv.sessionKey;
        delete safeEv.shareId;
        broadcastControl({
          type: 'speech.caption',
          ...safeEv,
          lines: safeLines.map(({ text, tag }) => ({ text, tag })),
        });
        broadcastControl({ type: 'inbox.page', items: publicInbox() });
      },
      onSpeechBegin: (meta) => {
        if (!acceptsSpeech(meta)) return;
        if (meta.inboxOnly) {
          // The daemon serializes inbox jobs. A second start retires an
          // abandoned stream rather than keeping another allocation alive.
          discardOffline();
          inboxDeadline = setTimeout(
            discardOffline,
            inboxOptions.maxAgeMs ?? DEFAULT_INBOX_LIMITS.maxAgeMs
          );
          inboxDeadline.unref?.();
        }
        recordSessionMapping(meta.sessionId, meta.sessionKey);
        const streamId = ++streamSeq;
        const quiet = new Set();
        // A producer can disappear after begin, even when its best-effort cancel fails.
        const idle = meta.inboxOnly
          ? undefined
          : setTimeout(() => cancelStream(meta.generation), streamIdleMs).unref();
        liveStreams.set(meta.generation, {
          idle,
          captions: policy.captions && currentShare(meta, 'text'),
          quiet,
          streamId,
          sessionId: meta.sessionId,
          routeGen: meta.routeGen,
          rate: meta.rate,
          seq: 0,
          lines: [],
          chunks: [],
          totalSamples: 0,
          dropped: false,
          inboxKey: meta.inboxOnly ? meta.sessionKey : null,
        });
        if (meta.inboxOnly) return;
        for (const peer of peers) {
          // A late unmute or a replacement socket cannot widen the audience.
          if (
            peer.muted.has(meta.sessionKey) ||
            (meta.audience && !meta.audience.includes(listener(peer, meta.sessionKey)))
          ) {
            quiet.add(peer.id);
            continue;
          }
          const info = {
            streamId,
            generation: meta.generation,
            routeGen: meta.routeGen,
            sessionId: meta.sessionId,
            rate: meta.rate,
          };
          if (
            (peer.playback && (policy.selectionMode === 'all-shared' || peer.playback.replay)) ||
            peer.audioQueue.some((item) => item.kind === 'begin')
          ) {
            enqueueAudio(peer, { kind: 'begin', streamId, sessionId: meta.sessionId, info });
          } else {
            stopPeerPacer(peer);
            if (!beginPlayback(peer, info)) continue;
          }
          peer.burstRemaining.set(streamId, 3);
        }
      },
      onSpeechLine: (ev) => {
        const st = liveStreams.get(ev.generation);
        if (!st) return;
        st.idle?.refresh();
        const safeText =
          st.captions && policy.captions && typeof ev.text === 'string' ? ev.text : null;
        st.lines.push({
          offset: ev.offset,
          text: safeText,
          ...(ev.tag ? { tag: ev.tag } : {}),
          ...(ev.cue !== undefined ? { cue: ev.cue } : {}),
        });
        if (st.inboxKey) return;
        for (const peer of peers) {
          if (!peer.burstRemaining.has(st.streamId)) continue;
          const message = {
            type: 'speech.line',
            streamId: st.streamId,
            generation: ev.generation,
            routeGen: st.routeGen,
            sessionId: st.sessionId,
            offset: ev.offset,
            text: safeText,
            ...(ev.tag ? { tag: ev.tag } : {}),
            ...(ev.cue !== undefined ? { cue: ev.cue } : {}),
          };
          if (peer.playback && peer.playback.streamId !== st.streamId)
            enqueueAudio(peer, { kind: 'line', streamId: st.streamId, message });
          else sendControl(peer, message);
        }
      },
      onSpeechAudio: ({ generation, pcm }) => {
        const st = liveStreams.get(generation);
        if (!st) return;
        st.idle?.refresh();
        st.totalSamples += pcm.length / 2;
        if (inbox.enabled && !st.dropped) {
          if (st.totalSamples * 2 > memoryLimit) {
            st.dropped = true;
            st.chunks.length = 0;
          } else st.chunks.push(Buffer.from(pcm));
        }
        if (st.inboxKey) return;
        const pieces = chunkPcm(pcm, PCM_CHUNK_BYTES);
        for (const piece of pieces) {
          const frame = encodeAudioFrame({
            routeGen: st.routeGen,
            streamId: st.streamId,
            seq: st.seq++,
            payload: piece,
          });
          for (const peer of peers) {
            if (!peer.burstRemaining.has(st.streamId) || peer.slowDropped.has(generation)) continue;
            enqueueAudio(peer, {
              kind: 'audio',
              streamId: st.streamId,
              generation,
              routeGen: st.routeGen,
              rate: st.rate,
              payloadBytes: piece.length,
              frame,
            });
          }
        }
        for (const peer of peers) pumpPeerAudio(peer);
      },
      onSpeechEnd: (meta) => {
        const st = liveStreams.get(meta.generation);
        if (!st) return;
        liveStreams.delete(meta.generation);
        clearTimeout(st.idle);
        if (st.inboxKey) clearTimeout(inboxDeadline);
        if (
          st.inboxKey &&
          (!mayRetain(st.inboxKey, st.routeGen) || sessionIdToKey.get(st.sessionId) !== st.inboxKey)
        )
          return;
        const fullPcm =
          inbox.enabled && !st.dropped && st.chunks.length ? Buffer.concat(st.chunks) : null;
        const entry = inbox.add({
          sessionId: st.sessionId,
          status: st.dropped ? 'partial' : 'complete',
          rate: st.rate,
          lines: st.lines,
          pcm: fullPcm,
          totalSamples: st.totalSamples,
        });
        if (st.inboxKey) {
          broadcastControl({ type: 'inbox.page', items: publicInbox() });
          return;
        }
        for (const peer of peers) {
          if (st.quiet.has(peer.id) && policy.captions && st.lines.length) {
            sendControl(peer, {
              type: 'speech.caption',
              sessionId: st.sessionId,
              routeGen: st.routeGen,
              reason: 'muted',
              lines: st.lines.map(({ text, tag }) => ({ text, tag })),
            });
          }
          if (peer.slowDropped.delete(meta.generation) || !peer.burstRemaining.has(st.streamId))
            continue;
          enqueueAudio(peer, {
            kind: 'end',
            streamId: st.streamId,
            generation: meta.generation,
            routeGen: st.routeGen,
            sessionId: st.sessionId,
            totalSamples: st.totalSamples,
            ...(entry?.playable ? { itemId: entry.id } : {}),
          });
          pumpPeerAudio(peer);
        }
        broadcastControl({ type: 'inbox.page', items: publicInbox() });
      },
      onSpeechCancel: (meta) => cancelStream(meta.generation),
      onHold: ({ reason, routeGen }) => {
        if (policy.route === 'phone' && routeGen === policy.routeGen) {
          const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
          policy = held.policy;
          retireSpeech();
          broadcastControl({
            type: 'route',
            route: policy.route,
            desiredRoute: policy.desiredRoute,
            routeGen: policy.routeGen,
          });
          log(`companion: daemon reported hold (${reason})`);
        }
      },
      onAdmin: (action, body, signal) => {
        if (action === 'status') {
          return {
            ok: true,
            url: expectedOrigin(),
            localPort: actualPort,
            connected: peers.size > 0,
            candidates: [...candidates].reverse().map(([key, label]) => ({ key, label })),
            replyTargets: publicSessions().flatMap(({ sessionId, label, kind }) => {
              const key = sessionIdToKey.get(sessionId);
              return key &&
                codexThreadId(key) &&
                keyToSessionId.get(key) === sessionId &&
                codexTurns.has(sessionId) &&
                kind !== 'approval'
                ? [{ key, sessionId, label }]
                : [];
            }),
            peers: [...peers].map((p) => {
              const access = replies.access(p);
              return {
                id: p.deviceId,
                name: p.deviceName,
                ...(access && {
                  replies: { sessionId: access.sessionId, expiresAt: access.expiresAt },
                }),
              };
            }),
            policy,
            pairing: auth.pendingPairing(),
            devices: auth.listDevices(),
            inboxCount: inbox.list().length,
          };
        }
        if (action === 'pair') {
          return {
            ok: true,
            url: expectedOrigin(),
            ...auth.startPairing({ hostLabel: body.hostLabel }),
          };
        }
        if (action === 'approve') {
          const id =
            typeof body.claimId === 'string' && body.claimId
              ? body.claimId
              : auth.pendingPairing()?.claim?.claimId;
          if (!id) return { ok: false, error: 'no pending pairing claim' };
          const r = auth.approvePairing(id);
          return r.ok ? { ok: true, device: r.device } : r;
        }
        if (action === 'devices') return { ok: true, devices: auth.listDevices() };
        if (action === 'replies-allow' || action === 'replies-allow-desktop') {
          if (typeof body.deviceId !== 'string' || typeof body.sessionKey !== 'string')
            return { ok: false, error: 'missing device or session' };
          return replies.allow(
            body.deviceId,
            body.sessionKey,
            signal,
            action === 'replies-allow-desktop'
          );
        }
        if (action === 'replies-off') {
          replies.clear();
          return { ok: true };
        }
        if (action === 'revoke') {
          const ok = typeof body.id === 'string' && revokeDevice(body.id);
          return ok ? { ok: true } : { ok: false, error: 'device not found' };
        }
        if (action === 'route') {
          return setRoute(body.route, { force: body.force === true });
        }
        if (action === 'sharing') return editSharing(body);
        if (action === 'policy') {
          return { ok: true, policy: updatePolicy(body) };
        }
        if (action === 'inbox-clear') {
          inbox.clear();
          broadcastControl({ type: 'inbox.page', items: [] });
          return { ok: true };
        }
        if (action === 'exit') {
          if (onExit) setImmediate(onExit);
          return { ok: true };
        }
        return { ok: false, error: `unknown admin action "${action}"` };
      },
    },
  });

  return {
    port: actualPort,
    get url() {
      return expectedOrigin();
    },
    setPublicOrigin(/** @type {string | null} */ origin) {
      configuredOrigin = origin;
    },
    epoch,
    getPolicy: () => policy,
    setRoute,
    updatePolicy,
    startPairing: (/** @type {{ hostLabel?: string, ttlMs?: number }} */ o) => auth.startPairing(o),
    approvePairing: (/** @type {string} */ id) => auth.approvePairing(id),
    revokeDevice,
    listDevices: () => auth.listDevices(),
    listInbox: () => publicInbox(),
    async close() {
      const draining = replies.shutdown();
      retireSpeech();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const peer of [...peers]) {
        stopPeerPacer(peer);
        peer.ws.close(1001, 'bridge closing');
      }
      peers.clear();
      await Promise.all([ipc.close(), draining]);
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
    },
  };
}
