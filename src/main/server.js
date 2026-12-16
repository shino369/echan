// The control endpoint: HTTP over a Unix socket (mode 0600) or a per-user named pipe. Browsers
// cannot reach either, so there is no TCP port, token, or CORS to get wrong.
import http from 'node:http';
import { listenPrivate } from '../shared/listen.js';
import { MotionError } from '../shared/motions.js';
import { validAuthToken } from '../shared/paths.js';

export const MAX_JSON_BYTES = 64 * 1024;

/**
 * @typedef {Record<string, unknown>} Json
 * @typedef {{
 *   health: () => Promise<Json>, rig: () => Promise<Json>, state: () => Promise<Json>,
 *   cues: () => Promise<Json>, snapshot: (query: URLSearchParams) => Promise<Buffer>,
 *   command: (body: unknown) => Promise<Json>, chunk: (body: unknown) => Promise<Json>,
 *   model: (body: unknown) => Promise<Json>,
 *   quit: () => Promise<Json>,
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
  'POST /v1/model': ['model', 'json'],
  'POST /v1/audio': ['audio', 'stream'],
  'POST /v1/quit': ['quit', 'none'],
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
 * @param {string} [token]
 * @returns {http.RequestListener}
 */
function listener(handlers, token) {
  return async (req, res) => {
    if (token && !validAuthToken(req.headers.authorization, token)) {
      req.resume();
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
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
      if (raw === null) {
        res.setHeader('connection', 'close');
        return sendJson(res, 413, { ok: false, error: `body over ${MAX_JSON_BYTES} bytes` });
      }
      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'invalid JSON' });
      }
      return sendJson(
        res,
        200,
        await handlers[/** @type {'command' | 'chunk' | 'model'} */ (name)](body)
      );
    } catch (error) {
      const audioStarted = /** @type {{ audioStarted?: boolean }} */ (error)?.audioStarted === true;
      if (error instanceof MotionError) {
        return sendJson(res, 400, {
          ok: false,
          error: error.error,
          ...(error.fix && { fix: error.fix }),
          ...(audioStarted && { audioStarted: true }),
        });
      }
      return sendJson(res, 500, {
        ok: false,
        error: /** @type {Error} */ (error).message,
        ...(audioStarted && { audioStarted: true }),
      });
    }
  };
}

/**
 * @param {{ socketPath: string, handlers: Handlers, token?: string }} options
 * @returns {Promise<{ close: () => Promise<void>, socketPath: string, server: http.Server }>}
 */
export async function startControlServer({ socketPath, handlers, token }) {
  const server = http.createServer(listener(handlers, token));
  // Audio streams may run up to 30 min; Node would cut a request off after 5.
  server.requestTimeout = 0;
  await listenPrivate(server, socketPath, 'E-chan');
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
