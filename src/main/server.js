// The control endpoint: HTTP over a Unix socket (mode 0600) or a per-user named pipe. Browsers
// cannot reach either, so there is no TCP port, token, or CORS to get wrong.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { MotionError } from '../shared/motions.js';

export const MAX_JSON_BYTES = 64 * 1024;

/**
 * @typedef {Record<string, unknown>} Json
 * @typedef {{
 *   health: () => Promise<Json>, rig: () => Promise<Json>, state: () => Promise<Json>,
 *   cues: () => Promise<Json>, snapshot: (query: URLSearchParams) => Promise<Buffer>,
 *   command: (body: unknown) => Promise<Json>, chunk: (body: unknown) => Promise<Json>,
 *   audio: (stream: http.IncomingMessage, query: URLSearchParams) => Promise<Json>
 * }} Handlers
 */

/** Route → [handler name, how the body is read]. */
export const ROUTES = /** @type {const} */ ({
  'GET /v1/health': ['health', 'none'],
  'GET /v1/rig': ['rig', 'none'],
  'GET /v1/state': ['state', 'none'],
  'GET /v1/cues': ['cues', 'none'],
  'GET /v1/snapshot': ['snapshot', 'query'],
  'POST /v1/command': ['command', 'json'],
  'POST /v1/chunk': ['chunk', 'json'],
  'POST /v1/audio': ['audio', 'stream'],
});

/** @param {http.ServerResponse} res @param {number} status @param {Json} body */
function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** @param {http.IncomingMessage} req @returns {Promise<Buffer | null>} null when too large */
async function readBody(req) {
  /** @type {Buffer[]} */
  const parts = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > MAX_JSON_BYTES) return null;
    parts.push(part);
  }
  return Buffer.concat(parts);
}

/**
 * @param {Handlers} handlers
 * @returns {http.RequestListener}
 */
function listener(handlers) {
  return async (req, res) => {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://echan');
    } catch {
      req.resume();
      return sendJson(res, 400, { ok: false, error: 'bad request path', fix: 'use the echan CLI' });
    }
    const route = ROUTES[/** @type {keyof typeof ROUTES} */ (`${req.method} ${url.pathname}`)];
    if (!route) {
      const known = Object.keys(ROUTES).some((r) => r.endsWith(' ' + url.pathname));
      req.resume();
      return sendJson(res, known ? 405 : 404, {
        ok: false,
        error: known
          ? `${req.method} is not allowed on ${url.pathname}`
          : `no route ${url.pathname}`,
        fix: `Routes: ${Object.keys(ROUTES).join(', ')}`,
      });
    }
    const [name, kind] = route;
    try {
      if (kind === 'stream') return sendJson(res, 200, await handlers.audio(req, url.searchParams));
      if (kind === 'none') {
        req.resume();
        return sendJson(res, 200, await /** @type {() => Promise<Json>} */ (handlers[name])());
      }
      if (kind === 'query') {
        req.resume();
        const png = await handlers.snapshot(url.searchParams);
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(png);
      }
      const raw = await readBody(req);
      if (raw === null)
        return sendJson(res, 413, { ok: false, error: `body over ${MAX_JSON_BYTES} bytes` });
      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
      return sendJson(res, 200, await handlers[/** @type {'command' | 'chunk'} */ (name)](body));
    } catch (error) {
      if (error instanceof MotionError) {
        return sendJson(res, 400, {
          ok: false,
          error: error.error,
          ...(error.fix && { fix: error.fix }),
        });
      }
      return sendJson(res, 500, { ok: false, error: /** @type {Error} */ (error).message });
    }
  };
}

/** @param {string} socketPath */
function isLive(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * @param {{ socketPath: string, handlers: Handlers }} options
 * @returns {Promise<{ close: () => Promise<void>, socketPath: string, server: http.Server }>}
 */
export async function startControlServer({ socketPath, handlers }) {
  const pipe = socketPath.startsWith('\\\\.\\pipe\\');
  /* c8 ignore next 8 -- named pipes are Windows only */
  if (!pipe) {
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(socketPath), 0o700);
    if (existsSync(socketPath)) {
      if (await isLive(socketPath)) throw new Error(`E-chan is already running on ${socketPath}`);
      unlinkSync(socketPath);
    }
  }
  const server = http.createServer(listener(handlers));
  // Audio streams may run up to 30 min; Node would cut a request off after 5.
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    // The socket is created inside listen(): a tight umask keeps it private from the first moment.
    const umask = pipe ? null : process.umask(0o177);
    try {
      server.listen(socketPath, () => resolve(undefined));
    } finally {
      if (umask !== null) process.umask(umask);
    }
  });
  /* c8 ignore next */
  if (!pipe) chmodSync(socketPath, 0o600);
  return {
    socketPath,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
