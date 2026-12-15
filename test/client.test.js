import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { request, stopDaemon } from '../src/shared/client.js';
import { daemonSocketPath, ensureAuthToken } from '../src/shared/paths.js';
import { fresh } from './support.js';

/** @param {http.IncomingMessage} req */
async function bodyOf(req) {
  let text = '';
  for await (const part of req) text += part;
  return text;
}

/**
 * A fake daemon on the real per-home socket.
 * @param {string} home
 * @param {(req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>} handler
 */
async function serve(home, handler) {
  const env = { ...process.env, ECHAN_HOME: home };
  const token = ensureAuthToken(home);
  const socketPath = daemonSocketPath({ env, token });
  const server = http.createServer((req, res) => void handler(req, res));
  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  const close = () => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(() => resolve(undefined)));
  };
  return { env, token, socketPath, server, close };
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} body */
function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('stopDaemon', () => {
  it('returns true when no daemon is running', async () => {
    const home = fresh();
    expect(await stopDaemon({ env: { ...process.env, ECHAN_HOME: home } })).toBe(true);
  });

  it('stops the daemon identified by pid and waits until it stops answering', async () => {
    const home = fresh();
    /** @type {string | null} */
    let exitBody = null;
    /** @type {string | undefined} */
    let exitAuth;
    const daemon = await serve(home, async (req, res) => {
      if (req.method === 'GET' && req.url === '/v1/status') {
        return json(res, 200, { ok: true, pid: 4242 });
      }
      if (req.method === 'POST' && req.url === '/v1/exit') {
        exitBody = await bodyOf(req);
        exitAuth = req.headers.authorization;
        json(res, 200, { ok: true });
        setImmediate(() => void daemon.close());
      }
    });
    try {
      expect(await stopDaemon({ env: daemon.env })).toBe(true);
      expect(JSON.parse(String(exitBody))).toEqual({ pid: 4242 });
      expect(exitAuth).toBe(`Bearer ${daemon.token}`);
      await expect(
        request({ socketPath: daemon.socketPath, path: '/v1/status', token: daemon.token })
      ).rejects.toThrow();
    } finally {
      await daemon.close();
    }
  });

  it('keeps polling through a transient status error', async () => {
    const home = fresh();
    let tries = 0;
    const daemon = await serve(home, async (req, res) => {
      if (req.url === '/v1/status') {
        tries++;
        if (tries === 1) {
          req.socket.destroy();
          return;
        }
        return json(res, 200, { ok: true, pid: 7 });
      }
      await bodyOf(req);
      json(res, 200, { ok: true });
      setImmediate(() => void daemon.close());
    });
    try {
      expect(await stopDaemon({ env: daemon.env }, { pollMs: 5 })).toBe(true);
      expect(tries).toBeGreaterThan(1);
    } finally {
      await daemon.close();
    }
  });

  it('leaves a replacement or already-exited daemon alone', async () => {
    const home = fresh();
    let exits = 0;
    const daemon = await serve(home, async (req, res) => {
      if (req.url === '/v1/status') return json(res, 200, { ok: true, pid: 11 });
      exits++;
      await bodyOf(req);
      json(res, 409, { ok: false, error: 'daemon pid mismatch' });
    });
    try {
      expect(await stopDaemon({ env: daemon.env })).toBe(true);
      expect(exits).toBe(1);
      const status = await request({
        socketPath: daemon.socketPath,
        path: '/v1/status',
        token: daemon.token,
      });
      expect(status.status).toBe(200);
    } finally {
      await daemon.close();
    }
  });

  it('stops polling once a different pid answers', async () => {
    const home = fresh();
    let pids = 0;
    const daemon = await serve(home, async (req, res) => {
      if (req.url === '/v1/status') {
        pids++;
        return json(res, 200, { ok: true, pid: pids === 1 ? 11 : 22 });
      }
      await bodyOf(req);
      json(res, 200, { ok: true });
    });
    try {
      expect(await stopDaemon({ env: daemon.env }, { pollMs: 5 })).toBe(true);
      expect(pids).toBe(2);
    } finally {
      await daemon.close();
    }
  });

  it('returns false when the daemon does not stop before the deadline', async () => {
    const home = fresh();
    const daemon = await serve(home, async (req, res) => {
      if (req.url === '/v1/status') return json(res, 200, { ok: true, pid: 5 });
      await bodyOf(req);
      json(res, 200, { ok: true });
    });
    try {
      expect(await stopDaemon({ env: daemon.env }, { timeoutMs: 60, pollMs: 10 })).toBe(false);
      const status = await request({
        socketPath: daemon.socketPath,
        path: '/v1/status',
        token: daemon.token,
      });
      expect(status.status).toBe(200);
    } finally {
      await daemon.close();
    }
  });

  it('returns false when status is refused or carries no pid', async () => {
    const home = fresh();
    const refused = await serve(home, (_req, res) => json(res, 500, { ok: false }));
    try {
      expect(await stopDaemon({ env: refused.env }, { timeoutMs: 30, pollMs: 5 })).toBe(false);
    } finally {
      await refused.close();
    }
    const anonHome = fresh();
    const anon = await serve(anonHome, (_req, res) => json(res, 200, { ok: true }));
    try {
      expect(await stopDaemon({ env: anon.env })).toBe(false);
    } finally {
      await anon.close();
    }
  });
});
