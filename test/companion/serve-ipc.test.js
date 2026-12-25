import { afterEach, describe, expect, test, vi } from 'vitest';
import { companionSocketPath } from '../../src/shared/paths.js';
import {
  inspectServePorts,
  mountServePort,
  unmountServePort,
} from '../../companion/bridge/serve.js';
import { createCompanionIpcClient, startCompanionIpcServer } from '../../companion/bridge/ipc.js';
import { normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { fresh } from '../support.js';

describe('Tailscale Serve dedicated-port coexistence (2b)', () => {
  test('detects existing persistent and foreground ports and refuses to overwrite them', () => {
    const status = JSON.stringify({
      TCP: { 8443: { HTTPS: true } },
      Foreground: { abc: { TCP: { 8445: { HTTPS: true } } } },
    });
    expect([...inspectServePorts(status)].sort()).toEqual([8443, 8445]);

    const exec = vi.fn(() => status);
    const conflict = mountServePort({ httpsPort: 8443, localPort: 50000, exec });
    expect(conflict.ok).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);

    const ok = mountServePort({ httpsPort: 8444, localPort: 50000, exec });
    expect(ok.ok).toBe(true);
    expect(exec).toHaveBeenLastCalledWith(
      'tailscale',
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:50000'],
      expect.any(Object)
    );

    // Unmount removes ONLY port 8444, never resets 8443.
    const off = unmountServePort({ httpsPort: 8444, exec });
    expect(off.ok).toBe(true);
    expect(exec).toHaveBeenLastCalledWith(
      'tailscale',
      ['serve', '--https=8444', 'off'],
      expect.any(Object)
    );

    // Corrupt JSON and exec failures are handled safely without throwing.
    expect([...inspectServePorts('{bad')]).toEqual([]);
    expect([...inspectServePorts('null')]).toEqual([]);
    expect([...inspectServePorts('')]).toEqual([]);
    expect([...inspectServePorts(JSON.stringify({ TCP: { 0: {}, 8444: {} } }))]).toEqual([8444]);
    expect([
      ...inspectServePorts(JSON.stringify({ Foreground: { x: null, y: { TCP: {} } } })),
    ]).toEqual([]);
    const boom = () => {
      throw new Error('tailscale missing');
    };
    const strBoom = () => {
      throw 'string-failure';
    };
    expect(mountServePort({ httpsPort: 8444, localPort: 50000, exec: boom }).ok).toBe(false);
    expect(mountServePort({ httpsPort: 8444, localPort: 50000, exec: strBoom }).ok).toBe(false);
    expect(unmountServePort({ httpsPort: 8444, exec: boom }).ok).toBe(false);
    expect(unmountServePort({ httpsPort: 8444, exec: strBoom }).ok).toBe(false);
  });
});

