import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { request } from '../../src/shared/client.js';
import { startCompanionBridge } from '../../companion/bridge/bridge.js';
import * as wire from '../../companion/bridge/ws.js';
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
    vi.restoreAllMocks();
    for (const close of closers.splice(0)) await close();
  });

  /** @param {Partial<Parameters<typeof startCompanionBridge>[0]>} [opts] */
  async function bootBridge(opts = {}) {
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
      ...opts,
    });
    closers.push(bridge.close);
    return { bridge, dir, token, env };
  }

  test('policy snapshots keep the last session event and its original controls', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      bridge.updatePolicy({ sharedSessions: [key, 'agy:b'] });
      for (const [sessionKey, sessionId, kind, at] of [
        [key, 's1', 'stop', 1],
        ['agy:b', 's2', 'stop', 2],
        [key, 's1', 'approval', 3],
      ]) {
        await ipc.sendState({
          sessionKey,
          sessionId,
          kind,
          at,
          label: 'fixture',
          harness: 'agy',
          routeGen: 0,
        });
      }
      bridge.updatePolicy({ captions: false });
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('snapshot'));
      const latest = packets.at(-1).sessions.at(-1);
      expect(latest).toMatchObject({
        sessionId: 's1',
        kind: 'approval',
        muteId: packets.find((p) => p.type === 'state').muteId,
      });
    } finally {
      socket.close();
    }
  });

  test('serves the avatar mouth module without exposing arbitrary shared files', async () => {
    const { bridge } = await bootBridge();
    const module = await fetch(`${bridge.url}/src/shared/emma-vowels.js`);
    expect(module.status).toBe(200);
    expect(module.headers.get('content-type')).toContain('javascript');
    expect(await module.text()).toContain('export function emmaMouthIndex');
    expect((await fetch(`${bridge.url}/src/shared/paths.js`)).status).toBe(404);
  });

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

  /** @param {Parameters<typeof bootBridge>[0]} [options] */
  async function offlinePhone(options = {}) {
    const { bridge, token, env } = await bootBridge(options);
    const dev = await pairDevice(bridge.url, 'Pixel fixture', bridge);
    const ipc = createCompanionIpcClient({
      socketPath: companionSocketPath({ env, token }),
      token,
      initialPolicy: bridge.getPolicy(),
      log: vi.fn(),
    });
    const key = 'codex:approved';
    bridge.updatePolicy({ sharedSessions: [key], selectedSession: key });
    async function connect(device = dev) {
      const socket = new WebSocket(bridge.url.replace(/^http/, 'ws') + '/ws', {
        // @ts-expect-error Node WebSocket extension
        headers: { authorization: 'Bearer ' + device.token, origin: bridge.url },
      });
      /** @type {any[]} */
      const packets = [];
      socket.onmessage = (e) =>
        packets.push(typeof e.data === 'string' ? JSON.parse(e.data) : { type: 'binary' });
      await new Promise((r) => (socket.onopen = r));
      socket.send(JSON.stringify({ v: 1, type: 'hello', codecs: ['pcm_s16le'] }));
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('snapshot'));
      return { socket, packets };
    }
    async function drop() {
      const { socket } = await connect();
      expect(bridge.setRoute('phone').ok).toBe(true);
      socket.close();
      await vi.waitFor(() => expect(bridge.getPolicy().route).toBe('hold'));
      await ipc.refreshPolicy();
    }
    const post = async (/** @type {string} */ event, /** @type {object} */ data) => {
      const response = await request({
        socketPath: companionSocketPath({ env, token }),
        token,
        method: 'POST',
        path: '/v1/speech/' + event,
        json: data,
      });
      expect(response.status).toBe(200);
    };
    return { bridge, dev, ipc, key, connect, drop, post };
  }
  test('caption withdrawal also redacts late audio and fallback text admitted before it', async () => {
    const { bridge, ipc, key, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      bridge.updatePolicy({ captions: true });
      const { routeGen } = bridge.setRoute('phone').policy;
      const admitted = await ipc.admit({ key, label: 'A' });
      const data = { routeGen, sessionKey: key, sessionId: 's1', shareId: admitted?.shareId };
      const s = ipc.makeRemoteSink({ ...data, captions: true, onDrop: vi.fn() });
      s.line?.('held');
      bridge.updatePolicy({ captions: false });
      bridge.updatePolicy({ captions: true });
      s.play(Buffer.alloc(96), 24000);
      await s.finish();
      await ipc.sendCaption({ ...data, lines: [{ text: 'late caption' }] });
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true));
      expect(packets.some((p) => p.type === 'binary')).toBe(true);
      expect(JSON.stringify([bridge.listInbox(), packets])).not.toMatch(/held|late caption/);
      const freshId = (await ipc.admit({ key, label: 'A' }))?.shareId;
      await ipc.sendCaption({ ...data, shareId: freshId, lines: [{ text: 'fresh' }] });
      expect(bridge.listInbox()[0].lines[0].text).toBe('fresh');
    } finally {
      socket.close();
    }
  });

  test('a selection change fences late admissions and drops a running stream even after reselect', async () => {
    const { bridge, ipc, key, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      const b = 'agy:b';
      bridge.updatePolicy({
        sharedSessions: [key, b],
        selectionMode: 'single',
        selectedSession: key,
      });
      const { routeGen } = bridge.setRoute('phone').policy;
      const admission = await ipc.admit({ key, label: 'A' });
      const meta = {
        sessionKey: key,
        sessionId: 's1',
        routeGen,
        shareId: admission?.shareId,
        audience: admission?.audience,
      };
      await ipc.sendState({ ...meta, kind: 'stop', harness: 'codex', label: 'A', at: 1 });
      const make = () => ipc.makeRemoteSink({ ...meta, captions: true, onDrop: vi.fn() });
      const current = make();
      current.line?.('old');
      current.play(Buffer.alloc(40), 24000);
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'binary')).toBe(true));
      bridge.updatePolicy({ selectedSession: b });
      await ipc.sendState({
        ...meta,
        kind: 'approval',
        harness: 'codex',
        label: 'approval A',
        at: 2,
      });
      await vi.waitFor(() =>
        expect(packets.some((p) => p.type === 'state' && p.label === 'approval A')).toBe(true)
      );
      await ipc.sendCaption({ ...meta, lines: [{ text: 'late' }] });
      const next = make();
      next.play(Buffer.alloc(40), 24000);
      await next.finish();
      bridge.updatePolicy({ selectedSession: key });
      await ipc.sendCaption({ ...meta, lines: [{ text: 'old admission' }] });
      current.play(Buffer.alloc(40), 24000);
      await current.finish();
      expect(bridge.listInbox()).toEqual([]);
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.cancel')).toBe(true));
      expect(packets.filter((p) => p.type === 'binary')).toHaveLength(1);
      expect(packets.some((p) => p.type === 'speech.caption')).toBe(false);
    } finally {
      socket.close();
    }
  });

  test('withdrawal cancels a fully sent voice still buffered on the phone', async () => {
    const { bridge, ipc, key, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      socket.send(JSON.stringify({ v: 1, type: 'hello', orderedPlayback: true }));
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.orderedPlayback()).toBe(true);
      });
      const { routeGen } = bridge.setRoute('phone').policy;
      const s = ipc.makeRemoteSink({
        sessionKey: key,
        sessionId: 's1',
        routeGen,
        captions: true,
        onDrop: vi.fn(),
      });
      s.play(Buffer.alloc(40), 24000);
      await s.finish();
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true));
      const streamId = packets.find((p) => p.type === 'speech.begin').streamId;
      bridge.updatePolicy({ sharedSessions: [] });
      await vi.waitFor(() =>
        expect(packets.some((p) => p.type === 'speech.cancel' && p.streamId === streamId)).toBe(
          true
        )
      );
    } finally {
      socket.close();
    }
  });

  test('a failed policy snapshot closes the connection on withdrawal', async () => {
    const { bridge, dev } = await offlinePhone({ wsOptions: { maxBufferedBytes: -1 } });
    const socket = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws', {
      // @ts-expect-error Node WebSocket extension
      headers: { authorization: 'Bearer ' + dev.token, origin: bridge.url },
    });
    await new Promise((r) => (socket.onopen = r));
    try {
      bridge.updatePolicy({ sharedSessions: [] });
      await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED));
    } finally {
      socket.close();
    }
  });

  test('a failed subscription write keeps the previous policy and the socket alive', async () => {
    const parent = path.join(fresh('no-policy-'), 'blocked');
    const { bridge } = await bootBridge({ policyFile: path.join(parent, 'companion.json') });
    const dev = await pairDevice(bridge.url, 'save error', bridge);
    const socket = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws', {
      // @ts-expect-error Node WebSocket extension
      headers: { authorization: 'Bearer ' + dev.token, origin: bridge.url },
    });
    await new Promise((r) => (socket.onopen = r));
    try {
      const before = bridge.getPolicy();
      const file = path.join(parent, 'companion.json');
      fs.renameSync(file, path.join(parent, 'prior.json'));
      fs.mkdirSync(file);
      const packets = /** @type {any[]} */ ([]);
      socket.onmessage = (e) => packets.push(JSON.parse(e.data));
      socket.send(JSON.stringify({ v: 1, type: 'subscribe', captions: !before.captions }));
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'error')).toBe(true));
      expect(bridge.getPolicy()).toEqual(before);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      socket.close();
    }
  });

  test('old hold reports cannot disrupt a new phone route', async () => {
    const { bridge, connect, ipc } = await offlinePhone();
    const { socket } = await connect();
    try {
      const old = bridge.setRoute('phone').policy.routeGen;
      await ipc.refreshPolicy();
      bridge.setRoute('pc');
      const current = bridge.setRoute('phone').policy.routeGen;
      ipc.onHold('old transport', old);
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.getPolicy().routeGen).toBe(current);
      });
      ipc.onHold('old transport', old);
      expect(ipc.getPolicy()).toMatchObject({ route: 'phone', routeGen: current });
      expect(bridge.getPolicy()).toMatchObject({ route: 'phone', routeGen: current });
    } finally {
      socket.close();
    }
  });

  test('a missing terminal message eventually releases a stalled ordered slot', async () => {
    const { bridge, key, ipc, connect, post } = await offlinePhone({ streamIdleMs: 200 });
    const { socket, packets } = await connect();
    try {
      socket.send(JSON.stringify({ v: 1, type: 'hello', orderedPlayback: true }));
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.orderedPlayback()).toBe(true);
      });
      bridge.updatePolicy({ selectionMode: 'all-shared' });
      const { routeGen } = bridge.setRoute('both').policy;
      await post('begin', {
        sessionKey: key,
        sessionId: 's1',
        generation: 'orphan',
        routeGen,
        rate: 24000,
      });
      const next = ipc.makeRemoteSink({
        sessionKey: key,
        sessionId: 's1',
        routeGen,
        captions: true,
        onDrop: vi.fn(),
      });
      next.play(Buffer.alloc(80), 24000);
      await next.finish();
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true), {
        timeout: 2500,
      });
      expect(packets.some((p) => p.type === 'speech.cancel' && p.generation === 'orphan')).toBe(
        true
      );
      expect(bridge.listInbox()).toHaveLength(1);
    } finally {
      socket.close();
    }
  });

  test('only the ordered device can release its current voice and an unrelated mute keeps that wait', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone();
    const phone = await connect(),
      other = await connect(await pairDevice(bridge.url, 'Other', bridge));
    const second = 'agy:quiet';
    const send = (/** @type {Record<string,unknown>} */ data, socket = phone.socket) =>
      socket.send(JSON.stringify({ v: 1, ...data }));
    const barrier = async (client = phone) => {
      const count = () => client.packets.filter((p) => p.type === 'inbox.page').length;
      const before = count();
      send({ type: 'inbox.list' }, client.socket);
      await vi.waitFor(() => expect(count()).toBeGreaterThan(before));
      await ipc.refreshPolicy();
    };
    try {
      bridge.updatePolicy({
        selectionMode: 'all-shared',
        selectedSession: null,
        sharedSessions: [key, second],
      });
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      const target = { sessionId: 's1', sessionKey: key, routeGen };
      await ipc.refreshPolicy();
      expect(ipc.orderedPlayback()).toBe(false);
      send({ type: 'hello', orderedPlayback: true });
      await barrier();
      expect(ipc.orderedPlayback()).toBe(true);
      await ipc.sendState({ ...target, kind: 'stop', label: 'Work', harness: 'codex', at: 1 });
      await ipc.sendState({
        routeGen,
        sessionId: 's2',
        sessionKey: second,
        kind: 'stop',
        label: 'Muted',
        harness: 'agy',
        at: 2,
      });
      const speak = async () => {
        const sink = ipc.makeRemoteSink({ ...target, captions: true, onDrop: vi.fn() });
        const count = () => phone.packets.filter((x) => x.type === 'speech.end').length;
        const before = count();
        sink.play(Buffer.alloc(128), 24000);
        await sink.finish();
        await vi.waitFor(() => expect(count()).toBe(before + 1));
        await ipc.refreshPolicy();
        expect(ipc.playbackBusy(key)).toBe(true);
        return phone.packets.filter((x) => x.type === 'speech.begin').at(-1);
      };
      const first = await speak();
      expect(first.orderedPlayback).toBe(true);
      expect(other.packets.find((x) => x.type === 'speech.begin')?.orderedPlayback).toBeUndefined();
      const done = { type: 'speech.release', routeGen, streamId: first.streamId };
      send(done, other.socket);
      await barrier(other);
      expect(ipc.playbackBusy(key)).toBe(true);
      const mute = (/** @type {string} */ sessionId) =>
        send({
          type: 'session.mute',
          sessionId,
          muteId: phone.packets.find((x) => x.type === 'state' && x.sessionId === sessionId).muteId,
          muted: true,
        });
      mute('s2');
      send({ ...done, routeGen: routeGen + 1 });
      await barrier();
      expect(ipc.playbackBusy(key)).toBe(true);
      expect(ipc.playbackBusy(second)).toBe(false);
      send(done);
      await barrier();
      expect(ipc.playbackBusy(key)).toBe(false);
      await speak();
      send(done);
      await barrier();
      expect(ipc.playbackBusy(key)).toBe(true);
      mute('s1');
      await barrier();
      send({
        type: 'session.mute',
        sessionId: 's1',
        muteId: phone.packets.find((p) => p.type === 'state').muteId,
        muted: false,
      });
      await barrier();
      expect(ipc.playbackBusy(key)).toBe(false);
      await speak();
      send({ type: 'stop' });
      await barrier();
      expect(ipc.playbackBusy(key)).toBe(false);
      await speak();
      bridge.updatePolicy({ sharedSessions: [second] });
      await ipc.refreshPolicy();
      expect(ipc.playbackBusy(second)).toBe(false);
    } finally {
      phone.socket.close();
      other.socket.close();
    }
  });

  test('an explicit replay holds the slot while a late unmute cannot preempt the current voice', async () => {
    const { bridge, key, ipc, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    const send = (/** @type {object} */ fields) => socket.send(JSON.stringify({ v: 1, ...fields }));
    const other = 'agy:b';
    try {
      const { routeGen } = bridge.setRoute('phone').policy;
      bridge.updatePolicy({
        selectionMode: 'all-shared',
        selectedSession: null,
        sharedSessions: [key, other],
      });
      send({ type: 'hello', orderedPlayback: true });
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.orderedPlayback()).toBe(true);
      });
      const first = { sessionId: 's1', sessionKey: key, routeGen };
      const second = { sessionId: 's2', sessionKey: other, routeGen };
      for (const data of [first, second])
        await ipc.sendState({
          ...data,
          kind: 'stop',
          label: data.sessionId,
          harness: 'codex',
          at: 1,
        });
      const speak = async (/** @type {typeof first & {audience?:string[]}} */ data) => {
        const sink = ipc.makeRemoteSink({ ...data, captions: true, onDrop: vi.fn() });
        sink.line?.(data.sessionId);
        sink.play(Buffer.alloc(128), 24000);
        await sink.finish();
      };
      await speak(first);
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true));
      const end = packets.find((p) => p.type === 'speech.end');
      const toggle = async (/** @type {boolean} */ muted) => {
        const id = packets.find((p) => p.type === 'state' && p.sessionId === 's2').muteId;
        send({ type: 'session.mute', sessionId: 's2', muteId: id, muted });
        await vi.waitFor(() =>
          expect(packets.filter((p) => p.type === 'session.muted').at(-1)?.muted).toBe(muted)
        );
      };
      await toggle(true);
      await ipc.refreshPolicy();
      expect(ipc.playbackBusy(other)).toBe(false);
      const admission = await ipc.admit({ key: other, label: 'B' });
      await toggle(false);
      // Already admitted while muted. Simulate a late sink begin after the toggle.
      await speak({ ...second, audience: admission?.audience });
      await vi.waitFor(() =>
        expect(packets.filter((p) => p.type === 'inbox.page').at(-1)?.items).toHaveLength(2)
      );
      expect(packets.filter((p) => p.type === 'speech.begin')).toHaveLength(1);
      expect(packets.find((p) => p.type === 'speech.caption')?.sessionId).toBe('s2');
      send({ type: 'speech.release', routeGen, streamId: end.streamId });
      send({ type: 'replay', itemId: end.itemId });
      await vi.waitFor(() =>
        expect(packets.filter((p) => p.type === 'speech.begin')).toHaveLength(2)
      );
      const replay = packets.filter((p) => p.type === 'speech.begin').at(-1);
      expect(replay).toMatchObject({ replay: true, orderedPlayback: true });
      await ipc.refreshPolicy();
      expect(ipc.playbackBusy(other)).toBe(true);
      send({ type: 'speech.release', routeGen, streamId: replay.streamId });
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.playbackBusy(other)).toBe(false);
      });
    } finally {
      socket.close();
    }
  });

  test('an ordered phone can finish a paused single voice after switching to all shared and changing rates', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 1 });
    const { socket, packets } = await connect();
    const send = (/** @type {object} */ m) => socket.send(JSON.stringify({ v: 1, ...m }));
    const starts = () => packets.filter((p) => p.type === 'speech.begin');
    const ends = () => packets.filter((p) => p.type === 'speech.end');
    try {
      const { routeGen } = bridge.setRoute('phone').policy;
      send({ type: 'hello', orderedPlayback: true });
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.orderedPlayback()).toBe(true);
      });
      const a = { routeGen, sessionKey: key, sessionId: 's1' };
      const b = { routeGen, sessionKey: 'agy:b', sessionId: 's2' };
      await ipc.sendState({ ...a, kind: 'stop', label: 'A', harness: 'codex', at: 1 });
      const first = ipc.makeRemoteSink({ ...a, captions: true, onDrop: vi.fn() });
      first.play(Buffer.alloc(120), 24000);
      await first.finish();
      await vi.waitFor(() => expect(ends()).toHaveLength(1));
      bridge.updatePolicy({
        selectionMode: 'all-shared',
        selectedSession: null,
        sharedSessions: [key, b.sessionKey],
      });
      await ipc.sendState({ ...b, kind: 'stop', label: 'B', harness: 'agy', at: 2 });
      await ipc.refreshPolicy();
      expect(ipc.playbackBusy(b.sessionKey)).toBe(true);
      expect(ipc.canQueuePlayback()).toBe(true);
      const next = ipc.makeRemoteSink({ ...b, captions: true, onDrop: vi.fn() });
      next.line?.('先頭');
      next.play(Buffer.alloc(50), 24000);
      next.line?.('続き');
      next.play(Buffer.alloc(70), 48000);
      await next.finish();
      await vi.waitFor(() =>
        expect(packets.filter((p) => p.type === 'inbox.page').at(-1)?.items).toHaveLength(3)
      );
      expect(starts()).toHaveLength(1);
      for (let i = 0; i < 2; i++) {
        send({ type: 'speech.release', routeGen, streamId: starts()[i].streamId });
        await vi.waitFor(() => expect(ends()).toHaveLength(i + 2));
      }
      expect(starts().map((p) => [p.sessionId, p.rate])).toEqual([
        ['s1', 24000],
        ['s2', 24000],
        ['s2', 48000],
      ]);
      expect(packets.filter((p) => p.type === 'speech.line').map((p) => p.text)).toEqual([
        '先頭',
        '続き',
      ]);
      expect(packets.filter((p) => p.type === 'binary')).toHaveLength(3);
    } finally {
      socket.close();
    }
  });

  test('a paused 35 second voice receives a bounded window and progress resumes each frame once', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 1 });
    const { socket, packets } = await connect();
    const chunks = () => packets.filter((p) => p.type === 'binary').length;
    try {
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      bridge.updatePolicy({ selectionMode: 'all-shared', selectedSession: null });
      socket.send(JSON.stringify({ v: 1, type: 'hello', orderedPlayback: true }));
      await vi.waitFor(async () => {
        await ipc.refreshPolicy();
        expect(ipc.orderedPlayback()).toBe(true);
      });
      const session = { routeGen, sessionKey: key, sessionId: 's1' };
      const sink = ipc.makeRemoteSink({ ...session, captions: true, onDrop: vi.fn() });
      sink.play(Buffer.alloc(35 * 16000), 8000);
      await sink.finish();
      await vi.waitFor(() => expect(chunks()).toBeGreaterThan(0));
      const id = packets.find((p) => p.type === 'speech.begin').streamId;
      const progress = (/** @type {number} */ samples, streamId = id) =>
        socket.send(
          JSON.stringify({
            v: 1,
            type: 'speech.progress',
            streamId,
            routeGen,
            samples,
          })
        );
      progress(35 * 8000);
      progress(4096, id + 1);
      await new Promise((r) => setTimeout(r, 130));
      expect(chunks() * 4096).toBeLessThanOrEqual(5 * 8000);
      for (let i = 0; i < 16 && !packets.some((p) => p.type === 'speech.end'); i++) {
        const sent = chunks();
        progress(sent * 4096);
        await vi.waitFor(() => expect(chunks()).toBeGreaterThan(sent));
      }
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true));
      expect(chunks()).toBe(Math.ceil((35 * 16000) / 8192));
    } finally {
      socket.close();
    }
  });

  test.each(['during', 'before'])(
    'a device muted %s admission keeps that restriction after unmute without silencing other listeners',
    async (timing) => {
      const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 1 });
      const { socket, packets } = await connect();
      const second = await connect(await pairDevice(bridge.url, 'Second', bridge));
      try {
        bridge.updatePolicy({ selectionMode: 'all-shared', selectedSession: null });
        const routeGen = bridge.setRoute('phone').policy.routeGen;
        const session = { sessionId: 's1', sessionKey: key, routeGen };
        await ipc.sendState({ ...session, kind: 'stop', label: 'Work', harness: 'codex', at: 1 });
        await vi.waitFor(() => expect(packets.some((p) => p.type === 'state')).toBe(true));
        let admission = timing === 'before' ? await ipc.admit({ key, label: 'Work' }) : null;
        for (const muted of [true, false]) {
          socket.send(
            JSON.stringify({
              v: 1,
              type: 'session.mute',
              sessionId: 's1',
              muteId: packets.find((p) => p.type === 'state').muteId,
              muted,
            })
          );
          await vi.waitFor(() =>
            expect(packets.filter((p) => p.type === 'session.muted').at(-1)?.muted).toBe(muted)
          );
          if (muted && timing === 'during') admission = await ipc.admit({ key, label: 'Work' });
        }
        const sink = ipc.makeRemoteSink({
          ...session,
          captions: true,
          onDrop: vi.fn(),
          audience: admission?.audience,
        });
        sink.line?.('字幕を残す');
        sink.play(Buffer.alloc(50), 24000);
        await sink.finish();
        await vi.waitFor(() =>
          expect(second.packets.some((p) => p.type === 'speech.end')).toBe(true)
        );
        expect(packets.some((p) => p.type === 'binary')).toBe(false);
        expect(packets.some((p) => p.type === 'speech.caption')).toBe(true);
        expect(bridge.listInbox()).toHaveLength(1);
      } finally {
        socket.close();
        second.socket.close();
      }
    }
  );

  test.each(['scope', 'selection', 'mute', 'route', 'captions'])(
    'a queued phone voice obeys %s changes during another playback',
    async (mode) => {
      const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 1 });
      const { socket, packets } = await connect();
      const send = (/** @type {object} */ fields) =>
        socket.send(JSON.stringify({ v: 1, ...fields }));
      const b = 'agy:b';
      try {
        bridge.updatePolicy({
          sharedSessions: [key, b],
          selectedSession: null,
          selectionMode: 'all-shared',
          captions: true,
        });
        const routeGen = bridge.setRoute('phone').policy.routeGen;
        send({ type: 'hello', orderedPlayback: true });
        await vi.waitFor(async () => {
          await ipc.refreshPolicy();
          expect(ipc.orderedPlayback()).toBe(true);
        });
        for (const [sessionKey, sessionId] of [
          [key, 's1'],
          [b, 's2'],
          [key, 's1'],
        ]) {
          const data = { routeGen, sessionKey, sessionId };
          await ipc.sendState({ ...data, kind: 'stop', label: sessionId, harness: 'agy', at: 1 });
          const s = ipc.makeRemoteSink({ ...data, captions: true, onDrop: vi.fn() });
          s.line?.('text of ' + sessionId);
          s.play(Buffer.alloc(54), 24000);
          await s.finish();
        }
        await vi.waitFor(() =>
          expect(packets.filter((p) => p.type === 'inbox.page').at(-1)?.items).toHaveLength(3)
        );
        const begins = () => packets.filter((p) => p.type === 'speech.begin');
        expect(begins()).toHaveLength(1);
        if (mode === 'scope') bridge.updatePolicy({ sharedSessions: [key] });
        if (mode === 'selection')
          bridge.updatePolicy({ selectedSession: key, selectionMode: 'single' });
        if (mode === 'captions') bridge.updatePolicy({ captions: false });
        if (mode === 'mute') {
          const muteId = packets.find((p) => p.type === 'state' && p.sessionId === 's2').muteId;
          send({ type: 'session.mute', sessionId: 's2', muteId, muted: true });
          send({ type: 'session.mute', sessionId: 's2', muteId, muted: false });
          await vi.waitFor(() =>
            expect(packets.filter((p) => p.type === 'session.muted')).toHaveLength(2)
          );
        }
        if (mode === 'route') {
          bridge.setRoute('pc');
          bridge.setRoute('phone');
        } else
          bridge.updatePolicy({
            sharedSessions: [key, b],
            selectionMode: 'all-shared',
            selectedSession: null,
            captions: true,
          });
        send({ type: 'speech.release', routeGen, streamId: begins()[0].streamId });
        if (mode === 'route') {
          await vi.waitFor(() =>
            expect(packets.filter((p) => p.type === 'route').at(-1)?.routeGen).toBeGreaterThan(
              routeGen
            )
          );
          await ipc.refreshPolicy();
          expect(ipc.playbackBusy(key)).toBe(false);
          expect(begins()).toHaveLength(1);
        } else {
          await vi.waitFor(() =>
            expect(packets.filter((p) => p.type === 'speech.end')).toHaveLength(2)
          );
          expect(begins()[1].sessionId).toBe(mode === 'captions' ? 's2' : 's1');
          if (mode === 'captions')
            expect(packets.filter((p) => p.type === 'speech.line').at(-1)?.text).toBeNull();
        }
      } finally {
        socket.close();
      }
    }
  );

  test('a withdrawn share never admits earlier audio, fallback text or state when re-enabled', async () => {
    const { bridge, key, ipc, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      const prior = await ipc.admit({ key, label: 'private' });
      bridge.updatePolicy({ sharedSessions: [] });
      bridge.updatePolicy({ sharedSessions: [key], selectedSession: key });
      const meta = {
        sessionKey: key,
        sessionId: 's1',
        routeGen,
        shareId: prior?.shareId,
        audience: prior?.audience,
      };
      await ipc.sendState({ ...meta, kind: 'stop', at: 1, harness: 'codex', label: 'withdrawn' });
      await ipc.sendCaption({
        ...meta,
        reason: 'engine-down',
        lines: [{ text: 'withdrawn', tag: null }],
        at: 2,
      });
      const voice = ipc.makeRemoteSink({ ...meta, captions: true, onDrop: vi.fn() });
      voice.play(Buffer.alloc(32), 24000);
      await voice.finish();
      expect(bridge.listInbox()).toHaveLength(0);
      const next = await ipc.admit({ key, label: 'new' });
      expect(next?.shareId).not.toBe(prior?.shareId);
      await ipc.sendState({
        ...meta,
        shareId: next?.shareId,
        kind: 'stop',
        at: 3,
        harness: 'codex',
        label: 'allowed',
      });
      await vi.waitFor(() => expect(packets.some((p) => p.label === 'allowed')).toBe(true));
      expect(packets.some((p) => p.type === 'binary' || p.label === 'withdrawn')).toBe(false);
      expect(JSON.stringify(packets)).not.toContain(next?.shareId);
    } finally {
      socket.close();
    }
  });

  test.each(['retire', 'timer'])(
    'a freed ordered slot pumps the next voice exactly once on %s',
    async (mode) => {
      const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 650 });
      const { socket, packets } = await connect();
      const other = 'agy:b';
      try {
        const routeGen = bridge.setRoute('phone').policy.routeGen;
        socket.send(JSON.stringify({ v: 1, type: 'hello', orderedPlayback: true }));
        await vi.waitFor(async () => {
          await ipc.refreshPolicy();
          expect(ipc.orderedPlayback()).toBe(true);
        });
        bridge.updatePolicy({
          selectionMode: 'all-shared',
          selectedSession: null,
          sharedSessions: [key, other],
        });
        const voice = async (
          /** @type {string} */ sessionId,
          /** @type {string} */ sessionKey,
          size = 60
        ) => {
          const meta = { routeGen, sessionId, sessionKey };
          await ipc.sendState({ ...meta, kind: 'stop', at: 1, label: sessionId, harness: 'agy' });
          const sink = ipc.makeRemoteSink({ ...meta, captions: true, onDrop: vi.fn() });
          sink.play(Buffer.alloc(size), 24000);
          await sink.finish();
        };
        const starts = () => packets.filter((p) => p.type === 'speech.begin');
        await voice('s1', key, mode === 'timer' ? 5 * 8192 : 40);
        await voice('s2', other);
        await vi.waitFor(() =>
          expect(packets.filter((p) => p.type === 'inbox.page').at(-1)?.items).toHaveLength(2)
        );
        expect(starts()).toHaveLength(1);
        if (mode === 'retire') {
          await ipc.sendState({
            routeGen,
            sessionKey: key,
            sessionId: 's66',
            kind: 'stop',
            harness: 'codex',
            label: 'changed',
            at: 2,
          });
        } else {
          socket.send(
            JSON.stringify({
              v: 1,
              type: 'session.mute',
              sessionId: 's1',
              muteId: packets.find((p) => p.type === 'state').muteId,
              muted: true,
            })
          );
          await vi.waitFor(() =>
            expect(packets.some((p) => p.type === 'session.muted')).toBe(true)
          );
          await voice('s2', other);
        }
        await vi.waitFor(() => expect(starts()[1]?.sessionId).toBe('s2'));
        expect(starts()[1].streamId).toBe(starts()[0].streamId + 1);
        if (mode === 'timer') {
          socket.send(
            JSON.stringify({
              v: 1,
              type: 'speech.release',
              routeGen,
              streamId: starts()[1].streamId,
            })
          );
          await vi.waitFor(() => expect(starts()[2]?.streamId).toBe(starts()[0].streamId + 2));
        }
      } finally {
        socket.close();
      }
    }
  );

  test('a full 32 MiB inbox replay has room for its end marker', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 1 });
    const routeGen = bridge.setRoute('both').policy.routeGen;
    const data = { routeGen, sessionId: 's1', sessionKey: key };
    await ipc.sendState({ ...data, kind: 'stop', at: 1, label: 'capacity', harness: 'codex' });
    const sink = ipc.makeRemoteSink({ ...data, captions: true, onDrop: vi.fn() });
    const chunk = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 32; i++) sink.play(chunk, 24000);
    await sink.finish();
    const clip = bridge.listInbox()[0];
    expect(clip.playable).toBe(true);
    const { socket, packets } = await connect();
    try {
      socket.send(JSON.stringify({ v: 1, type: 'replay', itemId: clip.id }));
      await vi.waitFor(() =>
        expect(packets.filter((p) => p.type === 'binary').length).toBeGreaterThanOrEqual(3)
      );
      expect(socket.readyState).toBe(1);
    } finally {
      socket.close();
    }
  }, 15000);

  test('session nicknames are device-specific, survive ID rotation and never change the reply target', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone();
    const a = await connect(),
      b = await connect(await pairDevice(bridge.url, 'other', bridge));
    const state = {
      sessionId: 's1',
      sessionKey: key,
      harness: 'codex',
      kind: 'stop',
      at: 1,
      label: 'work · codex',
      routeGen: 0,
    };
    try {
      await ipc.sendState(state);
      await vi.waitFor(() => expect(a.packets.at(-1)?.type).toBe('state'));
      const original = {
        v: 1,
        type: 'session.name',
        sessionId: 's1',
        muteId: a.packets.at(-1).muteId,
        name: '  旅行  ',
      };
      a.socket.send(JSON.stringify(original));
      await vi.waitFor(() =>
        expect(a.packets.at(-1)).toMatchObject({
          type: 'session.named',
          name: '旅行',
          sessionId: 's1',
        })
      );
      const next = { ...state, sessionId: 's7' };
      await ipc.sendState(next);
      await vi.waitFor(() =>
        expect(a.packets.at(-1)).toMatchObject({
          type: 'state',
          label: state.label,
          nickname: '旅行',
        })
      );
      const muteId = a.packets.at(-1).muteId;
      await vi.waitFor(() =>
        expect(b.packets.at(-1)).toMatchObject({ type: 'state', nickname: '' })
      );
      expect(JSON.stringify(b.packets)).not.toContain('旅行');
      expect(JSON.stringify(bridge.listDevices())).not.toContain('旅行');
      a.socket.send(JSON.stringify({ ...original, name: 'wrong' }));
      await vi.waitFor(() => expect(a.packets.at(-1)?.type).toBe('error'));
      const again = await connect();
      try {
        expect(again.packets.at(-1)?.sessions).toMatchObject([
          { sessionId: 's7', nickname: '旅行', muted: false, label: state.label },
        ]);
        again.socket.send(JSON.stringify({ ...original, sessionId: 's7', muteId, name: '' }));
        await vi.waitFor(() =>
          expect(again.packets.at(-1)).toMatchObject({ type: 'session.named', name: '' })
        );
        expect(bridge.getPolicy().selectedSession).toBe(key);
      } finally {
        again.socket.close();
      }
    } finally {
      a.socket.close();
      b.socket.close();
    }
  });

  test('muting one peer preserves paced audio, captions and manual replay without silencing a second device', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 100 });
    const one = await connect(),
      two = await connect(await pairDevice(bridge.url, 'Second', bridge));
    const other = 'agy:private-id';
    const last = (/** @type {any[]} */ msgs, /** @type {string} */ type) =>
      msgs.filter((p) => p.type === type).at(-1);
    try {
      bridge.updatePolicy({
        sharedSessions: [key, other],
        selectedSession: null,
        selectionMode: 'all-shared',
      });
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      const a = { routeGen, sessionId: 's1', sessionKey: key },
        b = { routeGen, sessionId: 's2', sessionKey: other };
      for (const data of [a, b])
        await ipc.sendState?.({
          ...data,
          harness: 'agy',
          label: data.sessionId,
          kind: 'stop',
          at: 1,
        });
      await vi.waitFor(() => expect(last(one.packets, 'state')?.sessionId).toBe('s2'));
      const muteId = last(one.packets, 'state').muteId;
      expect(muteId).toMatch(/^[a-f0-9]{32}$/);
      const mute = { v: 1, type: 'session.mute', sessionId: 's2', muteId, muted: true };
      one.socket.send(JSON.stringify(mute));
      await vi.waitFor(() =>
        expect(last(one.packets, 'session.muted')).toMatchObject({
          sessionId: 's2',
          muteId,
          muted: true,
        })
      );
      await ipc.refreshPolicy();
      expect(ipc.isMuted(other)).toBe(true);
      expect(ipc.isMuted(key)).toBe(false);
      expect(bridge.getPolicy()).toMatchObject({
        selectionMode: 'all-shared',
        sharedSessions: [key, other],
        routeGen,
      });
      const sinkA = ipc.makeRemoteSink({ ...a, captions: true, onDrop: vi.fn() });
      sinkA.play(Buffer.alloc(5 * 8192), 24000);
      await sinkA.finish();
      const sinkB = ipc.makeRemoteSink({ ...b, captions: true, onDrop: vi.fn() });
      sinkB.line?.('静かな返事');
      sinkB.play(Buffer.alloc(100), 24000);
      await sinkB.finish();
      await vi.waitFor(() => expect(last(one.packets, 'speech.end')?.sessionId).toBe('s1'));
      expect(one.packets.filter((p) => p.type === 'binary')).toHaveLength(5);
      expect(one.packets.filter((p) => p.type === 'speech.begin').map((p) => p.sessionId)).toEqual([
        's1',
      ]);
      expect(last(one.packets, 'speech.caption')).toMatchObject({
        sessionId: 's2',
        lines: [{ text: '静かな返事' }],
      });
      expect(last(two.packets, 'speech.end')?.sessionId).toBe('s2');
      expect(last(two.packets, 'state').muted).toBe(false);
      const item = last(one.packets, 'inbox.page').items.find(
        (/** @type {any} */ i) => i.sessionId === 's2'
      );
      expect(item).toMatchObject({ playable: true, played: false });
      expect(JSON.stringify(one.packets)).not.toMatch(/private-id|codex:approved/);
      one.socket.send(JSON.stringify({ v: 1, type: 'replay', itemId: item.id }));
      await vi.waitFor(() =>
        expect(last(one.packets, 'speech.begin')).toMatchObject({ sessionId: 's2', replay: true })
      );
      const again = await connect();
      try {
        expect(last(again.packets, 'snapshot').sessions.at(-1).muted).toBe(true);
        bridge.updatePolicy({ captions: false });
        const silent = ipc.makeRemoteSink({ ...b, captions: true, onDrop: vi.fn() });
        silent.line?.('隠す');
        silent.play(Buffer.alloc(80), 24000);
        await silent.finish();
        await vi.waitFor(() => expect(last(again.packets, 'inbox.page')?.items).toHaveLength(3));
        expect(JSON.stringify(again.packets)).not.toContain('隠す');
        bridge.updatePolicy({ sharedSessions: [key] });
        await ipc.sendState?.({
          ...a,
          sessionId: 's2',
          harness: 'codex',
          label: 'recycled',
          kind: 'stop',
          at: 2,
        });
        again.socket.send(JSON.stringify(mute));
        await vi.waitFor(() => expect(last(again.packets, 'error')).toBeTruthy());
        expect(last(again.packets, 'state')).toMatchObject({ label: 'recycled', muted: false });
        await ipc.refreshPolicy();
        expect(ipc.isMuted(key)).toBe(false);
      } finally {
        again.socket.close();
      }
    } finally {
      one.socket.close();
      two.socket.close();
    }
  });

  test('a mid-stream mute leaves an unrelated live stream alone and never resumes halfway through', async () => {
    const { bridge, connect, key, ipc } = await offlinePhone();
    const { packets, socket } = await connect();
    try {
      const other = 'agy:mute';
      bridge.updatePolicy({
        sharedSessions: [key, other],
        selectionMode: 'all-shared',
        selectedSession: null,
      });
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      const a = { sessionKey: key, sessionId: 's1', routeGen },
        b = { sessionKey: other, sessionId: 's2', routeGen };
      for (const data of [a, b])
        await ipc.sendState?.({ ...data, harness: 'agy', label: 'session', kind: 'stop', at: 1 });
      const count = () => packets.filter((p) => p.type === 'binary').length;
      const toggle = async (/** @type {boolean} */ muted) => {
        const muteId = packets.find((p) => p.type === 'state' && p.sessionId === 's2')?.muteId;
        const before = packets.length;
        socket.send(JSON.stringify({ v: 1, type: 'session.mute', sessionId: 's2', muteId, muted }));
        await vi.waitFor(() =>
          expect(
            packets
              .slice(before)
              .some(
                (p) =>
                  p.type === 'session.muted' &&
                  p.sessionId === 's2' &&
                  p.muteId === muteId &&
                  p.muted === muted
              )
          ).toBe(true)
        );
      };
      const first = ipc.makeRemoteSink({ ...a, captions: true, onDrop: vi.fn() });
      first.play(Buffer.alloc(256), 24000);
      await vi.waitFor(() => expect(count()).toBe(1));
      await toggle(true);
      first.play(Buffer.alloc(256), 24000);
      await first.finish();
      await vi.waitFor(() => expect(count()).toBe(2));
      await toggle(false);
      const second = ipc.makeRemoteSink({ ...b, captions: true, onDrop: vi.fn() });
      second.line?.('最初');
      second.play(Buffer.alloc(160), 24000);
      await vi.waitFor(() => expect(count()).toBe(3));
      await toggle(true);
      await toggle(false);
      second.line?.('最後');
      second.play(Buffer.alloc(160), 24000);
      await second.finish();
      await vi.waitFor(() =>
        expect(
          packets
            .find((p) => p.type === 'speech.caption')
            ?.lines.map((/** @type {any} */ l) => l.text)
        ).toEqual(['最初', '最後'])
      );
      expect(count()).toBe(3);
      expect(bridge.listInbox()[0]).toMatchObject({
        sessionId: 's2',
        playable: true,
        totalSamples: 160,
      });
      const next = ipc.makeRemoteSink({ ...b, captions: true, onDrop: vi.fn() });
      next.play(Buffer.alloc(256), 24000);
      await next.finish();
      await vi.waitFor(() => expect(count()).toBe(4));
    } finally {
      socket.close();
    }
  });

  test('mute during paced delivery clears unsent live audio but keeps an explicit replay', async () => {
    const { bridge, connect, key, ipc } = await offlinePhone({ paceMs: 180 });
    const { packets, socket } = await connect();
    try {
      const routeGen = bridge.setRoute('phone').policy.routeGen;
      const session = { sessionId: 's1', sessionKey: key, routeGen };
      await ipc.sendState?.({ ...session, harness: 'codex', label: 'A', kind: 'stop', at: 1 });
      const stream = ipc.makeRemoteSink({ ...session, captions: true, onDrop: vi.fn() });
      stream.line?.('保存する返事');
      stream.play(Buffer.alloc(5 * 8192), 24000);
      await stream.finish();
      const count = () => packets.filter((p) => p.type === 'binary').length;
      await vi.waitFor(() => expect(count()).toBe(3));
      const mute = {
        v: 1,
        type: 'session.mute',
        sessionId: 's1',
        muteId: packets.find((p) => p.type === 'state').muteId,
        muted: true,
      };
      socket.send(JSON.stringify(mute));
      await vi.waitFor(() =>
        expect(packets.at(-1)).toMatchObject({
          type: 'session.muted',
          sessionId: 's1',
          muted: true,
        })
      );
      const item = bridge.listInbox()[0];
      expect(item).toMatchObject({ playable: true, played: false });
      socket.send(JSON.stringify({ v: 1, type: 'replay', itemId: item.id }));
      await vi.waitFor(() => expect(count()).toBe(6));
      socket.send(JSON.stringify({ ...mute, muted: false }));
      socket.send(JSON.stringify(mute));
      await vi.waitFor(
        () => expect(packets.filter((p) => p.type === 'speech.end')).toHaveLength(1),
        { timeout: 2500 }
      );
      expect(count()).toBe(8);
      expect(packets.find((p) => p.type === 'speech.end').generation).toMatch(/^replay-/);
    } finally {
      socket.close();
    }
  });

  test('invalid or excessive discovery input stays bounded and cannot turn on sharing', async () => {
    const { bridge, token, env } = await bootBridge();
    const socketPath = companionSocketPath({ env, token });
    const post = (/** @type {string} */ name, /** @type {Record<string,unknown>} */ json) =>
      request({
        socketPath,
        token,
        method: 'POST',
        path: '/v1/' + name,
        json,
      });
    expect((await post('admin/sharing', { enabled: 'true' })).status).toBe(400);
    for (const data of [
      {},
      { key: '', label: 'x' },
      { key: 'agy:x' },
      { key: 'agy:x', label: ' ' },
    ])
      expect((await post('policy', data)).status).toBe(400);
    for (let i = 0; i < 66; i++) await post('policy', { key: 'agy:' + i, label: 'repo · agy' });
    const res = await post('admin/status', {});
    expect(res.json.candidates).toHaveLength(64);
    expect(res.json.candidates.at(-1).key).toBe('agy:2');
    expect((await post('admin/sharing', { key: 'agy:1', enabled: true })).status).toBe(400);
    expect(bridge.getPolicy()).toMatchObject({ autoShareNew: false, sharedSessions: [] });
  });

  test('the mute acknowledgement survives a full socket buffer and carries one binding', async () => {
    const wsOptions = { maxBufferedBytes: 1_000_000 };
    const { bridge, dev, key, connect, ipc } = await offlinePhone({ wsOptions });
    const first = await connect();
    try {
      await ipc.sendState?.({
        sessionId: 's1',
        sessionKey: key,
        routeGen: 0,
        harness: 'codex',
        label: 'A',
        kind: 'stop',
        at: 1,
      });
      await vi.waitFor(() => expect(first.packets.at(-1)?.type).toBe('state'));
      const muteId = first.packets.at(-1).muteId;
      wsOptions.maxBufferedBytes = -1;
      const ws = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws', {
        // @ts-expect-error Node WebSocket extension
        headers: { authorization: 'Bearer ' + dev.token, origin: bridge.url },
      });
      try {
        const packets = /** @type {any[]} */ ([]);
        ws.onmessage = (e) => packets.push(JSON.parse(e.data));
        await new Promise((r) => (ws.onopen = r));
        ws.send(
          JSON.stringify({ v: 1, type: 'session.mute', sessionId: 's1', muteId, muted: true })
        );
        await vi.waitFor(() =>
          expect(packets.at(-1)).toMatchObject({
            type: 'session.muted',
            sessionId: 's1',
            muteId,
            muted: true,
          })
        );
        expect(packets.at(-1)).not.toHaveProperty('sessions');
        await ipc.refreshPolicy();
        expect(ipc.isMuted(key)).toBe(true);
      } finally {
        ws.close();
      }
    } finally {
      first.socket.close();
    }
  });

  test('a session that returns with another ID has one usable mute control and keeps its history', async () => {
    const { bridge, connect, key, ipc } = await offlinePhone();
    const { packets, socket } = await connect();
    try {
      const session = {
        sessionKey: key,
        routeGen: 0,
        harness: 'codex',
        label: 'Work',
        kind: 'stop',
        at: 1,
      };
      await ipc.sendState?.({ ...session, sessionId: 's1' });
      await ipc.sendCaption?.({
        ...session,
        sessionId: 's1',
        reason: 'voice-off',
        lines: [{ text: '元の返事', tag: null }],
      });
      await ipc.sendState?.({ ...session, sessionId: 's66' });
      socket.send(JSON.stringify({ v: 1, type: 'hello', codecs: ['pcm_s16le'] }));
      await vi.waitFor(() => expect(packets.at(-1)?.selectedSession).toBe('s66'));
      expect(packets).toContainEqual(
        expect.objectContaining({ type: 'session.retired', sessionId: 's1' })
      );
      const snapshot = packets.at(-1);
      expect(snapshot.sessions).toHaveLength(1);
      expect(snapshot.sessions[0]).toMatchObject({ sessionId: 's66', muted: false });
      expect(bridge.listInbox()).toMatchObject([
        { sessionId: 's66', lines: [{ text: '元の返事' }] },
      ]);
      socket.send(
        JSON.stringify({
          v: 1,
          type: 'session.mute',
          sessionId: 's66',
          muteId: snapshot.sessions[0].muteId,
          muted: true,
        })
      );
      await vi.waitFor(() => expect(packets.at(-1)?.muted).toBe(true));
    } finally {
      socket.close();
    }
  });

  test('a private candidate and late events after withdrawal stay off the phone', async () => {
    const { bridge, ipc, key, connect } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      const candidate = { key: 'agy:private', label: 'Private workstation' };
      await ipc.refreshPolicy(candidate);
      bridge.updatePolicy({ sharedSessions: [] });
      const data = {
        sessionId: 's1',
        sessionKey: key,
        routeGen: bridge.getPolicy().routeGen,
        at: Date.now(),
      };
      await ipc.sendState?.({ ...data, harness: 'codex', label: 'Withdrawn', kind: 'stop' });
      await ipc.sendCaption?.({
        ...data,
        reason: 'voice-off',
        lines: [{ text: 'Withdrawn', tag: null }],
      });
      const sink = ipc.makeRemoteSink({ ...data, captions: true, onDrop: vi.fn() });
      sink.play(Buffer.alloc(200), 24000);
      await sink.finish();
      socket.send(JSON.stringify({ v: 1, type: 'inbox.list' }));
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('inbox.page'));
      expect(bridge.listInbox()).toEqual([]);
      expect(JSON.stringify(packets)).not.toMatch(
        /private|Private|Withdrawn|approved|speech\.|binary/
      );
    } finally {
      socket.close();
    }
  });

  test('switching sessions cancels paced Web audio after producer end and preserves explicit replay', async () => {
    const { bridge, key, connect, ipc } = await offlinePhone({ paceMs: 300 });
    const { socket, packets } = await connect();
    try {
      bridge.updatePolicy({
        sharedSessions: [key, 'agy:b'],
        selectionMode: 'single',
        selectedSession: key,
      });
      const { routeGen } = bridge.setRoute('phone').policy;
      const sink = ipc.makeRemoteSink({
        sessionId: 's1',
        sessionKey: key,
        routeGen,
        captions: true,
        onDrop: vi.fn(),
      });
      sink.play(Buffer.alloc(4 * 8192), 24000);
      await sink.finish();
      const itemId = bridge.listInbox()[0].id;
      const frames = () => packets.filter((p) => p.type === 'binary').length;
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('inbox.page'));
      expect(frames()).toBe(3);
      bridge.updatePolicy({ selectedSession: 'agy:b' });
      await new Promise((r) => setTimeout(r, 390));
      expect(frames()).toBe(3);
      expect(packets.filter((p) => p.type === 'speech.cancel')).toHaveLength(1);
      expect(packets.some((p) => p.type === 'speech.end')).toBe(false);

      socket.send(JSON.stringify({ v: 1, type: 'replay', itemId, requestId: 'manual-replay' }));
      await vi.waitFor(() => expect(frames()).toBe(6));
      bridge.updatePolicy({ captions: false });
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'speech.end')).toBe(true));
      expect(frames()).toBe(7);
      expect(packets.filter((p) => p.type === 'speech.cancel')).toHaveLength(1);
    } finally {
      socket.close();
    }
  });

  test('T09: withdrawing a share stops a paced replay before the next frame', async () => {
    const { bridge, key, connect, ipc, drop } = await offlinePhone({ paceMs: 300 });
    await drop();
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      sessionKey: key,
      routeGen: bridge.getPolicy().routeGen,
      captions: true,
      inboxOnly: true,
      onDrop: vi.fn(),
    });
    sink.play(Buffer.alloc(8 * 8192), 24000);
    await sink.finish();
    const itemId = bridge.listInbox()[0].id;
    const { socket, packets } = await connect();
    try {
      socket.send(
        JSON.stringify({ v: 1, type: 'replay', itemId, requestId: 'check-paced-replay' })
      );
      const count = () => packets.filter((p) => p.type === 'binary').length;
      await vi.waitFor(() => expect(count()).toBe(3));
      bridge.updatePolicy({ sharedSessions: [] });
      await new Promise((r) => setTimeout(r, 390));
      expect(count()).toBe(3);
      expect(packets.filter((p) => p.type === 'speech.cancel')).toHaveLength(1);
      expect(packets.some((p) => p.type === 'speech.end')).toBe(false);
      expect(bridge.listInbox()).toEqual([]);
    } finally {
      socket.close();
    }
  });
  test('T09: revoking the only connected phone never enables collection', async () => {
    const { bridge, dev, connect, ipc } = await offlinePhone();
    const { socket } = await connect();
    expect(bridge.setRoute('phone').ok).toBe(true);
    expect(bridge.revokeDevice(dev.deviceId)).toBe(true);
    await vi.waitFor(() => expect(socket.readyState).toBe(WebSocket.CLOSED));
    await ipc.refreshPolicy();
    expect(bridge.getPolicy().route).toBe('hold');
    expect(ipc.canBufferOffline()).toBe(false);
    expect(bridge.listInbox()).toEqual([]);
  });
  test('T09: a phone drop retires live speech and refuses old live starts and captions', async () => {
    const { bridge, key, connect, post, ipc } = await offlinePhone();
    const first = await connect();
    bridge.setRoute('phone');
    const meta = {
      sessionId: 's1',
      sessionKey: key,
      rate: 24000,
      routeGen: bridge.getPolicy().routeGen,
      generation: 'old',
    };
    await post('begin', meta);
    first.socket.close();
    await vi.waitFor(() => expect(bridge.getPolicy().route).toBe('hold'));
    const { socket, packets } = await connect();
    try {
      await post('line', { ...meta, text: 'late live', offset: 0 });
      await post('end', meta);
      await post('begin', { ...meta, generation: 'late-begin' });
      await ipc.sendCaption({ ...meta, lines: [{ text: 'late caption' }] });
      socket.send(JSON.stringify({ v: 1, type: 'inbox.list' }));
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('inbox.page'));
      expect(packets.map((x) => x.type)).not.toContain('binary');
      expect(packets.filter((x) => x.type.startsWith('speech.'))).toHaveLength(0);
      expect(bridge.listInbox()).toEqual([]);
    } finally {
      socket.close();
    }
  });
  test('T09: an unshare invalidates work that has not reached the first PCM frame', async () => {
    const { bridge, key, post, drop, ipc } = await offlinePhone();
    await drop();
    const m = {
      sessionId: 's1',
      sessionKey: key,
      rate: 24000,
      routeGen: bridge.getPolicy().routeGen,
      generation: 'old',
      inboxOnly: true,
    };
    bridge.updatePolicy({ sharedSessions: [] });
    bridge.updatePolicy({ sharedSessions: [key], selectedSession: key });
    await post('begin', m);
    await post('end', m);
    await ipc.sendCaption({ ...m, lines: [{ text: 'do not restore' }] });
    expect(bridge.listInbox()).toEqual([]);
    await ipc.sendCaption({
      ...m,
      routeGen: bridge.getPolicy().routeGen,
      lines: [{ text: 'fresh' }],
    });
    expect(bridge.listInbox()).toHaveLength(1);
  });
  test('T09: abandoned and timed out streams cannot be retained or completed by another daemon', async () => {
    const { key, post, bridge, drop, ipc } = await offlinePhone({
      inboxOptions: { maxAgeMs: 160 },
    });
    await drop();
    const meta = {
      sessionId: 's1',
      sessionKey: key,
      rate: 24000,
      routeGen: bridge.getPolicy().routeGen,
      generation: 'first',
      inboxOnly: true,
    };
    await post('begin', meta);
    await post('begin', { ...meta, generation: 'second' });
    await post('end', meta);
    expect(bridge.listInbox()).toEqual([]);
    await ipc.sendState({
      ...meta,
      harness: 'codex',
      daemonId: 'replacement',
      kind: 'stop',
      at: Date.now(),
    });
    await post('end', { ...meta, generation: 'second' });
    expect(bridge.listInbox()).toEqual([]);
    await post('begin', { ...meta, generation: 'expired' });
    await new Promise((ok) => setTimeout(ok, 220));
    await post('end', { ...meta, generation: 'expired' });
    expect(bridge.listInbox()).toEqual([]);
  });
  test('T09: late, cancelled or withdrawn offline streams cannot reappear on a subsequent share', async () => {
    const { bridge, key, post, drop } = await offlinePhone();
    await drop();
    const meta = {
      sessionId: 's1',
      sessionKey: key,
      routeGen: bridge.getPolicy().routeGen,
      inboxOnly: true,
      rate: 24000,
      generation: 'offline',
    };
    await post('begin', { ...meta, routeGen: meta.routeGen - 1 });
    await post('end', meta);
    await post('begin', meta);
    await post('cancel', meta);
    await post('end', meta);
    await post('begin', meta);
    bridge.updatePolicy({ sharedSessions: [] });
    bridge.updatePolicy({ sharedSessions: [key], selectedSession: key });
    await post('end', meta);
    await post('begin', meta);
    bridge.setRoute('hold');
    await post('end', meta);
    expect(bridge.listInbox()).toEqual([]);
  });
  test('T09: oversized offline PCM is not playable and a disabled caption stays hidden', async () => {
    const { bridge, key, ipc, drop } = await offlinePhone({ inboxOptions: { maxBytes: 800 } });
    bridge.updatePolicy({ captions: false });
    await drop();
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      sessionKey: key,
      routeGen: bridge.getPolicy().routeGen,
      inboxOnly: true,
      captions: false,
      onDrop: vi.fn(),
    });
    sink.line?.('private');
    sink.play(Buffer.alloc(4096), 24000);
    await sink.finish();
    expect(bridge.listInbox()).toMatchObject([
      { status: 'partial', playable: false, totalSamples: 0 },
    ]);
    expect(JSON.stringify(bridge.listInbox())).not.toContain('private');
  });
  test('T09: reconnect during collection receives only the inbox page, never background live audio or captions', async () => {
    const { bridge, key, post, drop, connect, ipc } = await offlinePhone();
    await drop();
    const meta = {
      sessionId: 's1',
      sessionKey: key,
      routeGen: bridge.getPolicy().routeGen,
      inboxOnly: true,
      rate: 24000,
      generation: 'unheard',
    };
    await ipc.sendCaption({ ...meta, lines: [{ text: 'before disconnect' }] });
    await post('begin', meta);
    const { socket, packets } = await connect();
    try {
      socket.send(JSON.stringify({ v: 1, type: 'stop', requestId: 'offline-stop' }));
      socket.send(JSON.stringify({ v: 1, type: 'inbox.list' }));
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('inbox.page'));
      await post('line', { ...meta, text: 'stored only', offset: 0 });
      await post('cancel', meta);
      expect(packets.some((p) => p.type.startsWith('speech.'))).toBe(false);
      expect(bridge.listInbox()).toHaveLength(1);
    } finally {
      socket.close();
    }
  });
  test('T09: an automatic addition keeps a selected offline reply in flight', async () => {
    const { bridge, ipc, key, drop, connect } = await offlinePhone();
    bridge.updatePolicy({ autoShareNew: true });
    await drop();
    expect(ipc.canBufferOffline()).toBe(true);
    const routeGen = bridge.getPolicy().routeGen;
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      sessionKey: key,
      routeGen,
      inboxOnly: true,
      captions: true,
      onDrop: vi.fn(),
    });
    sink.line?.('保存中');
    sink.play(Buffer.alloc(2048), 24000);
    // A new hook is discovered between PCM chunks, while A stays selected.
    await vi.waitFor(async () => {
      expect(await ipc.refreshPolicy()).toBe(true);
    });
    expect(await ipc.refreshPolicy({ key: 'agy:new-project', label: 'new-project · agy' })).toBe(
      true
    );
    expect(ipc.getPolicy()).toMatchObject({
      route: 'hold',
      selectedSession: key,
      sharedSessions: [key, 'agy:new-project'],
    });
    sink.line?.('保存完了');
    sink.play(Buffer.alloc(2048), 24000);
    await sink.finish();
    const { socket, packets } = await connect();
    try {
      expect(packets.at(-1).inbox).toMatchObject([
        { sessionId: 's1', played: false, playable: true, totalSamples: 2048 },
      ]);
      expect(ipc.getPolicy().routeGen).toBe(routeGen);
      expect(packets.some((p) => p.type.startsWith('speech.'))).toBe(false);
    } finally {
      socket.close();
    }
  });

  test('T09: a disconnected phone stores eligible speech privately, including across reconnect mid-utterance', async () => {
    const { bridge, ipc, key, connect, drop } = await offlinePhone();
    await ipc.refreshPolicy();
    expect(ipc.canBufferOffline()).toBe(false);
    await drop();
    expect(ipc.canBufferOffline()).toBe(true);
    const routeGen = bridge.getPolicy().routeGen;
    const sink = ipc.makeRemoteSink({
      sessionId: 's1',
      sessionKey: key,
      routeGen,
      inboxOnly: true,
      captions: true,
      onDrop: vi.fn(),
    });
    sink.line?.('返事');
    sink.play(Buffer.alloc(2048), 24000);
    const { socket, packets } = await connect();
    try {
      await ipc.refreshPolicy();
      expect(ipc.canBufferOffline()).toBe(false);
      sink.line?.('続き');
      sink.play(Buffer.alloc(2048), 24000);
      await sink.finish();
      await vi.waitFor(() => expect(packets.some((p) => p.type === 'inbox.page')).toBe(true));
      expect(packets.map((p) => p.type)).not.toContain('binary');
      expect(packets.some((p) => p.type.startsWith('speech.'))).toBe(false);
      expect(bridge.listInbox()).toMatchObject([
        { sessionId: 's1', played: false, playable: true, totalSamples: 2048 },
      ]);
      expect(bridge.getPolicy().route).toBe('hold');
    } finally {
      socket.close();
    }
  });
  test('T09: an offline caption follows selection, generation, session sharing and revocation', async () => {
    const { bridge, dev, ipc, key, drop } = await offlinePhone();
    await drop();
    const msg = {
      sessionId: 's1',
      sessionKey: key,
      routeGen: bridge.getPolicy().routeGen,
      inboxOnly: true,
      lines: [{ offset: 0, text: 'テスト', tag: null }],
    };
    await ipc.sendCaption({ ...msg, routeGen: msg.routeGen - 1 });
    await ipc.sendCaption({ ...msg, sessionKey: 'codex:private' });
    expect(bridge.listInbox()).toEqual([]);
    await ipc.sendCaption(msg);
    expect(bridge.listInbox()).toMatchObject([{ status: 'caption-only', played: false }]);
    bridge.updatePolicy({ sharedSessions: [] });
    await ipc.sendCaption(msg);
    expect(bridge.listInbox()).toEqual([]);
    bridge.revokeDevice(dev.deviceId);
    await ipc.refreshPolicy();
    expect(ipc.canBufferOffline()).toBe(false);
    bridge.updatePolicy({ sharedSessions: [key], selectedSession: key });
    await ipc.sendCaption(msg);
    expect(bridge.listInbox()).toEqual([]);
  });
  test('T09: manual Hold, disabled history and a missing IPC service do not authorize offline synthesis', async () => {
    const disabled = await offlinePhone({ inboxOptions: { enabled: false } });
    await disabled.drop();
    expect(disabled.ipc.canBufferOffline()).toBe(false);
    const { bridge, ipc, drop } = await offlinePhone();
    await drop();
    expect(ipc.canBufferOffline()).toBe(true);
    bridge.setRoute('hold');
    await ipc.refreshPolicy();
    expect(ipc.canBufferOffline()).toBe(false);
    await drop();
    expect(ipc.canBufferOffline()).toBe(true);
    const close = closers.pop();
    if (!close) throw Error('test fixture not registered');
    await close();
    await ipc.refreshPolicy();
    expect(ipc.canBufferOffline()).toBe(false);
  });

  test('isolates reply grants and receipts from the other phone and never leaks host turn IDs', async () => {
    const upgrades = vi.spyOn(wire, 'acceptWebSocket');
    const close = vi.fn();
    const send = vi.fn(async () => /** @type {const} */ ('accepted'));
    const inspect = vi.fn(async () => ({ mode: 'start', turnId: 'turn-private' }));
    const { bridge, token, env } = await bootBridge({
      verifyDaemon: async () => true,
      openCodex: async () => ({ close, send, inspect }),
    });
    const post = async (
      /** @type {string} */ action,
      /** @type {Record<string,unknown>} */ json = {}
    ) =>
      (
        await request({
          method: 'POST',
          path: '/v1/' + action,
          socketPath: companionSocketPath({ env, token }),
          token,
          json,
        })
      ).json;
    async function connect(/** @type {string} */ name) {
      const dev = await pairDevice(bridge.url, name, bridge);
      const ws = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws', {
        // @ts-expect-error Node WebSocket extension
        headers: { authorization: 'Bearer ' + dev.token, origin: bridge.url },
      });
      /** @type {any[]} */ const packets = [];
      ws.onmessage = (e) => packets.push(JSON.parse(String(e.data)));
      const write = (/** @type {object} */ msg) => ws.send(JSON.stringify({ v: 1, ...msg }));
      const last = () => packets.at(-1);
      await new Promise((r) => (ws.onopen = r));
      write({ type: 'hello', codecs: ['pcm_s16le'] });
      await vi.waitFor(() => expect(last()?.type).toBe('snapshot'));
      return { write, ws, last, packets, deviceId: dev.deviceId };
    }
    const a = await connect('first');
    const b = await connect('second');
    const sessionKey = 'codex:01234567-1234-1234-1234-abcdefabcdef';
    const allow = () => post('admin/replies-allow', { deviceId: a.deviceId, sessionKey });
    const shared = {
      sessionId: 's1',
      daemonId: 'private-daemon',
      sessionKey,
      label: 'A',
      harness: 'codex',
      kind: 'stop',
      at: 100,
    };
    try {
      expect((await allow()).ok).toBe(false);
      bridge.updatePolicy({ sharedSessions: [sessionKey, 'agy:b'] });
      await post('state', shared);
      expect((await allow()).ok).toBe(false);
      await post('state', { ...shared, codexTurn: 'turn-private' });
      expect((await allow()).ok).toBe(true);
      await vi.waitFor(() => expect(a.last()?.type).toBe('reply.access'));
      const grant = a.last().access;
      expect(grant).toMatchObject({ sessionId: 's1', label: 'A' });
      expect(JSON.stringify(a.packets)).not.toMatch(/turn-private|01234567|private-daemon/);
      expect(JSON.stringify(b.packets)).not.toContain(grant.grantId);
      b.write({ ...grant, type: 'reply.prepare' });
      await vi.waitFor(() => expect(b.last()?.type).toBe('reply.unavailable'));
      a.write({ ...grant, type: 'reply.prepare' });
      await vi.waitFor(() => expect(a.last()?.type).toBe('reply.ready'));
      const ticket = a.last();
      await post('state', {
        ...shared,
        sessionKey: 'agy:b',
        sessionId: 's2',
        harness: 'agy',
        label: 'B',
      });
      const message = { ...ticket, type: 'reply.send', text: 'test text' };
      b.write(message);
      await vi.waitFor(() => expect(b.last()?.outcome).toBe('rejected'));
      expect(send).not.toHaveBeenCalled();
      a.write(message);
      a.write(message);
      await vi.waitFor(() => expect(a.last()?.outcome).toBe('accepted'));
      expect(send).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledWith(
        { mode: 'start', turnId: 'turn-private' },
        'test text',
        expect.any(Function),
        expect.any(Function)
      );
      b.write({ type: 'reply.status', requestId: ticket.requestId });
      await vi.waitFor(() => expect(b.last()?.outcome).toBe('unknown'));
      expect(JSON.stringify(b.packets)).not.toContain('test text');
      // Revocation must still reach the handset when ordinary frames are throttled.
      const pressure = vi
        .spyOn(upgrades.mock.calls[0][1], 'writableLength', 'get')
        .mockReturnValue(1_000_000);
      expect((await post('admin/replies-off')).ok).toBe(true);
      await vi.waitFor(() => expect(a.last()?.access).toBeNull());
      pressure.mockRestore();
      expect(close).toHaveBeenCalledOnce();
      expect((await allow()).ok).toBe(true);
      bridge.updatePolicy({ sharedSessions: [] });
      expect(close).toHaveBeenCalledTimes(2);
      bridge.updatePolicy({ sharedSessions: [sessionKey] });
      await post('state', { ...shared, codexTurn: 'turn-private' });
      expect((await allow()).ok).toBe(true);
      await post('state', { ...shared, codexTurn: 'turn-private', daemonId: 'new-daemon' });
      expect(close).toHaveBeenCalledTimes(3);
      expect((await allow()).ok).toBe(true);
      await post('state', {
        ...shared,
        harness: 'agy',
        sessionId: 's2',
        sessionKey: 'agy:b',
        daemonId: 'third',
      });
      expect(close).toHaveBeenCalledTimes(4);
      expect((await allow()).ok).toBe(false);
      await post('state', { ...shared, codexTurn: 'turn-private', daemonId: 'third' });
      expect((await allow()).ok).toBe(true);
      await vi.waitFor(() => expect(a.last()?.access?.grantId).toBeTruthy());
      const authorized = a.last().access;
      a.write({ ...authorized, type: 'reply.prepare' });
      await vi.waitFor(() => expect(a.last()?.type).toBe('reply.ready'));
      const offlineTicket = a.last();
      const file = companionPath({ env });
      fs.writeFileSync(file, JSON.stringify({ ...bridge.getPolicy(), sharedSessions: [] }));
      a.write({ ...offlineTicket, type: 'reply.send', text: 'must not arrive' });
      await vi.waitFor(() => expect(a.last()?.outcome).toBe('rejected'));
      expect(send).toHaveBeenCalledOnce();
      expect((await allow()).ok).toBe(false);
      fs.writeFileSync(file, JSON.stringify(bridge.getPolicy()));
      expect((await allow()).ok).toBe(true);
      bridge.revokeDevice(a.deviceId);
      expect(close).toHaveBeenCalledTimes(6);
    } finally {
      a.ws.close();
      b.ws.close();
    }
  });

  test('disconnects a peer if a recycled session ID cannot be retired reliably', async () => {
    const { bridge, env, token } = await bootBridge({ wsOptions: { maxBufferedBytes: -1 } });
    bridge.updatePolicy({ sharedSessions: ['codex:a', 'codex:b'] });
    const dev = await pairDevice(bridge.url, 'backpressure', bridge);
    const ws = new WebSocket(bridge.url.replace('http:', 'ws:') + '/ws', {
      // @ts-expect-error Node WebSocket extension
      headers: { authorization: 'Bearer ' + dev.token, origin: bridge.url },
    });
    await new Promise((r) => (ws.onopen = r));
    try {
      for (const key of ['codex:a', 'codex:b']) {
        await request({
          socketPath: companionSocketPath({ env, token }),
          token,
          method: 'POST',
          path: '/v1/state',
          json: { sessionId: 's1', sessionKey: key, harness: 'codex', kind: 'stop' },
        });
      }
      await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.CLOSED));
    } finally {
      ws.close();
    }
  });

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
    expect(jsonMsgs.find((m) => m.type === 'speech.end')?.itemId).toBe(inboxItems[0].id);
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
    // A phone already connected at cold start cannot wait for another hello.
    await vi.waitFor(() => {
      const mapped = msgs.filter((m) => m.type === 'snapshot').at(-1);
      expect(mapped.selectedSession).toBe('s1');
      expect(JSON.stringify(mapped)).not.toContain('agy:secret-uuid-1');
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

  test('a Web peer missing speech.begin gets no orphan frames after the buffer drains', async () => {
    const upgrades = vi.spyOn(wire, 'acceptWebSocket');
    const { bridge, key, connect, ipc } = await offlinePhone();
    const { socket, packets } = await connect();
    try {
      bridge.updatePolicy({ selectionMode: 'all-shared', selectedSession: null });
      const { routeGen } = bridge.setRoute('phone').policy;
      const pressure = vi
        .spyOn(upgrades.mock.calls[0][1], 'writableLength', 'get')
        .mockReturnValue(0)
        .mockReturnValueOnce(1_000_000);
      const sink = ipc.makeRemoteSink({
        sessionId: 's1',
        sessionKey: key,
        routeGen,
        captions: true,
        onDrop: vi.fn(),
      });
      sink.line?.('test');
      sink.play(Buffer.alloc(80), 24000);
      await sink.finish();
      expect(pressure).toHaveBeenCalled();
      await vi.waitFor(() => expect(packets.at(-1)?.type).toBe('inbox.page'));
      expect(
        packets.filter((p) =>
          ['speech.begin', 'speech.line', 'binary', 'speech.end'].includes(p.type)
        )
      ).toEqual([]);
      expect(bridge.listInbox()[0]).toMatchObject({ playable: true, status: 'complete' });
    } finally {
      socket.close();
    }
  });

  test('T12: isolates slow-consumer backpressure without blocking daemon IPC and marks partial in inbox', async () => {
    const dir = fresh('bridge-slow-');
    const token = 'c'.repeat(64);
    const upgrades = vi.spyOn(wire, 'acceptWebSocket');
    const env = { ...process.env, ECHAN_HOME: dir };
    const bridge = await startCompanionBridge({
      policyFile: companionPath({ env }),
      devicesFile: companionDevicesPath({ env }),
      ipcSocketPath: companionSocketPath({ env, token }),
      ipcToken: token,
      modelDir: dir,
      secureCookie: false,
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
    // Accept the start before saturating the buffer for the audio frames.
    vi.spyOn(upgrades.mock.calls[0][1], 'writableLength', 'get')
      .mockReturnValue(1_000_000)
      .mockReturnValueOnce(0);
    sink.line?.('[優しく]バックプレッシャー試験');
    sink.play(Buffer.alloc(24_000), 24000);
    // Daemon sink finishes cleanly without blocking despite slow peer backpressure.
    await expect(sink.finish()).resolves.toBeUndefined();
    for (let i = 0; i < 40 && !slowMsgs.some((m) => m.type === 'speech.cancel'); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(slowMsgs.some((m) => m.type === 'speech.begin')).toBe(true);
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
    b4.updatePolicy({ sharedSessions: ['claude:a', 'codex:b'] });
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
