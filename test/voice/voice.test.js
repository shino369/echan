import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { DEFAULTS, OWN_VOICE_NAME, loadConfig } from '../../src/voice/config.js';
import {
  applyAsrConfig,
  applyModelConfig,
  applyVoiceConfig,
  applyVoicePreset,
  asrLines,
  candidateRequests,
  changeAsr,
  changeVoice,
  checkSpeechVersion,
  engineArgs,
  engineErrorDetail,
  importArgs,
  importOutPath,
  isHaasV15Model,
  localArgs,
  modelPresetLines,
  parseImportArgs,
  parseModelOptions,
  pickArgs,
  reloadEngine,
  startEngine,
  startLocalTagger,
  statusLines,
  voicePresetLines,
  stopEngine,
  stopEngineAndWait,
  stopSpeechEngine,
  wavFile,
  withEngineLock,
} from '../../src/voice/voice.js';
import { fresh } from '../support.js';

const config = {
  ...DEFAULTS,
  engine: /** @type {'drama'} */ ('drama'),
  speech: '/bin/speech',
  model: '/m/drama.gguf',
  voiceFile: '/plug/voices/echan.voice.gguf',
  tagger: {
    ...DEFAULTS.tagger,
    local: { ...DEFAULTS.tagger.local, model: '/m/qwen.gguf' },
  },
};

const irodoriConfig = {
  ...config,
  engine: /** @type {'irodori'} */ ('irodori'),
  model: 'irodori-tts-mf',
  voiceFile: '/plug/voices/echan-irodori.voice.gguf',
};

describe('engineArgs', () => {
  test('should serve the model and the check ASR on loopback with the voice file when it exists', () => {
    expect(engineArgs(config, true)).toEqual([
      '/bin/speech',
      [
        'serve',
        '/m/drama.gguf',
        'haas-ja-v1.5',
        '--host',
        '127.0.0.1',
        '--port',
        '8199',
        '--add-voice',
        'echan=/plug/voices/echan.voice.gguf',
      ],
    ]);
  });

  test('should serve no ASR when the check is off', () => {
    expect(engineArgs({ ...config, asr: null }, true)[1]).toEqual([
      'serve',
      '/m/drama.gguf',
      '--host',
      '127.0.0.1',
      '--port',
      '8199',
      '--add-voice',
      'echan=/plug/voices/echan.voice.gguf',
    ]);
  });

  test('should serve without a voice before voice.js make', () => {
    expect(engineArgs(config, false)[1]).not.toContain('--add-voice');
  });

  test('should pass --device when configured and keep catalog model names verbatim', () => {
    expect(engineArgs({ ...irodoriConfig, device: 'cpu' }, true)).toEqual([
      '/bin/speech',
      [
        'serve',
        'irodori-tts-mf',
        'haas-ja-v1.5',
        '--host',
        '127.0.0.1',
        '--port',
        '8199',
        '--device',
        'cpu',
        '--add-voice',
        'echan=/plug/voices/echan-irodori.voice.gguf',
      ],
    ]);
  });
});

describe('localArgs', () => {
  test('should start llama-server on loopback at the port of tagger.local.url', () => {
    expect(localArgs(config)).toEqual([
      'llama-server',
      ['-m', '/m/qwen.gguf', '--host', '127.0.0.1', '--port', '8198', '-c', '8192'],
    ]);
  });

  test('should refuse a non-loopback url', () => {
    const remote = {
      ...config,
      tagger: {
        ...config.tagger,
        local: { ...config.tagger.local, url: 'http://10.0.0.2:8198' },
      },
    };
    expect(() => localArgs(remote)).toThrow(/loopback/);
  });
});

describe('startEngine', () => {
  test('should do nothing when the engine already answers', async () => {
    const spawn = vi.fn();
    const out = await startEngine(config, {
      up: async () => true,
      spawn,
      writePid: vi.fn(),
      exists: () => true,
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toMatch(/already up/);
    expect(spawn).not.toHaveBeenCalled();
  });

  test('should spawn detached, record the pid, and wait until it answers', async () => {
    const child = { pid: 4321, unref: vi.fn() };
    const spawn = vi.fn(() => child);
    const writePid = vi.fn();
    let calls = 0;
    const up = async () => ++calls > 2;
    const out = await startEngine(config, {
      up,
      spawn,
      writePid,
      exists: () => true,
      pollMs: 1,
      deadlineMs: 1000,
    });
    expect(spawn).toHaveBeenCalledWith(
      '/bin/speech',
      expect.any(Array),
      expect.objectContaining({ detached: true })
    );
    expect(writePid).toHaveBeenCalledWith('server.pid', 4321);
    expect(child.unref).toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toMatch(/up/);
  });

  test('should report a timeout when the engine never answers', async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 1,
      unref: vi.fn(),
      kill: vi.fn(() => {
        setImmediate(() => child.emit('exit', null, 'SIGKILL'));
        return true;
      }),
    });
    const out = await startEngine(config, {
      up: async () => false,
      spawn: vi.fn(() => child),
      writePid: vi.fn(),
      exists: () => true,
      pollMs: 1,
      deadlineMs: 5,
    });
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/did not answer/);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  test('should tell the user to make a voice when the voice file is missing', async () => {
    const out = await startEngine(config, {
      up: async () => true,
      spawn: vi.fn(),
      writePid: vi.fn(),
      exists: () => false,
    });
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toMatch(/voice\.js make/);
  });

  test('should report a spawn error instead of reporting the engine up', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() });
    const promise = startEngine(config, {
      up: async () => false,
      spawn: vi.fn(() => child),
      writePid: vi.fn(),
      exists: () => true,
      pollMs: 1,
      deadlineMs: 100,
    });
    setTimeout(() => child.emit('error', new Error('spawn speech ENOENT')), 0);
    const out = await promise;
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/engine could not start \(spawn speech ENOENT\)/);
  });

  test('should report an engine that exits before answering', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() });
    const promise = startEngine(config, {
      up: async () => false,
      spawn: vi.fn(() => child),
      writePid: vi.fn(),
      exists: () => true,
      pollMs: 1,
      deadlineMs: 100,
    });
    setTimeout(() => child.emit('exit', 2, null), 0);
    const out = await promise;
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/engine exited \(2\)/);
  });
});

describe('stopEngine', () => {
  test('should stop playback, then the engine and local tagger only if they are ours', () => {
    const stop = vi.fn();
    const claim = vi.fn();
    stopEngine('/state', { stop, claim });
    expect(claim).toHaveBeenCalledWith('/state');
    expect(stop.mock.calls.map((c) => c[0])).toEqual([
      path.join('/state', 'say.pid'),
      path.join('/state', 'server.pid'),
      path.join('/state', 'tagger.pid'),
    ]);
    expect(stop.mock.calls[1][1]).toEqual({ say: ['speech'] });
    expect(stop.mock.calls[2][1]).toEqual({ say: ['llama-server'] });
  });
});

describe('stopEngineAndWait', () => {
  /** A fake clock: sleep advances time at once, so the polling loop is deterministic. */
  const clock = () => {
    let t = 0;
    return {
      now: () => t,
      sleep: async (/** @type {number} */ ms) => {
        t += ms;
      },
    };
  };

  test('should stop the engine and return true once the port stops answering', async () => {
    const stop = vi.fn();
    const up = vi.fn(async () => up.mock.calls.length < 3);
    expect(
      await stopEngineAndWait(irodoriConfig, '/state', {
        stop,
        up,
        pollMs: 2,
        deadlineMs: 10,
        ...clock(),
      })
    ).toBe(true);
    expect(stop).toHaveBeenCalledWith('/state');
    expect(up).toHaveBeenCalledTimes(3);
  });

  test('should return true at once when the engine is already down', async () => {
    const up = vi.fn(async () => false);
    expect(
      await stopEngineAndWait(irodoriConfig, '/state', {
        stop: vi.fn(),
        up,
        pollMs: 1,
        deadlineMs: 500,
      })
    ).toBe(true);
    expect(up).toHaveBeenCalledTimes(1);
  });

  test('should return false when the engine keeps answering past the deadline', async () => {
    const up = vi.fn(async () => true);
    expect(
      await stopEngineAndWait(irodoriConfig, '/state', {
        stop: vi.fn(),
        up,
        pollMs: 2,
        deadlineMs: 10,
        ...clock(),
      })
    ).toBe(false);
    // Polls at t = 0, 2, 4, 6, 8, 10; the next check sees the deadline reached.
    expect(up).toHaveBeenCalledTimes(6);
  });

  test('should fall back to the default deadline when stopTimeoutMs is not a number', async () => {
    let calls = 0;
    const up = vi.fn(async () => {
      if (++calls > 80) throw new Error('kept polling after the deadline');
      return true;
    });
    const config = { ...irodoriConfig, stopTimeoutMs: /** @type {any} */ ('soon') };
    expect(await stopEngineAndWait(config, '/state', { stop: vi.fn(), up, ...clock() })).toBe(
      false
    );
    // The 15 s default: polls at t = 0, 200, ..., 15000.
    expect(up).toHaveBeenCalledTimes(76);
  });

  test('should default to stopEngine and engineUp on config.port', async () => {
    const state = fresh();
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === '/v1/models' ? 200 : 404);
      res.end('{"data":[]}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const stopServer = () => {
      server.close();
      server.closeAllConnections();
    };
    setTimeout(stopServer, 30);
    try {
      expect(
        await stopEngineAndWait({ ...irodoriConfig, port }, state, { pollMs: 5, deadlineMs: 3000 })
      ).toBe(true);
      // The default stopEngine claimed a playback generation in the state folder.
      expect(existsSync(path.join(state, 'generation'))).toBe(true);
    } finally {
      if (server.listening) stopServer();
    }
  });
});

