import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { playerSink } from '../../src/daemon/sinks.js';

/** A fake player process: records stdin, closes when stdin ends or on kill. */
function fakeSpawn() {
  /** @type {any[]} */
  const procs = [];
  const spawn = vi.fn((cmd, args) => {
    const proc = /** @type {any} */ (new EventEmitter());
    proc.cmd = cmd;
    proc.args = args;
    proc.bytes = 0;
    proc.stdin = new PassThrough();
    proc.stdin.on('data', (/** @type {Buffer} */ d) => (proc.bytes += d.length));
    proc.stdin.on('finish', () => setImmediate(() => proc.emit('close', 0)));
    proc.kill = vi.fn(() => proc.emit('close', null));
    procs.push(proc);
    return proc;
  });
  return { spawn: /** @type {any} */ (spawn), procs };
}

/** @param {number} ms @param {number} [rate] */
const pcm = (ms, rate = 8000) => Buffer.alloc(Math.round((rate * ms) / 1000) * 2);

describe('playerSink', () => {
  it('starts ffplay on the first audio and drains it on finish', async () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    sink.play(pcm(100), 8000);
    sink.play(pcm(100), 8000);
    expect(procs).toHaveLength(1);
    expect(procs[0].cmd).toBe('ffplay');
    expect(procs[0].args).toContain('8000');
    await sink.finish();
    // two sentences plus the drain silence
    expect(procs[0].bytes).toBeGreaterThan(pcm(200).length);
  });

  it('uses the configured player with the rate filled in', () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink(
      { player: ['aplay', '-r', '{rate}'], leadMs: 50 },
      { spawn, log: () => {} }
    );
    sink.play(pcm(10, 16000), 16000);
    expect([procs[0].cmd, ...procs[0].args]).toEqual(['aplay', '-r', '16000']);
    sink.stop();
  });

  it('kills the player on stop and ignores audio after it', async () => {
    const { spawn, procs } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    sink.play(pcm(10), 8000);
    sink.stop();
    expect(procs[0].kill).toHaveBeenCalledOnce();
    sink.play(pcm(10), 8000);
    expect(procs).toHaveLength(1);
    await sink.finish();
  });

  it('finishes at once when nothing was played', async () => {
    const { spawn } = fakeSpawn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log: () => {} });
    await sink.finish();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('logs player errors', () => {
    const { spawn, procs } = fakeSpawn();
    const log = vi.fn();
    const sink = playerSink({ player: null, leadMs: 0 }, { spawn, log });
    sink.play(pcm(10), 8000);
    procs[0].emit('error', new Error('ENOENT ffplay'));
    procs[0].stdin.emit('error', new Error('EPIPE'));
    expect(log.mock.calls.map((c) => c[0])).toEqual([
      'player: ENOENT ffplay',
      'player input: EPIPE',
    ]);
    sink.stop();
  });
});
