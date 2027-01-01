// User-only local IPC between the echan daemon (producer) and the companion bridge (owner of
// WSS connections and short-term inbox). Protected by the per-user auth token over a private
// Unix socket / Windows named pipe.
import fs from 'node:fs';
import http from 'node:http';
import { request as clientRequest } from '../../src/shared/client.js';
import { listenPrivate } from '../../src/shared/listen.js';
import { validAuthToken } from '../../src/shared/paths.js';
import { DEFAULT_COMPANION_POLICY, normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { loadCompanionPolicy } from '../../src/daemon/companion-store.js';
import { remoteSink } from '../../src/daemon/sinks.js';

const MAX_IPC_JSON_BYTES = 256 * 1024;
const MAX_IPC_PCM_BYTES = 2 * 1024 * 1024;

/** @param {http.ServerResponse} res @param {number} status @param {Record<string, unknown>} body */
function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** @param {http.IncomingMessage} req @param {number} maxBytes @returns {Promise<Buffer | null>} */
async function readBody(req, maxBytes) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** @param {http.IncomingMessage} req @returns {Promise<Record<string, any> | null>} */
async function readJson(req) {
  const buf = await readBody(req, MAX_IPC_JSON_BYTES);
  if (!buf) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @typedef {{
 *   getPolicy: (candidate?:import('../../src/daemon/companion.js').ShareCandidate) => { policy: import('../../src/daemon/companion.js').CompanionPolicy, connected: boolean, bufferOffline?: boolean, mutedKeys?:string[], orderedPlayback?:boolean, busyKeys?:string[], queueAvailable?:boolean, audience?:string[], shareId?:string },
 *   onState?: (ev: any) => void | Promise<void>,
 *   onCaption?: (ev: any) => void | Promise<void>,
 *   onSpeechBegin?: (meta: any) => void | Promise<void>,
 *   onSpeechLine?: (ev: any) => void | Promise<void>,
 *   onSpeechAudio?: (frame: { generation: string, routeGen: number, sessionId: string, seq: number, rate: number, pcm: Buffer }) => void | Promise<void>,
 *   onSpeechEnd?: (meta: any) => void | Promise<void>,
 *   onSpeechCancel?: (meta: any) => void | Promise<void>,
 *   onHold?: (meta: { reason: string, routeGen: number }) => void | Promise<void>,
 *   onAdmin?: (action: string, body: Record<string, any>,signal?:AbortSignal) => Record<string, unknown> | Promise<Record<string, unknown>>,
 * }} CompanionIpcHandlers
 */

/**
 * Starts the bridge's private user-only IPC HTTP server.
 * @param {{ socketPath: string, token: string, handlers: CompanionIpcHandlers }} opts
 */
export async function startCompanionIpcServer({ socketPath, token, handlers }) {
  const server = http.createServer(async (req, res) => {
    if (!validAuthToken(req.headers.authorization, token)) {
      req.resume();
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const route = `${req.method} ${parsedUrl.pathname}`;

    try {
      if (route === 'GET /v1/policy') {
        req.resume();
        return sendJson(res, 200, { ok: true, ...handlers.getPolicy() });
      }
      if (route === 'POST /v1/policy') {
        const candidate = await readJson(req);
        if (
          typeof candidate?.key !== 'string' ||
          !candidate.key.trim() ||
          typeof candidate.label !== 'string' ||
          !candidate.label.trim()
        )
          return sendJson(res, 400, { ok: false, error: 'invalid session' });
        return sendJson(res, 200, {
          ok: true,
          ...handlers.getPolicy({ key: candidate.key.trim(), label: candidate.label }),
        });
      }
      if (route === 'POST /v1/speech/audio') {
        const pcm = await readBody(req, MAX_IPC_PCM_BYTES);
        if (!pcm) return sendJson(res, 400, { ok: false, error: 'audio payload too large' });
        const q = parsedUrl.searchParams;
        if (handlers.onSpeechAudio) {
          await handlers.onSpeechAudio({
            generation: String(q.get('generation')),
            sessionId: String(q.get('sessionId')),
            routeGen: Number(q.get('routeGen')),
            seq: Number(q.get('seq')),
            rate: Number(q.get('rate')),
            pcm,
          });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (route.startsWith('POST /v1/admin/')) {
        const action = parsedUrl.pathname.slice('/v1/admin/'.length);
        const body = (await readJson(req)) ?? {};
        if (!handlers.onAdmin) return sendJson(res, 404, { ok: false, error: 'admin unavailable' });
        const controller = new AbortController();
        res.once('close', () => {
          if (!res.writableEnded) controller.abort();
        });
        const answer = await handlers.onAdmin(action, body, controller.signal);
        return sendJson(res, answer.ok === false ? 400 : 200, answer);
      }
      const jsonRoutes =
        /** @type {Record<string, ((b: any) => void | Promise<void>) | undefined>} */ ({
          'POST /v1/state': handlers.onState,
          'POST /v1/caption': handlers.onCaption,
          'POST /v1/speech/begin': handlers.onSpeechBegin,
          'POST /v1/speech/line': handlers.onSpeechLine,
          'POST /v1/speech/end': handlers.onSpeechEnd,
          'POST /v1/speech/cancel': handlers.onSpeechCancel,
          'POST /v1/hold': handlers.onHold,
        });
      if (Object.hasOwn(jsonRoutes, route)) {
        const body = await readJson(req);
        if (!body) return sendJson(res, 400, { ok: false, error: 'invalid json' });
        const fn = jsonRoutes[route];
        if (fn) await fn(body);
        return sendJson(res, 200, { ok: true });
      }
      req.resume();
      return sendJson(res, 404, { ok: false, error: `no route ${route}` });
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: /** @type {Error} */ (error).message,
      });
    }
  });
  server.requestTimeout = 10_000;
  await listenPrivate(server, socketPath, 'The echan companion bridge IPC');
  return {
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve(undefined));
      }),
  };
}

