// Real processes: the hook starts the daemon, the daemon asks a fake engine and plays through a
// fake player that writes what it hears to a file.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from '../../src/shared/client.js';
import { daemonSocketPath, readAuthToken } from '../../src/shared/paths.js';
import { fresh } from '../support.js';

const HOOK = path.resolve('hooks/echan/hook.js');
const RATE = 8000;

/** @type {http.Server} */
let engine;
/** @type {string[]} */
const asked = [];
let home = '';
let voiceDir = '';
let heard = '';

beforeAll(async () => {
  engine = http.createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    if (req.url === '/v1/models') return res.end('{"data":[]}');
    asked.push(JSON.parse(text).input);
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'x-sample-rate': String(RATE),
    });
    res.end(Buffer.alloc(RATE)); // 0.5 s of silence
  });
  await new Promise((r) => engine.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (engine.address()).port;
  const root = fresh();
  home = path.join(root, 'home');
  voiceDir = path.join(root, 'voice');
  heard = path.join(root, 'heard.pcm');
  const player = path.join(root, 'player.mjs');
  writeFileSync(
    player,
    "import { createWriteStream } from 'node:fs';\nprocess.stdin.pipe(createWriteStream(process.argv[2], { flags: 'a' }));\n"
  );
  const { mkdirSync } = await import('node:fs');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(voiceDir, { recursive: true });
  writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      voice: true,
      tts: {
        port,
        style: null,
        asr: null,
        verifyTakes: false,
        leadMs: 0,
        gapMs: 0,
        player: [process.execPath, player, heard],
      },
    })
  );
});

afterAll(async () => {
  const token = readAuthToken(home);
  await request({
    socketPath: daemonSocketPath({ env: { ...process.env, ECHAN_HOME: home }, token }),
    token,
    method: 'POST',
    path: '/v1/exit',
    json: {},
  }).catch(() => {});
  await new Promise((r) => engine.close(() => r(undefined)));
});

/** Runs the hook like a CLI would; resolves with how long it took. @param {unknown} payload */
function runHook(payload) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, '--harness', 'claude'], {
      env: { ...process.env, ECHAN_HOME: home, ECHAN_VOICE_DIR: voiceDir, KYOTEN_VOICE_TAGGER: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output, ms: performance.now() - started }));
    child.stdin.end(JSON.stringify(payload));
  });
}

/** @param {() => boolean} check @param {number} ms */
async function until(check, ms) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const stop = (/** @type {string} */ reply, /** @type {string} */ session) => ({
  hook_event_name: 'Stop',
  session_id: session,
  last_assistant_message: reply,
});

describe('hook → daemon → engine → player', () => {
  it('starts the daemon from the hook and speaks the reply', async () => {
    const first = /** @type {any} */ (await runHook(stop('おじさん、できたよ。', 'a')));
    expect(first.code).toBe(0);
    expect(first.output).toBe('');
    await until(() => existsSync(heard) && statSync(heard).size >= RATE, 10_000);
    expect(asked).toEqual(['おじさん、できたよ。']);
    const log = readFileSync(path.join(home, 'daemon.log'), 'utf8');
    expect(log).toMatch(/started \(pid \d+\)/);
    expect(log).toMatch(/claude stop: speaking/);
  }, 20_000);

  it('hands later events to the running daemon quickly', async () => {
    const next = /** @type {any} */ (await runHook(stop('つぎもがんばろうね。', 'b')));
    expect(next.code).toBe(0);
    // A node start plus one socket round trip; the daemon does the work afterwards.
    expect(next.ms).toBeLessThan(1500);
    await until(() => asked.length === 2, 10_000);
    expect(asked[1]).toBe('つぎもがんばろうね。');
    const token = readAuthToken(home);
    const status = await request({
      socketPath: daemonSocketPath({ env: { ...process.env, ECHAN_HOME: home }, token }),
      token,
      path: '/v1/status',
    });
    expect(status.json).toMatchObject({ ok: true, switches: { voice: true, avatar: false } });
  }, 20_000);
});

describe('shared daemon provider isolation', () => {
  it.each([true, false])(
    'keeps DSCC and Claude separate (DSCC first=%s)',
    async (first) => {
      const dir = fresh('ec-');
      const fixture = path.join(dir, 'claude.cjs');
      const script = `
      const model = process.argv[process.argv.indexOf('--model')+1];
      const deep = process.env.ANTHROPIC_BASE_URL === 'https://api.deepseek.com/anthropic';
      process.stdin.resume();
      process.stdin.on('end',()=>console.log(deep && model==='deepseek-flash'?'フラッシュだよ。':
        !deep && !process.env.DEEPSEEK_API_KEY && model==='haiku'?'ハイクだよ。':'送信先が違うよ。'));
    `;
      writeFileSync(fixture, script);
      writeFileSync(path.join(dir, 'claude'), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
      writeFileSync(path.join(dir, 'claude.cmd'), '@node "%~dp0claude.cjs" %*\r\n');
      writeFileSync(
        path.join(dir, 'config.json'),
        JSON.stringify({
          voice: true,
          tts: {
            port: /** @type {import('node:net').AddressInfo} */ (engine.address()).port,
            asr: null,
            verifyTakes: false,
            player: [process.execPath, '-e', 'process.stdin.resume()'],
          },
        })
      );
      const env = {
        ECHAN_HOME: dir,
        PATH: dir + path.delimiter + path.dirname(process.execPath),
        ...(process.platform === 'win32'
          ? {
              SystemRoot: process.env.SystemRoot,
              ComSpec: process.env.ComSpec,
              USERNAME: process.env.USERNAME,
            }
          : {}),
      };
      try {
        for (const [i, dscc] of [first, !first, first].entries()) {
          const before = asked.length;
          const raw = stop('テストの長い返信だよ。'.repeat(32), String(i));
          const standalone = i === 2;
          const child = spawn(
            process.execPath,
            [HOOK, ...(standalone ? ['--harness', 'claude', '--event', 'stop'] : [])],
            {
              env: {
                ...env,
                ...(standalone ? {} : { KYOTEN_AGENT: dscc ? 'dscc' : 'claude' }),
                ...(dscc
                  ? {
                      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
                      DEEPSEEK_API_KEY: 'fixture',
                    }
                  : {}),
              },
              stdio: ['pipe', 'ignore', 'ignore'],
            }
          );
          child.stdin.end(
            JSON.stringify(standalone ? raw : { event: 'stop', harness: 'claude', raw })
          );
          await until(() => asked.length > before, 5000);
          expect(asked[before]).toContain(dscc ? 'フラッシュだよ。' : 'ハイクだよ。');
        }
      } finally {
        const token = readAuthToken(dir);
        await request({
          socketPath: daemonSocketPath({ env, token }),
          token,
          method: 'POST',
          path: '/v1/exit',
          json: {},
        }).catch(() => {});
      }
    },
    20000
  );
});
