import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { companionPath, companionSocketPath } from '../../src/shared/paths.js';
import {
  inspectServePorts,
  mountServePort,
  parseServeOrigin,
  parseTailnetHost,
  unmountServePort,
} from '../../companion/bridge/serve.js';
import { createCompanionIpcClient, startCompanionIpcServer } from '../../companion/bridge/ipc.js';
import { DEFAULT_COMPANION_POLICY, normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { saveCompanionPolicy } from '../../src/daemon/companion-store.js';
import { loadConfig } from '../../src/voice/config.js';
import { createDaemon } from '../../src/daemon/daemon.js';
import { fresh } from '../support.js';

describe('Tailscale Serve dedicated-port coexistence (2b)', () => {
  test('detects existing persistent and foreground ports and refuses to overwrite them', () => {
    const status = JSON.stringify({
      TCP: { 8443: { HTTPS: true } },
      Foreground: { abc: { TCP: { 8445: { HTTPS: true } } } },
    });
    expect([...inspectServePorts(status)].sort()).toEqual([8443, 8445]);

    const exec = vi.fn((_bin, args) => {
      if (args[0] === 'serve' && args[1] === 'status') return status;
      if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: 'shino.tail.ts.net.' } });
      return '';
    });
    const conflict = mountServePort({ httpsPort: 8443, localPort: 50000, exec });
    expect(conflict.ok).toBe(false);
    expect(exec).toHaveBeenCalledTimes(1);

    const ok = mountServePort({ httpsPort: 8444, localPort: 50000, exec });
    expect(ok).toEqual({ ok: true, origin: 'https://shino.tail.ts.net:8444' });
    expect(exec).toHaveBeenCalledWith(
      'tailscale',
      ['serve', '--bg', '--https=8444', 'http://127.0.0.1:50000'],
      expect.any(Object)
    );
    // Web key in `tailscale serve status --json` directly supplies origin (s8).
    const webExec = vi.fn((_bin, args) => {
      if (args[0] === 'serve' && args[1] === 'status') {
        return webExec.mock.calls.length === 1
          ? '{}'
          : JSON.stringify({ Web: { 'pc.tail.ts.net:8444': {} } });
      }
      return '';
    });
    expect(mountServePort({ httpsPort: 8444, localPort: 50000, exec: webExec })).toEqual({
      ok: true,
      origin: 'https://pc.tail.ts.net:8444',
    });
    expect(parseTailnetHost('')).toBeNull();
    expect(parseTailnetHost('{bad')).toBeNull();
    expect(parseTailnetHost('{}')).toBeNull();
    expect(parseTailnetHost(JSON.stringify({ Self: { DNSName: '...' } }))).toBeNull();
    expect(parseServeOrigin('', 8444)).toBeNull();
    expect(parseServeOrigin('{bad', 8444)).toBeNull();
    expect(parseServeOrigin('{}', 8444)).toBeNull();
    expect(
      parseServeOrigin(JSON.stringify({ Web: { 'pc.tail.ts.net:9999': {} } }), 8444)
    ).toBeNull();
    // Port 443 omits :443 from Web key origin so it matches browser Origin header (s16).
    expect(parseServeOrigin(JSON.stringify({ Web: { 'pc.tail.ts.net:443': {} } }), 443)).toBe(
      'https://pc.tail.ts.net'
    );
    // Port 443 omits :443 suffix and origin errors degrade to origin: null.
    const errAfterExec = vi.fn((_bin, args) => {
      if (args[0] === 'serve' && args[1] === 'status') {
        if (errAfterExec.mock.calls.length > 1) throw new Error('status fail');
        return '{}';
      }
      if (args[0] === 'status') throw new Error('no status');
      return '';
    });
    expect(mountServePort({ httpsPort: 443, localPort: 50000, exec: errAfterExec })).toEqual({
      ok: true,
      origin: null,
    });
    const p443Exec = vi.fn((_bin, args) => {
      if (args[0] === 'status') return JSON.stringify({ Self: { DNSName: 'pc.tail.ts.net.' } });
      return '{}';
    });
    expect(mountServePort({ httpsPort: 443, localPort: 50000, exec: p443Exec })).toEqual({
      ok: true,
      origin: 'https://pc.tail.ts.net',
    });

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

  test('daemon live-refreshes companion policy across bridge startup, route switches, and offline file edits (s6)', async () => {
    const dir = fresh('daemon-live-comp-');
    const env = { ...process.env, ECHAN_HOME: dir };
    const token = 'e'.repeat(64);
    const socketPath = companionSocketPath({ env, token });
    const policyFile = companionPath({ env });

    // Start daemon BEFORE companion.json or bridge exist: zero IPC calls while absent.
    const client = createCompanionIpcClient({
      socketPath,
      token,
      initialPolicy: DEFAULT_COMPANION_POLICY,
      policyFile,
      log: vi.fn(),
    });
    expect(await client.refreshPolicy()).toBe(false);
    expect(client.getPolicy().enabled).toBe(false);

    let livePolicy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      desiredRoute: 'phone',
      routeGen: 2,
      avatarTarget: 'phone',
      sharedSessions: ['claude:live1'],
      selectedSession: 'claude:live1',
    });
    let liveConnected = true;
    /** @type {any[]} */
    const remoteEvents = [];
    const srv = await startCompanionIpcServer({
      socketPath,
      token,
      handlers: {
        getPolicy: () => ({ policy: livePolicy, connected: liveConnected }),
        onState: (ev) => {
          remoteEvents.push(['state', ev]);
        },
        onSpeechBegin: (m) => {
          remoteEvents.push(['begin', m]);
        },
        onSpeechLine: (m) => {
          remoteEvents.push(['line', m]);
        },
        onSpeechAudio: (m) => {
          remoteEvents.push(['audio', m.pcm.length]);
        },
        onSpeechEnd: (m) => {
          remoteEvents.push(['end', m]);
        },
      },
    });
    closers.push(srv.close);

    // Bridge creates companion.json and starts up -> running daemon discovers it on next event without restart!
    saveCompanionPolicy(policyFile, livePolicy);
    const makeLocalSink = vi.fn(() => ({
      play: vi.fn(),
      line: vi.fn(),
      finish: async () => {},
      stop: vi.fn(),
    }));
    const daemon = createDaemon({
      loadSwitches: () => ({ voice: true, avatar: false, control: false }),
      loadVoiceConfig: () => loadConfig(path.join(dir, 'config.json')),
      engineUp: async () => true,
      speak: async (_job, _config, { play, onLine }) => {
        onLine?.('[優しく]ライブ切替成功');
        play(Buffer.alloc(32), 24000);
      },
      makeSink: makeLocalSink,
      app: { ensure: async () => false, send: async () => false },
      companion: client,
      companionPollMs: 30,
      log: vi.fn(),
      onIdleExit: vi.fn(),
    });
    closers.push(async () => daemon.close());

    daemon.event({
      harness: 'claude',
      payload: {
        hook_event_name: 'Stop',
        session_id: 'live1',
        last_assistant_message: 'テスト応答',
      },
    });
    await daemon.settled();
    for (let i = 0; i < 40 && !remoteEvents.some(([k]) => k === 'end'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Audio routed strictly to phone (remote IPC) — PC local sink was NEVER invoked!
    expect(makeLocalSink).not.toHaveBeenCalled();
    expect(remoteEvents.some(([k, ev]) => k === 'begin' && ev.sessionKey === 'claude:live1')).toBe(
      true
    );

    // Bridge stops while route=phone -> daemon fails closed to Hold (zero PC leakage) and tracks offline PC recovery.
    await srv.close();
    closers.pop();
    expect(await client.refreshPolicy()).toBe(false);
    expect(client.getPolicy().route).toBe('hold');
    // Corrupt policyFile fails closed to Hold; removing policyFile returns to default disabled.
    fs.writeFileSync(policyFile, '{corrupt');
    expect(await client.refreshPolicy()).toBe(false);
    expect(client.getPolicy().route).toBe('hold');
    fs.unlinkSync(policyFile);
    expect(await client.refreshPolicy()).toBe(false);
    expect(client.getPolicy().enabled).toBe(false);
    // Re-create policyFile on PC route -> offline fallback loads it cleanly.
    saveCompanionPolicy(
      policyFile,
      normalizeCompanionPolicy({ enabled: true, route: 'pc', desiredRoute: 'pc', routeGen: 3 })
    );
    expect(await client.refreshPolicy()).toBe(false);
    expect(client.getPolicy().route).toBe('pc');
    expect(path.basename(policyFile)).toBe('companion.json');
  });
});
