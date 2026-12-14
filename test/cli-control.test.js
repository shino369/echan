import { describe, expect, it, vi } from 'vitest';
import { main, toCommand } from '../cli/echan.js';
import { NotRunningError } from '../src/shared/client.js';

const stdin = async () => '{"cue":"smile"}';

describe('toCommand', () => {
  it('maps cue-level commands', async () => {
    expect(await toCommand('cue', ['teasing'], stdin)).toEqual({ cue: 'teasing' });
    expect(await toCommand('cue', ['nod', '--for', '2'], stdin)).toEqual({ cue: 'nod', for: 2 });
    expect(await toCommand('state', ['outfit=pop', 'arms=up'], stdin)).toEqual({
      state: { outfit: 'pop', arms: 'up' },
    });
    expect(await toCommand('look', ['user'], stdin)).toEqual({ look: 'user' });
    expect(await toCommand('text', ['やっほー', 'おじさん', '--for', '3'], stdin)).toEqual({
      text: 'やっほー おじさん',
      for: 3,
    });
    expect(await toCommand('ui', ['bubble=off', 'hooks=on'], stdin)).toEqual({
      op: 'ui',
      bubble: false,
      hooks: true,
    });
  });

  it('maps direct-level commands', async () => {
    expect(
      await toCommand(
        'params',
        ['ParamAngleX=10', 'ParamEyeLOpen=0.2', '--fade', '0.5', '--hold', '3'],
        stdin
      )
    ).toEqual({
      op: 'params',
      values: { ParamAngleX: 10, ParamEyeLOpen: 0.2 },
      fade: 0.5,
      hold: 3,
    });
    expect(await toCommand('release', [], stdin)).toEqual({ op: 'release', params: 'all' });
    expect(await toCommand('release', ['ParamAngleX', '--fade', '1'], stdin)).toEqual({
      op: 'release',
      params: ['ParamAngleX'],
      fade: 1,
    });
    expect(await toCommand('release', ['all'], stdin)).toEqual({ op: 'release', params: 'all' });
    expect(await toCommand('expression', ['smug'], stdin)).toEqual({
      op: 'expression',
      id: 'smug',
    });
    expect(await toCommand('expression', ['none'], stdin)).toEqual({ op: 'expression', id: null });
    expect(await toCommand('clip', ['Nod'], stdin)).toEqual({ op: 'clip', id: 'Nod' });
    expect(await toCommand('behaviors', ['blink=off', 'idle=true', 'breath=false'], stdin)).toEqual(
      {
        op: 'behaviors',
        blink: false,
        idle: true,
        breath: false,
      }
    );
    expect(await toCommand('send', ['{"op":"release","params":"all"}'], stdin)).toEqual({
      op: 'release',
      params: 'all',
    });
    expect(await toCommand('send', ['-'], stdin)).toEqual({ cue: 'smile' });
  });

  it('refuses malformed arguments', async () => {
    await expect(toCommand('cue', [], stdin)).rejects.toThrow(/one argument/);
    await expect(toCommand('state', [], stdin)).rejects.toThrow(/key=value/);
    await expect(toCommand('state', ['outfit'], stdin)).rejects.toThrow(/key=value/);
    await expect(toCommand('ui', ['bubble=maybe'], stdin)).rejects.toThrow(/on or off/);
    await expect(toCommand('params', ['ParamAngleX=abc'], stdin)).rejects.toThrow(/number/);
    await expect(toCommand('cue', ['x', '--for', 'soon'], stdin)).rejects.toThrow(/--for/);
    await expect(toCommand('text', [], stdin)).rejects.toThrow(/line/);
    await expect(toCommand('send', ['{bad'], stdin)).rejects.toThrow(/JSON/);
  });
});

function io(/** @type {any} */ responses = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  /** @type {any[]} */
  const calls = [];
  const request = vi.fn(async (/** @type {any} */ req) => {
    calls.push(req);
    const res = responses[req.path] ?? responses['*'];
    if (res instanceof Error) throw res;
    return res;
  });
  return {
    out,
    err,
    calls,
    deps: {
      out: (/** @type {string} */ s) => out.push(s),
      err: (/** @type {string} */ s) => err.push(s),
      request: /** @type {any} */ (request),
      socketPath: '/tmp/x.sock',
      readStdin: stdin,
      writeFile: vi.fn(),
    },
  };
}

