import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../cli/echan.js';
import { NotRunningError } from '../src/shared/client.js';
import { captureIo, fresh } from './support.js';

/** @param {Record<string, unknown>} [over] */
function io(over = {}) {
  const dir = fresh();
  /** @type {any[][]} */
  const spawned = [];
  const spawn = vi.fn((bin, args) => {
    spawned.push([bin, ...args]);
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  });
  const request = vi.fn(async () => ({ status: 200, json: { ok: true, speaking: false } }));
  const t = captureIo({
    settingsFile: path.join(dir, 'config.json'),
    installFile: path.join(dir, 'install.json'),
    daemonSocket: path.join(dir, 'daemon.sock'),
    root: '/clone',
    spawn,
    request,
    ...over,
  });
  return { ...t, dir, spawned, request };
}

const json = (/** @type {string} */ file) => JSON.parse(readFileSync(file, 'utf8'));

describe('echan voice', () => {
  it('runs English tests on the daemon rather than loading another copy of the model', async () => {
    const t = io();
    writeFileSync(t.deps.settingsFile, JSON.stringify({ tts: { english: true } }));
    expect(await main(['voice', 'test', '--harness', 'codex', 'Hey, Shino!'], t.deps)).toBe(0);
    expect(t.request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/v1/english-test',
        json: { text: 'Hey, Shino!', wait: true },
      })
    );
    expect(t.spawned).toEqual([]);
    await main(['voice', 'test', 'こんにちは。'], t.deps);
    expect(t.spawned).toHaveLength(1);
  });
  it('on: sets the switch, records the clone, and forwards flags to the engine', async () => {
    const t = io();
    expect(await main(['voice', 'on', '--model', 'irodori-tts-v5'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ voice: true });
    expect(json(t.deps.installFile)).toEqual({ schema: 1, clone: '/clone' });
    expect(t.spawned).toEqual([
      [
        process.execPath,
        path.join('/clone', 'src', 'voice', 'voice.js'),
        'on',
        '--model',
        'irodori-tts-v5',
      ],
    ]);
    expect(t.out).toEqual(['voice on']);
  });

  it('stop: stops daemon playback before forwarding to the engine CLI', async () => {
    const t = io();
    expect(await main(['voice', 'stop'], t.deps)).toBe(0);
    expect(t.request).toHaveBeenCalledWith({
      socketPath: t.deps.daemonSocket,
      path: '/v1/stop',
      method: 'POST',
      json: {},
    });
    expect(t.spawned.at(-1)?.at(-1)).toBe('stop');
  });

  it('off: clears the switch, stops speaking, and stops the engine', async () => {
    const t = io();
    await main(['voice', 'on'], t.deps);
    expect(await main(['voice', 'off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ voice: false });
    expect(t.request).toHaveBeenCalledWith({
      socketPath: t.deps.daemonSocket,
      path: '/v1/stop',
      method: 'POST',
      json: {},
    });
    expect(t.spawned.at(-1)?.at(-1)).toBe('off');
  });

  it('off works with the daemon down, and fails on other errors', async () => {
    const down = io({ request: async () => Promise.reject(new NotRunningError('no')) });
    expect(await main(['voice', 'off'], down.deps)).toBe(0);
    const broken = io({ request: async () => Promise.reject(new Error('EACCES')) });
    expect(await main(['voice', 'off'], broken.deps)).toBe(1);
    expect(broken.err[0]).toBe('Error: EACCES');
  });

  it('off: reports a refused playback stop but still stops the engine', async () => {
    const t = io({ request: vi.fn(async () => ({ status: 500, json: { error: 'busy' } })) });
    expect(await main(['voice', 'off'], t.deps)).toBe(1);
    expect(t.err).toEqual(['Error: busy']);
    expect(json(t.deps.settingsFile)).toEqual({ voice: false });
    expect(t.spawned.at(-1)?.at(-1)).toBe('off');
    expect(t.out).toEqual([]);
  });

  it('passes other commands to the engine CLI and returns its exit code', async () => {
    const t = io({
      spawn: (/** @type {string} */ _bin, /** @type {string[]} */ args) => {
        t.spawned.push(args);
        const child = new EventEmitter();
        setImmediate(() => child.emit('close', args.includes('bad') ? 2 : null));
        return child;
      },
    });
    expect(await main(['voice', 'model', 'bad'], t.deps)).toBe(2);
    expect(await main(['voice', 'status'], t.deps)).toBe(1);
    expect(t.spawned[0].slice(1)).toEqual(['model', 'bad']);
    const failing = io({
      spawn: () => {
        const child = new EventEmitter();
        setImmediate(() => child.emit('error', new Error('ENOENT')));
        return child;
      },
    });
    expect(await main(['voice', 'status'], failing.deps)).toBe(1);
  });

  it('needs a subcommand', async () => {
    const t = io();
    expect(await main(['voice'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/voice takes on, off/);
  });
});

describe('echan daemon', () => {
  it('shows its status and stops it', async () => {
    const t = io();
    expect(await main(['daemon', 'status'], t.deps)).toBe(0);
    expect(JSON.parse(t.out[0])).toEqual({ ok: true, speaking: false });
    expect(await main(['daemon', 'stop'], t.deps)).toBe(0);
    expect(t.out[1]).toBe('daemon stopped');
    expect(t.request.mock.calls.map((c) => /** @type {any} */ (c)[0].path)).toEqual([
      '/v1/status',
      '/v1/exit',
    ]);
  });

  it('says when it is not running', async () => {
    const t = io({ request: async () => Promise.reject(new NotRunningError('no')) });
    expect(await main(['daemon', 'status'], t.deps)).toBe(3);
    expect(await main(['daemon', 'stop'], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/not running/);
  });

  it('reports a refusal and other errors', async () => {
    const refused = io({ request: async () => ({ status: 500, json: { error: 'busy' } }) });
    expect(await main(['daemon', 'status'], refused.deps)).toBe(1);
    expect(refused.err[0]).toBe('Error: busy');
    const broken = io({ request: async () => Promise.reject(new Error('EPERM')) });
    expect(await main(['daemon', 'stop'], broken.deps)).toBe(1);
    expect(await main(['daemon'], broken.deps)).toBe(2);
  });
});

describe('echan avatar', () => {
  it('on: sets the switch, records the clone, and starts the app when it is not up', async () => {
    const startApp = vi.fn();
    const t = io({
      startApp,
      request: vi.fn(async () => Promise.reject(new NotRunningError('no'))),
    });
    expect(await main(['avatar', 'on'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ avatar: true });
    expect(json(t.deps.installFile)).toEqual({ schema: 1, clone: '/clone' });
    expect(startApp).toHaveBeenCalledOnce();
    expect(t.out).toEqual(['avatar on (starting E-chan)']);
  });

  it('on: leaves a running app alone', async () => {
    const startApp = vi.fn();
    const t = io({ startApp });
    expect(await main(['avatar', 'on'], t.deps)).toBe(0);
    expect(startApp).not.toHaveBeenCalled();
    expect(t.out).toEqual(['avatar on (E-chan is already up)']);
  });

  it('off: clears the switch and quits the app, running or not', async () => {
    const t = io();
    expect(await main(['avatar', 'off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ avatar: false });
    expect(t.request.mock.calls[0]).toMatchObject([{ path: '/v1/quit', method: 'POST' }]);
    const down = io({ request: async () => Promise.reject(new NotRunningError('no')) });
    expect(await main(['avatar', 'off'], down.deps)).toBe(0);
    const broken = io({ request: async () => Promise.reject(new Error('EACCES')) });
    expect(await main(['avatar', 'off'], broken.deps)).toBe(1);
    expect(await main(['avatar'], broken.deps)).toBe(2);
  });

  it('off: reports a refused quit after clearing the switch', async () => {
    const t = io({ request: vi.fn(async () => ({ status: 500, json: { error: 'busy' } })) });
    expect(await main(['avatar', 'off'], t.deps)).toBe(1);
    expect(t.err).toEqual(['Error: busy']);
    expect(json(t.deps.settingsFile)).toEqual({ avatar: false });
    expect(t.out).toEqual([]);
  });
});

describe('echan bubble and progress', () => {
  it('bubble on/off updates config.json and notifies the running app when up', async () => {
    const t = io();
    expect(await main(['bubble', 'off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ bubble: false });
    expect(t.request).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/v1/command', json: { op: 'ui', bubble: false } })
    );
    expect(t.out).toEqual(['bubble off']);

    const down = io({ request: async () => Promise.reject(new NotRunningError('no')) });
    expect(await main(['bubble', 'on'], down.deps)).toBe(0);
    expect(json(down.deps.settingsFile)).toEqual({ bubble: true });
    expect(down.out).toEqual(['bubble on']);

    expect(await main(['bubble'], t.deps)).toBe(2);
    expect(await main(['bubble', 'maybe'], t.deps)).toBe(2);
  });

  it('progress on/off updates config.json without touching other flags', async () => {
    const t = io();
    await main(['bubble', 'off'], t.deps);
    expect(await main(['progress', 'on'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ bubble: false, progress: true });
    expect(t.out.at(-1)).toBe('progress on');

    expect(await main(['progress', 'off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ bubble: false, progress: false });
    expect(t.out.at(-1)).toBe('progress off');

    expect(await main(['progress'], t.deps)).toBe(2);
    expect(await main(['progress', 'yes'], t.deps)).toBe(2);
  });
});

describe('echan control and say', () => {
  it('control on/off sets the full control flag without touching other flags', async () => {
    const t = io();
    writeFileSync(t.deps.settingsFile, JSON.stringify({ voice: true, avatar: true }));
    expect(await main(['control', 'on'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ voice: true, avatar: true, control: true });
    expect(t.out.at(-1)).toBe('control on');
    expect(await main(['control', 'off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({ voice: true, avatar: true, control: false });
    expect(t.out.at(-1)).toBe('control off');
    expect(await main(['control'], t.deps)).toBe(2);
    expect(await main(['control', 'maybe'], t.deps)).toBe(2);
  });

  it('say posts the tagged line to the daemon, without wait by default', async () => {
    const t = io();
    expect(await main(['say', '[囁き]しーっ、お耳を貸してね。'], t.deps)).toBe(0);
    expect(t.request).toHaveBeenCalledWith({
      socketPath: t.deps.daemonSocket,
      path: '/v1/say',
      method: 'POST',
      json: { text: '[囁き]しーっ、お耳を貸してね。' },
      timeoutMs: 120_000,
    });
    expect(t.out).toEqual(['say queued']);
  });

  it('say --wait waits for the daemon to finish, and fails when nothing was spoken', async () => {
    const t = io();
    expect(await main(['say', '--wait', '[囁き]ねえ。'], t.deps)).toBe(0);
    expect(t.request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/v1/say',
        json: { text: '[囁き]ねえ。', wait: true },
        timeoutMs: 600_000,
      })
    );
    expect(t.out).toEqual(['say done']);
    const silent = io({
      request: vi.fn(async () => ({ status: 200, json: { ok: true, spoken: false } })),
    });
    expect(await main(['say', '--wait', '[囁き]ねえ。'], silent.deps)).toBe(1);
    expect(silent.err).toEqual(['Error: the line was not spoken\nFix: echan voice status']);
  });

  it('say --cue checks the cue with the app; none suppresses the tag cue', async () => {
    const request = vi.fn(async (/** @type {any} */ opts) => {
      if (opts.path === '/v1/cues') {
        return { status: 200, json: { cues: [{ name: 'whisper' }, { name: 'pat' }] } };
      }
      return { status: 200, json: { ok: true } };
    });
    const t = io({ request });
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'pat'], t.deps)).toBe(0);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/v1/say', json: { text: '[囁き]ねえ。', cue: 'pat' } })
    );
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'none'], t.deps)).toBe(0);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ json: { text: '[囁き]ねえ。', cue: null } })
    );
    const bad = io({ request });
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'dance'], bad.deps)).toBe(1);
    expect(bad.err).toEqual(['Error: unknown cue "dance"\nFix: use one of: whisper, pat']);
  });

  it('say reports daemon refusals with the Fix line, and usage errors', async () => {
    const refused = io({
      request: vi.fn(async () => ({
        status: 400,
        json: { error: 'control mode is off', fix: 'echan control on' },
      })),
    });
    expect(await main(['say', '[囁き]ねえ。'], refused.deps)).toBe(1);
    expect(refused.err).toEqual(['Error: control mode is off\nFix: echan control on']);
    expect(await main(['say'], refused.deps)).toBe(2);
  });

  it('say starts a detached daemon when none is running', async () => {
    let first = true;
    let statuses = 0;
    const request = vi.fn(async (/** @type {any} */ opts) => {
      if (opts.path === '/v1/say' && first) {
        first = false;
        throw new NotRunningError('no');
      }
      // The daemon is not listening yet on the first status poll after the spawn.
      if (opts.path === '/v1/status' && statuses++ === 0) return { status: 503, json: {} };
      return { status: 200, json: { ok: true } };
    });
    const t = io({ request });
    expect(await main(['say', '[囁き]ねえ。'], t.deps)).toBe(0);
    expect(t.spawned).toEqual([
      [process.execPath, path.join('/clone', 'src', 'daemon', 'main.js')],
    ]);
    expect(t.out).toEqual(['say queued']);
  });

  it('say fails when the daemon cannot start', async () => {
    const down = io({
      request: async () => Promise.reject(new NotRunningError('no')),
      daemonStartMs: 0,
    });
    expect(await main(['say', '[囁き]ねえ。'], down.deps)).toBe(1);
    expect(down.err).toEqual(['Error: the echan daemon did not start\nFix: echan daemon status']);

    const unspawnable = io({
      request: async () => Promise.reject(new NotRunningError('no')),
      spawn: () => {
        throw new Error('no node');
      },
    });
    expect(await main(['say', '[囁き]ねえ。'], unspawnable.deps)).toBe(1);
    expect(unspawnable.err).toEqual([
      'Error: the echan daemon did not start\nFix: echan daemon status',
    ]);

    // An asynchronous spawn failure emits 'error' instead of throwing; the CLI reports it.
    const child = new EventEmitter();
    const broken = io({
      request: async () => Promise.reject(new NotRunningError('no')),
      daemonStartMs: 0,
      spawn: () => {
        setImmediate(() =>
          child.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        );
        return child;
      },
    });
    expect(await main(['say', '[囁き]ねえ。'], broken.deps)).toBe(1);
    expect(broken.err).toEqual(['Error: the echan daemon did not start\nFix: echan daemon status']);
  });

  it('say --cue falls back to the motion set on disk when the app is not running', async () => {
    const root = fresh();
    writeFileSync(
      path.join(root, 'motions.json'),
      JSON.stringify({ cues: { whisper: {}, pat: {} } })
    );
    const home = fresh();
    writeFileSync(path.join(home, 'motions.user.json'), JSON.stringify({ cues: { peek: {} } }));
    const request = vi.fn(async (/** @type {any} */ opts) => {
      if (opts.path === '/v1/cues') throw new NotRunningError('no');
      return { status: 200, json: { ok: true } };
    });
    const t = io({ request, root, env: { ECHAN_HOME: home } });
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'peek'], t.deps)).toBe(0);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/v1/say', json: { text: '[囁き]ねえ。', cue: 'peek' } })
    );
    const bad = io({ request, root, env: { ECHAN_HOME: home } });
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'dance'], bad.deps)).toBe(1);
    expect(bad.err).toEqual(['Error: unknown cue "dance"\nFix: use one of: whisper, pat, peek']);
  });

  it('uses the imported rig’s expression cues when the default motions do not fit', async () => {
    const dir = fresh();
    writeFileSync(
      path.join(dir, 'rig.json'),
      JSON.stringify({
        clips: [],
        expressions: ['Happy Face'],
        parameters: [],
      })
    );
    const t = io({
      root: process.cwd(),
      env: { ECHAN_MODEL: dir, ECHAN_HOME: fresh() },
      request: async (/** @type {any} */ opts) => {
        if (opts.path === '/v1/cues') throw new NotRunningError('no');
        return { status: 200, json: { ok: true } };
      },
    });
    expect(await main(['say', 'ねえ。', '--cue', 'happy_face'], t.deps)).toBe(0);
    expect(await main(['say', 'ねえ。', '--cue', 'pat'], t.deps)).toBe(1);
  });

  it('say --cue passes through when neither the app nor a motion set is available', async () => {
    const request = vi.fn(async (/** @type {any} */ opts) => {
      if (opts.path === '/v1/cues') throw new NotRunningError('no');
      return { status: 200, json: { ok: true } };
    });
    const t = io({ request, root: fresh(), env: { ECHAN_HOME: fresh() } });
    expect(await main(['say', '[囁き]ねえ。', '--cue', 'pat'], t.deps)).toBe(0);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/v1/say', json: { text: '[囁き]ねえ。', cue: 'pat' } })
    );
  });
});

