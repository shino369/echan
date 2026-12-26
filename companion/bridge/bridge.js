// Companion bridge coordinator: loopback HTTPS/single-WSS server + user-only daemon IPC +
// pairing auth + bounded inbox + paced PCM streaming + routeGen handoff with disconnect->Hold.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeCompanionPolicy } from '../../src/daemon/companion.js';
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
import { createInbox } from './inbox.js';
import { startCompanionIpcServer } from './ipc.js';
import {
  chunkPcm,
  encodeAudioFrame,
  parseClientMessage,
  PCM_CHUNK_BYTES,
  PROTOCOL_VERSION,
} from './protocol.js';
import { acceptWebSocket } from './ws.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const WEB_ROOT = path.resolve(HERE, '../web');
const MAX_AUTH_JSON_BYTES = 16 * 1024;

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
 *   inboxOptions?: Parameters<typeof createInbox>[0],
 *   wsOptions?: Parameters<typeof acceptWebSocket>[3],
 *   now?: () => number,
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
  inboxOptions = {},
  wsOptions = {},
  now = Date.now,
  log,
  onExit,
}) {
  const epoch = `boot-${randomBytes(4).toString('hex')}`;
  const auth = createAuthStore(devicesFile, { now });
  const inbox = createInbox({ ...inboxOptions, now });

  // Load initial persisted policy (if absent, start enabled=true on route=pc without leaking).
  const initialLoaded = loadCompanionPolicy(policyFile, { phoneConnected: false });
  let policy = initialLoaded.present
    ? initialLoaded.policy
    : normalizeCompanionPolicy({ enabled: true, route: 'pc', desiredRoute: 'pc', routeGen: 0 });
  if (!initialLoaded.present) {
    saveCompanionPolicy(policyFile, policy);
  }

  /**
   * @typedef {{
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
   * }} QueuedAudioItem
   * @typedef {{
   *   id: string,
   *   deviceId: string,
   *   deviceName: string,
   *   ws: import('./ws.js').WebSocketPeer,
   *   seq: number,
   *   seenReq: Set<string>,
   *   slowDropped: Set<string>,
   *   audioQueue: QueuedAudioItem[],
   *   burstRemaining: Map<number, number>,
   *   paceTimer: ReturnType<typeof setTimeout> | null,
   *   alive: boolean,
   * }} PeerConn
   */
  /** @type {Set<PeerConn>} */
  const peers = new Set();
  /** @type {Map<string, { sessionId: string, harness: string, label: string, kind: string, at: number }>} */
  const sessionStates = new Map();
  /** @type {Map<string, string>} host sessionKey -> current opaque sessionId (s1, s2, ...) */
  const keyToSessionId = new Map();
  /** @type {Map<string, Set<string>>} host sessionKey -> all opaque sessionIds ever assigned */
  const keyToAllSessionIds = new Map();
  /** @type {Map<string, string>} opaque sessionId -> host sessionKey */
  const sessionIdToKey = new Map();
  let streamSeq = 0;

  /**
   * Active incoming daemon speech streams keyed by daemon generation ID.
   * @type {Map<string, { streamId: number, sessionId: string, routeGen: number, rate: number, seq: number, lines: import('./inbox.js').InboxLine[], chunks: Buffer[], totalSamples: number, dropped: boolean }>}
   */
  const liveStreams = new Map();

  const staticFiles = new Map([
    ['/', path.join(WEB_ROOT, 'index.html')],
    ['/app.js', path.join(WEB_ROOT, 'app.js')],
    ['/style.css', path.join(WEB_ROOT, 'style.css')],
    ['/manifest.webmanifest', path.join(WEB_ROOT, 'manifest.webmanifest')],
    ['/motions.json', path.join(REPO_ROOT, 'motions.json')],
    ['/src/renderer/avatar.js', path.join(REPO_ROOT, 'src', 'renderer', 'avatar.js')],
    ...['chunks', 'lipsync', 'mixer', 'motions', 'procedural', 'protocol', 'timeline'].map(
      (n) =>
        /** @type {[string, string]} */ ([
          `/src/shared/${n}.js`,
          path.join(REPO_ROOT, 'src', 'shared', `${n}.js`),
        ])
    ),
  ]);

  /** @param {unknown} sessionId @param {unknown} sessionKey */
  function recordSessionMapping(sessionId, sessionKey) {
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      typeof sessionKey !== 'string' ||
      !sessionKey
    )
      return;
    const prevKey = sessionIdToKey.get(sessionId);
    if (prevKey && prevKey !== sessionKey) {
      if (keyToSessionId.get(prevKey) === sessionId) keyToSessionId.delete(prevKey);
      keyToAllSessionIds.get(prevKey)?.delete(sessionId);
      inbox.purgeSession(sessionId);
      sessionStates.delete(sessionId);
    }
    keyToSessionId.set(sessionKey, sessionId);
    let all = keyToAllSessionIds.get(sessionKey);
    if (!all) {
      all = new Set();
      keyToAllSessionIds.set(sessionKey, all);
    }
    all.add(sessionId);
    sessionIdToKey.set(sessionId, sessionKey);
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
    for (const peer of peers) sendControl(peer, msg, opts);
  }

  /** @param {PeerConn} peer @param {number} streamId */
  function clearPeerStream(peer, streamId) {
    peer.burstRemaining.delete(streamId);
    for (let i = peer.audioQueue.length - 1; i >= 0; i--) {
      if (peer.audioQueue[i].streamId === streamId) peer.audioQueue.splice(i, 1);
    }
  }

  /** @param {PeerConn} peer */
  function stopPeerPacer(peer) {
    if (peer.paceTimer) {
      clearTimeout(peer.paceTimer);
      peer.paceTimer = null;
    }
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
      if (item.kind === 'end') {
        peer.audioQueue.shift();
        peer.burstRemaining.delete(item.streamId);
        if (!peer.slowDropped.delete(item.generation)) {
          sendControl(peer, {
            type: 'speech.end',
            streamId: item.streamId,
            generation: item.generation,
            routeGen: item.routeGen,
            sessionId: item.sessionId,
            totalSamples: item.totalSamples,
          });
        }
        continue;
      }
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

  /** @param {PeerConn} peer */
  function sendSnapshot(peer) {
    sendControl(peer, {
      type: 'snapshot',
      route: policy.route,
      desiredRoute: policy.desiredRoute,
      routeGen: policy.routeGen,
      selectionMode: policy.selectionMode,
      selectedSession: publicSelectedSession(),
      captions: policy.captions,
      sessions: publicSessions(),
      inbox: publicInbox(),
    });
  }

  /** @param {import('../../src/daemon/companion.js').CompanionRoute} nextRoute @param {{ force?: boolean }} [opts] */
  function setRoute(nextRoute, { force = false } = {}) {
    const res = transitionCompanionRoute(policyFile, nextRoute, {
      phoneConnected: peers.size > 0,
      force,
    });
    policy = res.policy;
    if (res.ok) {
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
    const nextMerged = normalizeCompanionPolicy({ ...policy, ...patch, enabled: true });
    if (
      nextMerged.selectedSession &&
      nextMerged.sharedSessions.length > 0 &&
      !nextMerged.sharedSessions.includes(nextMerged.selectedSession)
    ) {
      nextMerged.selectedSession = null;
    }
    policy = saveCompanionPolicy(policyFile, nextMerged);
    // Purge history for any session removed from shared scope (Design §3.4), matching both
    // raw keys and mapped opaque session IDs (s1, s2, ...).
    const nextShared = new Set(policy.sharedSessions);
    for (const removed of prevShared) {
      if (!nextShared.has(removed)) {
        inbox.purgeSession(removed);
        sessionStates.delete(removed);
        const allIds = keyToAllSessionIds.get(removed);
        if (allIds) {
          for (const opaque of allIds) {
            inbox.purgeSession(opaque);
            sessionStates.delete(opaque);
          }
        }
      }
    }
    for (const peer of peers) sendSnapshot(peer);
    return policy;
  }

  /** @param {string} deviceId */
  function revokeDevice(deviceId) {
    const ok = auth.revokeDevice(deviceId);
    if (!ok) return false;
    for (const peer of [...peers]) {
      if (peer.deviceId === deviceId) {
        stopPeerPacer(peer);
        sendControl(
          peer,
          { type: 'revoked', reason: 'device revoked' },
          { bypassBackpressure: true }
        );
        peer.ws.close(4001, 'revoked');
        peers.delete(peer);
      }
    }
    if (peers.size === 0 && policy.route === 'phone') {
      const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
      policy = held.policy;
    }
    if (!auth.listDevices().some((d) => d.revokedAt === null)) {
      inbox.clear();
    }
    return true;
  }

  /**
   * Streams one stored inbox item to a single requesting peer with a fresh streamId/generation.
   * Uses the per-peer pacer so long replays do not overflow the socket write buffer.
   * @param {PeerConn} peer @param {import('./inbox.js').InboxEntry} entry
   */
  function streamReplayToPeer(peer, entry) {
    stopPeerPacer(peer);
    for (const gen of liveStreams.keys()) peer.slowDropped.add(gen);
    const streamId = ++streamSeq;
    const generation = `replay-${streamId}`;
    const routeGen = policy.routeGen;
    sendControl(peer, {
      type: 'speech.begin',
      streamId,
      generation,
      routeGen,
      sessionId: entry.sessionId,
      codec: 'pcm_s16le',
      rate: entry.rate,
      replay: true,
      itemId: entry.id,
    });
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
      peer.audioQueue.push({
        kind: 'audio',
        streamId,
        generation,
        routeGen,
        rate: entry.rate,
        payloadBytes: chunk.length,
        frame: encodeAudioFrame({ routeGen, streamId, seq: seq++, payload: chunk }),
      });
    }
    peer.audioQueue.push({
      kind: 'end',
      streamId,
      generation,
      routeGen,
      sessionId: entry.sessionId,
      totalSamples: entry.totalSamples,
    });
    pumpPeerAudio(peer);
  }

  /** @param {PeerConn} peer @param {string} rawText */
  function handleClientMessage(peer, rawText) {
    const parsed = parseClientMessage(rawText);
    if (!parsed.ok) {
      sendControl(peer, { type: 'error', error: parsed.error });
      return;
    }
    const msg = parsed.message;
    if ('requestId' in msg && msg.requestId) {
      if (peer.seenReq.has(msg.requestId)) return;
      peer.seenReq.add(msg.requestId);
      if (peer.seenReq.size > 128) {
        const first = peer.seenReq.values().next().value;
        if (first) peer.seenReq.delete(first);
      }
    }
    switch (msg.type) {
      case 'hello':
        sendControl(peer, {
          type: 'welcome',
          codec: 'pcm_s16le',
          device: { id: peer.deviceId, name: peer.deviceName },
          modelAvailable: Boolean(modelDir),
        });
        sendSnapshot(peer);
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
            if (!hostKey || !policy.sharedSessions.includes(hostKey)) {
              sendControl(peer, { type: 'error', error: 'unknown or unshared session' });
              return;
            }
            patch.selectedSession = hostKey;
          }
        }
        updatePolicy(patch);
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
    for (const prev of [...peers]) {
      if (prev !== peer && prev.deviceId === dev.id) {
        stopPeerPacer(prev);
        peers.delete(prev);
        prev.ws.close(4000, 'replaced');
      }
    }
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
      log(`companion ws closed: ${dev.name} (${dev.id})`);
      if (peers.size === 0 && policy.route === 'phone') {
        const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
        policy = held.policy;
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
        peer.alive = false;
        peer.ws.ping();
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
      getPolicy: () => ({ policy, connected: peers.size > 0 }),
      onState: (ev) => {
        recordSessionMapping(ev.sessionId, ev.sessionKey);
        if (ev.sessionId) {
          sessionStates.set(ev.sessionId, {
            sessionId: ev.sessionId,
            harness: String(ev.harness),
            label: String(ev.label),
            kind: String(ev.kind),
            at: Number(ev.at),
          });
        }
        const safeEv = { ...ev };
        delete safeEv.sessionKey;
        broadcastControl({ type: 'state', ...safeEv });
      },
      onCaption: (ev) => {
        recordSessionMapping(ev.sessionId, ev.sessionKey);
        const lines = Array.isArray(ev.lines) ? ev.lines : [];
        /** @type {Array<{ offset: number, text: string | null, tag: string | null }>} */
        const safeLines = lines.map((/** @type {any} */ l) => ({
          offset: 0,
          text: policy.captions && typeof l.text === 'string' ? l.text : null,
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
        const safeEv = { ...ev };
        delete safeEv.sessionKey;
        broadcastControl({
          type: 'speech.caption',
          ...safeEv,
          lines: safeLines.map(({ text, tag }) => ({ text, tag })),
        });
        broadcastControl({ type: 'inbox.page', items: publicInbox() });
      },
      onSpeechBegin: (meta) => {
        recordSessionMapping(meta.sessionId, meta.sessionKey);
        const streamId = ++streamSeq;
        liveStreams.set(meta.generation, {
          streamId,
          sessionId: meta.sessionId,
          routeGen: meta.routeGen,
          rate: meta.rate,
          seq: 0,
          lines: [],
          chunks: [],
          totalSamples: 0,
          dropped: false,
        });
        for (const peer of peers) {
          stopPeerPacer(peer);
          peer.burstRemaining.set(streamId, 3);
        }
        broadcastControl({
          type: 'speech.begin',
          streamId,
          generation: meta.generation,
          routeGen: meta.routeGen,
          sessionId: meta.sessionId,
          codec: 'pcm_s16le',
          rate: meta.rate,
        });
      },
      onSpeechLine: (ev) => {
        const st = liveStreams.get(ev.generation);
        if (!st) return;
        const safeText = policy.captions && typeof ev.text === 'string' ? ev.text : null;
        st.lines.push({
          offset: ev.offset,
          text: safeText,
          ...(ev.tag ? { tag: ev.tag } : {}),
          ...(ev.cue !== undefined ? { cue: ev.cue } : {}),
        });
        broadcastControl({
          type: 'speech.line',
          streamId: st.streamId,
          generation: ev.generation,
          routeGen: st.routeGen,
          sessionId: st.sessionId,
          offset: ev.offset,
          text: safeText,
          ...(ev.tag ? { tag: ev.tag } : {}),
          ...(ev.cue !== undefined ? { cue: ev.cue } : {}),
        });
      },
      onSpeechAudio: ({ generation, pcm }) => {
        const st = liveStreams.get(generation);
        if (!st) return;
        if (inbox.enabled) st.chunks.push(Buffer.from(pcm));
        st.totalSamples += pcm.length / 2;
        const pieces = chunkPcm(pcm, PCM_CHUNK_BYTES);
        for (const piece of pieces) {
          const frame = encodeAudioFrame({
            routeGen: st.routeGen,
            streamId: st.streamId,
            seq: st.seq++,
            payload: piece,
          });
          for (const peer of peers) {
            if (peer.slowDropped.has(generation)) continue;
            peer.audioQueue.push({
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
        const fullPcm =
          inbox.enabled && !st.dropped && st.chunks.length ? Buffer.concat(st.chunks) : null;
        inbox.add({
          sessionId: st.sessionId,
          status: st.dropped ? 'partial' : 'complete',
          rate: st.rate,
          lines: st.lines,
          pcm: fullPcm,
          totalSamples: st.totalSamples,
        });
        for (const peer of peers) {
          if (peer.slowDropped.delete(meta.generation)) continue;
          peer.audioQueue.push({
            kind: 'end',
            streamId: st.streamId,
            generation: meta.generation,
            routeGen: st.routeGen,
            sessionId: st.sessionId,
            totalSamples: st.totalSamples,
          });
          pumpPeerAudio(peer);
        }
        broadcastControl({ type: 'inbox.page', items: publicInbox() });
      },
      onSpeechCancel: (meta) => {
        const st = liveStreams.get(meta.generation);
        if (!st) return;
        liveStreams.delete(meta.generation);
        for (const peer of peers) clearPeerStream(peer, st.streamId);
        broadcastControl(
          {
            type: 'speech.cancel',
            streamId: st.streamId,
            generation: meta.generation,
            routeGen: st.routeGen,
          },
          { bypassBackpressure: true }
        );
      },
      onHold: ({ reason }) => {
        if (policy.route === 'phone') {
          const held = transitionCompanionRoute(policyFile, 'hold', { phoneConnected: false });
          policy = held.policy;
          broadcastControl({
            type: 'route',
            route: policy.route,
            desiredRoute: policy.desiredRoute,
            routeGen: policy.routeGen,
          });
          log(`companion: daemon reported hold (${reason})`);
        }
      },
      onAdmin: (action, body) => {
        if (action === 'status') {
          return {
            ok: true,
            url: expectedOrigin(),
            localPort: actualPort,
            connected: peers.size > 0,
            peers: [...peers].map((p) => ({ id: p.deviceId, name: p.deviceName })),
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
        if (action === 'revoke') {
          const ok = typeof body.id === 'string' && revokeDevice(body.id);
          return ok ? { ok: true } : { ok: false, error: 'device not found' };
        }
        if (action === 'route') {
          return setRoute(body.route, { force: body.force === true });
        }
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
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const peer of [...peers]) {
        stopPeerPacer(peer);
        peer.ws.close(1001, 'bridge closing');
      }
      peers.clear();
      await ipc.close();
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
    },
  };
}
