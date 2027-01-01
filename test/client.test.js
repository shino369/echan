import http from 'node:http';
import { describe, expect, it, test, vi } from 'vitest';
import { request, stopDaemon } from '../src/shared/client.js';
import { daemonSocketPath, ensureAuthToken } from '../src/shared/paths.js';
import { fresh } from './support.js';

test('a verified IPC response stops authorizing work when its connection closes', async () => {
  const env = { ...process.env, ECHAN_HOME: fresh() };
  const socketPath = daemonSocketPath({ env });
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  try {
    let connected = () => false;
    await request({
      socketPath,
      path: '/v1/status',
      observeConnection: (check) => {
        connected = check;
      },
    });
    expect(connected()).toBe(true);
    server.closeAllConnections();
    await vi.waitFor(() => expect(connected()).toBe(false));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});

test('the observed status pipe stays open for a slow final turn check', async () => {
  const { startDaemonServer } = await import('../src/daemon/daemon.js');
  const env = { ...process.env, ECHAN_HOME: fresh() };
  const socketPath = daemonSocketPath({ env });
  const daemon = /** @type {any} */ ({ status: () => ({ ok: true }) });
  const handle = await startDaemonServer({ socketPath, daemon, onExit: () => {} });
  try {
    let live = () => false;
    await request({
      socketPath,
      path: '/v1/status',
      timeoutMs: 1500,
      observeConnection: (check) => {
        live = check;
      },
    });
    // Two successful 2.7s RPCs exceed the default HTTP agent's idle timeout.
    await new Promise((resolve) => setTimeout(resolve, 5400));
    expect(live()).toBe(true);
  } finally {
    await handle.close();
  }
}, 12000);

describe('stopDaemon', () => {
  it('returns true when no daemon is running', async () => {
    const home = fresh();
    expect(await stopDaemon({ env: { ...process.env, ECHAN_HOME: home } })).toBe(true);
  });

  it('posts /v1/exit and waits until the daemon socket stops answering', async () => {
    const home = fresh();
    const env = { ...process.env, ECHAN_HOME: home };
    const token = ensureAuthToken(home);
    const socketPath = daemonSocketPath({ env, token });
    /** @type {unknown} */
    let seen = null;
    const server = http.createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      let text = '';
      req.on('data', (part) => (text += part));
      req.on('end', () => {
        seen = { method: req.method, url: req.url, auth: req.headers.authorization, text };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        setTimeout(() => {
          server.closeAllConnections?.();
          server.close();
        }, 20);
      });
    });
    await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
    try {
      expect(await stopDaemon({ env }, { pollMs: 5 })).toBe(true);
      expect(seen).toEqual({
        method: 'POST',
        url: '/v1/exit',
        auth: `Bearer ${token}`,
        text: '{}',
      });
      await expect(request({ socketPath, path: '/v1/status', token })).rejects.toThrow();
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });

  it('returns false when the daemon refuses or stays alive after exit', async () => {
    const home = fresh();
    const env = { ...process.env, ECHAN_HOME: home };
    const token = ensureAuthToken(home);
    const socketPath = daemonSocketPath({ env, token });
    let exitStatus = 500;
    const server = http.createServer((req, res) => {
      req.resume();
      res.writeHead(req.method === 'POST' ? exitStatus : 200, {
        'content-type': 'application/json',
      });
      res.end('{"ok":true}');
    });
    await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
    try {
      expect(await stopDaemon({ env })).toBe(false);
      exitStatus = 200;
      expect(await stopDaemon({ env }, { timeoutMs: 40, pollMs: 5 })).toBe(false);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});
