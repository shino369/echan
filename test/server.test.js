import { EventEmitter } from 'node:events';
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { NotRunningError, request } from '../src/shared/client.js';
import { AlreadyRunningError, isLive } from '../src/shared/listen.js';
import { MotionError } from '../src/shared/motions.js';
import { socketPath as endpointFor } from '../src/shared/paths.js';
import { MAX_JSON_BYTES, ROUTES, startControlServer } from '../src/main/server.js';
import { fresh } from './support.js';

/** @type {(() => Promise<void>)[]} */
const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await /** @type {() => Promise<void>} */ (cleanups.pop())();
});

const socketIn = () => endpointFor({ env: { ...process.env, ECHAN_HOME: fresh() } });

/** @param {Partial<import('../src/main/server.js').Handlers>} handlers @param {string} [socketPath] @param {string} [token] */
async function serve(handlers, socketPath = socketIn(), token) {
  const server = await startControlServer({
    socketPath,
    token,
    handlers: {
      health: async () => ({ ok: true }),
      rig: async () => ({ ok: true, rig: 'r' }),
      state: async () => ({ ok: true, state: 's' }),
      cues: async () => ({ ok: true, cues: [] }),
      snapshot: async () => Buffer.from('PNG'),
      command: async (body) => ({ ok: true, echo: body }),
      chunk: async (body) => ({ ok: true, chunk: body }),
      model: async (body) => ({ ok: true, model: body }),
      quit: async () => ({ ok: true, quitting: true }),
      audio: async (stream, query) => {
        let n = 0;
        for await (const part of stream) n += part.length;
        return { ok: true, bytes: n, rate: query.get('rate') };
      },
      ...handlers,
    },
  });
  cleanups.push(() => server.close());
  return { server: server.server, socketPath };
}

