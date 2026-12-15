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

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Identifies the daemon answering on this data folder's socket by its pid and asks that instance
 * to exit (`POST /v1/exit`), waiting until it stops answering. A replacement daemon with a
 * different pid is left running. Used before one-shot config migration so an older daemon still
 * reading the retired legacy voice config cannot keep speaking with fallback defaults; the next
 * hook starts the current code. Retries with a short poll until `timeoutMs`.
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 * @param {{ timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<boolean>} true once no daemon with the original pid answers (none was
 *   running, it exited, or a different-pid replacement took over); false if it did not stop in
 *   time
 */
export async function stopDaemon(ctx = {}, options = {}) {
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  const pollMs = options.pollMs ?? 50;
  const token = readAuthToken(dataDir(ctx));
  const socketPath = daemonSocketPath({ ...ctx, token });
  /** @type {number | null} */
  let targetPid = null;
  while (Date.now() <= deadline) {
    try {
      const status = await request({ socketPath, path: '/v1/status', token, timeoutMs: 1000 });
      if (status.status === 200) {
        const pid = /** @type {{ pid?: unknown } | undefined} */ (status.json)?.pid;
        if (typeof pid !== 'number') return false;
        if (targetPid !== null && pid !== targetPid) return true;
        targetPid = pid;
        const exit = await request({
          socketPath,
          path: '/v1/exit',
          method: 'POST',
          json: { pid },
          token,
          timeoutMs: 1000,
        });
        if (exit.status === 409) return true;
      }
    } catch (error) {
      if (error instanceof NotRunningError) return true;
    }
    await sleep(pollMs);
  }
  return false;
}
