// The CLI side of the control endpoint.
import http from 'node:http';
import { daemonSocketPath, dataDir, readAuthToken } from './paths.js';

/** The app is not running (no socket or nobody listening). */
export class NotRunningError extends Error {}

// Status checks span several RPCs. Keep their sockets out of the shorter-lived global pool.
const observedAgent = new http.Agent({ keepAlive: true, timeout: 15000 });

/**
 * @param {{
 *   socketPath: string, path: string, method?: 'GET' | 'POST', json?: unknown, raw?: Buffer,
 *   stream?: NodeJS.ReadableStream, timeoutMs?: number, signal?: AbortSignal, token?: string | null,
 *   observeConnection?: (connected:()=>boolean)=>void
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
  observeConnection,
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
    const agent = observeConnection ? observedAgent : undefined;
    const req = http.request({ socketPath, path, method, headers, signal, agent }, (res) => {
      // IncomingMessage drops its socket reference when the response ends.
      const connection = res.socket;
      observeConnection?.(
        () => !connection.destroyed && connection.readable && connection.writable
      );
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
 * Stops a running background daemon before one-shot config migration: asks it to exit, then
 * waits until its socket stops answering so the legacy voice config is only renamed once the old
 * daemon is gone. Returns true when no daemon answers (none was running or it exited).
 *
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 * @param {{ timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function stopDaemon(ctx = {}, options = {}) {
  const token = readAuthToken(dataDir(ctx));
  const socketPath = daemonSocketPath({ ...ctx, token });
  try {
    const { status } = await request({
      socketPath,
      path: '/v1/exit',
      method: 'POST',
      json: {},
      token,
      timeoutMs: 2000,
    });
    if (status !== 200) return false;
  } catch (error) {
    return error instanceof NotRunningError;
  }
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  const pollMs = options.pollMs ?? 25;
  while (Date.now() <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    try {
      await request({ socketPath, path: '/v1/status', token, timeoutMs: 1000 });
    } catch (error) {
      if (error instanceof NotRunningError) return true;
    }
  }
  return false;
}
