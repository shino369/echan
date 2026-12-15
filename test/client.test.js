import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { stopDaemon } from '../src/shared/client.js';
import { daemonSocketPath, ensureAuthToken } from '../src/shared/paths.js';
import { fresh } from './support.js';

describe('stopDaemon', () => {
  it('returns false when no daemon is running', async () => {
    const home = fresh();
    expect(await stopDaemon({ env: { ...process.env, ECHAN_HOME: home } })).toBe(false);
  });

  it('posts /v1/exit to the running daemon', async () => {
    const home = fresh();
    const env = { ...process.env, ECHAN_HOME: home };
    const token = ensureAuthToken(home);
    const socketPath = daemonSocketPath({ env, token });
    /** @type {unknown} */
    let seen = null;
    const server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (part) => (text += part));
      req.on('end', () => {
        seen = { method: req.method, url: req.url, auth: req.headers.authorization, text };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
    try {
      expect(await stopDaemon({ env })).toBe(true);
      expect(seen).toEqual({
        method: 'POST',
        url: '/v1/exit',
        auth: `Bearer ${token}`,
        text: '{}',
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});
