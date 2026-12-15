// The app stops a daemon started before the config layout changed, then migrates the legacy
// voice config without leaving the old daemon reading a retired path.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { daemonSocketPath, ensureAuthToken } from '../src/shared/paths.js';
import { launch } from './helpers.js';

test('stops a running daemon before migrating the legacy voice config', async () => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-mig-home-')));
  const voiceDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-mig-voice-')));
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const env = { ...process.env, ECHAN_HOME: home };
  const token = ensureAuthToken(home);
  const socketPath = daemonSocketPath({ env, token });
  /** @type {unknown} */
  let exitBody = null;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/exit') {
      let text = '';
      for await (const part of req) text += part;
      exitBody = JSON.parse(text);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      setImmediate(() => {
        server.closeAllConnections?.();
        server.close();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  const legacy = path.join(voiceDir, 'config.json');
  writeFileSync(legacy, JSON.stringify({ model: 'irodori-tts-v5', voice: 'echan' }));
  const ctx = await launch({ ECHAN_HOME: home, ECHAN_VOICE_DIR: voiceDir });
  try {
    expect(exitBody).toEqual({ pid: process.pid });
    expect(JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')).tts).toMatchObject({
      model: 'irodori-tts-v5',
      voice: 'echan',
    });
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(`${legacy}.migrated`)).toBe(true);
  } finally {
    await ctx.app.close();
    server.closeAllConnections?.();
    server.close();
  }
});
