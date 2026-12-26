import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { startCompanionBridge } from '../../companion/bridge/bridge.js';
import { createCompanionIpcClient } from '../../companion/bridge/ipc.js';
import { decodeAudioFrame } from '../../companion/bridge/protocol.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
} from '../../src/shared/paths.js';
import { fresh } from '../support.js';

describe('companion bridge end-to-end (2c)', () => {
  /** @type {Array<() => Promise<void>>} */
  const closers = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function bootBridge() {
    const dir = fresh('bridge-');
    const modelDir = path.join(dir, 'model');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'rig.json'), '{"ok":true}');
    fs.writeFileSync(path.join(modelDir, 'p2l.js'), 'export const ok = 1;');
    const token = 'b'.repeat(64);
    const env = { ...process.env, ECHAN_HOME: dir };
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      modelDir,
      secureCookie: false,
      log: vi.fn(),
    });
    closers.push(bridge.close);
    return { bridge, dir, token, env };
  }

  /** @param {string} baseUrl @param {string} deviceName @param {any} bridge */
  async function pairDevice(baseUrl, deviceName, bridge) {
    const started = bridge.startPairing({ hostLabel: 'test-pc' });
    const claimRes = await fetch(`${baseUrl}/api/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ code: started.code, deviceName }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = await claimRes.json();
    const approved = bridge.approvePairing(claimed.claimId);
    expect(approved.ok).toBe(true);
    const exRes = await fetch(`${baseUrl}/api/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ claimId: claimed.claimId }),
    });
    expect(exRes.status).toBe(200);
    const cookie = exRes.headers.get('set-cookie') ?? '';
    const match = cookie.match(/echan_companion=([^;]+)/);
    return { token: match?.[1] ?? '', deviceId: approved.ok ? approved.device.id : '' };
  }

  test('blocks unauthenticated access, pairs device, streams paced PCM, replays from inbox, transitions to Hold on disconnect, and revokes (T05/T06/T09)', async () => {
    const { bridge, token: ipcToken, env } = await bootBridge();

    // Unauthenticated requests to model and /api/me are rejected.
    expect((await fetch(`${bridge.url}/model/rig.json`)).status).toBe(401);
    expect((await fetch(`${bridge.url}/api/me`)).status).toBe(401);

    // Pair Pixel 8a and connect single WSS with Bearer token.
    const { token: devToken, deviceId } = await pairDevice(bridge.url, 'Pixel 8a', bridge);
    expect(devToken.length).toBeGreaterThan(32);

    // Authenticated whitelisted model access succeeds; non-whitelisted files return 404.
    expect(
      (
        await fetch(`${bridge.url}/model/rig.json`, {
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).status
    ).toBe(200);
    expect(
      (
        await fetch(`${bridge.url}/model/../companion-devices.json`, {
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).status
    ).toBe(404);

    // Connect single WSS.
    const wsUrl = bridge.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl, {
      // @ts-ignore Node 24 undici WebSocket supports headers init
      headers: { authorization: `Bearer ${devToken}`, origin: bridge.url },
    });
    ws.binaryType = 'arraybuffer';
    /** @type {any[]} */
    const jsonMsgs = [];
    /** @type {Buffer[]} */
    const binMsgs = [];
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') jsonMsgs.push(JSON.parse(e.data));
      else binMsgs.push(Buffer.from(/** @type {ArrayBuffer} */ (e.data)));
    };
    await new Promise((r) => (ws.onopen = r));
    ws.send(JSON.stringify({ v: 1, type: 'hello', codecs: ['pcm_s16le'] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(jsonMsgs.some((m) => m.type === 'welcome')).toBe(true);

    // Switch route to Phone now that Pixel is connected, and stream one speech item via daemon IPC.
    const moved = bridge.setRoute('phone');
    expect(moved.ok).toBe(true);
    const routeGen = moved.policy.routeGen;

    const ipc = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token: ipcToken }),
      token: ipcToken,
      initialPolicy: moved.policy,
      log: vi.fn(),
    });
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    sink.line?.('[優しく]こんにちは。');
    sink.play(Buffer.alloc(20_000, 0x11), 24000);
    await sink.finish();
    await new Promise((r) => setTimeout(r, 40));

    expect(jsonMsgs.some((m) => m.type === 'speech.begin')).toBe(true);
    expect(
      jsonMsgs.some((m) => m.type === 'speech.line' && m.text === '[優しく]こんにちは。')
    ).toBe(true);
    expect(jsonMsgs.some((m) => m.type === 'speech.end' && m.totalSamples === 10_000)).toBe(true);
    // 20,000 bytes split into 3 paced chunks (8192 + 8192 + 3616).
    expect(binMsgs.length).toBe(3);
    const decoded0 = decodeAudioFrame(binMsgs[0]);
    expect(decoded0.ok && decoded0.frame.routeGen).toBe(routeGen);

    // Replay from inbox uses a fresh streamId/generation (T09).
    const inboxItems = bridge.listInbox();
    expect(inboxItems).toHaveLength(1);
    const beforeBin = binMsgs.length;
    ws.send(JSON.stringify({ v: 1, type: 'replay', itemId: inboxItems[0].id, requestId: 'rp1' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(binMsgs.length).toBe(beforeBin + 3);

    // Disconnecting WSS while route=phone immediately moves PC policy to Hold (T05).
    ws.close(1000);
    await new Promise((r) => setTimeout(r, 40));
    expect(bridge.getPolicy().route).toBe('hold');

    // Revoking device rejects future auth and model access (T06).
    expect(bridge.revokeDevice(deviceId)).toBe(true);
    expect(
      (
        await fetch(`${bridge.url}/model/rig.json`, {
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).status
    ).toBe(401);
  });

  test('enforces HTTP/WSS security checks, handles all client commands, IPC state/caption/cancel/hold, and admin endpoints', async () => {
    const { bridge, token: ipcToken, env } = await bootBridge();

    // HTTP method/origin/path/auth guards
    expect((await fetch(`${bridge.url}/`, { method: 'DELETE' })).status).toBe(405);
    expect((await fetch(`${bridge.url}/nope`)).status).toBe(404);
    expect((await fetch(`${bridge.url}/`)).status).toBe(200);
    expect(
      (
        await fetch(`${bridge.url}/api/pair/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
          body: '{}',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${bridge.url}/api/pair/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: bridge.url },
          body: '{bad',
        })
      ).status
    ).toBe(400);
    expect(
      (
        await fetch(`${bridge.url}/api/pair/exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
          body: '{}',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await fetch(`${bridge.url}/api/pair/exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: bridge.url },
          body: JSON.stringify({ claimId: 'missing' }),
        })
      ).status
    ).toBe(410);
    // An active unapproved claim still returns 202 pending until approved or superseded (r2-4).
    const pendPair = bridge.startPairing({ hostLabel: 'pc' });
    const pendClaim = await (
      await fetch(`${bridge.url}/api/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: bridge.url },
        body: JSON.stringify({ code: pendPair.code, deviceName: 'PendingPhone' }),
      })
    ).json();
    expect(
      (
        await fetch(`${bridge.url}/api/pair/exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: bridge.url },
          body: JSON.stringify({ claimId: pendClaim.claimId }),
        })
      ).status
    ).toBe(202);

    const { token: devToken, deviceId } = await pairDevice(bridge.url, 'Pixel 8a', bridge);
    expect(
      (await fetch(`${bridge.url}/api/me`, { headers: { authorization: `Bearer ${devToken}` } }))
        .status
    ).toBe(200);

    // Connect WSS and exercise all client commands
    const wsUrl = bridge.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl, {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${devToken}`, origin: bridge.url },
    });
    /** @type {any[]} */
    const msgs = [];
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') msgs.push(JSON.parse(e.data));
    };
    await new Promise((r) => (ws.onopen = r));
    ws.send('not-valid-json');
    ws.send(JSON.stringify({ v: 1, type: 'hello', codecs: ['pcm_s16le'] }));
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'subscribe',
        selectionMode: 'all-shared',
        captions: true,
        requestId: 'sub1',
      })
    );
    ws.send(JSON.stringify({ v: 1, type: 'subscribe', captions: false, requestId: 'sub1' }));
    ws.send(JSON.stringify({ v: 1, type: 'route.request', route: 'phone', requestId: 'rt1' }));
    ws.send(JSON.stringify({ v: 1, type: 'inbox.list' }));
    ws.send(JSON.stringify({ v: 1, type: 'replay', itemId: 'missing-id', requestId: 'rp-miss' }));
    for (let i = 0; i < 40 && !msgs.some((m) => m.type === 'unavailable'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(msgs.some((m) => m.type === 'error')).toBe(true);
    expect(msgs.some((m) => m.type === 'unavailable' && m.itemId === 'missing-id')).toBe(true);
    expect(bridge.getPolicy().route).toBe('phone');

    // Push state, caption, cancelled speech, and hold via daemon IPC
    const ipc = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token: ipcToken }),
      token: ipcToken,
      initialPolicy: bridge.getPolicy(),
      log: vi.fn(),
    });
    await ipc.sendState?.({
      sessionId: 's1',
      harness: 'agy',
      label: 'kyoten · agy',
      routeGen: bridge.getPolicy().routeGen,
      kind: 'pre_tool',
      at: Date.now(),
    });
    await ipc.sendCaption?.({
      sessionId: 's1',
      routeGen: bridge.getPolicy().routeGen,
      lines: [{ text: '字幕だけだよ', tag: '[優しく]' }],
      reason: 'voice-off',
      at: Date.now(),
    });
    const cancelSink = ipc.makeRemoteSink({
      sessionId: 's1',
      routeGen: bridge.getPolicy().routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    cancelSink.play(Buffer.alloc(64), 24000);
    await new Promise((r) => setTimeout(r, 15));
    ws.send(JSON.stringify({ v: 1, type: 'stop', requestId: 'st1' }));
    cancelSink.stop();
    await cancelSink.finish();

    const itemId = bridge.listInbox()[0]?.id;
    if (itemId) ws.send(JSON.stringify({ v: 1, type: 'played', itemId, requestId: 'pl1' }));
    ipc.onHold('test-hold', bridge.getPolicy().routeGen);
    await new Promise((r) => setTimeout(r, 40));
    expect(bridge.getPolicy().route).toBe('hold');
    expect(msgs.some((m) => m.type === 'state')).toBe(true);
    expect(msgs.some((m) => m.type === 'speech.caption')).toBe(true);
    expect(msgs.some((m) => m.type === 'speech.cancel')).toBe(true);

    // Narrowing sharedSessions purges removed session inbox items (matching mapped opaque s1, s9),
    // sendSnapshot never leaks raw host selectedSession key, and subscribe supports sessionId (s10).
    bridge.updatePolicy({
      sharedSessions: ['agy:secret-uuid-1'],
      selectedSession: 'agy:secret-uuid-1',
    });
    await ipc.sendState?.({
      sessionId: 's1',
      sessionKey: 'agy:secret-uuid-1',
      harness: 'agy',
      label: 'kyoten · agy',
      routeGen: bridge.getPolicy().routeGen,
      kind: 'stop',
      at: Date.now(),
    });
    await ipc.sendCaption?.({
      sessionId: 's1',
      sessionKey: 'agy:secret-uuid-1',
      routeGen: bridge.getPolicy().routeGen,
      lines: [{ text: '秘密字幕だよ', tag: '[優しく]' }],
      reason: 'voice-off',
      at: Date.now(),
    });
    const prevSnapCount = msgs.filter((m) => m.type === 'snapshot').length;
    ws.send(JSON.stringify({ v: 1, type: 'hello', codecs: ['pcm_s16le'] }));
    for (
      let i = 0;
      i < 40 && msgs.filter((m) => m.type === 'snapshot').length <= prevSnapCount;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const latestSnap = msgs.filter((m) => m.type === 'snapshot').at(-1);
    expect(latestSnap.selectedSession).toBe('s1');
    expect(JSON.stringify(latestSnap)).not.toContain('agy:secret-uuid-1');

    // subscribe accepts valid opaque sessionId and rejects unknown/unshared ones (s10).
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'subscribe',
        selectionMode: 'single',
        sessionId: 's1',
        captions: false,
        requestId: 'sub-ok',
      })
    );
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'subscribe',
        selectionMode: 'single',
        sessionId: 's99',
        requestId: 'sub-bad',
      })
    );
    ws.send(
      JSON.stringify({
        v: 1,
        type: 'subscribe',
        sessionId: null,
        requestId: 'sub-null',
      })
    );
    for (let i = 0; i < 40 && !msgs.some((m) => m.error === 'unknown or unshared session'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(msgs.some((m) => m.error === 'unknown or unshared session')).toBe(true);
    // When captions=false, snapshot and inbox.page strip caption text (s11).
    const capOffSnap = msgs.filter((m) => m.type === 'snapshot' && m.captions === false).at(-1);
    expect(
      capOffSnap?.inbox?.every((/** @type {any} */ it) =>
        it.lines.every((/** @type {any} */ l) => l.text === null)
      )
    ).toBe(true);

    // Narrowing sharedSessions away from agy:secret-uuid-1 purges mapped s1 from inbox, clears selectedSession, & blocks replay (s9).
    bridge.updatePolicy({
      sharedSessions: ['agy:secret-uuid-1', 'agy:other'],
      selectedSession: 'agy:secret-uuid-1',
    });
    bridge.updatePolicy({ sharedSessions: ['agy:other'] });
    expect(bridge.getPolicy().selectedSession).toBeNull();
    expect(bridge.listInbox()).toEqual([]);
    bridge.updatePolicy({ sharedSessions: [] });
    expect(bridge.listInbox()).toEqual([]);

    // Client sending unexpected binary frame is closed with 1008
    const closedCode = new Promise((r) => (ws.onclose = (e) => r(e.code)));
    ws.send(new Uint8Array([1, 2, 3, 4]));
    expect(await closedCode).toBe(1008);

    expect(bridge.revokeDevice('nonexistent')).toBe(false);
    expect(bridge.revokeDevice(deviceId)).toBe(true);

    // WS upgrade rejection paths (404 wrong path, 403 wrong origin, 401 unauthenticated)
    const { port } = bridge;
    const net = await import('node:net');
    /** @param {string} reqStr */
    const rawUpgrade = (reqStr) =>
      new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1', () => s.write(reqStr));
        let out = '';
        s.on('data', (d) => (out += d.toString()));
        s.on('close', () => resolve(out));
      });
    const baseHeaders =
      'Host: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n';
    expect(await rawUpgrade(`GET /bad HTTP/1.1\r\n${baseHeaders}\r\n`)).toMatch(/^HTTP\/1\.1 404/);
    expect(
      await rawUpgrade(`GET /ws HTTP/1.1\r\n${baseHeaders}Origin: https://evil.example\r\n\r\n`)
    ).toMatch(/^HTTP\/1\.1 403/);
    expect(
      await rawUpgrade(`GET /ws HTTP/1.1\r\n${baseHeaders}Origin: ${bridge.url}\r\n\r\n`)
    ).toMatch(/^HTTP\/1\.1 401/);
    // Invalid WS upgrade (missing Sec-WebSocket-Key) with valid auth is rejected by acceptWebSocket.
    const { token: tokBadWs } = await pairDevice(bridge.url, 'BadWS', bridge);
    expect(
      await rawUpgrade(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: ${bridge.url}\r\nAuthorization: Bearer ${tokBadWs}\r\n\r\n`
      )
    ).toMatch(/^HTTP\/1\.1 400/);

    // Admin IPC edge cases (inbox-clear, unknown action, approve without pending claim, missing claimId)
    expect(
      (
        await fetch(`${bridge.url}/api/pair/exchange`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: bridge.url },
          body: JSON.stringify({}),
        })
      ).status
    ).toBe(400);
    const { request } = await import('../../src/shared/client.js');
    const ipcSock = companionSocketPath({ env, token: ipcToken });
    expect(
      (
        await request({
          socketPath: ipcSock,
          method: 'POST',
          path: '/v1/admin/inbox-clear',
          json: {},
          token: ipcToken,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await request({
          socketPath: ipcSock,
          method: 'POST',
          path: '/v1/admin/approve',
          json: {},
          token: ipcToken,
        })
      ).status
    ).toBe(400);
    expect(
      (
        await request({
          socketPath: ipcSock,
          method: 'POST',
          path: '/v1/admin/unknown-op',
          json: {},
          token: ipcToken,
        })
      ).status
    ).toBe(400);

    // Unknown generation IPC calls are ignored safely; missing whitelisted model file returns 404.
    for (const p of ['/v1/speech/line', '/v1/speech/end', '/v1/speech/cancel']) {
      expect(
        (
          await request({
            socketPath: ipcSock,
            method: 'POST',
            path: p,
            json: { generation: 'ghost', offset: 0, text: 'x' },
            token: ipcToken,
          })
        ).status
      ).toBe(200);
    }
    expect(
      (
        await request({
          socketPath: ipcSock,
          method: 'POST',
          path: '/v1/speech/audio?generation=ghost&sessionId=s1&routeGen=1&seq=0&rate=24000',
          raw: Buffer.alloc(16),
          token: ipcToken,
        })
      ).status
    ).toBe(200);
  });

  test('T12: isolates slow-consumer backpressure without blocking daemon IPC and marks partial in inbox', async () => {
    const dir = fresh('bridge-slow-');
    const token = 'c'.repeat(64);
    const env = { ...process.env, ECHAN_HOME: dir };
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      modelDir: dir,
      secureCookie: false,
      wsOptions: { maxBufferedBytes: -1 },
      log: vi.fn(),
    });
    closers.push(bridge.close);

    const { token: devToken } = await pairDevice(bridge.url, 'Slow Phone', bridge);
    // Missing whitelisted model file returns 404.
    expect(
      (
        await fetch(`${bridge.url}/model/p2l_runtime.wasm`, {
          headers: { authorization: `Bearer ${devToken}` },
        })
      ).status
    ).toBe(404);

    const wsUrl = bridge.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl, {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${devToken}`, origin: bridge.url },
    });
    /** @type {any[]} */
    const slowMsgs = [];
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') slowMsgs.push(JSON.parse(e.data));
    };
    await new Promise((r) => (ws.onopen = r));
    const moved = bridge.setRoute('phone');
    expect(moved.ok).toBe(true);

    const ipc = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token }),
      token,
      initialPolicy: moved.policy,
      log: vi.fn(),
    });
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      routeGen: moved.policy.routeGen,
      captions: false,
      onDrop: vi.fn(),
    });
    sink.line?.('[優しく]バックプレッシャー試験');
    sink.play(Buffer.alloc(24_000), 24000);
    // Daemon sink finishes cleanly without blocking despite slow peer backpressure.
    await expect(sink.finish()).resolves.toBeUndefined();
    for (let i = 0; i < 40 && !slowMsgs.some((m) => m.type === 'speech.cancel'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Slow consumer MUST receive speech.cancel despite backpressure (s7).
    expect(slowMsgs.some((m) => m.type === 'speech.cancel' && m.reason === 'slow-consumer')).toBe(
      true
    );
    expect(bridge.listInbox()[0]?.status).toBe('partial');

    // Revoking an active live WS peer sends `revoked`, closes with 4001, and transitions phone -> hold.
    const devId = bridge.listDevices()[0].id;
    const revokeClosed = new Promise((r) => (ws.onclose = (e) => r(e.code)));
    expect(bridge.revokeDevice(devId)).toBe(true);
    expect(await revokeClosed).toBe(4001);
    expect(bridge.getPolicy().route).toBe('hold');
    expect(bridge.listInbox()).toEqual([]);

    // Restarting bridge against existing policyFile loads persisted policy cleanly.
    await bridge.close();
    closers.pop();
    const restarted = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      secureCookie: false,
      log: vi.fn(),
    });
    closers.push(restarted.close);
    expect(restarted.getPolicy().route).toBe('hold');

    // Closing bridge while a peer is connected closes the peer cleanly (1001).
    const { token: tok2 } = await pairDevice(restarted.url, 'Phone 2', restarted);
    const ws2 = new WebSocket(restarted.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${tok2}`, origin: restarted.url },
    });
    await new Promise((r) => (ws2.onopen = r));
    const closePromise = new Promise((r) => (ws2.onclose = (e) => r(e.code)));
    await restarted.close();
    closers.pop();
    expect(await closePromise).toBe(1001);

    // Oversize pair body (>16KiB) returns 400; replay under backpressure sends speech.cancel; captions=false omits replay text.
    const dir3 = fresh('bridge-rep-');
    const tok3 = 'd'.repeat(64);
    const env3 = { ...process.env, ECHAN_HOME: dir3 };
    const b3 = await startCompanionBridge({
      policyFile: companionPath({ env: env3 }),
      devicesFile: companionDevicesPath({ env: env3 }),
      ipcSocketPath: companionSocketPath({ env: env3, token: tok3 }),
      ipcToken: tok3,
      secureCookie: false,
      wsOptions: { maxBufferedBytes: -1 },
      log: vi.fn(),
    });
    closers.push(b3.close);
    expect(
      (
        await fetch(`${b3.url}/api/pair/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: b3.url },
          body: 'x'.repeat(20_000),
        })
      ).status
    ).toBe(400);
    // Pair and seed a complete inbox item while offline, then connect slow peer and replay it.
    const p3 = b3.startPairing({ hostLabel: 'pc' });
    const c3 = await (
      await fetch(`${b3.url}/api/pair/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: b3.url },
        body: JSON.stringify({ code: p3.code, deviceName: 'SlowReplay' }),
      })
    ).json();
    const { request: ipcReq } = await import('../../src/shared/client.js');
    const sock3 = companionSocketPath({ env: env3, token: tok3 });
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/admin/approve',
          json: { claimId: c3.claimId },
          token: tok3,
        })
      ).status
    ).toBe(200);
    const ex3 = await fetch(`${b3.url}/api/pair/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: b3.url },
      body: JSON.stringify({ claimId: c3.claimId }),
    });
    const devTok3 =
      (ex3.headers.get('set-cookie') ?? '').match(/echan_companion=([^;]+)/)?.[1] ?? '';
    b3.updatePolicy({ captions: false });
    const ipc3 = createCompanionIpcClient({
      socketPath: sock3,
      token: tok3,
      initialPolicy: b3.getPolicy(),
      log: vi.fn(),
    });
    const seedSink = ipc3.makeRemoteSink({
      sessionId: 's1',
      routeGen: b3.getPolicy().routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    seedSink.line?.('[優しく]リプレイ試験', 'smile');
    seedSink.play(Buffer.alloc(1024), 24000);
    await seedSink.finish();
    const itemId3 = b3.listInbox()[0].id;

    const ws3 = new WebSocket(b3.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${devTok3}`, origin: b3.url },
    });
    await new Promise((r) => (ws3.onopen = r));
    ws3.send(JSON.stringify({ v: 1, type: 'replay', itemId: itemId3, requestId: 'rep-slow' }));
    // Exercise seenReq > 128 cap eviction cleanly.
    for (let i = 0; i < 130; i++) {
      ws3.send(JSON.stringify({ v: 1, type: 'stop', requestId: `r-${i}` }));
    }
    // Model request when modelDir is null returns 404.
    expect(
      (
        await fetch(`${b3.url}/model/rig.json`, {
          headers: { authorization: `Bearer ${devTok3}` },
        })
      ).status
    ).toBe(404);
    // onState without sessionId, onCaption with non-array lines, onHold when already on pc,
    // and admin approve with invalid claimId / revoke with non-string id are all handled safely.
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/state',
          json: { harness: 'agy', kind: 'stop', at: 1 },
          token: tok3,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/caption',
          json: { sessionId: 's1', lines: [{ text: 123, tag: 456 }] },
          token: tok3,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/caption',
          json: { sessionId: 's1', lines: null },
          token: tok3,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/hold',
          json: { reason: 'noop', routeGen: 0 },
          token: tok3,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/admin/approve',
          json: { claimId: 'wrong-claim' },
          token: tok3,
        })
      ).status
    ).toBe(400);
    expect(
      (
        await ipcReq({
          socketPath: sock3,
          method: 'POST',
          path: '/v1/admin/revoke',
          json: { id: 42 },
          token: tok3,
        })
      ).status
    ).toBe(400);
    await new Promise((r) => setTimeout(r, 40));
    ws3.close(1000);

    // setPublicOrigin updates expectedOrigin dynamically (s8) and aborted POST mid-body never crashes bridge (s15).
    b3.setPublicOrigin('https://shino.tail.ts.net:8444');
    expect(b3.url).toBe('https://shino.tail.ts.net:8444');
    const net = await import('node:net');
    await new Promise((resolve) => {
      const s = net.connect(b3.port, '127.0.0.1', () => {
        s.write(
          `POST /api/pair/claim HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://shino.tail.ts.net:8444\r\nContent-Length: 500\r\n\r\n{"partial":`
        );
        setTimeout(() => {
          s.destroy();
          resolve(undefined);
        }, 15);
      });
    });
    expect((await fetch(`http://127.0.0.1:${b3.port}/`)).status).toBe(200);

    // Pacing test (s7): a 32 KiB (4-chunk) stream uses default auto-pacing (paceMs: null) and delivers speech.end after all binary chunks.
    const dir4 = fresh('bridge-pace-');
    const tok4 = 'f'.repeat(64);
    const env4 = { ...process.env, ECHAN_HOME: dir4 };
    const b4 = await startCompanionBridge({
      policyFile: companionPath({ env: env4 }),
      devicesFile: companionDevicesPath({ env: env4 }),
      ipcSocketPath: companionSocketPath({ env: env4, token: tok4 }),
      ipcToken: tok4,
      secureCookie: false,
      log: vi.fn(),
    });
    closers.push(b4.close);
    const { token: dt4 } = await pairDevice(b4.url, 'PacedPhone', b4);
    const ws4 = new WebSocket(b4.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${dt4}`, origin: b4.url },
    });
    ws4.binaryType = 'arraybuffer';
    /** @type {string[]} */
    const order = [];
    ws4.onmessage = (e) => {
      if (typeof e.data === 'string') order.push(JSON.parse(e.data).type);
      else order.push('bin');
    };
    await new Promise((r) => (ws4.onopen = r));
    const moved4 = b4.setRoute('phone');
    const ipc4 = createCompanionIpcClient({
      socketPath: companionSocketPath({ env: env4, token: tok4 }),
      token: tok4,
      initialPolicy: moved4.policy,
      log: vi.fn(),
    });
    const sink4 = ipc4.makeRemoteSink({
      sessionId: 's1',
      routeGen: moved4.policy.routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    sink4.play(Buffer.alloc(32_768, 0x22), 24000);
    await sink4.finish();
    for (let i = 0; i < 60 && !order.includes('speech.end'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(order.filter((t) => t === 'bin')).toHaveLength(4);
    expect(order.lastIndexOf('bin')).toBeLessThan(order.indexOf('speech.end'));
    // Also exercise cancelling a live stream while paced chunks remain queued, and superseding
    // a slow paced stream immediately with a new live stream (s17) + daemon restart sessionId reuse (r2-3).
    const sink5 = ipc4.makeRemoteSink({
      sessionId: 's1',
      sessionKey: 'claude:a',
      routeGen: moved4.policy.routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    sink5.play(Buffer.alloc(49_152, 0x33), 24000);
    await new Promise((r) => setTimeout(r, 15));
    // Starting sink6 immediately cancels sink5's remaining queued frames instead of appending behind them.
    const sink6 = ipc4.makeRemoteSink({
      sessionId: 's1',
      sessionKey: 'codex:b',
      routeGen: moved4.policy.routeGen,
      captions: true,
      onDrop: vi.fn(),
    });
    sink6.play(Buffer.alloc(8192, 0x44), 24000);
    await sink6.finish();
    sink5.stop();
    await sink5.finish();
    ws4.close(1000);

    // Heartbeat watchdog detects silent half-open TCP drops and transitions phone -> hold,
    // and reconnecting from the same device replaces the prior socket (code 4000) without triggering Hold.
    const dir5 = fresh('bridge-hb-');
    const tok5 = 'a'.repeat(64);
    const env5 = { ...process.env, ECHAN_HOME: dir5 };
    const b5 = await startCompanionBridge({
      policyFile: companionPath({ env: env5 }),
      devicesFile: companionDevicesPath({ env: env5 }),
      ipcSocketPath: companionSocketPath({ env: env5, token: tok5 }),
      ipcToken: tok5,
      secureCookie: false,
      heartbeatMs: 30,
      log: vi.fn(),
    });
    closers.push(b5.close);
    const { token: dt5 } = await pairDevice(b5.url, 'MobilePhone', b5);
    const ws5a = new WebSocket(b5.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${dt5}`, origin: b5.url },
    });
    await new Promise((r) => (ws5a.onopen = r));
    expect(b5.setRoute('phone').ok).toBe(true);
    // Second connection from same device replaces ws5a with code 4000 while staying on route=phone.
    const replacedCode = new Promise((r) => (ws5a.onclose = (e) => r(e.code)));
    const ws5b = new WebSocket(b5.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${dt5}`, origin: b5.url },
    });
    await new Promise((r) => (ws5b.onopen = r));
    expect(await replacedCode).toBe(4000);
    expect(b5.getPolicy().route).toBe('phone');
    // Second distinct device connects alongside ws5b while heartbeat ping/pong keeps both alive.
    const { token: dt5other } = await pairDevice(b5.url, 'OtherPhone', b5);
    const ws5other = new WebSocket(b5.url.replace(/^http/, 'ws') + '/ws', {
      // @ts-ignore undici headers
      headers: { authorization: `Bearer ${dt5other}`, origin: b5.url },
    });
    await new Promise((r) => (ws5other.onopen = r));
    await new Promise((r) => setTimeout(r, 80));
    expect(b5.getPolicy().route).toBe('phone');
    ws5b.close(1000);
    ws5other.close(1000);
    await new Promise((r) => setTimeout(r, 25));

    // Raw TCP client that completes WS upgrade but NEVER answers ping -> heartbeat terminates it -> Hold!
    const rawSock = net.connect(b5.port, '127.0.0.1', () => {
      rawSock.write(
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n` +
          `Origin: ${b5.url}\r\nAuthorization: Bearer ${dt5}\r\n\r\n`
      );
    });
    await new Promise((r) => rawSock.once('data', r));
    expect(b5.setRoute('phone').ok).toBe(true);
    for (let i = 0; i < 40 && b5.getPolicy().route !== 'hold'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(b5.getPolicy().route).toBe('hold');
    rawSock.destroy();
  });
});