/**
 * Daemon-side adapter implementing P1's `CompanionBridge` over the user-only IPC socket.
 * Fails closed to `hold` if the bridge disappears while `route === 'phone'`.
 * When `policyFile` is provided, also tracks offline CLI policy updates and newly created
 * `companion.json` files without requiring a daemon restart.
 * @param {{
 *   socketPath: string,
 *   token: string,
 *   initialPolicy: import('../../src/daemon/companion.js').CompanionPolicy,
 *   policyFile?: string,
 *   log: (line: string) => void,
 *   request?: typeof clientRequest,
 * }} opts
 */
export function createCompanionIpcClient({
  socketPath,
  token,
  initialPolicy,
  policyFile,
  log,
  request = clientRequest,
}) {
  let policy = normalizeCompanionPolicy(initialPolicy);
  let connected = false;
  let bufferOffline = false;
  /** @type {Set<string>} */
  let mutedKeys = new Set();
  let orderedPlayback = false;
  let queueAvailable = false;
  /** @param {import('../../src/daemon/companion.js').ShareCandidate} [candidate] */
  function readPolicy(candidate) {
    const read = () =>
      request({
        socketPath,
        method: candidate ? 'POST' : 'GET',
        ...(candidate && { json: candidate }),
        path: '/v1/policy',
        token,
        timeoutMs: 1000,
      });
    // A bridge restart can leave one stale keep-alive pipe. Only
    // discovery is idempotent. Never retry speech or reply delivery.
    return read().catch((error) => {
      if (error?.code === 'EPIPE' || error?.code === 'ECONNRESET') return read();
      throw error;
    });
  }
  /** @type {Set<string>} */
  let busyKeys = new Set();

  /** @param {string} path @param {Record<string, unknown>} json */
  async function postJson(path, json) {
    const res = await request({ socketPath, method: 'POST', path, json, token, timeoutMs: 2000 });
    if (res.status !== 200) {
      throw new Error(res.json?.error ?? `bridge IPC HTTP ${res.status}`);
    }
  }

  return {
    getPolicy: () => policy,
    isConnected: () => connected,
    /** @param {string} key */
    isMuted: (key) => connected && mutedKeys.has(key),
    orderedPlayback: () => connected && orderedPlayback,
    canQueuePlayback: () => connected && queueAvailable,
    /** @param {import('../../src/daemon/companion.js').ShareCandidate} candidate */
    async admit(candidate) {
      // An idle daemon may predate the bridge. Discover listeners and caption consent
      // on the first hook, but avoid opening an IPC connection for desktop-only users.
      if (policyFile && !policy.enabled && !fs.existsSync(policyFile))
        return {
          policy,
          connected: false,
          orderedPlayback: false,
          audience: [],
          shareId: undefined,
        };
      const res = await readPolicy(candidate);
      if (res.status !== 200 || !res.json?.policy) return null;
      return {
        policy: normalizeCompanionPolicy(res.json.policy),
        connected: res.json.connected === true,
        orderedPlayback: res.json.orderedPlayback === true,
        ...(typeof res.json.shareId === 'string' && { shareId: res.json.shareId }),
        ...(Array.isArray(res.json.audience) && { audience: res.json.audience }),
      };
    },
    /** @param {string} key */
    playbackBusy: (key) => connected && busyKeys.has(key),
    canBufferOffline: () => bufferOffline,
    /** @param {import('../../src/daemon/companion.js').ShareCandidate} [candidate] */
    async refreshPolicy(candidate) {
      bufferOffline = false;
      // Zero-overhead fast path when companion.json does not exist and companion is disabled.
      if (policyFile && !policy.enabled && !fs.existsSync(policyFile)) {
        connected = false;
        return false;
      }
      try {
        const res = await readPolicy(candidate);
        if (res.status === 200 && res.json?.policy) {
          policy = normalizeCompanionPolicy(res.json.policy);
          connected = res.json.connected === true;
          mutedKeys = new Set(Array.isArray(res.json.mutedKeys) ? res.json.mutedKeys : []);
          orderedPlayback = res.json.orderedPlayback === true;
          queueAvailable = res.json.queueAvailable === true;
          busyKeys = new Set(Array.isArray(res.json.busyKeys) ? res.json.busyKeys : []);
          bufferOffline = res.json.bufferOffline === true && !connected;
          return true;
        }
      } catch {
        // Bridge unreachable: fall back to persisted policyFile (fail-closed if off PC or corrupt).
      }
      connected = false;
      if (policyFile) {
        const loaded = loadCompanionPolicy(policyFile, { phoneConnected: false });
        if (!loaded.present) {
          policy = DEFAULT_COMPANION_POLICY;
        } else if (!loaded.ok) {
          policy = normalizeCompanionPolicy({
            ...policy,
            enabled: true,
            route: 'hold',
            desiredRoute: 'phone',
          });
        } else {
          policy = loaded.policy;
        }
      } else if (policy.enabled && policy.route === 'phone') {
        policy = { ...policy, route: 'hold', desiredRoute: 'phone' };
      }
      return false;
    },
    /** @param {any} event */
    sendState: (event) => postJson('/v1/state', event),
    /** @param {any} event */
    sendCaption: (event) => postJson('/v1/caption', event),
    /** @param {string} reason @param {number} routeGen */
    onHold: (reason, routeGen) => {
      if (routeGen < policy.routeGen) return;
      policy = { ...policy, route: 'hold', routeGen };
      bufferOffline = false;
      connected = false;
      void postJson('/v1/hold', { reason, routeGen }).catch(() => {});
    },
    /** @param {{ sessionId: string, sessionKey?: string | null, routeGen: number, captions: boolean,inboxOnly?:boolean, audience?:string[], shareId?:string, onDrop: (err: Error) => void }} meta */
    makeRemoteSink: ({
      sessionId,
      sessionKey,
      routeGen,
      captions,
      inboxOnly,
      audience,
      shareId,
      onDrop,
    }) =>
      remoteSink({
        sessionId,
        routeGen,
        captions,
        log,
        onDrop,
        transport: {
          begin: (m) =>
            postJson('/v1/speech/begin', {
              ...m,
              ...(sessionKey ? { sessionKey } : {}),
              ...(inboxOnly ? { inboxOnly: true } : {}),
              ...(audience && { audience }),
              ...(shareId && { shareId }),
            }),
          line: (m) => postJson('/v1/speech/line', m),
          audio: async (m) => {
            const q = new URLSearchParams({
              generation: m.generation,
              sessionId: m.sessionId,
              routeGen: String(m.routeGen),
              seq: String(m.seq),
              rate: String(m.rate),
            });
            const res = await request({
              socketPath,
              method: 'POST',
              path: `/v1/speech/audio?${q}`,
              raw: m.pcm,
              token,
              timeoutMs: 3000,
            });
            if (res.status !== 200) {
              throw new Error(res.json?.error ?? `bridge audio IPC HTTP ${res.status}`);
            }
          },
          end: (m) => postJson('/v1/speech/end', m),
          cancel: (m) => postJson('/v1/speech/cancel', m),
        },
      }),
  };
}
