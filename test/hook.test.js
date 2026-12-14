import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { forward, trustedCli } from '../hooks/echan-avatar/cli.js';
import { controlSocket, eventFor, main, readInput, send } from '../hooks/echan-avatar/hook.js';
import { socketPath } from '../src/shared/paths.js';

/** @type {(() => Promise<void>)[]} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await /** @type {() => Promise<void>} */ (cleanups.pop())();
});

/** A fake app on a fresh socket that records commands. @param {number} [delayMs] */
async function fakeApp(delayMs = 0) {
  const sock = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-hook-'))), 's.sock');
  /** @type {unknown[]} */
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, json: JSON.parse(body) });
      setTimeout(() => res.end('{"ok":true}'), delayMs);
    });
  });
  await new Promise((resolve) => server.listen(sock, () => resolve(undefined)));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  return { sock, got };
}

describe('eventFor', () => {
  it('maps kyoten events, telling failed tool calls apart', () => {
    expect(eventFor({ event: 'pre_tool' })).toBe('pre_tool');
    expect(eventFor({ event: 'stop' })).toBe('stop');
    expect(eventFor({ event: 'post_tool', raw: { tool_response: { stdout: 'ok' } } })).toBe(
      'post_tool'
    );
    for (const raw of [
      { tool_response: { is_error: true } },
      { tool_response: { success: false } },
      { tool_response: { exit_code: 1 } },
      { tool_response: { exitCode: 2 } },
      { error: 'boom' },
    ])
      expect(eventFor({ event: 'post_tool', raw })).toBe('post_tool_error');
    expect(eventFor({ event: 'post_tool', raw: { tool_response: { exit_code: 0 } } })).toBe(
      'post_tool'
    );
  });

  it('ignores anything else', () => {
    expect(eventFor({ event: 'session_start' })).toBeNull();
    expect(eventFor(null)).toBeNull();
    expect(eventFor('stop')).toBeNull();
  });
});

describe('controlSocket', () => {
  it('agrees with the app on every platform', () => {
    const cases = [
      { platform: 'darwin', home: '/Users/me', env: {} },
      { platform: 'linux', home: '/home/me', env: {} },
      { platform: 'linux', home: '/home/me', env: { XDG_CONFIG_HOME: '/x' } },
      { platform: 'darwin', home: '/Users/me', env: { ECHAN_HOME: '/tmp/e' } },
      { platform: 'win32', home: 'C:/Users/me', env: { USERNAME: 'Me Name' } },
      { platform: 'win32', home: 'C:/Users/me', env: { USERNAME: 'me', ECHAN_HOME: 'C:/e' } },
      { platform: 'win32', home: 'C:/Users/me', env: {} },
    ];
    for (const ctx of cases) {
      const c = /** @type {any} */ (ctx);
      expect(controlSocket(c)).toBe(socketPath(c));
    }
  });
});

describe('send', () => {
  it('posts the hook command to the app', async () => {
    const app = await fakeApp();
    expect(await send(app.sock, { hook: 'stop' }, 500)).toBe(true);
    expect(app.got).toEqual([{ method: 'POST', url: '/v1/command', json: { hook: 'stop' } }]);
  });

  it('gives up quietly when the app is closed or slow', async () => {
    expect(await send('/nonexistent/echan.sock', { hook: 'stop' }, 500)).toBe(false);
    const slow = await fakeApp(1000);
    const started = Date.now();
    expect(await send(slow.sock, { hook: 'stop' }, 100)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('readInput', () => {
  it('parses the event JSON and tolerates junk', async () => {
    expect(await readInput(Readable.from(['{"event":', '"stop"}']))).toEqual({ event: 'stop' });
    expect(await readInput(Readable.from(['nope']))).toBeNull();
    expect(await readInput(Readable.from([Buffer.alloc(2_000_000, 32)]))).toBeNull();
  });
});

describe('main', () => {
  it('sends the mapped hook event and stays silent', async () => {
    const app = await fakeApp();
    expect(
      await main({ stdin: Readable.from(['{"event":"pre_tool"}']), socket: app.sock })
    ).toEqual({ sent: { hook: 'pre_tool' }, ok: true });
    expect(app.got).toHaveLength(1);
  });

  it('does nothing for unknown events', async () => {
    expect(await main({ stdin: Readable.from(['{"event":"x"}']), socket: '/none' })).toEqual({
      sent: null,
      ok: false,
    });
  });
});

describe('plugin cli', () => {
  /** A fake app that answers health with the CLI path. */
  async function healthApp() {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-cli-')));
    const sock = path.join(dir, 's.sock');
    const cli = path.join(dir, 'cli', 'echan.js');
    mkdirSync(path.dirname(cli));
    writeFileSync(cli, '');
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, cli }));
    });
    await new Promise((resolve) => server.listen(sock, () => resolve(undefined)));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve(undefined))));
    return { sock, cli };
  }

  it('forwards the arguments to the running app’s echan CLI', async () => {
    const { sock: socket, cli } = await healthApp();
    const child = Object.assign(new EventEmitter(), {});
    const spawn = vi.fn(() => child);
    const done = forward(['cue', 'smile'], {
      socket,
      spawn: /** @type {any} */ (spawn),
      err: () => {},
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
    expect(spawn).toHaveBeenCalledWith(process.execPath, [cli, 'cue', 'smile'], {
      stdio: 'inherit',
    });
    child.emit('close', 1);
    expect(await done).toBe(1);
  });

  it('refuses a CLI path that is not an echan.js file the user owns', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-cli-')));
    mkdirSync(path.join(dir, 'cli'));
    const good = path.join(dir, 'cli', 'echan.js');
    writeFileSync(good, '');
    expect(trustedCli(good)).toBe(good);
    const other = path.join(dir, 'cli', 'evil.js');
    writeFileSync(other, '');
    const writable = path.join(dir, 'w', 'cli', 'echan.js');
    mkdirSync(path.dirname(writable), { recursive: true });
    writeFileSync(writable, '');
    chmodSync(writable, 0o666);
    for (const bad of [
      '--eval=require("child_process").exec("x")',
      'cli/echan.js',
      other,
      path.join(dir, 'cli', 'missing', 'echan.js'),
      writable,
      42,
      null,
    ])
      expect(trustedCli(bad)).toBeNull();
  });

  it('does not run a CLI path it does not trust', async () => {
    const sock = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-cli-'))), 's.sock');
    const server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, cli: '--eval=process.exit(9)' }));
    });
    await new Promise((resolve) => server.listen(sock, () => resolve(undefined)));
    cleanups.push(() => new Promise((resolve) => server.close(() => resolve(undefined))));
    const spawn = vi.fn();
    /** @type {string[]} */
    const err = [];
    expect(
      await forward(['ping'], {
        socket: sock,
        spawn: /** @type {any} */ (spawn),
        err: (s) => err.push(s),
      })
    ).toBe(1);
    expect(spawn).not.toHaveBeenCalled();
    expect(err[0]).toMatch(/untrusted CLI path/);
  });

  it('exits 3 with a fix when the app is not running', async () => {
    /** @type {string[]} */
    const err = [];
    expect(await forward(['ping'], { socket: '/none.sock', err: (s) => err.push(s) })).toBe(3);
    expect(err[0]).toMatch(/not running.*\nFix: /s);
  });
});
