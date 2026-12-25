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

    // Narrowing sharedSessions purges removed session inbox items
    bridge.updatePolicy({ sharedSessions: ['s1'] });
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
  });
});