describe('user-only daemon <-> bridge IPC (2b)', () => {
  /** @type {Array<() => Promise<void>>} */
  const closers = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  test('authenticates IPC requests, streams speech/state/captions, and fails closed when bridge is unreachable', async () => {
    const dir = fresh('ipc-');
    const token = 'a'.repeat(64);
    const socketPath = companionSocketPath({ env: { ...process.env, ECHAN_HOME: dir }, token });
    /** @type {any[]} */
    const received = [];
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      desiredRoute: 'phone',
      routeGen: 3,
      avatarTarget: 'phone',
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });

    const srv = await startCompanionIpcServer({
      socketPath,
      token,
      handlers: {
        getPolicy: () => ({ policy, connected: true }),
        onState: (ev) => {
          received.push(['state', ev]);
        },
        onCaption: (ev) => {
          received.push(['caption', ev]);
        },
        onSpeechBegin: (m) => {
          received.push(['begin', m]);
        },
        onSpeechLine: (m) => {
          received.push(['line', m]);
        },
        onSpeechAudio: (m) => {
          received.push(['audio', { ...m, bytes: m.pcm.length }]);
        },
        onSpeechEnd: (m) => {
          received.push(['end', m]);
        },
        onSpeechCancel: (m) => {
          received.push(['cancel', m]);
        },
        onHold: (m) => {
          received.push(['hold', m]);
        },
      },
    });
    closers.push(srv.close);

    const client = createCompanionIpcClient({
      socketPath,
      token,
      initialPolicy: { ...policy, route: 'hold' },
      log: vi.fn(),
    });
    await client.refreshPolicy();
    expect(client.getPolicy().route).toBe('phone');
    expect(client.isConnected()).toBe(true);

    await client.sendState?.({
      sessionId: 's1',
      harness: 'agy',
      label: 'kyoten · agy',
      routeGen: 3,
      kind: 'stop',
      at: 1000,
    });
    await client.sendCaption?.({
      sessionId: 's1',
      routeGen: 3,
      lines: [{ text: 'テストだよ。', tag: '[優しく]' }],
      reason: 'voice-off',
      at: 1001,
    });

    const sink = client.makeRemoteSink({
      sessionId: 's1',
      routeGen: 3,
      captions: true,
      onDrop: vi.fn(),
    });
    sink.line?.('[優しく]できたよ。');
    sink.play(Buffer.alloc(32), 24000);
    await sink.finish();

    expect(received.map(([k]) => k)).toEqual(['state', 'caption', 'begin', 'line', 'audio', 'end']);

    // Unauthorized, invalid JSON, unknown route, and missing admin return proper status codes.
    const { request } = await import('../../src/shared/client.js');
    expect((await request({ socketPath, path: '/v1/policy', token: 'wrong' })).status).toBe(401);
    expect(
      (
        await request({
          socketPath,
          method: 'POST',
          path: '/v1/state',
          raw: Buffer.from('{'),
          token,
        })
      ).status
    ).toBe(400);
    expect((await request({ socketPath, path: '/v1/nope', token })).status).toBe(404);
    expect(
      (await request({ socketPath, method: 'POST', path: '/v1/admin/status', json: {}, token }))
        .status
    ).toBe(404);

    // Server handler throw returns 500 and client postJson / audio propagate error cleanly.
    const errDir = fresh('ipc-err-');
    const errSock = companionSocketPath({ env: { ...process.env, ECHAN_HOME: errDir }, token });
    const errSrv = await startCompanionIpcServer({
      socketPath: errSock,
      token,
      handlers: {
        getPolicy: () => ({ policy, connected: true }),
        onState: () => {
          throw new Error('state boom');
        },
        onSpeechAudio: () => {
          throw new Error('audio boom');
        },
      },
    });
    closers.push(errSrv.close);
    const errClient = createCompanionIpcClient({
      socketPath: errSock,
      token,
      initialPolicy: policy,
      log: vi.fn(),
    });
    await expect(errClient.sendState({ sessionId: 's1' })).rejects.toThrow(/state boom/);
    const errSink = errClient.makeRemoteSink({
      sessionId: 's1',
      routeGen: 3,
      captions: true,
      onDrop: vi.fn(),
    });
    errSink.play(Buffer.alloc(16), 24000);
    await expect(errSink.finish()).rejects.toThrow(/audio boom/);

    // Oversize JSON (> 256 KiB) and oversize audio (> 2 MiB) return 400; non-200 /v1/policy fails closed to Hold.
    expect(
      (
        await request({
          socketPath: errSock,
          method: 'POST',
          path: '/v1/state',
          raw: Buffer.alloc(300_000, 0x20),
          token,
        })
      ).status
    ).toBe(400);
    expect(
      (
        await request({
          socketPath: errSock,
          method: 'POST',
          path: '/v1/speech/audio?generation=g1&sessionId=s1&routeGen=1&seq=0&rate=24000',
          raw: Buffer.alloc(2 * 1024 * 1024 + 16),
          token,
        })
      ).status
    ).toBe(400);
    // Optional handlers may be omitted without erroring.
    const minDir = fresh('ipc-min-');
    const minSock = companionSocketPath({ env: { ...process.env, ECHAN_HOME: minDir }, token });
    const minSrv = await startCompanionIpcServer({
      socketPath: minSock,
      token,
      handlers: { getPolicy: () => ({ policy: { ...policy, route: 'pc' }, connected: false }) },
    });
    closers.push(minSrv.close);
    expect(
      (
        await request({
          socketPath: minSock,
          method: 'POST',
          path: '/v1/state',
          json: { ok: true },
          token,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await request({
          socketPath: minSock,
          method: 'POST',
          path: '/v1/speech/audio?generation=g1&sessionId=s1&routeGen=1&seq=0&rate=24000',
          raw: Buffer.alloc(16),
          token,
        })
      ).status
    ).toBe(200);

    // Non-JSON error response falls back to status text in postJson and audio.
    const rawFailClient = createCompanionIpcClient({
      socketPath: minSock,
      token,
      initialPolicy: { ...policy, route: 'pc' },
      log: vi.fn(),
      request: /** @type {any} */ (vi.fn(async () => ({ status: 503, json: null }))),
    });
    await expect(rawFailClient.sendState({ sessionId: 's1' })).rejects.toThrow(/HTTP 503/);
    const rawSink = rawFailClient.makeRemoteSink({
      sessionId: 's1',
      routeGen: 1,
      captions: true,
      onDrop: vi.fn(),
    });
    rawSink.play(Buffer.alloc(8), 24000);
    await expect(rawSink.finish()).rejects.toThrow(/HTTP 503/);
    // When route is 'pc', bridge unreachable does NOT override route to 'hold'.
    expect(await rawFailClient.refreshPolicy()).toBe(false);
    expect(rawFailClient.getPolicy().route).toBe('pc');

    const unauthClient = createCompanionIpcClient({
      socketPath: errSock,
      token: 'wrong',
      initialPolicy: { ...policy, route: 'phone' },
      log: vi.fn(),
    });
    expect(await unauthClient.refreshPolicy()).toBe(false);
    expect(unauthClient.getPolicy().route).toBe('hold');

    // When bridge stops, refreshPolicy fails closed to Hold (never PC) and onHold swallows send failure.
    await srv.close();
    closers.pop();
    client.onHold('bridge-gone', 4);
    await client.refreshPolicy();
    expect(client.isConnected()).toBe(false);
    expect(client.getPolicy().route).toBe('hold');
  });
});