describe('control server and client', () => {
  it('answers every GET route', async () => {
    const { socketPath } = await serve({});
    expect(await request({ socketPath, path: '/v1/health' })).toEqual({
      status: 200,
      json: { ok: true },
    });
    expect((await request({ socketPath, path: '/v1/rig' })).json).toEqual({ ok: true, rig: 'r' });
    expect((await request({ socketPath, path: '/v1/state' })).json.state).toBe('s');
    expect((await request({ socketPath, path: '/v1/cues' })).json.cues).toEqual([]);
    const snap = await request({ socketPath, path: '/v1/snapshot?scale=0.5' });
    expect(snap.status).toBe(200);
    expect(snap.body?.toString()).toBe('PNG');
  });

  it.skipIf(process.platform === 'win32')('makes the socket private to the user', async () => {
    const { socketPath } = await serve({});
    expect(statSync(socketPath).mode & 0o077).toBe(0);
  });

  it('enforces bearer token auth when configured', async () => {
    const token = 'b'.repeat(64);
    const { socketPath } = await serve({}, socketIn(), token);
    expect((await request({ socketPath, path: '/v1/health' })).status).toBe(401);
    expect((await request({ socketPath, path: '/v1/health', token: 'c'.repeat(64) })).status).toBe(
      401
    );
    expect((await request({ socketPath, path: '/v1/health', token })).status).toBe(200);
  });

  it('relays commands and chunks as JSON', async () => {
    const { socketPath } = await serve({});
    const res = await request({
      socketPath,
      method: 'POST',
      path: '/v1/command',
      json: { cue: 'smile' },
    });
    expect(res).toEqual({ status: 200, json: { ok: true, echo: { cue: 'smile' } } });
    const chunk = await request({
      socketPath,
      method: 'POST',
      path: '/v1/chunk',
      json: { text: 'a' },
    });
    expect(chunk.json.chunk).toEqual({ text: 'a' });
    const model = await request({
      socketPath,
      method: 'POST',
      path: '/v1/model',
      json: { name: 'kaguya' },
    });
    expect(model).toEqual({ status: 200, json: { ok: true, model: { name: 'kaguya' } } });
    const quit = await request({ socketPath, method: 'POST', path: '/v1/quit', json: {} });
    expect(quit.json).toEqual({ ok: true, quitting: true });
  });

  it('streams audio to the handler', async () => {
    const { socketPath } = await serve({});
    const res = await request({
      socketPath,
      method: 'POST',
      path: '/v1/audio?rate=44100',
      stream: Readable.from([Buffer.alloc(1000), Buffer.alloc(24)]),
    });
    expect(res.json).toEqual({ ok: true, bytes: 1024, rate: '44100' });
  });

  it('streams on a kept-alive socket after another request', async () => {
    const { socketPath } = await serve({});
    await request({ socketPath, path: '/v1/health' });
    const res = await request({
      socketPath,
      method: 'POST',
      path: '/v1/audio?rate=8000',
      stream: Readable.from([Buffer.alloc(10)]),
      timeoutMs: 2000,
    });
    expect(res.json).toEqual({ ok: true, bytes: 10, rate: '8000' });
  });

  it('turns motion errors into 400 with the fix', async () => {
    const { socketPath } = await serve({
      command: async () => {
        throw new MotionError('unknown cue "dance"', 'Use one of: idle');
      },
    });
    const res = await request({
      socketPath,
      method: 'POST',
      path: '/v1/command',
      json: { cue: 'dance' },
    });
    expect(res).toEqual({
      status: 400,
      json: { ok: false, error: 'unknown cue "dance"', fix: 'Use one of: idle' },
    });
  });

  it('marks audio failures that happen after playback has started', async () => {
    const motion = await serve({
      audio: async (stream) => {
        stream.resume();
        const error = new MotionError('audio is longer than 30 min', 'split the speech');
        throw Object.assign(error, { audioStarted: true });
      },
    });
    const motionRes = await request({
      socketPath: motion.socketPath,
      method: 'POST',
      path: '/v1/audio?rate=8000',
      stream: Readable.from([Buffer.alloc(2)]),
    });
    expect(motionRes).toEqual({
      status: 400,
      json: {
        ok: false,
        error: 'audio is longer than 30 min',
        fix: 'split the speech',
        audioStarted: true,
      },
    });
    const other = await serve({
      audio: async (stream) => {
        stream.resume();
        throw Object.assign(new Error('renderer never confirmed playback'), {
          audioStarted: true,
        });
      },
    });
    const otherRes = await request({
      socketPath: other.socketPath,
      method: 'POST',
      path: '/v1/audio?rate=8000',
      stream: Readable.from([Buffer.alloc(2)]),
    });
    expect(otherRes).toEqual({
      status: 500,
      json: {
        ok: false,
        error: 'renderer never confirmed playback',
        audioStarted: true,
      },
    });
  });

  it('reports other failures as 500 without a stack', async () => {
    const { socketPath } = await serve({
      state: async () => {
        throw new Error('renderer gone');
      },
    });
    expect(await request({ socketPath, path: '/v1/state' })).toEqual({
      status: 500,
      json: { ok: false, error: 'renderer gone' },
    });
  });

  it('refuses bad JSON, oversized bodies, unknown routes, and wrong methods', async () => {
    const { socketPath } = await serve({});
    const bad = await request({
      socketPath,
      method: 'POST',
      path: '/v1/command',
      raw: Buffer.from('{oops'),
    });
    expect(bad).toMatchObject({ status: 400, json: { ok: false, error: 'invalid JSON' } });
    const big = await request({
      socketPath,
      method: 'POST',
      path: '/v1/command',
      raw: Buffer.alloc(MAX_JSON_BYTES + 1, 0x20),
    });
    expect(big.status).toBe(413);
    const missing = await request({ socketPath, path: '/v1/dance' });
    expect(missing.status).toBe(404);
    expect(missing.json.fix).toContain('/v1/command');
    const method = await request({ socketPath, method: 'POST', path: '/v1/state', json: {} });
    expect(method.status).toBe(405);
    expect(Object.keys(ROUTES)).toContain('POST /v1/audio');
  });

  it('replaces a stale socket file but refuses a live server', async () => {
    const socketPath = socketIn();
    expect(await isLive(socketPath)).toBe(false);
    if (process.platform !== 'win32') writeFileSync(socketPath, '');
    await serve({}, socketPath);
    expect(await isLive(socketPath)).toBe(true);
    expect((await request({ socketPath, path: '/v1/health' })).status).toBe(200);
    await expect(
      startControlServer({ socketPath, handlers: /** @type {any} */ ({}) })
    ).rejects.toBeInstanceOf(AlreadyRunningError);
  });

  it('tells the client when the app is not running', async () => {
    await expect(request({ socketPath: socketIn(), path: '/v1/health' })).rejects.toBeInstanceOf(
      NotRunningError
    );
  });

  it('leaves an audio stream unread when the app is not running', async () => {
    const stream = new PassThrough();
    stream.end(Buffer.from([1, 2]));
    await expect(
      request({ socketPath: socketIn(), path: '/v1/audio?rate=8000', method: 'POST', stream })
    ).rejects.toBeInstanceOf(NotRunningError);
    expect(stream.read()).toEqual(Buffer.from([1, 2]));
  });

  it('answers 400 to a request line it cannot parse', async () => {
    const { socketPath } = await serve({});
    const reply = await new Promise((resolve) => {
      const sock = net.connect(socketPath, () => sock.write('GET // HTTP/1.1\r\nHost: x\r\n\r\n'));
      let text = '';
      sock.on('data', (d) => {
        text += d;
        if (text.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(text.split('\r\n')[0]);
        }
      });
    });
    expect(reply).toBe('HTTP/1.1 400 Bad Request');
  });

  it.skipIf(process.platform === 'win32')(
    'keeps the socket and its folder private to the user',
    async () => {
      const socketPath = socketIn();
      chmodSync(path.dirname(socketPath), 0o755);
      await serve({}, socketPath);
      expect(statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    }
  );

  it('never cuts off a long audio stream', async () => {
    const { server } = await serve({});
    expect(server.requestTimeout).toBe(0);
  });

  it('times out a hung request', async () => {
    const { socketPath } = await serve({ state: () => new Promise(() => {}) });
    await expect(request({ socketPath, path: '/v1/state', timeoutMs: 100 })).rejects.toThrow(
      /timed out/
    );
  });

  it('returns raw bodies that are not JSON', async () => {
    const { socketPath } = await serve({ snapshot: async () => Buffer.from([1, 2, 3]) });
    const res = await request({ socketPath, path: '/v1/snapshot' });
    expect(res.json).toBeUndefined();
    expect([...(res.body ?? [])]).toEqual([1, 2, 3]);
  });

  it('rejects cleanly when a server sends malformed JSON', async () => {
    const http = await import('node:http');
    const socketPath = socketIn();
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{broken');
    });
    await new Promise((r) => server.listen(socketPath, () => r(undefined)));
    cleanups.push(
      () =>
        new Promise((r) => {
          server.closeAllConnections();
          server.close(() => r(undefined));
        })
    );
    await expect(request({ socketPath, path: '/v1/health' })).rejects.toThrow(SyntaxError);
  });

  it('rethrows non-EADDRINUSE listen errors directly', async () => {
    const http = await import('node:http');
    const { listenPrivate } = await import('../src/shared/listen.js');
    const bad = process.platform === 'win32' ? '\\\\.\\pipe\\' : '/nonexistent-dir-echan/a.sock';
    const srv = http.createServer();
    await expect(listenPrivate(srv, bad, 'Test')).rejects.toThrow();
  });

  it('maps EADDRINUSE and rethrows other listen errors', async () => {
    const { listenPrivate } = await import('../src/shared/listen.js');
    /** @param {string} code */
    const failing = (code) => {
      const server = new EventEmitter();
      /** @type {any} */ (server).listen = () => {
        queueMicrotask(() => server.emit('error', Object.assign(new Error(code), { code })));
      };
      return /** @type {any} */ (server);
    };
    await expect(
      listenPrivate(failing('EADDRINUSE'), '\\\\.\\pipe\\echan-test', 'Test')
    ).rejects.toBeInstanceOf(AlreadyRunningError);
    await expect(
      listenPrivate(failing('EPERM'), '\\\\.\\pipe\\echan-test', 'Test')
    ).rejects.toThrow('EPERM');
  });
});