describe('voice.js off (CLI)', () => {
  const VOICE = fileURLToPath(new URL('../../src/voice/voice.js', import.meta.url));

  /** A fake engine that answers /v1/models on an ephemeral loopback port. */
  async function fakeEngine() {
    const server = http.createServer((req, res) => {
      res.writeHead(req.url === '/v1/models' ? 200 : 404, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    return { server, port: /** @type {import('node:net').AddressInfo} */ (server.address()).port };
  }

  /**
   * Spawns `voice.js off` against an isolated data folder.
   * @param {number} port @param {number} stopTimeoutMs
   */
  function startOff(port, stopTimeoutMs) {
    const home = fresh();
    const voiceDir = fresh();
    writeFileSync(path.join(home, 'config.json'), JSON.stringify({ tts: { port, stopTimeoutMs } }));
    const child = spawn(process.execPath, [VOICE, 'off'], {
      env: { ...process.env, ECHAN_HOME: home, ECHAN_VOICE_DIR: voiceDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    return new Promise((resolve) => {
      child.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });
  }

  test('should exit 0 once the engine stops answering', async () => {
    const { server, port } = await fakeEngine();
    const done = startOff(port, 3000);
    setTimeout(() => {
      server.close();
      server.closeAllConnections();
    }, 50);
    expect(await done).toEqual({ code: 0, out: 'engine and playback stopped', err: '' });
  });

  test('should exit 1 with a Fix line while the engine still answers', async () => {
    const { server, port } = await fakeEngine();
    try {
      const result = await startOff(port, 150);
      expect(result.code).toBe(1);
      expect(result.out).toBe('');
      expect(result.err).toContain(`still answers on port ${port}`);
      expect(result.err).toContain('Fix: ');
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

describe('stopSpeechEngine and reloadEngine', () => {
  test('should stop only playback and speech serve, leaving local tagger running', () => {
    const stop = vi.fn();
    const claim = vi.fn();
    stopSpeechEngine('/state', { stop, claim });
    expect(claim).toHaveBeenCalledWith('/state');
    expect(stop.mock.calls.map((c) => c[0])).toEqual([
      path.join('/state', 'say.pid'),
      path.join('/state', 'server.pid'),
    ]);
    expect(stop.mock.calls[1][1]).toEqual({ say: ['speech'] });
  });

  test('should wait for the old server to stop answering before starting the new model', async () => {
    const stop = vi.fn();
    const claim = vi.fn();
    const spawn = vi.fn(() => ({ pid: 5555, unref: vi.fn() }));
    const writePid = vi.fn();
    const states = [true, true, false, false, true];
    let idx = 0;
    const up = vi.fn(async () => states[Math.min(idx++, states.length - 1)]);

    const out = await reloadEngine(irodoriConfig, '/state', {
      up,
      spawn,
      writePid,
      exists: () => true,
      stop,
      claim,
      pollMs: 1,
      stopDeadlineMs: 500,
      deadlineMs: 500,
    });
    expect(stop.mock.calls.map((c) => c[0])).toEqual([
      path.join('/state', 'say.pid'),
      path.join('/state', 'server.pid'),
    ]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ ok: true, message: 'engine up on port 8199' });
  });

  test('should abort reload without spawning if the old server never releases the port', async () => {
    const spawn = vi.fn();
    const out = await reloadEngine(irodoriConfig, '/state', {
      up: async () => true,
      spawn,
      writePid: vi.fn(),
      exists: () => true,
      stop: vi.fn(),
      claim: vi.fn(),
      pollMs: 1,
      stopDeadlineMs: 10,
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(out).toEqual({ ok: false, message: expect.stringMatching(/did not stop/) });
  });
});

describe('withEngineLock', () => {
  test('keeps a concurrent command out through replacement and restoration startup', async () => {
    const dir = fresh();
    let release = () => {};
    const running = withEngineLock(
      dir,
      () =>
        new Promise((resolve) => {
          release = () => resolve(undefined);
        })
    );
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
    const waiting = vi.fn(async () => {});
    const next = withEngineLock(dir, waiting, { pollMs: 1 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(waiting).not.toHaveBeenCalled();
    } finally {
      time.mockRestore();
      release();
      await Promise.all([running, next]);
    }
  });

  test('runs engine commands one at a time and releases the lock', async () => {
    const dir = fresh();
    /** @type {string[]} */
    const order = [];
    /** @type {() => void} */
    let release = () => {};
    const first = withEngineLock(dir, async () => {
      order.push('reload start');
      await new Promise((r) => (release = () => r(undefined)));
      order.push('reload end');
    });
    const second = withEngineLock(dir, async () => order.push('on'), { pollMs: 5 });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['reload start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['reload start', 'reload end', 'on']);
    expect(existsSync(path.join(dir, 'engine.lock'))).toBe(false);
  });

  test('takes over a stale lock and releases after a failure', async () => {
    const dir = fresh();
    const lock = path.join(dir, 'engine.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 10 * 60 * 1000);
    utimesSync(lock, old, old);
    expect(await withEngineLock(dir, async () => 'ran', { pollMs: 5 })).toBe('ran');
    await expect(
      withEngineLock(dir, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(existsSync(lock)).toBe(false);
  });
});

describe('startLocalTagger', () => {
  test('should skip spawning when the local tagger already answers', async () => {
    const spawn = vi.fn();
    const writePid = vi.fn();
    const out = await startLocalTagger(config, {
      up: async () => true,
      spawn,
      writePid,
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(writePid).not.toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toMatch(/already up/);
  });

  test('should spawn llama-server detached and record tagger.pid when down', async () => {
    const child = { pid: 7777, unref: vi.fn() };
    const spawn = vi.fn(() => child);
    const writePid = vi.fn();
    let calls = 0;
    const out = await startLocalTagger(config, {
      up: async () => ++calls > 1,
      spawn,
      writePid,
      pollMs: 1,
      deadlineMs: 100,
    });
    expect(spawn).toHaveBeenCalledWith(
      'llama-server',
      expect.arrayContaining(['-m', '/m/qwen.gguf']),
      expect.objectContaining({ detached: true })
    );
    expect(writePid).toHaveBeenCalledWith('tagger.pid', 7777);
    expect(child.unref).toHaveBeenCalled();
    expect(out).toMatchObject({ ok: true });
    expect(out.message).toMatch(/local tagger up/);
  });

  test('should report a spawn error instead of reporting the tagger up', async () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    const writePid = vi.fn();
    const promise = startLocalTagger(config, {
      up: async () => false,
      spawn: vi.fn(() => child),
      writePid,
      pollMs: 1,
      deadlineMs: 100,
    });
    setTimeout(() => child.emit('error', new Error('spawn llama-server ENOENT')), 0);
    const out = await promise;
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/local tagger could not start \(spawn llama-server ENOENT\)/);
    expect(writePid).not.toHaveBeenCalled();
  });

  test('should report a local tagger that exits before answering', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 7777, unref: vi.fn() });
    const promise = startLocalTagger(config, {
      up: async () => false,
      spawn: vi.fn(() => child),
      writePid: vi.fn(),
      pollMs: 1,
      deadlineMs: 100,
    });
    setTimeout(() => child.emit('exit', 2, null), 0);
    const out = await promise;
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/local tagger exited \(2\)/);
  });

  test('should report a local tagger that never answers', async () => {
    const out = await startLocalTagger(config, {
      up: async () => false,
      spawn: vi.fn(() => ({ pid: 7777, unref() {} })),
      writePid: vi.fn(),
      pollMs: 1,
      deadlineMs: 5,
    });
    expect(out).toMatchObject({ ok: false });
    expect(out.message).toMatch(/local tagger did not answer/);
  });
});

describe('statusLines', () => {
  test('should say which tagger runs and whether a key was found, never the key', () => {
    const lines = statusLines(config, {
      up: true,
      key: 'secret-key',
      voiceFile: true,
    }).join('\n');
    expect(lines).toMatch(/engine: up/);
    expect(lines).toMatch(/tagger: jev \(key found\)/);
    expect(lines).not.toContain('secret-key');
  });

  test('should show the agy model when tagger is agy', () => {
    const agyConfig = { ...config, style: { ...config.style, tagger: 'agy' } };
    const lines = statusLines(/** @type {any} */ (agyConfig), {
      up: true,
      key: null,
      voiceFile: true,
    }).join('\n');
    expect(lines).toMatch(/tagger: agy \(gemini-4-helium-low\)/);
  });

  test('should show the agent fallback without a key', () => {
    const lines = statusLines(config, {
      up: false,
      key: null,
      voiceFile: false,
    }).join('\n');
    expect(lines).toMatch(/engine: down/);
    expect(lines).toMatch(/tagger: agent \(jev has no key/);
    expect(lines).toMatch(/voice file: missing/);
  });

  test('should show tags off when style is null', () => {
    expect(
      statusLines({ ...config, style: null }, { up: true, key: null, voiceFile: true }).join('\n')
    ).toMatch(/tagger: off/);
  });

  test('should show jev off and the active spoken writer when jev is false', () => {
    const offCfg = {
      ...config,
      jev: false,
      style: { ...config.style, tagger: 'agent' },
      spoken: { writer: 'agent' },
    };
    const lines = statusLines(/** @type {any} */ (offCfg), {
      up: true,
      key: null,
      voiceFile: true,
    }).join('\n');
    expect(lines).toMatch(/tagger: agent \(jev off: all speech rewritten by agent\)/);
  });

  test('should display the resolved engine family, steps, and optional device', () => {
    const lines = statusLines(
      {
        ...irodoriConfig,
        irodori: { ...DEFAULTS.irodori, steps: 40 },
        device: 'Vulkan0',
      },
      { up: true, key: null, voiceFile: true }
    ).join('\n');
    expect(lines).toContain('engine: up (port 8199, irodori-tts-mf, irodori, steps=40, Vulkan0)');
  });

  test('should show the codec decoder of a PDD model', () => {
    const lines = statusLines(
      {
        ...irodoriConfig,
        model: 'irodori-tts-v5-pdd4',
        irodori: { ...DEFAULTS.irodori, codecDecoder: 'w768-48k' },
      },
      { up: true, key: null, voiceFile: true }
    ).join('\n');
    expect(lines).toContain(
      'engine: up (port 8199, irodori-tts-v5-pdd4, irodori, decoder=w768-48k)'
    );
  });

  test('should hide the options the model refuses', () => {
    const withDecoder = statusLines(
      {
        ...irodoriConfig,
        model: 'irodori-tts-v5',
        irodori: { ...DEFAULTS.irodori, codecDecoder: 'w384-48k' },
      },
      { up: true, key: null, voiceFile: true }
    ).join('\n');
    expect(withDecoder).not.toContain('decoder=');
    const withSteps = statusLines(
      {
        ...irodoriConfig,
        model: 'irodori-tts-v5-pdd4',
        irodori: { ...DEFAULTS.irodori, steps: 16 },
      },
      { up: true, key: null, voiceFile: true }
    ).join('\n');
    expect(withSteps).not.toContain('steps=');
  });
});

describe('wavFile', () => {
  test('should wrap 16-bit mono PCM in a 44-byte WAVE header', () => {
    const wav = wavFile(Buffer.alloc(8), 44100);
    expect(wav.length).toBe(52);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(44);
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(44100);
    expect(wav.readUInt32LE(28)).toBe(88200);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(8);
  });
});

describe('candidateRequests', () => {
  test('should ask for six takes of the line with the caption, no voice, seeds 1 to 6', () => {
    const out = candidateRequests(config);
    expect(out).toHaveLength(6);
    expect(out[0]).toEqual({
      input: `[${config.make.caption}]${config.make.line}`,
      voice: 'none',
      seed: 1,
      response_format: 'pcm',
    });
    expect(out[5].seed).toBe(6);
  });

  test('should pass caption in instructions (and optional steps) for Irodori-TTS', () => {
    const out = candidateRequests({
      ...irodoriConfig,
      irodori: { ...DEFAULTS.irodori, steps: 16 },
    });
    expect(out).toHaveLength(6);
    expect(out[0]).toEqual({
      input: irodoriConfig.make.line,
      instructions: irodoriConfig.make.caption,
      voice: 'none',
      seed: 1,
      response_format: 'pcm',
      steps: 16,
    });
    expect(candidateRequests(irodoriConfig)[0]).not.toHaveProperty('steps');
  });

  test('should send the caption as voice_caption on Irodori-TTS v5', () => {
    const out = candidateRequests({
      ...irodoriConfig,
      model: 'irodori-tts-v5',
      irodori: { ...DEFAULTS.irodori, steps: 40 },
    });
    expect(out[0]).toEqual({
      input: irodoriConfig.make.line,
      voice_caption: irodoriConfig.make.caption,
      voice: 'none',
      seed: 1,
      response_format: 'pcm',
      steps: 40,
    });
    expect(out[0]).not.toHaveProperty('instructions');
  });

  test('should pass the codec decoder to candidate requests for a PDD model', () => {
    const out = candidateRequests({
      ...irodoriConfig,
      model: 'irodori-tts-v5-pdd4',
      irodori: { ...DEFAULTS.irodori, codecDecoder: 'w768-48k' },
    });
    expect(out[0]).toEqual({
      input: irodoriConfig.make.line,
      voice_caption: irodoriConfig.make.caption,
      voice: 'none',
      seed: 1,
      response_format: 'pcm',
      codec_decoder: 'w768-48k',
    });
  });

  test('should withhold options the model refuses', () => {
    const pddWithSteps = candidateRequests({
      ...irodoriConfig,
      model: 'irodori-tts-v5-pdd4',
      irodori: { ...DEFAULTS.irodori, steps: 16 },
    });
    expect(pddWithSteps[0]).not.toHaveProperty('steps');
    expect(pddWithSteps[0]).not.toHaveProperty('codec_decoder');
    const v5WithDecoder = candidateRequests({
      ...irodoriConfig,
      model: 'irodori-tts-v5',
      irodori: { ...DEFAULTS.irodori, codecDecoder: 'w384-48k' },
    });
    expect(v5WithDecoder[0]).not.toHaveProperty('codec_decoder');
  });
});

describe('pickArgs', () => {
  test('should build the voice file from the picked take with its transcript', () => {
    expect(pickArgs(config, 4)).toEqual([
      '/bin/speech',
      [
        'voice',
        '/m/drama.gguf',
        path.join('/plug/voices', 'candidates', 'take-4.wav'),
        '--transcript',
        config.make.line,
        '/plug/voices/echan.voice.gguf',
      ],
    ]);
  });

  test('should refuse a pick outside 1 to 6', () => {
    expect(() => pickArgs(config, 7)).toThrow(/1 to 6/);
    expect(() => pickArgs(config, Number.NaN)).toThrow(/1 to 6/);
  });

  test('should omit --transcript when picking a take for Irodori-TTS', () => {
    expect(pickArgs(irodoriConfig, 2)).toEqual([
      '/bin/speech',
      [
        'voice',
        'irodori-tts-mf',
        path.join('/plug/voices', 'candidates', 'take-2.wav'),
        '/plug/voices/echan-irodori.voice.gguf',
      ],
    ]);
  });
});

describe('OWN_VOICE_NAME', () => {
  test('accepts folder-safe names and rejects flag-like or special-character ones', () => {
    for (const name of ['mine', 'my voice', 'わたし', 'a.b', 'echan-custom', 'console', 'com0']) {
      expect(OWN_VOICE_NAME.test(name), name).toBe(true);
    }
    for (const name of [
      '-x',
      '=x',
      'a=b',
      '.hidden',
      'x.',
      'x ',
      ' x',
      'a/b',
      'a\\b',
      'a:b',
      'a\u0001b',
      'con',
      'CON',
      'nul',
      'nul.txt',
      'com1',
      'LPT9',
      'x'.repeat(81),
    ]) {
      expect(OWN_VOICE_NAME.test(name), name).toBe(false);
    }
  });
});

describe('parseImportArgs', () => {
  test('keeps distinct Japanese recording names and accepts explicit Japanese names', () => {
    expect(parseImportArgs(['音声一.wav']).name).toBe('音声一');
    expect(parseImportArgs(['音声二.wav']).name).toBe('音声二');
    expect(parseImportArgs(['sample.wav', '--name', '読み上げ']).name).toBe('読み上げ');
  });

  test('keeps a supplementary-plane character at the voice name limit', () => {
    const name = `${'a'.repeat(79)}𠮷`;
    expect(parseImportArgs([`${name}b.wav`]).name).toBe(name);
  });

  test('leaves room for the voice extension on filesystems with a byte limit', () => {
    const sample = `${'𠮷'.repeat(62)}.wav`;
    expect(parseImportArgs([sample]).name).toBe('𠮷'.repeat(61));
  });

  test('rejects an explicit --name whose voice file would exceed 255 bytes', () => {
    expect(() => parseImportArgs(['sample.wav', '--name', '𠮷'.repeat(62)])).toThrow(
      /exceed 255 bytes[\s\S]*Fix: pass a shorter --name/
    );
  });

  test('should parse audio path, transcript, loudness, and --use flags', () => {
    expect(
      parseImportArgs(['./my sample.wav', '--transcript', 'おはよう。', '--lufs', '-18', '--use'])
    ).toEqual({
      audioPath: './my sample.wav',
      transcript: 'おはよう。',
      transcriptFile: undefined,
      name: 'my-sample',
      out: undefined,
      lufs: -18,
      keepLoudness: false,
      use: true,
    });
  });

  test('should accept an explicit --name, --out, --transcript-file, and --keep-loudness', () => {
    expect(
      parseImportArgs([
        'clip.mp3',
        '--transcript-file',
        'line.txt',
        '--name',
        'miku_v2',
        '--out',
        'voices/miku_v2.voice.gguf',
        '--keep-loudness',
      ])
    ).toEqual({
      audioPath: 'clip.mp3',
      transcript: undefined,
      transcriptFile: 'line.txt',
      name: 'miku_v2',
      out: 'voices/miku_v2.voice.gguf',
      lufs: undefined,
      keepLoudness: true,
      use: false,
    });
  });

  test('should reject missing audio, conflicting flags, or invalid voice names', () => {
    expect(() => parseImportArgs([])).toThrow(/usage/);
    expect(() =>
      parseImportArgs(['a.wav', '--transcript', 'hi', '--transcript-file', 't.txt'])
    ).toThrow(/not both/);
    expect(() => parseImportArgs(['a.wav', '--lufs', '-16', '--keep-loudness'])).toThrow(
      /not both/
    );
    expect(() => parseImportArgs(['a.wav', '--name', 'bad/name'])).toThrow(/invalid voice name/);
  });

  test('should accept a leading-dash path after -- and reject preset-name collisions', () => {
    expect(parseImportArgs(['--use', '--', '-clip.wav'])).toMatchObject({
      audioPath: '-clip.wav',
      use: true,
      name: 'clip',
    });
    expect(() => parseImportArgs(['--', '-a.wav', '-b.wav'])).toThrow(/unexpected argument/);
    expect(() => parseImportArgs(['a.wav', '--name', 'Echan'])).toThrow(
      /matches the built-in preset "echan"[\s\S]*Fix:/
    );
    expect(() => parseImportArgs(['a.wav', '--name', 'echan-calm'])).toThrow(/built-in preset/);
    expect(parseImportArgs(['Echan.wav']).name).toBe('Echan-custom');
    expect(() => parseImportArgs(['a.wav', '--name', 'x'.repeat(81)])).toThrow(
      /invalid voice name/
    );
    expect(() => parseImportArgs(['a.wav', '--name', 'con'])).toThrow(
      /reserved device name[\s\S]*Fix:/
    );
    expect(() => parseImportArgs(['nul.wav'])).toThrow(/reserved device name/);
    expect(parseImportArgs(['console.wav']).name).toBe('console');
    expect(parseImportArgs([`${'y'.repeat(90)}.wav`]).name).toBe('y'.repeat(80));
  });
});

describe('importOutPath', () => {
  test('defaults to the user voices folder, or uses --out', () => {
    const dir = path.join('/data', 'models', 'voices');
    expect(importOutPath({ name: 'mine' }, dir)).toBe(
      path.resolve(path.join(dir, 'mine.voice.gguf'))
    );
    expect(importOutPath({ name: 'mine', out: 'custom/x.voice.gguf' }, dir)).toBe(
      path.resolve('custom/x.voice.gguf')
    );
  });
});

describe('importArgs', () => {
  test('should build speech voice argv with transcript and loudness option', () => {
    expect(
      importArgs(config, {
        wavPath: '/tmp/sample.wav',
        transcript: 'こんにちは、おじさん。',
        outPath: '/plug/voices/custom.voice.gguf',
        keepLoudness: true,
      })
    ).toEqual([
      '/bin/speech',
      [
        'voice',
        '/m/drama.gguf',
        '/tmp/sample.wav',
        '--transcript',
        'こんにちは、おじさん。',
        '--keep-loudness',
        '/plug/voices/custom.voice.gguf',
      ],
    ]);
  });

  test('should refuse an empty transcript', () => {
    expect(() =>
      importArgs(config, {
        wavPath: '/tmp/s.wav',
        transcript: '   ',
        outPath: '/plug/voices/x.voice.gguf',
      })
    ).toThrow(/transcript/);
  });

  test('should build audio-only speech voice argv without --transcript for Irodori-TTS', () => {
    expect(
      importArgs(irodoriConfig, {
        wavPath: '/tmp/sample.wav',
        outPath: '/plug/voices/custom-irodori.voice.gguf',
        lufs: -18,
      })
    ).toEqual([
      '/bin/speech',
      [
        'voice',
        'irodori-tts-mf',
        '/tmp/sample.wav',
        '--lufs',
        '-18',
        '/plug/voices/custom-irodori.voice.gguf',
      ],
    ]);
  });
});

describe('applyVoiceConfig', () => {
  test('should merge voice and relative POSIX voiceFile into existing config.json', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() =>
        JSON.stringify({ voice: true, tts: { spoken: { writer: 'agy' } } })
      ),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyVoiceConfig(
      path.resolve('/plug'),
      {
        voice: 'myvoice',
        voiceFile: path.resolve('/plug', 'voices', 'myvoice.voice.gguf'),
      },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res).toEqual({
      voice: 'myvoice',
      voiceFile: 'voices/myvoice.voice.gguf',
    });
    expect(JSON.parse(written)).toEqual({
      voice: true,
      tts: {
        spoken: { writer: 'agy' },
        voice: 'myvoice',
        voiceFile: 'voices/myvoice.voice.gguf',
      },
    });
  });
});

describe('parseModelOptions', () => {
  test('should parse --model, --device, and --steps in both space and equals forms', () => {
    expect(
      parseModelOptions(['--model', 'irodori-tts-40', '--device=Vulkan0', '--steps', '16'])
    ).toEqual({
      model: 'irodori-tts-40',
      device: 'Vulkan0',
      steps: 16,
      codecDecoder: undefined,
    });
    expect(parseModelOptions(['--model=drama-3-ja', '--steps=default'])).toEqual({
      model: 'drama-3-ja',
      device: undefined,
      steps: null,
      codecDecoder: undefined,
    });
    expect(parseModelOptions(['irodori-tts-mf'], { allowPositionalModel: true })).toEqual({
      model: 'irodori-tts-mf',
      device: undefined,
      steps: undefined,
      codecDecoder: undefined,
    });
    expect(parseModelOptions(['--model= irodori-tts-40 ', '--device= Vulkan0 '])).toEqual({
      model: 'irodori-tts-40',
      device: 'Vulkan0',
      steps: undefined,
      codecDecoder: undefined,
    });
    expect(parseModelOptions([' irodori-tts-mf '], { allowPositionalModel: true })).toEqual({
      model: 'irodori-tts-mf',
      device: undefined,
      steps: undefined,
      codecDecoder: undefined,
    });
  });

  test('should parse --codec-decoder in space and equals forms, with default clearing it', () => {
    expect(parseModelOptions(['--codec-decoder', 'w384-48k'])).toEqual({
      model: undefined,
      device: undefined,
      steps: undefined,
      codecDecoder: 'w384-48k',
    });
    expect(parseModelOptions(['--codec-decoder=original']).codecDecoder).toBe('original');
    expect(parseModelOptions(['--codec-decoder= w768-48k ']).codecDecoder).toBe('w768-48k');
    expect(parseModelOptions(['--codec-decoder', 'default']).codecDecoder).toBeNull();
    expect(parseModelOptions(['--codec-decoder=null']).codecDecoder).toBeNull();
    expect(parseModelOptions(['--codec-decoder= default ']).codecDecoder).toBeNull();
  });

  test('should reject unknown flags, unexpected args, missing flag values, or bad --steps', () => {
    expect(() => parseModelOptions(['--bogus'])).toThrow(/unknown option/);
    expect(() => parseModelOptions(['extra'])).toThrow(/unexpected argument/);
    expect(() => parseModelOptions(['--model'])).toThrow(/--model requires/);
    expect(() => parseModelOptions(['--model='])).toThrow(/--model requires/);
    expect(() => parseModelOptions(['--model', '--device'])).toThrow(/--model requires/);
    expect(() => parseModelOptions(['--device'])).toThrow(/--device requires/);
    expect(() => parseModelOptions(['--device', '--steps', '16'])).toThrow(/--device requires/);
    expect(() => parseModelOptions(['--model=-x'])).toThrow(/--model requires/);
    expect(() => parseModelOptions(['--device=-x'])).toThrow(/--device requires/);
    expect(() => parseModelOptions(['--model= -x'])).toThrow(/--model requires/);
    expect(() => parseModelOptions(['--device= --bad'])).toThrow(/--device requires/);
    expect(() => parseModelOptions([' -x'], { allowPositionalModel: true })).toThrow(
      /--model requires/
    );
    expect(() => parseModelOptions(['bad\u0001'], { allowPositionalModel: true })).toThrow(
      /control characters/
    );
    expect(() => parseModelOptions(['--model=a\u0001b'])).toThrow(/control characters/);
    expect(() => parseModelOptions(['--device=a\nb'])).toThrow(/control characters/);
    expect(() => parseModelOptions(['--steps'])).toThrow(/--steps requires/);
    expect(() => parseModelOptions(['--steps', '0'])).toThrow(/positive integer/);
    expect(() => parseModelOptions(['--steps=abc'])).toThrow(/positive integer/);
    expect(() => parseModelOptions(['--codec-decoder'])).toThrow(/--codec-decoder requires/);
    expect(() => parseModelOptions(['--codec-decoder', 'turbo'])).toThrow(
      /--codec-decoder must be/
    );
    expect(() => parseModelOptions(['--codec-decoder=turbo'])).toThrow(/--codec-decoder must be/);
    expect(() => parseModelOptions(['--codec-decoder=a\u0001b'])).toThrow(
      /--codec-decoder must be/
    );
  });
});

describe('applyVoicePreset', () => {
  /** @param {object | null} current */
  const files = (current) => {
    const fake = /** @type {any} */ ({
      written: '',
      readFileSync: vi.fn(() => {
        if (current === null) {
          throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        }
        return JSON.stringify(current);
      }),
      writeFileSync: vi.fn((_p, data) => {
        fake.written = String(data);
      }),
    });
    return fake;
  };

  test('should write the voice, drop a built-in voiceFile, and keep other settings', () => {
    const fake = files({
      voice: true,
      tts: {
        jev: false,
        model: 'irodori-tts-v5',
        voiceFile: 'voices/echan-irodori.voice.gguf',
      },
    });
    expect(
      applyVoicePreset('/plug', 'echan-calm', { fs: fake, configFile: '/data/config.json' })
    ).toEqual({
      voice: 'echan-calm',
      customVoiceFile: null,
    });
    expect(fake.writeFileSync.mock.calls[0][0]).toBe('/data/config.json');
    expect(JSON.parse(fake.written)).toEqual({
      voice: true,
      tts: {
        jev: false,
        model: 'irodori-tts-v5',
        voice: 'echan-calm',
      },
    });
  });

  test('should drop a built-in echan-calm file when going back to echan', () => {
    const fake = files({
      tts: {
        voice: 'echan-calm',
        voiceFile: 'voices\\echan-calm.voice.gguf',
      },
    });
    applyVoicePreset('/plug', ' ECHAN ', { fs: fake, configFile: '/data/config.json' });
    expect(JSON.parse(fake.written)).toEqual({ tts: { voice: 'echan' } });
  });

  test('should keep a custom voiceFile outside voices/ and report it, since it still wins', () => {
    const fake = files({ tts: { voiceFile: '/elsewhere/mine.voice.gguf' } });
    expect(
      applyVoicePreset('/plug', 'echan-calm', { fs: fake, configFile: '/data/config.json' })
    ).toEqual({
      voice: 'echan-calm',
      customVoiceFile: '/elsewhere/mine.voice.gguf',
    });
    expect(JSON.parse(fake.written)).toEqual({
      tts: {
        voice: 'echan-calm',
        voiceFile: '/elsewhere/mine.voice.gguf',
      },
    });
  });

  test('should drop an own voice in voices/ when picking a preset (it stays pickable by name)', () => {
    const fake = files({ tts: { voice: 'mine', voiceFile: 'voices/mine.voice.gguf' } });
    expect(
      applyVoicePreset('/plug', 'echan', { fs: fake, configFile: '/data/config.json' })
        .customVoiceFile
    ).toBeNull();
    expect(JSON.parse(fake.written)).toEqual({ tts: { voice: 'echan' } });
  });

  test('should drop an imported voice file in the models folder when picking a preset', () => {
    const fake = files({
      tts: { voice: 'mine', voiceFile: '/data/models/voices/mine.voice.gguf' },
    });
    expect(
      applyVoicePreset('/plug', 'echan', {
        fs: fake,
        configFile: '/data/config.json',
        userVoicesDir: '/data/models/voices',
      })
    ).toEqual({ voice: 'echan', customVoiceFile: null });
    expect(JSON.parse(fake.written)).toEqual({ tts: { voice: 'echan' } });
  });

  test('should pick own voices with Japanese or spaced names, never a path or a dotted name', () => {
    for (const name of ['わたし', 'my voice']) {
      const fake = files({});
      fake.existsSync = vi.fn(() => true);
      expect(
        applyVoicePreset('/plug', name, {
          fs: fake,
          configFile: '/data/config.json',
          codecOf: () => 'drama',
        }).voice
      ).toBe(name);
      expect(JSON.parse(fake.written).tts.voiceFile).toBe(`voices/${name}.voice.gguf`);
    }
    for (const name of ['..', '.hidden', 'a/b', 'a\\b']) {
      const fake = files({});
      fake.existsSync = vi.fn(() => true);
      expect(
        () => applyVoicePreset('/plug', name, { fs: fake, configFile: '/data/config.json' }),
        name
      ).toThrow(/unknown voice/);
    }
  });

  test('should pick an own voice by its file name in voices/', () => {
    const fake = files({ tts: { model: 'irodori-tts-v5' } });
    fake.existsSync = vi.fn(
      (/** @type {string} */ f) => f === path.join('/plug', 'voices', 'Mine.voice.gguf')
    );
    expect(
      applyVoicePreset('/plug', ' Mine ', {
        fs: fake,
        configFile: '/data/config.json',
        codecOf: () => 'irodori',
      })
    ).toEqual({
      voice: 'Mine',
      customVoiceFile: null,
    });
    expect(JSON.parse(fake.written)).toEqual({
      tts: {
        model: 'irodori-tts-v5',
        voice: 'Mine',
        voiceFile: 'voices/Mine.voice.gguf',
      },
    });
  });

  test('should create config.json when there is none', () => {
    const fake = files(null);
    applyVoicePreset('/plug', 'echan-calm', { fs: fake, configFile: '/data/config.json' });
    expect(JSON.parse(fake.written)).toEqual({ tts: { voice: 'echan-calm' } });
  });

  test('should refuse a name that is not a preset and write nothing', () => {
    const fake = files({});
    fake.existsSync = vi.fn(() => true);
    expect(() => applyVoicePreset('/plug', '../mine', { fs: fake })).toThrow(/unknown voice/);
    fake.existsSync = vi.fn(() => false);
    expect(() => applyVoicePreset('/plug', 'mine', { fs: fake })).toThrow(
      /unknown voice "mine".*echan, echan-calm.*voice\.js import/
    );
    expect(() => applyVoicePreset('/plug', 'toString', { fs: fake })).toThrow(/unknown voice/);
    expect(fake.writeFileSync).not.toHaveBeenCalled();
  });

  test('should pick an imported voice from the models folder and store its path', () => {
    const fake = files({ tts: { model: 'irodori-tts-v5' } });
    const libraryFile = path.join('/data/models/voices', 'Mine.voice.gguf');
    fake.existsSync = vi.fn((/** @type {string} */ f) => f === libraryFile);
    expect(
      applyVoicePreset('/plug', ' Mine ', {
        fs: fake,
        configFile: '/data/config.json',
        userVoicesDir: '/data/models/voices',
        codecOf: () => 'irodori',
      })
    ).toEqual({ voice: 'Mine', customVoiceFile: null });
    expect(JSON.parse(fake.written)).toEqual({
      tts: {
        model: 'irodori-tts-v5',
        voice: 'Mine',
        voiceFile: libraryFile.replaceAll('\\', '/'),
      },
    });
  });

  test.skipIf(process.platform !== 'win32')(
    'should drop an imported voice file with different path case on Windows',
    () => {
      const fake = files({
        tts: { voice: 'mine', voiceFile: 'C:/DATA/Models/Voices/mine.voice.gguf' },
      });
      expect(
        applyVoicePreset('C:/plug', 'echan', {
          fs: fake,
          configFile: 'C:/data/config.json',
          userVoicesDir: 'c:/data/models/voices',
        })
      ).toEqual({ voice: 'echan', customVoiceFile: null });
      expect(JSON.parse(fake.written)).toEqual({ tts: { voice: 'echan' } });
    }
  );

  test('should refuse an own voice made for another engine', () => {
    const fake = files({ tts: { model: 'irodori-tts-v5', voice: 'echan' } });
    fake.existsSync = vi.fn(() => true);
    expect(() =>
      applyVoicePreset('/plug', 'old', {
        fs: fake,
        configFile: '/data/config.json',
        codecOf: () => 'drama',
      })
    ).toThrow(/voice "old" is for drama, not the current irodori engine/);
    expect(fake.writeFileSync).not.toHaveBeenCalled();
  });

  test('should skip a wrong-codec voices/ file and pick the matching models/voices file', () => {
    const fake = files({ tts: { model: 'irodori-tts-v5', voice: 'echan' } });
    const voicesFile = path.join('/plug', 'voices', 'mine.voice.gguf');
    const libraryFile = path.join('/data/models/voices', 'mine.voice.gguf');
    fake.existsSync = vi.fn((/** @type {string} */ f) => f === voicesFile || f === libraryFile);
    expect(
      applyVoicePreset('/plug', 'mine', {
        fs: fake,
        configFile: '/data/config.json',
        userVoicesDir: '/data/models/voices',
        codecOf: (f) => (f === libraryFile ? 'irodori' : 'drama'),
      })
    ).toEqual({ voice: 'mine', customVoiceFile: null });
    expect(JSON.parse(fake.written).tts.voiceFile).toBe(libraryFile.replaceAll('\\', '/'));
  });

  test('should refuse when both own voice files are for another engine', () => {
    const fake = files({ tts: { model: 'irodori-tts-v5', voice: 'echan' } });
    fake.existsSync = vi.fn(() => true);
    expect(() =>
      applyVoicePreset('/plug', 'mine', {
        fs: fake,
        configFile: '/data/config.json',
        userVoicesDir: '/data/models/voices',
        codecOf: () => 'drama',
      })
    ).toThrow(/voice "mine" is for drama, not the current irodori engine/);
    expect(fake.writeFileSync).not.toHaveBeenCalled();
  });

  test('should rethrow a config.json it cannot read', () => {
    const fake = files({});
    fake.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    expect(() => applyVoicePreset('/plug', 'echan', { fs: fake })).toThrow('denied');
  });
});

describe('applyAsrConfig', () => {
  /** @param {object} current */
  const files = (current) => {
    const fake = /** @type {any} */ ({
      written: '',
      readFileSync: vi.fn(() => JSON.stringify(current)),
      writeFileSync: vi.fn((_p, data) => {
        fake.written = String(data);
      }),
    });
    return fake;
  };

  test.each([
    ['haas', 'haas-ja-v1.5'],
    [' Haas-Ja-v1.5 ', 'haas-ja-v1.5'],
    ['qwen', 'qwen3-asr-0.6b'],
    ['cohere', 'cohere-transcribe-2.0'],
    [' Cohere-Transcribe-2.0 ', 'cohere-transcribe-2.0'],
    ['qwen3-asr-0.6b', 'qwen3-asr-0.6b'],
    ['off', false],
  ])('should write %s as asr %s and keep other settings', (choice, asr) => {
    const fake = files({ voice: true, tts: { jev: false, asr: null } });
    expect(applyAsrConfig('/plug', choice, { fs: fake, configFile: '/data/config.json' })).toEqual({
      asr,
    });
    expect(JSON.parse(fake.written)).toEqual({ voice: true, tts: { jev: false, asr } });
  });

  test('should refuse other names so a typo never stops the engine from loading', () => {
    const fake = files({});
    expect(() => applyAsrConfig('/plug', 'cohre', { fs: fake })).toThrow(
      /unknown checker "cohre".*haas, qwen, cohere, off.*config\.json/
    );
    expect(fake.writeFileSync).not.toHaveBeenCalled();
  });
});

describe('asrLines', () => {
  test('should show the active checker and the choices', () => {
    const lines = asrLines({ ...config, asr: 'cohere-transcribe-2.0' });
    expect(lines[0]).toBe('checker: cohere-transcribe-2.0');
    expect(lines.slice(1).join('\n')).toMatch(/haas.*\n.*qwen.*\n.*cohere.*\n.*off/);
  });

  test('should say when the checker is off', () => {
    expect(asrLines({ ...config, asr: null })[0]).toBe(
      'checker: off (takes play without the ASR check)'
    );
  });
});

describe('isHaasV15Model and checkSpeechVersion', () => {
  test('should detect haas-ja-v1.5 with or without quantization suffix', () => {
    expect(isHaasV15Model('haas-ja-v1.5')).toBe(true);
    expect(isHaasV15Model('Haas-Ja-v1.5:q6_k')).toBe(true);
    expect(isHaasV15Model('haas-ja-v1.0')).toBe(false);
    expect(isHaasV15Model('qwen3-asr-0.6b')).toBe(false);
    expect(isHaasV15Model(null)).toBe(false);
  });

  test('should throw with Fix hint when speech.cpp is older than the required minor version', () => {
    const run = vi.fn(() => ({ stdout: 'speech.cpp 0.19.0, C API 4.7\n', stderr: '' }));
    expect(() =>
      checkSpeechVersion(
        '/bin/speech',
        20,
        'haas-ja-v1.5',
        'run speech update (or switch with echan voice asr qwen)',
        { run }
      )
    ).toThrow(
      /haas-ja-v1\.5 requires speech\.cpp 0\.20\.0 or later\nFix: run speech update \(or switch with echan voice asr qwen\)/
    );
  });

  test('should allow matching, newer major, or unreadable speech.cpp versions', () => {
    const ok20 = vi.fn(() => ({ stdout: 'speech.cpp 0.20.0, C API 4.8\n', stderr: '' }));
    const okMajor = vi.fn(() => ({ stdout: 'speech.cpp 1.0.0\n', stderr: '' }));
    const unknown = vi.fn(() => ({ stdout: '', stderr: '' }));
    expect(() =>
      checkSpeechVersion('/bin/speech', 20, 'haas-ja-v1.5', 'update', { run: ok20 })
    ).not.toThrow();
    expect(() =>
      checkSpeechVersion('/bin/speech', 20, 'haas-ja-v1.5', 'update', { run: okMajor })
    ).not.toThrow();
    expect(() =>
      checkSpeechVersion('/bin/speech', 20, 'haas-ja-v1.5', 'update', { run: unknown })
    ).not.toThrow();
  });
});

describe('changeAsr and changeVoice', () => {
  test('should still reload when tts.asr was implicit (unset) and explicitly set to haas', async () => {
    const dir = fresh('change-asr-implicit-');
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ voice: true, tts: { model: 'irodori-tts-v5' } }));
    const prev = loadConfig(configFile, { voiceDir: dir });
    expect(prev.asr).toBe('haas-ja-v1.5');

    const reloadIfUp = vi.fn(async () => {});
    const check = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await changeAsr(prev, 'haas', configFile, {
        voiceDir: dir,
        reloadIfUp,
        checkSpeechVersion: check,
      });
      expect(check).toHaveBeenCalledTimes(1);
      expect(reloadIfUp).toHaveBeenCalledWith(
        expect.objectContaining({ asr: 'haas-ja-v1.5' }),
        true
      );
    } finally {
      log.mockRestore();
    }
  });

  test('should skip reload when tts.asr was already explicitly set to the same checker', async () => {
    const dir = fresh('change-asr-same-');
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ voice: true, tts: { asr: 'haas-ja-v1.5' } }));
    const prev = loadConfig(configFile, { voiceDir: dir });

    const reloadIfUp = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await changeAsr(prev, 'haas', configFile, {
        voiceDir: dir,
        reloadIfUp,
        checkSpeechVersion: vi.fn(),
      });
      expect(reloadIfUp).toHaveBeenCalledWith(
        expect.objectContaining({ asr: 'haas-ja-v1.5' }),
        false
      );
    } finally {
      log.mockRestore();
    }
  });

  test('should restore implicit tts.asr when reload fails in changeAsr', async () => {
    const dir = fresh('change-asr-rollback-');
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ voice: true, tts: { model: 'irodori-tts-v5' } }));
    const prev = loadConfig(configFile, { voiceDir: dir });

    const reloadIfUp = vi.fn(async () => {
      throw new Error('reload failed');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        changeAsr(prev, 'qwen', configFile, { voiceDir: dir, reloadIfUp })
      ).rejects.toThrow(/reload failed/);
      expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({
        voice: true,
        tts: { model: 'irodori-tts-v5' },
      });
    } finally {
      log.mockRestore();
    }
  });

  test('should restore previous voice config when reload fails (e.g. speech.cpp 0.19 version check)', async () => {
    const dir = fresh('change-voice-rollback-');
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ voice: true, tts: { voice: 'echan' } }));
    const prev = loadConfig(configFile, { voiceDir: dir });

    const reloadIfUp = vi.fn(async () => {
      throw new Error('haas-ja-v1.5 requires speech.cpp 0.20.0 or later\nFix: run speech update');
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        changeVoice(prev, 'echan-calm', configFile, { voiceDir: dir, reloadIfUp })
      ).rejects.toThrow(/requires speech\.cpp 0\.20\.0/);
      expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({
        voice: true,
        tts: { voice: 'echan' },
      });
    } finally {
      log.mockRestore();
    }
  });

  test('should keep updated voice config when reload succeeds', async () => {
    const dir = fresh('change-voice-ok-');
    const configFile = path.join(dir, 'config.json');
    writeFileSync(configFile, JSON.stringify({ voice: true, tts: { voice: 'echan' } }));
    const prev = loadConfig(configFile, { voiceDir: dir });

    const reloadIfUp = vi.fn(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await changeVoice(prev, 'echan-calm', configFile, { voiceDir: dir, reloadIfUp });
      expect(reloadIfUp).toHaveBeenCalledWith(
        expect.objectContaining({ voice: 'echan-calm' }),
        true
      );
      expect(JSON.parse(readFileSync(configFile, 'utf8')).tts.voice).toBe('echan-calm');
    } finally {
      log.mockRestore();
    }
  });
});

