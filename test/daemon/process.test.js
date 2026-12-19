// Real processes: the hook starts the daemon, the daemon asks a fake engine and plays through a
// fake player that writes what it hears to a file.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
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

/** Runs the hook like a CLI would; resolves with how long it took. @param {unknown} payload @param {string[]} [args] */
function runHook(payload, args = []) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, '--harness', 'claude', ...args], {
      env: {
        ...process.env,
        ECHAN_HOME: home,
        ECHAN_VOICE_DIR: voiceDir,
        KYOTEN_VOICE_TAGGER: '',
        KYOTEN_AGENT: '',
        ANTHROPIC_BASE_URL: '',
      },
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

  it('speaks a fixed line for a PermissionRequest approval prompt', async () => {
    const result = /** @type {any} */ (
      await runHook(
        {
          hook_event_name: 'PermissionRequest',
          session_id: 'c',
          tool_name: 'Bash',
          tool_input: { command: 'git push origin main' },
        },
        ['--event', 'approval']
      )
    );
    expect(result.code).toBe(0);
    expect(result.output).toBe('');
    await until(() => asked.length === 3, 10_000);
    expect(asked[2]).toBe('おじさん、コマンドの許可待ちだよ。');
    const log = readFileSync(path.join(home, 'daemon.log'), 'utf8');
    expect(log).toMatch(/claude approval: speaking/);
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

describe('originating harness environment', () => {
  it('uses each hook PATH even when a different shell owns playback', async () => {
    const dir = fresh('ec-');
    const env = {
      ECHAN_HOME: dir,
      PATH: path.dirname(process.execPath),
      ...(process.platform === 'win32' && {
        SystemRoot: process.env.SystemRoot,
        ComSpec: process.env.ComSpec,
        USERNAME: process.env.USERNAME,
      }),
    };
    writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        voice: true,
        progress: true,
        tts: {
          port: /** @type {import('node:net').AddressInfo} */ (engine.address()).port,
          style: { tagger: 'agent', firstWaitMs: 5000 },
          spoken: { byHarness: { codex: 'gpt-6-sol' } },
          asr: null,
          verifyTakes: false,
          player: [process.execPath, '-e', 'process.stdin.resume()'],
        },
      })
    );
    try {
      // The first event boots playback with no harness executable on PATH.
      const starter = spawn(
        process.execPath,
        [HOOK, '--harness', 'claude', '--event', 'pre_tool'],
        { env }
      );
      starter.stdin.end('{}');
      await until(() => existsSync(path.join(dir, 'daemon.log')), 5000);
      // Codex can append the final item immediately after the hook returns.
      const transcript = path.join(dir, 'rollout.jsonl');
      writeFileSync(
        transcript,
        JSON.stringify({
          type: 'event_msg',
          payload: {
            turn_id: '1',
            type: 'item_completed',
            item: {
              type: 'AgentMessage',
              phase: 'commentary',
              id: 'm',
              content: [{ type: 'Text', text: '進捗だよ。' }],
            },
          },
        }) + '\n'
      );
      const offset = asked.length;
      const progress = spawn(
        process.execPath,
        [HOOK, '--harness', 'codex', '--event', 'post_tool'],
        { env }
      );
      progress.stdin.end(JSON.stringify({ turn_id: '1', transcript_path: transcript }));
      await once(progress, 'close');
      appendFileSync(transcript, '{"type":"event_msg","payload":{"type":"task_complete"}}\n');
      await until(
        () => readFileSync(path.join(dir, 'daemon.log'), 'utf8').includes('codex post_tool:'),
        5000
      );
      expect(readFileSync(path.join(dir, 'daemon.log'), 'utf8')).toContain(
        'codex post_tool: speaking'
      );
      await until(() => asked.length > offset, 5000);
      expect(asked[offset]).toContain('進捗だよ。');
      for (const [i, harness] of ['dsh', 'codex', 'claude', 'agy', 'dsh', 'claude'].entries()) {
        const bin = fresh('ec-bin-');
        const expected = ['公式版', 'ルナの代わり', 'ハイク', 'ヘリウム', '別の公式版', '短文'][i];
        const script = `
          let text='';
          process.stdin.on('data',b=>text+=b).on('end',()=>{
            if(process.env.SOURCE_MARKER!=='${i}' || process.env.KYOTEN_VOICE_TAGGER!=='1')process.exit(1);
            const output='${expected}だよ。';
            if ('${harness}'==='dsh'){
              const input=JSON.parse(text);
              if(input.main?.model!=='qwen'||input.main.provider!=='splash'||!process.argv.includes('web'))process.exit(2);
              console.log(JSON.stringify({output}));
            } else if(text.startsWith('Pick the best')) console.log('1 [囁き]\\n2 [囁き]');
            else if (process.argv.includes('${{ claude: 'haiku', codex: 'gpt-6-sol', agy: 'gemini-4-helium-low', dsh: '' }[harness]}')) console.log(output);
          });`;
        writeFileSync(path.join(bin, harness), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
        writeFileSync(path.join(bin, 'cli.cjs'), script);
        writeFileSync(path.join(bin, harness + '.cmd'), '@node "%~dp0cli.cjs" %*\r\n');
        const raw = {
          ...stop(i === 5 ? '短文だよ。次だよ。' : 'テストの長い返信だよ。'.repeat(32), String(i)),
          ...(harness === 'dsh' && {
            dsh_native: true,
            dsh_model: { profile: 'web', provider: 'splash', model: 'qwen' },
          }),
        };
        const before = asked.length;
        const child = spawn(process.execPath, [HOOK, '--harness', harness, '--event', 'stop'], {
          env: { ...env, PATH: bin + path.delimiter + env.PATH, SOURCE_MARKER: String(i) },
        });
        child.stdin.end(JSON.stringify(i % 2 ? { event: 'stop', harness, raw } : raw));
        await until(() => asked.length > before, 8000);
        expect(asked[before]).toContain(i === 5 ? '[囁き]短文' : expected + 'だよ。');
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
  }, 30000);
});

it('binds the first summary writer to the migrated voice settings', async () => {
  const dir = fresh('ec-');
  const legacy = fresh('voice-');
  const env = {
    ECHAN_HOME: dir,
    ECHAN_VOICE_DIR: legacy,
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' && {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      USERNAME: process.env.USERNAME,
    }),
  };
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ voice: true }));
  writeFileSync(
    path.join(legacy, 'config.json'),
    JSON.stringify({
      port: /** @type {import('node:net').AddressInfo} */ (engine.address()).port,
      style: {
        command: [process.execPath, '-e', "process.stdin.resume();console.log('移行できたよ。')"],
      },
      player: [process.execPath, '-e', 'process.stdin.resume()'],
      asr: null,
      verifyTakes: false,
    })
  );
  const before = asked.length;
  try {
    const child = spawn(process.execPath, [HOOK, '--harness', 'claude'], { env });
    child.stdin.end(JSON.stringify(stop('古い設定を使う長い返信だよ。'.repeat(30), 'migration')));
    await until(() => asked.length > before, 8000);
    expect(asked[before]).toContain('移行できたよ。');
    expect(existsSync(path.join(legacy, 'config.json.migrated'))).toBe(true);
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
}, 15000);

it('starts the daemon from a PermissionRequest approval hook', async () => {
  const dir = fresh('ec-');
  const env = {
    ECHAN_HOME: dir,
    PATH: path.dirname(process.execPath),
    ...(process.platform === 'win32' && {
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      USERNAME: process.env.USERNAME,
    }),
  };
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      voice: true,
      tts: {
        port: /** @type {import('node:net').AddressInfo} */ (engine.address()).port,
        style: null,
        asr: null,
        verifyTakes: false,
        player: [process.execPath, '-e', 'process.stdin.resume()'],
      },
    })
  );
  const before = asked.length;
  try {
    const child = spawn(process.execPath, [HOOK, '--harness', 'claude', '--event', 'approval'], {
      env,
    });
    child.stdin.end(
      JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'a', tool_name: 'Write' })
    );
    await once(child, 'close');
    await until(() => asked.length > before, 8000);
    expect(asked[before]).toBe('おじさん、ファイル編集の許可待ちだよ。');
    expect(readFileSync(path.join(dir, 'daemon.log'), 'utf8')).toContain(
      'claude approval: speaking'
    );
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
}, 15000);