describe('echan off', () => {
  it('quits the avatar, turns voice off, stops the engine, and stops the daemon', async () => {
    const t = io();
    writeFileSync(
      t.deps.settingsFile,
      JSON.stringify({
        avatar: true,
        voice: true,
        bubble: true,
        progress: true,
        control: true,
      })
    );
    expect(await main(['off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({
      avatar: false,
      voice: false,
      bubble: true,
      progress: true,
      control: false,
    });
    expect(
      t.request.mock.calls.map((c) => {
        const opts = /** @type {any} */ (c)[0];
        return {
          path: opts.path,
          method: opts.method,
          json: opts.json,
          daemon: opts.socketPath === t.deps.daemonSocket,
        };
      })
    ).toEqual([
      { path: '/v1/quit', method: 'POST', json: {}, daemon: false },
      { path: '/v1/stop', method: 'POST', json: {}, daemon: true },
      { path: '/v1/exit', method: 'POST', json: {}, daemon: true },
    ]);
    expect(t.spawned).toEqual([
      [process.execPath, path.join('/clone', 'src', 'voice', 'voice.js'), 'off'],
    ]);
    expect(t.out).toEqual(['avatar off', 'voice off', 'daemon stopped']);
  });

  it('still clears both switches when nothing is running', async () => {
    const t = io({ request: async () => Promise.reject(new NotRunningError('no')) });
    writeFileSync(t.deps.settingsFile, JSON.stringify({ avatar: true, voice: true }));
    expect(await main(['off'], t.deps)).toBe(0);
    expect(json(t.deps.settingsFile)).toEqual({
      avatar: false,
      voice: false,
      control: false,
    });
    expect(t.spawned).toHaveLength(1);
    expect(t.out).toEqual([
      'avatar off',
      'voice off',
      'daemon is not running (a hook starts it when voice or avatar is on)',
    ]);
  });

  it('keeps stopping the rest when the engine cannot stop, and returns its exit code', async () => {
    const failing = io({
      spawn: () => {
        const child = new EventEmitter();
        setImmediate(() => child.emit('close', 1));
        return child;
      },
    });
    expect(await main(['off'], failing.deps)).toBe(1);
    expect(failing.request.mock.calls.map((c) => /** @type {any} */ (c)[0].path)).toEqual([
      '/v1/quit',
      '/v1/stop',
      '/v1/exit',
    ]);
    expect(failing.out).toEqual(['avatar off', 'voice off', 'daemon stopped']);
  });

  it('still stops the engine and daemon when an app or daemon request fails', async () => {
    const failingOn = (/** @type {string} */ failOn) =>
      io({
        request: vi.fn(async (/** @type {any} */ opts) => {
          if (opts.path === failOn) throw new Error('ECONNRESET');
          return { status: 200, json: {} };
        }),
      });
    const pathsOf = (/** @type {any} */ t) =>
      t.deps.request.mock.calls.map((/** @type {any[]} */ c) => c[0].path);

    const quit = failingOn('/v1/quit');
    expect(await main(['off'], quit.deps)).toBe(1);
    expect(quit.err).toEqual(['Error: ECONNRESET']);
    expect(pathsOf(quit)).toEqual(['/v1/quit', '/v1/stop', '/v1/exit']);
    expect(quit.spawned).toHaveLength(1);
    expect(quit.out).toEqual(['voice off', 'daemon stopped']);
    expect(json(quit.deps.settingsFile)).toEqual({
      avatar: false,
      voice: false,
      control: false,
    });

    const stop = failingOn('/v1/stop');
    expect(await main(['off'], stop.deps)).toBe(1);
    expect(stop.err).toEqual(['Error: ECONNRESET']);
    expect(pathsOf(stop)).toEqual(['/v1/quit', '/v1/stop', '/v1/exit']);
    expect(stop.spawned).toHaveLength(1);
    expect(stop.out).toEqual(['avatar off', 'daemon stopped']);
    expect(json(stop.deps.settingsFile)).toEqual({
      avatar: false,
      voice: false,
      control: false,
    });
  });

  it('keeps going and fails when the app or daemon refuses to stop', async () => {
    const refusing = (/** @type {string} */ path, /** @type {string} */ error) =>
      io({
        request: vi.fn(async (/** @type {any} */ opts) =>
          opts.path === path ? { status: 500, json: { error } } : { status: 200, json: {} }
        ),
      });
    const pathsOf = (/** @type {any} */ t) =>
      t.deps.request.mock.calls.map((/** @type {any[]} */ c) => c[0].path);

    const quit = refusing('/v1/quit', 'busy');
    expect(await main(['off'], quit.deps)).toBe(1);
    expect(quit.err).toEqual(['Error: busy']);
    expect(pathsOf(quit)).toEqual(['/v1/quit', '/v1/stop', '/v1/exit']);
    expect(quit.spawned).toHaveLength(1);
    expect(quit.out).toEqual(['voice off', 'daemon stopped']);
    expect(json(quit.deps.settingsFile)).toEqual({
      avatar: false,
      voice: false,
      control: false,
    });

    const stop = refusing('/v1/stop', 'playback busy');
    expect(await main(['off'], stop.deps)).toBe(1);
    expect(stop.err).toEqual(['Error: playback busy']);
    expect(pathsOf(stop)).toEqual(['/v1/quit', '/v1/stop', '/v1/exit']);
    expect(stop.spawned).toHaveLength(1);
    expect(stop.out).toEqual(['avatar off', 'daemon stopped']);
  });

  it('still asks the app and daemon to stop when the config update fails', async () => {
    const t = io({ lockOptions: { lockTimeoutMs: 30, staleMs: 60_000 } });
    writeFileSync(t.deps.settingsFile, JSON.stringify({ avatar: true, voice: true, bubble: true }));
    writeFileSync(`${t.deps.settingsFile}.lock`, 'held');
    expect(await main(['off'], t.deps)).toBe(1);
    expect(t.err[0]).toMatch(/^Error: timed out waiting for config lock/);
    expect(t.deps.request.mock.calls.map((/** @type {any[]} */ c) => c[0].path)).toEqual([
      '/v1/quit',
      '/v1/stop',
      '/v1/exit',
    ]);
    expect(t.spawned).toHaveLength(1);
    expect(t.out).toEqual(['avatar off', 'voice off', 'daemon stopped']);
    expect(json(t.deps.settingsFile)).toEqual({ avatar: true, voice: true, bubble: true });
  });

  it('reports a daemon refusal after stopping everything else, and other errors', async () => {
    const refused = io({
      request: vi.fn(async (/** @type {any} */ opts) =>
        opts.path === '/v1/exit'
          ? { status: 500, json: { error: 'busy' } }
          : { status: 200, json: {} }
      ),
    });
    expect(await main(['off'], refused.deps)).toBe(1);
    expect(refused.err[0]).toBe('Error: busy');
    expect(refused.spawned).toHaveLength(1);
    expect(refused.out).toEqual(['avatar off', 'voice off']);

    const broken = io({ request: async () => Promise.reject(new Error('EACCES')) });
    expect(await main(['off'], broken.deps)).toBe(1);
    expect(broken.err[0]).toBe('Error: EACCES');
  });

  it('takes no arguments', async () => {
    const t = io();
    expect(await main(['off', 'now'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/off takes no arguments\nFix: echan help/);
    expect(t.request).not.toHaveBeenCalled();
  });
});

describe('echan voice install', () => {
  const next =
    'Next: node cli/echan.js voice on (Irodori weights download on first start; Drama-3 is a manual download: docs/voice.md)';

  it('runs the official installer with --version and --no-modify-path', async () => {
    const installSpeech = vi.fn(async () => ({ url: 'u', version: '0.19.0' }));
    const fetch = vi.fn();
    const t = io({ installSpeech, fetch });
    expect(
      await main(['voice', 'install', '--version', '0.19.0', '--no-modify-path'], t.deps)
    ).toBe(0);
    expect(installSpeech).toHaveBeenCalledWith({
      version: '0.19.0',
      noModifyPath: true,
      fetchImpl: fetch,
    });
    expect(t.out).toEqual([next]);
    expect(t.err).toEqual([]);
    expect(t.spawned).toEqual([]);
  });

  it('passes no flags for a plain install', async () => {
    const installSpeech = vi.fn(async () => ({ url: 'u', version: null }));
    const t = io({ installSpeech });
    expect(await main(['voice', 'install'], t.deps)).toBe(0);
    expect(installSpeech).toHaveBeenCalledWith({});
    expect(t.out).toEqual([next]);
  });

  it('prints the installer error with its Fix line and exits 1', async () => {
    const installSpeech = vi.fn(async () => {
      throw new Error('could not reach github\nFix: check the network');
    });
    const t = io({ installSpeech });
    expect(await main(['voice', 'install'], t.deps)).toBe(1);
    expect(t.err).toEqual(['Error: could not reach github\nFix: check the network']);
  });

  it('rejects unknown options and extra arguments with a usage error', async () => {
    const installSpeech = vi.fn();
    const t = io({ installSpeech });
    expect(await main(['voice', 'install', 'extra'], t.deps)).toBe(2);
    expect(await main(['voice', 'install', '--nope'], t.deps)).toBe(2);
    expect(await main(['voice', 'install', '--version'], t.deps)).toBe(2);
    expect(installSpeech).not.toHaveBeenCalled();
  });
});