describe('voicePresetLines', () => {
  test('should list the presets, mark the active one, and show the file in use', () => {
    const lines = voicePresetLines(
      {
        ...config,
        voice: 'echan-calm',
        voiceFile: '/plug/voices/echan-calm.voice.gguf',
      },
      { voiceDir: '/plug' }
    );
    expect(lines[0]).toBe('active: echan-calm (drama, /plug/voices/echan-calm.voice.gguf)');
    expect(lines.slice(2)).toEqual([
      expect.stringMatching(/^ {2}echan +E-chan/),
      expect.stringMatching(/^\* echan-calm +E-chan/),
    ]);
  });

  test('should not mark a preset when voiceFile overrides it with another file', () => {
    const lines = voicePresetLines(
      {
        ...config,
        voice: 'echan-calm',
        voiceFile: '/other/my-calm.voice.gguf',
      },
      { voiceDir: '/plug' }
    );
    expect(lines.some((l) => l.startsWith('* '))).toBe(false);
  });

  test('should mark nothing for a voice of your own', () => {
    const lines = voicePresetLines({ ...config, voice: 'mine' });
    expect(lines.some((l) => l.startsWith('* '))).toBe(false);
  });

  test('should list own voices for the engine codec, marking the active one', () => {
    /** @type {Record<string, string[]>} */
    const filesIn = {
      '/plug/voices': [
        '.hidden.voice.gguf',
        'echan-calm.voice.gguf',
        'mine.voice.gguf',
        'old.voice.gguf',
        'x.txt',
      ],
      '/data/models/voices': [
        '.hidden.voice.gguf',
        'imported.voice.gguf',
        'mine.voice.gguf',
        'stale.voice.gguf',
      ],
    };
    /** @type {Record<string, string | null>} */
    const codecs = {
      'mine.voice.gguf': 'irodori',
      'imported.voice.gguf': 'irodori',
      'old.voice.gguf': 'drama',
      'stale.voice.gguf': 'drama',
    };
    const lines = voicePresetLines(
      {
        ...config,
        engine: 'irodori',
        voice: 'imported',
        voiceFile: '/data/models/voices/imported.voice.gguf',
      },
      {
        voiceDir: '/plug',
        userVoicesDir: '/data/models/voices',
        readdir: (d) => filesIn[d.replaceAll('\\', '/')] ?? [],
        codecOf: (f) => codecs[path.basename(f)] ?? null,
      }
    );
    expect(lines.slice(lines.indexOf('own voices (pass to `voice.js voice <name>`):'))).toEqual([
      'own voices (pass to `voice.js voice <name>`):',
      expect.stringMatching(/^ {2}mine +your voice \(voices\/mine\.voice\.gguf\)$/),
      expect.stringMatching(/^\* imported +your voice \(models\/voices\/imported\.voice\.gguf\)$/),
    ]);
  });

  test('should read real voice file codecs when listing own voices', () => {
    const dir = fresh();
    const voices = path.join(dir, 'voices');
    mkdirSync(voices, { recursive: true });
    /** @param {string} arch */
    const header = (arch) => {
      /** @param {string} t */
      const str = (t) => {
        const len = Buffer.alloc(8);
        len.writeBigUInt64LE(BigInt(Buffer.byteLength(t)));
        return Buffer.concat([len, Buffer.from(t)]);
      };
      const head = Buffer.alloc(24);
      head.write('GGUF', 0);
      head.writeUInt32LE(3, 4);
      head.writeBigUInt64LE(1n, 16);
      const type = Buffer.alloc(4);
      type.writeUInt32LE(8);
      return Buffer.concat([head, str('general.architecture'), type, str(arch)]);
    };
    writeFileSync(path.join(voices, 'mine.voice.gguf'), header('irodori-tts-voice'));
    writeFileSync(path.join(voices, 'old.voice.gguf'), header('drama3-voice'));
    const lines = voicePresetLines(
      {
        ...config,
        engine: 'irodori',
        voice: 'mine',
        voiceFile: 'voices/mine.voice.gguf',
      },
      { voiceDir: dir }
    );
    expect(lines.slice(lines.indexOf('own voices (pass to `voice.js voice <name>`):'))).toEqual([
      'own voices (pass to `voice.js voice <name>`):',
      expect.stringMatching(/^\* mine +your voice \(voices\/mine\.voice\.gguf\)$/),
    ]);
  });

  test('should list no own voices when the folders are empty or unreadable', () => {
    const lines = voicePresetLines(config, { voiceDir: path.join(fresh(), 'missing') });
    expect(lines.some((l) => l.startsWith('own voices'))).toBe(false);
  });

  test('should skip preset-name collisions and malformed own voice names', () => {
    const lines = voicePresetLines(
      { ...config, engine: 'irodori', voice: 'echan' },
      {
        voiceDir: '/plug',
        userVoicesDir: '/data/models/voices',
        readdir: (d) =>
          d.replaceAll('\\', '/') === '/plug/voices'
            ? ['Echan.voice.gguf', 'echan-irodori.voice.gguf', '-bad.voice.gguf']
            : ['Echan-calm.voice.gguf', 'ok.voice.gguf'],
        codecOf: () => 'irodori',
      }
    );
    const own = lines.slice(lines.indexOf('own voices (pass to `voice.js voice <name>`):'));
    expect(own).toHaveLength(2);
    expect(own[1]).toMatch(/^ {2}ok +your voice \(models\/voices\/ok\.voice\.gguf\)$/);
  });
});

