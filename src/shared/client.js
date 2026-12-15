// The CLI side of the control endpoint.
import http from 'node:http';
import { daemonSocketPath, dataDir, readAuthToken } from './paths.js';

/** The app is not running (no socket or nobody listening). */
export class NotRunningError extends Error {}

/**
 * @param {{
 *   socketPath: string, path: string, method?: 'GET' | 'POST', json?: unknown, raw?: Buffer,
 *   stream?: NodeJS.ReadableStream, timeoutMs?: number, signal?: AbortSignal, token?: string | null
 * }} options
 * @returns {Promise<{ status: number, json?: any, body?: Buffer }>}
 */
export function request({
  socketPath,
  path,
  method = 'GET',
  json,
  raw,
  stream,
  timeoutMs = 3000,
  signal,
  token,
}) {
  return new Promise((resolve, reject) => {
    const body = json !== undefined ? Buffer.from(JSON.stringify(json)) : raw;
    /** @type {Record<string, string | number>} */
    const headers = body
      ? { 'content-type': 'application/json', 'content-length': body.length }
      : stream
        ? { 'content-type': 'application/octet-stream' }
        : {};
    if (token) headers.authorization = `Bearer ${token}`;
    const req = http.request({ socketPath, path, method, headers, signal }, (res) => {
      /** @type {Buffer[]} */
      const parts = [];
      res.on('error', reject);
      res.on('data', (part) => parts.push(part));
      res.on('end', () => {
        const buffer = Buffer.concat(parts);
        const status = res.statusCode ?? 0;
        if (String(res.headers['content-type']).startsWith('application/json')) {
          try {
            resolve({ status, json: JSON.parse(buffer.toString('utf8')) });
          } catch (error) {
            reject(error);
          }
        } else {
          resolve({ status, body: buffer });
        }
      });
    });
    // Audio streams can run for minutes; only requests with a body or none time out.
    if (!stream) {
      req.setTimeout(timeoutMs, () =>
        req.destroy(new Error(`E-chan timed out after ${timeoutMs} ms`))
      );
    }
    req.on('error', (error) => {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') {
        reject(new NotRunningError('E-chan is not running. Fix: pnpm start (in the echan clone)'));
      } else reject(error);
    });
    // Read the stream only once connected, so a caller that falls back (app not running) still
    // has all of it.
    // A kept-alive socket is connected already and never fires 'connect' again.
    if (stream) {
      req.once('socket', (socket) => {
        if (socket.connecting) socket.once('connect', () => stream.pipe(req));
        else stream.pipe(req);
      });
    } else req.end(body);
  });
}

/**
 * Asks a running background daemon to exit (`POST /v1/exit`). Used before one-shot config
 * migration so an older daemon still reading the retired legacy voice config does not fall back
 * to defaults; the next hook starts the current code. Best-effort.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 * @returns {Promise<boolean>} true when a daemon accepted the exit request
 */
export async function stopDaemon(ctx = {}) {
  const token = readAuthToken(dataDir(ctx));
  try {
    const { status } = await request({
      socketPath: daemonSocketPath({ ...ctx, token }),
      path: '/v1/exit',
      method: 'POST',
      json: {},
      token,
      timeoutMs: 2000,
    });
    return status === 200;
  } catch {
    return false;
  }
}