describe('echan control commands', () => {
  it('sends a command and prints notes and the cue', async () => {
    const t = io({
      '/v1/command': {
        status: 200,
        json: { ok: true, notes: ['ParamAngleX clamped to 30'], cue: 'idle' },
      },
    });
    expect(await main(['params', 'ParamAngleX=99'], t.deps)).toBe(0);
    expect(t.calls[0]).toEqual({
      socketPath: '/tmp/x.sock',
      method: 'POST',
      path: '/v1/command',
      json: { op: 'params', values: { ParamAngleX: 99 } },
    });
    expect(t.out).toEqual(['note: ParamAngleX clamped to 30', 'ok (cue: idle)']);
  });

  it('prints the error and the fix when the app refuses', async () => {
    const t = io({
      '*': {
        status: 400,
        json: { ok: false, error: 'unknown cue "dance"', fix: 'Use one of: idle' },
      },
    });
    expect(await main(['cue', 'dance'], t.deps)).toBe(1);
    expect(t.err[0]).toBe('Error: unknown cue "dance"\nFix: Use one of: idle');
    const plain = io({ '*': { status: 500 } });
    expect(await main(['cue', 'x'], plain.deps)).toBe(1);
    expect(plain.err[0]).toBe('Error: HTTP 500');
  });

  it('exits 3 with a fix when the app is not running', async () => {
    const t = io({ '*': new NotRunningError('E-chan is not running. Fix: pnpm start') });
    expect(await main(['cue', 'smile'], t.deps)).toBe(3);
    expect(t.err[0]).toMatch(/not running/);
  });

  it('reports usage errors with exit 2', async () => {
    const t = io({});
    expect(await main(['cue'], t.deps)).toBe(2);
    expect(t.err[0]).toMatch(/Fix: echan help/);
  });
});

describe('echan queries', () => {
  it('prints status and rig as JSON', async () => {
    const t = io({
      '/v1/state': { status: 200, json: { ok: true, cue: 'idle' } },
      '/v1/rig': { status: 200, json: { ok: true } },
    });
    expect(await main(['status'], t.deps)).toBe(0);
    expect(JSON.parse(t.out[0]).cue).toBe('idle');
    expect(await main(['rig'], t.deps)).toBe(0);
  });

  it('lists cues one per line', async () => {
    const t = io({
      '/v1/cues': {
        status: 200,
        json: {
          ok: true,
          cues: [
            { name: 'idle', description: 'rest', duration: 0 },
            { name: 'nod', description: 'yes', duration: 1.6 },
          ],
        },
      },
    });
    expect(await main(['cues'], t.deps)).toBe(0);
    expect(t.out).toEqual(['idle       rest', 'nod        yes (1.6 s)']);
  });

  it('pings', async () => {
    const t = io({ '/v1/health': { status: 200, json: { ok: true, version: '0.1.0', pid: 42 } } });
    expect(await main(['ping'], t.deps)).toBe(0);
    expect(t.out[0]).toBe('E-chan 0.1.0 is running (pid 42)');
  });

  it('saves a snapshot', async () => {
    const t = io({ '/v1/snapshot?scale=0.5': { status: 200, body: Buffer.from('PNG') } });
    expect(await main(['snapshot', 'out.png', '--scale', '0.5'], t.deps)).toBe(0);
    expect(t.deps.writeFile).toHaveBeenCalledWith('out.png', Buffer.from('PNG'));
    expect(await main(['snapshot'], t.deps)).toBe(2);
  });

  it('passes query failures through', async () => {
    const t = io({ '*': { status: 500, json: { ok: false, error: 'renderer gone' } } });
    for (const cmd of ['status', 'rig', 'cues', 'ping', 'snapshot']) {
      expect(await main(cmd === 'snapshot' ? [cmd, 'a.png'] : [cmd], t.deps)).toBe(1);
    }
    expect(t.err.every((e) => e === 'Error: renderer gone')).toBe(true);
  });
});