describe('applyModelConfig', () => {
  test('should drop a built-in echan-calm voiceFile when switching engines', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() =>
        JSON.stringify({
          voice: true,
          tts: {
            voice: 'echan-calm',
            voiceFile: 'voices/echan-calm.voice.gguf',
          },
        })
      ),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { model: 'irodori-tts-v5' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res.customVoiceFile).toBeNull();
    expect(JSON.parse(written)).toEqual({
      voice: true,
      tts: {
        voice: 'echan-calm',
        model: 'irodori-tts-v5',
        irodori: { steps: 40 },
      },
    });
  });

  test('should persist steps: null for irodori-tts-v5 on --steps default so loadConfig does not reapply 40', () => {
    let written = JSON.stringify({
      tts: {
        model: 'irodori-tts-v5',
        irodori: { steps: 16 },
      },
    });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const cleared = applyModelConfig(
      '/plug',
      { steps: null },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(cleared.steps).toBeNull();
    expect(JSON.parse(written)).toEqual({
      tts: {
        model: 'irodori-tts-v5',
        irodori: { steps: null },
      },
    });
    expect(
      loadConfig('/data/config.json', { voiceDir: '/plug', read: () => written, home: '/home/me' })
        .irodori.steps
    ).toBeNull();

    const withDevice = applyModelConfig(
      '/plug',
      { device: 'gpu' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(withDevice.steps).toBeNull();
    expect(JSON.parse(written)).toEqual({
      tts: {
        model: 'irodori-tts-v5',
        irodori: { steps: null },
        device: 'gpu',
      },
    });
  });

  test('should switch to irodori-tts-40, preserve unrelated config, and clear built-in voiceFile', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() =>
        JSON.stringify({
          progress: true,
          tts: {
            jev: false,
            voiceFile: 'voices/echan.voice.gguf',
          },
        })
      ),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { model: 'irodori-tts-40', device: 'Vulkan0' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res).toEqual({
      preset: 'irodori-tts-40',
      model: 'irodori-tts',
      engine: 'irodori',
      steps: 40,
      codecDecoder: null,
      device: 'Vulkan0',
      customVoiceFile: null,
    });
    expect(JSON.parse(written)).toEqual({
      progress: true,
      tts: {
        jev: false,
        model: 'irodori-tts',
        irodori: { steps: 40 },
        device: 'Vulkan0',
      },
    });
  });

  test('should switch back to drama-3-ja, drop irodori.steps, clear auto device, and preserve custom voiceFile', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() =>
        JSON.stringify({
          tts: {
            model: 'irodori-tts',
            irodori: { steps: 40 },
            device: 'Vulkan0',
            voiceFile: 'voices/mycustom.voice.gguf',
          },
        })
      ),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { model: 'drama-3-ja', device: 'auto' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res).toEqual({
      preset: 'drama-3-ja',
      model: DEFAULTS.model,
      engine: 'drama',
      steps: null,
      codecDecoder: null,
      device: null,
      customVoiceFile: 'voices/mycustom.voice.gguf',
    });
    expect(JSON.parse(written)).toEqual({
      tts: {
        model: DEFAULTS.model,
        voiceFile: 'voices/mycustom.voice.gguf',
      },
    });
  });

  test('should honor explicit current.engine when updating --steps without --model', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() =>
        JSON.stringify({
          tts: {
            model: '~/Models/custom-tts.gguf',
            engine: 'irodori',
          },
        })
      ),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { steps: 16 },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res).toEqual({
      preset: null,
      model: '~/Models/custom-tts.gguf',
      engine: 'irodori',
      steps: 16,
      codecDecoder: null,
      device: null,
      customVoiceFile: null,
    });
    expect(JSON.parse(written)).toEqual({
      tts: {
        model: '~/Models/custom-tts.gguf',
        engine: 'irodori',
        irodori: { steps: 16 },
      },
    });
  });

  test('should clear preset steps when --steps default is used on a saved preset name', () => {
    let written = '';
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => JSON.stringify({ tts: { model: 'irodori-tts-16' } })),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { steps: null },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res.steps).toBeNull();
    expect(res.model).toBe('irodori-tts');
    expect(JSON.parse(written)).toEqual({ tts: { model: 'irodori-tts' } });
  });

  test('should report preset steps when updating --device alone on a saved preset name', () => {
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => JSON.stringify({ tts: { model: 'irodori-tts-16' } })),
      writeFileSync: vi.fn(),
    });
    const res = applyModelConfig(
      '/plug',
      { device: 'Vulkan0' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res.steps).toBe(16);
    expect(res.device).toBe('Vulkan0');
  });

  test('should switch to a PDD preset with its decoder, no steps, and clear the decoder back off PDD', () => {
    let written = JSON.stringify({
      tts: { model: 'irodori-tts-v5', irodori: { steps: 40 } },
    });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const pdd = applyModelConfig(
      '/plug',
      { model: 'irodori-tts-v5-pdd4' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(pdd).toEqual({
      preset: 'irodori-tts-v5-pdd4',
      model: 'irodori-tts-v5-pdd4',
      engine: 'irodori',
      steps: null,
      codecDecoder: 'w768-48k',
      device: null,
      customVoiceFile: null,
    });
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w768-48k' } },
    });
    const loadedPdd = loadConfig('/data/config.json', {
      voiceDir: '/plug',
      read: () => written,
      home: '/home/me',
    });
    expect(loadedPdd.irodori.steps).toBeNull();
    expect(loadedPdd.irodori.codecDecoder).toBe('w768-48k');

    const back = applyModelConfig(
      '/plug',
      { model: 'irodori-tts-v5' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(back.codecDecoder).toBeNull();
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5', irodori: { steps: 40 } },
    });
  });

  test('should apply --codec-decoder to a PDD model and persist null for --codec-decoder default', () => {
    let written = JSON.stringify({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w768-48k' } },
    });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const w384 = applyModelConfig(
      '/plug',
      { codecDecoder: 'w384-48k' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(w384.codecDecoder).toBe('w384-48k');
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w384-48k' } },
    });

    const cleared = applyModelConfig(
      '/plug',
      { codecDecoder: null },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(cleared.codecDecoder).toBeNull();
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: null } },
    });
    expect(
      loadConfig('/data/config.json', { voiceDir: '/plug', read: () => written, home: '/home/me' })
        .irodori.codecDecoder
    ).toBeNull();
  });

  test('should refuse --steps on a PDD model and --codec-decoder outside PDD without writing', () => {
    const written = JSON.stringify({ tts: { model: 'irodori-tts-v5' } });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn(),
    });
    expect(() =>
      applyModelConfig(
        '/plug',
        { model: 'irodori-tts-v5-pdd4', steps: 16 },
        { fs: files, configFile: '/data/config.json' }
      )
    ).toThrow(/does not take steps[\s\S]*Fix:/);
    expect(() =>
      applyModelConfig(
        '/plug',
        { model: 'irodori-tts-v5', codecDecoder: 'w384-48k' },
        { fs: files, configFile: '/data/config.json' }
      )
    ).toThrow(/does not take a codec decoder[\s\S]*Fix:/);
    expect(files.writeFileSync).not.toHaveBeenCalled();
  });

  test('should drop a stale steps value from a PDD model when switching its decoder', () => {
    let written = JSON.stringify({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { steps: 16 } },
    });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const res = applyModelConfig(
      '/plug',
      { codecDecoder: 'w384-48k' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res.steps).toBeNull();
    expect(res.codecDecoder).toBe('w384-48k');
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w384-48k' } },
    });
  });

  test('should fall back to the preset decoder when the saved codecDecoder is invalid', () => {
    let written = JSON.stringify({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w384' } },
    });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn((_p, data) => {
        written = String(data);
      }),
    });
    const device = applyModelConfig(
      '/plug',
      { device: 'Vulkan0' },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(device.codecDecoder).toBe('w768-48k');

    written = JSON.stringify({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: '' } },
    });
    const cleared = applyModelConfig(
      '/plug',
      { steps: null },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(cleared.codecDecoder).toBe('w768-48k');
    expect(JSON.parse(written)).toEqual({
      tts: { model: 'irodori-tts-v5-pdd4', irodori: { codecDecoder: 'w768-48k' } },
    });
  });

  test('should not treat a non-Irodori model as PDD when validating options', () => {
    const written = JSON.stringify({ tts: { model: '~/Models/drama-pdd.gguf' } });
    const files = /** @type {any} */ ({
      readFileSync: vi.fn(() => written),
      writeFileSync: vi.fn(),
    });
    expect(() =>
      applyModelConfig(
        '/plug',
        { codecDecoder: 'w384-48k' },
        { fs: files, configFile: '/data/config.json' }
      )
    ).toThrow(/does not take a codec decoder[\s\S]*Fix:/);
    const res = applyModelConfig(
      '/plug',
      { steps: 16 },
      { fs: files, configFile: '/data/config.json' }
    );
    expect(res.engine).toBe('drama');
    expect(res.steps).toBeNull();
  });
});

