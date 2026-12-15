// Real processes: the hook starts the daemon, the daemon asks a fake engine and plays through a
// fake player that writes what it hears to a file.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request } from '../../src/shared/client.js';
import { daemonSocketPath, readAuthToken } from '../../src/shared/paths.js';
import { setup } from '../../cli/setup.js';
import { fresh } from '../support.js';

const HOOK = path.resolve('hooks/echan/hook.js');
const RATE = 8000;

/** @type {http.Server} */
let engine;
let enginePort = 0;
/** @type {string[]} */
const asked = [];
let home = '';
let voiceDir = '';
let heard = '';
let playerPath = '';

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
  enginePort = /** @type {import('node:net').AddressInfo} */ (engine.address()).port;
  const root = fresh();
  home = path.join(root, 'home');
  voiceDir = path.join(root, 'voice');
  heard = path.join(root, 'heard.pcm');
  const player = path.join(root, 'player.mjs');
  playerPath = player;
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
        port: enginePort,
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

describe('legacy voice config migration', () => {
  /**
   * Starts a real daemon on [home]'s socket and waits until it answers status.
   * @param {NodeJS.ProcessEnv} env
   * @param {string} dir
   */
  async function startDaemon(env, dir) {
    const daemon = spawn(process.execPath, [path.resolve('src/daemon/main.js')], {
      env,
      stdio: 'ignore',
    });
    let exited = false;
    const daemonExit = new Promise((resolve) =>
      daemon.once('exit', () => {
        exited = true;
        resolve(undefined);
      })
    );
    const tokenDeadline = Date.now() + 10_000;
    while (!existsSync(path.join(dir, 'auth.token')) && Date.now() < tokenDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const token = readAuthToken(dir);
    if (!token) throw new Error('daemon did not create auth.token');
    const socketPath = daemonSocketPath({ env, token });
    let pid = 0;
    const deadline = Date.now() + 10_000;
    while (!pid && Date.now() < deadline) {
      try {
        const res = await request({ socketPath, path: '/v1/status', token });
        if (res.status === 200 && typeof res.json?.pid === 'number') pid = res.json.pid;
      } catch {
        // not listening yet
      }
      if (!pid) await new Promise((r) => setTimeout(r, 25));
    }
    if (!pid) throw new Error('daemon did not listen');
    /** Waits briefly for the daemon to exit; kills it in cleanup. */
    const waitGone = async () => {
      await Promise.race([
        daemonExit,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('daemon is still running')), 5000)
        ),
      ]);
      return exited;
    };
    const kill = async () => {
      if (!exited) daemon.kill();
      await daemonExit;
    };
    return { pid, token, socketPath, waitGone, kill };
  }

  /** @param {string} root @param {string} voiceDir2 @param {NodeJS.ProcessEnv} env */
  async function prepare(root, voiceDir2, env) {
    const home2 = path.join(root, 'home');
    mkdirSync(home2, { recursive: true, mode: 0o700 });
    mkdirSync(voiceDir2, { recursive: true });
    const fullEnv = { ...env, ECHAN_HOME: home2, ECHAN_VOICE_DIR: voiceDir2 };
    const daemon = await startDaemon(fullEnv, home2);
    return { home: home2, env: fullEnv, daemon, legacy: path.join(voiceDir2, 'config.json') };
  }

  it('stops the daemon when the voice CLI migrates the legacy config', async () => {
    const root = fresh();
    const prepared = await prepare(root, path.join(root, 'voice'), process.env);
    try {
      writeFileSync(prepared.legacy, JSON.stringify({ model: 'irodori-tts-v5', voice: 'echan' }));
      const cli = spawn(process.execPath, [path.resolve('cli/echan.js'), 'voice', 'help'], {
        env: prepared.env,
        stdio: 'ignore',
      });
      const code = await new Promise((resolve, reject) => {
        cli.once('error', reject);
        cli.once('exit', (value) => resolve(value));
      });
      expect(code).toBe(0);
      expect(await prepared.daemon.waitGone()).toBe(true);
      expect(
        JSON.parse(readFileSync(path.join(prepared.home, 'config.json'), 'utf8')).tts
      ).toMatchObject({
        model: 'irodori-tts-v5',
        voice: 'echan',
      });
      expect(existsSync(prepared.legacy)).toBe(false);
      expect(existsSync(`${prepared.legacy}.migrated`)).toBe(true);
    } finally {
      await prepared.daemon.kill();
    }
  }, 30_000);

  it('stops the daemon before say.js migrates and speaks', async () => {
    const root = fresh();
    const voiceDir2 = path.join(root, 'voice');
    const prepared = await prepare(root, voiceDir2, process.env);
    try {
      const heardSay = path.join(root, 'heard-say.pcm');
      writeFileSync(
        prepared.legacy,
        JSON.stringify({
          model: 'irodori-tts-v5',
          voice: 'echan',
          port: enginePort,
          style: null,
          asr: null,
          verifyTakes: false,
          leadMs: 0,
          gapMs: 0,
          player: [process.execPath, playerPath, heardSay],
        })
      );
      const job = path.join(root, 'job.json');
      writeFileSync(job, JSON.stringify({ requests: ['テスト。'], harness: 'claude' }));
      const before = asked.length;
      const say = spawn(process.execPath, [path.resolve('src/voice/say.js'), job], {
        env: prepared.env,
        stdio: 'ignore',
      });
      const code = await new Promise((resolve, reject) => {
        say.once('error', reject);
        say.once('exit', (value) => resolve(value));
      });
      expect(code).toBe(0);
      expect(await prepared.daemon.waitGone()).toBe(true);
      expect(existsSync(prepared.legacy)).toBe(false);
      expect(asked.length).toBeGreaterThan(before);
      expect(existsSync(heardSay)).toBe(true);
    } finally {
      await prepared.daemon.kill();
    }
  }, 30_000);

  it('stops the daemon before setup migrates the legacy config', async () => {
    const root = fresh();
    const voiceDir2 = path.join(root, 'src', 'voice');
    const prepared = await prepare(root, voiceDir2, process.env);
    const previous = process.env.ECHAN_HOME;
    process.env.ECHAN_HOME = prepared.home;
    try {
      writeFileSync(prepared.legacy, JSON.stringify({ model: 'irodori-tts-v5', voice: 'echan' }));
      const result = await setup({
        root,
        installFile: path.join(root, 'install.json'),
        configFile: path.join(prepared.home, 'config.json'),
        stateFile: path.join(prepared.home, 'state.json'),
        modelDir: root,
        has: () => true,
        resolve: () => {
          throw new Error('no electron');
        },
      });
      expect(result.migratedVoice).toBe(true);
      expect(await prepared.daemon.waitGone()).toBe(true);
      expect(
        JSON.parse(readFileSync(path.join(prepared.home, 'config.json'), 'utf8')).tts
      ).toMatchObject({
        model: 'irodori-tts-v5',
        voice: 'echan',
      });
      expect(existsSync(prepared.legacy)).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.ECHAN_HOME;
      else process.env.ECHAN_HOME = previous;
      await prepared.daemon.kill();
    }
  }, 30_000);
});