describe('modelPresetLines', () => {
  test('should show active model metadata and list named presets', () => {
    const out = modelPresetLines({
      ...irodoriConfig,
      irodori: { ...DEFAULTS.irodori, steps: 16 },
    }).join('\n');
    expect(out).toContain('active: irodori-tts-mf, irodori, steps=16');
    expect(out).toContain('drama-3-ja');
    expect(out).toContain('irodori-tts-40');
    expect(out).toContain('irodori-tts-16');
    expect(out).toContain('irodori-tts-mf');
    expect(out).toContain('irodori-tts-v5-pdd4');
    expect(out).toContain('irodori-tts-v5-pdd2');
    expect(out).toContain('  ' + '<catalog|path>'.padEnd(20) + ' Any `speech models` name');
  });

  test('should show a PDD decoder and hide steps a PDD model refuses', () => {
    const out = modelPresetLines({
      ...irodoriConfig,
      model: 'irodori-tts-v5-pdd4',
      irodori: { ...DEFAULTS.irodori, steps: 16, codecDecoder: 'w384-48k' },
    }).join('\n');
    expect(out).toContain('active: irodori-tts-v5-pdd4, irodori, decoder=w384-48k');
    expect(out).not.toContain('steps=16');
  });
});

describe('engineErrorDetail', () => {
  /** @param {string} text */
  const body = (text) => /** @type {any} */ ({ text: async () => text });
  test('should read error.message from a speech.cpp error body and ignore other bodies', async () => {
    expect(await engineErrorDetail(body(JSON.stringify({ error: { message: 'nope' } })))).toBe(
      'nope'
    );
    expect(await engineErrorDetail(body('not json'))).toBe('');
    expect(await engineErrorDetail(body(JSON.stringify({ error: 'plain' })))).toBe('');
    expect(await engineErrorDetail(body(JSON.stringify({ error: { message: 7 } })))).toBe('');
    expect(await engineErrorDetail(/** @type {any} */ ({}))).toBe('');
  });
});
