import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createDaemon } from '../../src/daemon/daemon.js';
import { normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { remoteSink } from '../../src/daemon/sinks.js';
import { loadConfig } from '../../src/voice/config.js';
import { fresh } from '../support.js';

const voiceConfig = loadConfig(path.join(fresh(), 'config.json'));

/** @param {string} reply @param {string} [session] @param {string} [harness] */
const stopEvent = (reply, session = 'a', harness = 'agy') => ({
  harness,
  payload: {
    hook_event_name: 'Stop',
    session_id: session,
    cwd: `C:\\work\\${session}-proj`,
    last_assistant_message: reply,
  },
});

/** @param {string} session @param {string} [harness] @param {string} [tool] */
const approvalEvent = (session = 'b', harness = 'codex', tool = 'Bash') => ({
  harness,
  event: 'approval',
  payload: {
    hook_event_name: 'PermissionRequest',
    session_id: session,
    cwd: `C:\\work\\${session}-proj`,
    tool_name: tool,
  },
});

/** @param {Partial<import('../../src/daemon/companion.js').CompanionPolicy>} policyOver @param {Record<string, any>} [depsOver] */
function setupCompanion(policyOver = {}, depsOver = {}) {
  let policy = normalizeCompanionPolicy({
    enabled: true,
    route: 'phone',
    desiredRoute: 'phone',
    routeGen: 1,
    avatarTarget: 'phone',
    selectionMode: 'single',
    sharedSessions: ['agy:a', 'codex:b'],
    selectedSession: 'agy:a',
    captions: true,
    ...policyOver,
  });
  let connected = true;
  /** @type {any[]} */
  const states = [];
  /** @type {any[]} */
  const captions = [];
  /** @type {any[]} */
  const remoteOps = [];
  /** @type {any[]} */
  const localSinks = [];
  const onHold = vi.fn((_reason, gen) => {
    policy = { ...policy, route: 'hold', routeGen: gen };
  });
  const transport = {
    begin: vi.fn(async (m) => {
      remoteOps.push(['begin', m]);
    }),
    line: vi.fn(async (m) => {
      remoteOps.push(['line', m]);
    }),
    audio: vi.fn(async (m) => {
      remoteOps.push(['audio', m]);
    }),
    end: vi.fn(async (m) => {
      remoteOps.push(['end', m]);
    }),
    cancel: vi.fn(async (m) => {
      remoteOps.push(['cancel', m]);
    }),
    ...(depsOver.transport ?? {}),
  };
  const companion = {
    getPolicy: () => policy,
    isConnected: () => connected,
    makeRemoteSink: vi.fn(({ sessionId, routeGen, captions: cap, onDrop }) =>
      remoteSink({
        transport,
        sessionId,
        routeGen,
        captions: cap,
        log: () => {},
        onDrop,
      })
    ),
    sendState: vi.fn((e) => {
      states.push(e);
    }),
    sendCaption: vi.fn((e) => {
      captions.push(e);
    }),
    onHold,
    ...(depsOver.companion ?? {}),
  };
  const makeSink = vi.fn(() => {
    const sink = { play: vi.fn(), line: vi.fn(), finish: vi.fn(async () => {}), stop: vi.fn() };
    localSinks.push(sink);
    return sink;
  });
  const app = {
    ensure: vi.fn(async () => false),
    send: vi.fn(async () => true),
    ...(depsOver.app ?? {}),
  };
  const speak = vi.fn(async (job, _cfg, { play, onLine, isAlive }) => {
    if (!isAlive()) return false;
    onLine?.(job.requests[0] ?? '');
    play(Buffer.alloc(16), 24000);
    return true;
  });
  const deps = {
    loadSwitches: () => ({ voice: true, avatar: true, bubble: true, progress: false }),
    loadVoiceConfig: () => voiceConfig,
    engineUp: async () => true,
    speak,
    makeSink,
    bubble: vi.fn(async (/** @type {string} */ reply) => [{ text: reply, tag: '[優しく]' }]),
    log: vi.fn(),
    onIdleExit: vi.fn(),
    ...depsOver,
    app,
    companion,
  };
  const daemon = createDaemon(/** @type {any} */ (deps));
  return {
    daemon,
    deps,
    companion,
    transport,
    states,
    captions,
    remoteOps,
    localSinks,
    makeSink,
    app,
    onHold,
    setPolicy: (
      /** @type {Partial<import('../../src/daemon/companion.js').CompanionPolicy>} */ p
    ) => {
      policy = normalizeCompanionPolicy({ ...policy, ...p });
      daemon.syncCompanionPolicy();
    },
    setConnected: (/** @type {boolean} */ c) => {
      connected = c;
    },
  };
}

/** @param {ReturnType<typeof createDaemon>} daemon */
const flush = async (daemon) => {
  await daemon.settled();
  await new Promise((r) => setTimeout(r, 0));
};

describe('companion daemon routing (1d)', () => {
  /** @type {ReturnType<typeof createDaemon>[]} */
  const open = [];
  afterEach(() => open.splice(0).forEach((d) => d.close()));

  test.each([
    ['en', 'Checking the latest response.'],
    ['zh', '正在檢查軟體更新。'],
  ])(
    'keeps early %s commentary private to the selected phone without a second post-tool reading',
    async (language, text) => {
      const engineUp = vi.fn(async () => false);
      const { daemon, states, remoteOps, makeSink } = setupCompanion(
        { selectedSession: 'codex:b' },
        {
          engineUp,
          loadVoiceConfig: () => ({
            ...voiceConfig,
            language,
            progress: { ...voiceConfig.progress, enabled: true, cooldownMs: 0 },
          }),
          loadSwitches: () => ({ voice: true, avatar: false, progress: true }),
        }
      );
      open.push(daemon);
      const transcript_path = path.join(fresh(), 'rollout.jsonl');
      const turn_id = 'turn-mobile';
      fs.writeFileSync(
        transcript_path,
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            turn_id,
            item: {
              type: 'AgentMessage',
              phase: 'commentary',
              id: 'one',
              content: [{ type: 'Text', text }],
            },
          },
        }) + '\n'
      );
      const payload = { session_id: 'b', turn_id, transcript_path };
      daemon.event({
        harness: 'codex',
        event: 'pre_tool',
        payload: { ...payload, session_id: 'unshared' },
      });
      daemon.event({ harness: 'codex', event: 'pre_tool', payload });
      await flush(daemon);
      expect(states.map((s) => s.sessionKey)).toEqual(['codex:b']);
      expect(remoteOps.filter(([op]) => op === 'line').map(([, line]) => line.text)).toEqual([
        text,
      ]);
      daemon.event({ harness: 'codex', event: 'post_tool', payload });
      await flush(daemon);
      expect(remoteOps.filter(([op]) => op === 'begin')).toHaveLength(1);
      expect(engineUp).not.toHaveBeenCalled();
      expect(makeSink).not.toHaveBeenCalled();
    }
  );

  test.each(['pc', 'phone', 'both'])(
    'T09: changing a pending offline destination to %s cancels synthesis without local fallback',
    async (route) => {
      const start = Promise.withResolvers();
      const release = Promise.withResolvers();
      const { daemon, setPolicy, setConnected, makeSink, app, remoteOps } = setupCompanion(
        { route: 'hold' },
        {
          companion: { canBufferOffline: () => true },
          engineUp: async () => {
            start.resolve(true);
            await release.promise;
            return true;
          },
        }
      );
      open.push(daemon);
      setConnected(false);
      daemon.event(stopEvent('確認します'));
      await start.promise;
      setPolicy({ route: /** @type {'pc'|'phone'|'both'} */ (route) });
      release.resolve(true);
      await flush(daemon);
      expect(remoteOps).toHaveLength(0);
      expect(makeSink).not.toHaveBeenCalled();
      expect(app.send).not.toHaveBeenCalled();
    }
  );
  test.each(['phone', 'both'])(
    'T09: a stale %s delivery is not converted to an inbox job or a local output',
    async (from) => {
      const start = Promise.withResolvers(),
        release = Promise.withResolvers();
      const { daemon, setPolicy, makeSink, remoteOps } = setupCompanion(
        { route: /** @type {'phone'|'both'} */ (from) },
        {
          engineUp: async () => {
            start.resolve(true);
            await release.promise;
            return true;
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('テスト'));
      await start.promise;
      setPolicy({ route: from === 'phone' ? 'both' : 'phone' });
      release.resolve(true);
      await flush(daemon);
      expect(remoteOps).toHaveLength(0);
      expect(makeSink).not.toHaveBeenCalled();
    }
  );
  const offlineDeps = {
    canBufferOffline: () => true,
    refreshPolicy: async () => true,
    isConnected: () => false,
  };
  test('T09: three offline jobs finish in order when submitted during synthesis', async () => {
    const began = Promise.withResolvers(),
      release = Promise.withResolvers();
    /** @type {string[]} */
    const finished = [];
    const { daemon, makeSink, transport } = setupCompanion(
      { route: 'hold' },
      {
        companion: offlineDeps,
        speak: async (/** @type {any} */ job, /** @type {any} */ _cfg, /** @type {any} */ ctx) => {
          began.resolve(true);
          await release.promise;
          if (!ctx.isAlive()) return false;
          finished.push(job.requests.join(''));
          ctx.play(Buffer.alloc(8), 24000);
          return true;
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('一番目'));
    await began.promise;
    daemon.event(stopEvent('二番目'));
    daemon.event(stopEvent('三番目'));
    await new Promise((ok) => setTimeout(ok, 12));
    release.resolve(true);
    await flush(daemon);
    expect(finished).toEqual(['一番目', '二番目', '三番目']);
    expect(transport.end).toHaveBeenCalledTimes(3);
    expect(makeSink).not.toHaveBeenCalled();
  });
  test('T09: an unshared approval during policy refresh cannot preempt an offline stop', async () => {
    const { daemon, makeSink, transport } = setupCompanion(
      { route: 'hold' },
      { companion: offlineDeps }
    );
    open.push(daemon);
    daemon.event(stopEvent('保管する'));
    daemon.event(approvalEvent('unshared'));
    await flush(daemon);
    expect(transport.end).toHaveBeenCalledOnce();
    expect(makeSink).not.toHaveBeenCalled();
  });
  test.each(['hold', 'phone'])(
    'T09: a stop predating a share cannot be sent to the later %s destination',
    async (route) => {
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      let connected = false;
      const { daemon, setPolicy, transport, makeSink } = setupCompanion(
        { route: 'hold', sharedSessions: ['agy:a'] },
        {
          companion: { ...offlineDeps, isConnected: () => connected },
          engineUp: async () => {
            started.resolve(true);
            await release.promise;
            return true;
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('最初の返事'));
      await started.promise;
      daemon.event(stopEvent('共有されていなかった返事', 'b', 'codex'));
      connected = route === 'phone';
      setPolicy({
        route: /** @type {'hold'|'phone'} */ (route),
        routeGen: 2,
        sharedSessions: ['codex:b'],
        selectedSession: 'codex:b',
      });
      release.resolve(true);
      await flush(daemon);
      expect(transport.begin).not.toHaveBeenCalled();
      expect(makeSink).not.toHaveBeenCalled();
    }
  );
  test.each(['stop', 'disable', 'both'])(
    'T09: the engine cannot revive a reply after %s',
    async (change) => {
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      const settings = { voice: true, avatar: true, bubble: true };
      const { daemon, transport, makeSink } = setupCompanion(
        { route: 'hold' },
        {
          companion: offlineDeps,
          loadSwitches: () => ({ ...settings }),
          engineUp: async () => {
            started.resolve(true);
            await release.promise;
            return true;
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('取り消す'));
      await started.promise;
      if (change !== 'stop') settings.voice = settings.avatar = false;
      if (change !== 'disable') daemon.stop();
      release.resolve(true);
      await flush(daemon);
      expect(transport.begin).not.toHaveBeenCalled();
      expect(makeSink).not.toHaveBeenCalled();
    }
  );
  test.each([true, false])(
    'T09: a rate change cannot commit a partial offline entry even when the engine returns %s',
    async (result) => {
      const { daemon, transport, captions, makeSink } = setupCompanion(
        { route: 'hold' },
        {
          companion: offlineDeps,
          speak: async (
            /** @type {any} */ _job,
            /** @type {any} */ _config,
            /** @type {any} */ ctx
          ) => {
            ctx.play(Buffer.alloc(20), 24000);
            await new Promise((r) => setTimeout(r, 4));
            ctx.play(Buffer.alloc(20), 48000);
            await new Promise((r) => setTimeout(r, 4));
            return result;
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('前半と後半'));
      await flush(daemon);
      expect(transport.end).not.toHaveBeenCalled();
      expect(transport.cancel).toHaveBeenCalledOnce();
      expect(captions).toHaveLength(1);
      expect(makeSink).not.toHaveBeenCalled();
    }
  );
  test('T09: a failed second audio chunk produces one caption and no playable prefix', async () => {
    const { daemon, transport, makeSink, captions } = setupCompanion(
      { route: 'hold' },
      {
        companion: offlineDeps,
        speak: async (/** @type {any} */ _job, /** @type {any} */ _cfg, /** @type {any} */ ctx) => {
          ctx.play(Buffer.alloc(10), 24000);
          await new Promise((ok) => setTimeout(ok, 5));
          return false;
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('前半と後半'));
    await flush(daemon);
    expect(transport.end).not.toHaveBeenCalled();
    expect(transport.cancel).toHaveBeenCalledOnce();
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({ inboxOnly: true, reason: 'tts-failed' });
    expect(makeSink).not.toHaveBeenCalled();
  });
  test('T09: buffers the selected completed reply only for an interrupted phone route', async () => {
    const { daemon, companion, setConnected, makeSink, app, remoteOps } = setupCompanion(
      { route: 'hold', avatarTarget: 'both' },
      { companion: { canBufferOffline: () => true } }
    );
    open.push(daemon);
    setConnected(false);
    daemon.event(approvalEvent('a', 'agy'));
    daemon.event(stopEvent('not selected', 'b', 'codex'));
    daemon.event(stopEvent('private', 'unshared'));
    await flush(daemon);
    expect(remoteOps).toEqual([]);
    daemon.event(stopEvent('聞き逃した返事'));
    await flush(daemon);
    expect(companion.makeRemoteSink).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: 'agy:a',
        inboxOnly: true,
      })
    );
    expect(remoteOps.some(([kind]) => kind === 'audio')).toBe(true);
    expect(makeSink).not.toHaveBeenCalled();
    expect(app.ensure).not.toHaveBeenCalled();
    expect(app.send).not.toHaveBeenCalled();
  });
  test('T09: a disabled voice uses only a stored caption and user-selected Hold stays silent', async () => {
    let permitted = true;
    const { daemon, setConnected, captions, remoteOps, makeSink } = setupCompanion(
      { route: 'hold' },
      {
        companion: { canBufferOffline: () => permitted },
        loadSwitches: () => ({ voice: false, avatar: true, bubble: true }),
      }
    );
    open.push(daemon);
    setConnected(false);
    daemon.event(stopEvent('テスト'));
    await flush(daemon);
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({ inboxOnly: true, sessionKey: 'agy:a' });
    permitted = false;
    daemon.event(stopEvent('保留中'));
    await flush(daemon);
    expect(captions).toHaveLength(1);
    expect(remoteOps).toEqual([]);
    expect(makeSink).not.toHaveBeenCalled();
  });

  test('discovers a new session before routing its first hook, without sharing paths or text', async () => {
    const refreshPolicy = vi.fn(async (candidate) => {
      if (candidate?.key === 'codex:b') setPolicy({ sharedSessions: ['codex:b'] });
      return true;
    });
    const { daemon, states, setPolicy, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null, sharedSessions: [] },
      { companion: { refreshPolicy } }
    );
    open.push(daemon);
    daemon.event(stopEvent('テスト', 'b', 'codex'));
    await flush(daemon);
    expect(refreshPolicy).toHaveBeenCalledWith({ key: 'codex:b', label: 'b-proj · codex' });
    expect(states[0].sessionKey).toBe('codex:b');
    expect(remoteOps.some(([type]) => type === 'begin')).toBe(true);
    daemon.event(stopEvent('非公開', 'c', 'agy'));
    await flush(daemon);
    expect(states).toHaveLength(1);
  });

  test('sends the Codex hook turn only over the local bridge connection', async () => {
    const { daemon, states } = setupCompanion();
    open.push(daemon);
    const ev = stopEvent('テスト', 'b', 'codex');
    daemon.event({ ...ev, payload: { ...ev.payload, turn_id: 'turn-a' } });
    await flush(daemon);
    expect(states[0]).toMatchObject({ sessionKey: 'codex:b', codexTurn: 'turn-a' });
    expect(states[0].daemonId).toMatch(/^[a-f\d-]{36}$/);
    expect(daemon.status().daemonId).toBe(states[0].daemonId);
    const fresh = setupCompanion();
    open.push(fresh.daemon);
    fresh.daemon.event({ ...ev, payload: { ...ev.payload, turn_id: 'turn-a' } });
    await flush(fresh.daemon);
    expect(fresh.states[0].daemonId).not.toBe(states[0].daemonId);
    daemon.event({ ...ev, payload: { ...ev.payload, turn_id: 'turn-b', agent_id: 'child' } });
    await flush(daemon);
    expect(states.at(-1).codexTurn).toBeUndefined();
  });

  test.each(['phone', 'both'])(
    'a muted approval and stop on %s never cancel a different session',
    async (route) => {
      const started = Promise.withResolvers(),
        release = Promise.withResolvers();
      const speak = vi.fn(async (job, _cfg, { play, onLine, isAlive }) => {
        onLine(job.requests[0]);
        play(Buffer.alloc(16), 24000);
        started.resolve(true);
        await release.promise;
        return isAlive();
      });
      const { daemon, remoteOps, makeSink } = setupCompanion(
        {
          route: /** @type {'phone'|'both'} */ (route),
          selectionMode: 'all-shared',
          selectedSession: null,
        },
        {
          speak,
          companion: {
            refreshPolicy: async () => true,
            isMuted: (/** @type {string} */ key) => key === 'codex:b',
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('話し中'));
      await started.promise;
      daemon.event(approvalEvent());
      daemon.event(stopEvent('ミュート中', 'b', 'codex'));
      await new Promise((r) => setTimeout(r, 20));
      release.resolve(true);
      await flush(daemon);
      expect(remoteOps.filter(([op]) => op === 'cancel')).toEqual([]);
      expect(remoteOps.filter(([op]) => op === 'begin').map(([, m]) => m.sessionId)).toEqual([
        's1',
        's2',
        's2',
      ]);
      expect(remoteOps.filter(([op]) => op === 'end')).toHaveLength(3);
      expect(makeSink).toHaveBeenCalledTimes(route === 'both' ? 3 : 0);
    }
  );

  test.each([
    ['phone', 'PostToolUse'],
    ['pc', 'PostToolUse'],
    ['pc', 'Stop'],
  ])(
    'a device mute only defers interruptible speech on mobile routes (%s, %s)',
    async (route, kind) => {
      const started = Promise.withResolvers(),
        finish = Promise.withResolvers();
      const speak = vi.fn(async (job, _config, { onLine, play, isAlive }) => {
        onLine(job.requests[0]);
        play(Buffer.alloc(16), 24000);
        started.resolve(true);
        await finish.promise;
        return isAlive();
      });
      const { daemon, remoteOps, localSinks } = setupCompanion(
        {
          route: /** @type {'pc'|'phone'} */ (route),
          sharedSessions: ['agy:a', 'dsh:b'],
          selectionMode: 'all-shared',
          selectedSession: null,
          avatarTarget: 'phone',
        },
        {
          speak,
          companion: {
            refreshPolicy: async () => true,
            isMuted: (/** @type {string} */ key) => key === 'dsh:b',
          },
          loadSwitches: () => ({ voice: true, avatar: true, bubble: true, progress: true }),
          loadVoiceConfig: () => ({
            ...voiceConfig,
            progress: { ...voiceConfig.progress, enabled: true, skipWhilePlaying: false },
          }),
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('確認中だよ。'));
      await started.promise;
      daemon.event({
        harness: 'dsh',
        payload: {
          hook_event_name: kind,
          dsh_native: true,
          session_id: 'b',
          last_assistant_message: '進捗だよ。',
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      const dispatched = speak.mock.calls.length;
      finish.resolve(true);
      await flush(daemon);
      expect(dispatched).toBe(route === 'phone' ? 1 : 2);
      expect(speak).toHaveBeenCalledTimes(2);
      if (route === 'phone') expect(remoteOps.some(([op]) => op === 'cancel')).toBe(false);
      else expect(localSinks[0].stop).toHaveBeenCalled();
    }
  );

  test.each(['phone', 'both'])(
    'waits for synthesis and the ordered %s output before starting another session',
    async (route) => {
      let busy = true;
      const hold = Promise.withResolvers();
      const speak = vi.fn(async (job, _cfg, { onLine, play, isAlive }) => {
        onLine(job.requests[0]);
        play(Buffer.alloc(16), 24000);
        await hold.promise;
        return isAlive();
      });
      const playbackBusy = vi.fn((/** @type {string} */ key) => busy && key === 'codex:b');
      const { daemon, remoteOps, states } = setupCompanion(
        {
          route: /** @type {'phone'|'both'} */ (route),
          selectionMode: 'all-shared',
          selectedSession: null,
        },
        {
          speak,
          companion: { orderedPlayback: () => true, playbackBusy, refreshPolicy: async () => true },
        }
      );
      open.push(daemon);
      try {
        daemon.event(stopEvent('読みかけだよ'));
        await vi.waitFor(() => expect(remoteOps.some(([op]) => op === 'audio')).toBe(true));
        daemon.event(stopEvent('次の返事だよ', 'b', 'codex'));
        await vi.waitFor(() => expect(states).toHaveLength(2));
        expect(speak).toHaveBeenCalledTimes(1);
        expect(remoteOps.some(([op]) => op === 'cancel')).toBe(false);
        hold.resolve(true);
        await vi.waitFor(() => expect(playbackBusy).toHaveBeenCalledWith('codex:b'));
        expect(speak).toHaveBeenCalledTimes(1);
        busy = false;
        await flush(daemon);
        expect(
          remoteOps.filter(([op]) => op === 'begin' || op === 'end').map(([op]) => op)
        ).toEqual(['begin', 'end', 'begin', 'end']);
      } finally {
        hold.resolve(true);
        busy = false;
      }
    }
  );

  test.each(['stop', 'route', 'unshare'])(
    'discards mobile speech queued across %s',
    async (action) => {
      const playbackBusy = vi.fn(() => true);
      const { daemon, remoteOps, makeSink, setPolicy } = setupCompanion(
        { selectionMode: 'all-shared', selectedSession: null },
        {
          companion: { orderedPlayback: () => true, playbackBusy, refreshPolicy: async () => true },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('待ち行列の先頭'));
      daemon.event(stopEvent('古い出力先には届けない', 'b', 'codex'));
      await vi.waitFor(() => expect(playbackBusy).toHaveBeenCalled());
      if (action === 'stop') daemon.stop();
      else if (action === 'route') setPolicy({ route: 'pc', routeGen: 2 });
      else setPolicy({ sharedSessions: [] });
      await flush(daemon);
      expect(makeSink).not.toHaveBeenCalled();
      expect(remoteOps).toHaveLength(0);
    }
  );

  test('refreshes the playback slot after an engine wait even when the runner already finished', async () => {
    let cached = false,
      playing = false;
    const checks = vi.fn(() => cached);
    const { daemon, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        engineUp: async () => {
          playing = true;
          return true;
        },
        companion: {
          orderedPlayback: () => true,
          playbackBusy: checks,
          refreshPolicy: async () => {
            cached = playing;
            return true;
          },
        },
      }
    );
    open.push(daemon);
    try {
      daemon.event(stopEvent('合成が終わってもまだ聞こえるよ'));
      await vi.waitFor(() => expect(checks).toHaveReturnedWith(true), { timeout: 600 });
      expect(remoteOps).toHaveLength(0);
      playing = false;
      await flush(daemon);
      expect(remoteOps.at(-1)?.[0]).toBe('end');
    } finally {
      playing = false;
    }
  });

  test('an ordered phone keeps final replies when an approval arrives during a playback wait', async () => {
    let waiting = true;
    const playbackBusy = vi.fn(() => waiting);
    const { daemon, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      { companion: { orderedPlayback: () => true, playbackBusy, refreshPolicy: async () => true } }
    );
    open.push(daemon);
    try {
      daemon.event(stopEvent('一件目'));
      await vi.waitFor(() => expect(playbackBusy).toHaveBeenCalled());
      daemon.event(stopEvent('二件目', 'b', 'codex'));
      daemon.event(approvalEvent('a', 'agy'));
      await new Promise((resolve) => setImmediate(resolve));
      waiting = false;
      await flush(daemon);
      expect(remoteOps.filter(([type]) => type === 'end').map(([, m]) => m.sessionId)).toEqual([
        's1',
        's2',
        's1',
      ]);
    } finally {
      waiting = false;
    }
  });

  test.each(['manual', 'automatic'])(
    'a delayed private event cannot cross a later %s share',
    async (source) => {
      let busy = true;
      const playbackBusy = vi.fn(() => busy);
      const { daemon, states, remoteOps, setPolicy } = setupCompanion(
        {
          selectionMode: 'all-shared',
          selectedSession: null,
          autoShareNew: false,
          sharedSessions: ['agy:a'],
        },
        {
          companion: {
            orderedPlayback: () => true,
            playbackBusy,
            refreshPolicy: async (/** @type {{key:string}|undefined} */ candidate) => {
              if (source === 'automatic' && candidate?.key === 'codex:b' && enabled)
                setPolicy({ sharedSessions: ['agy:a', 'codex:b'] });
              return true;
            },
          },
        }
      );
      open.push(daemon);
      let enabled = false;
      try {
        daemon.event(stopEvent('共有中'));
        await vi.waitFor(() => expect(playbackBusy).toHaveBeenCalled());
        daemon.event(stopEvent('以前の非公開メッセージ', 'b', 'codex'));
        await new Promise((resolve) => setImmediate(resolve));
        enabled = true;
        if (source === 'manual') setPolicy({ sharedSessions: ['agy:a', 'codex:b'] });
        else setPolicy({ autoShareNew: true });
        busy = false;
        await flush(daemon);
        expect(remoteOps.filter(([type]) => type === 'end')).toHaveLength(1);
        expect(states.map((s) => s.sessionKey)).toEqual(['agy:a']);
        daemon.event(stopEvent('共有後の新着', 'b', 'codex'));
        await flush(daemon);
        expect(states.at(-1).sessionKey).toBe('codex:b');
        expect(remoteOps.filter(([type]) => type === 'end')).toHaveLength(2);
      } finally {
        busy = false;
      }
    }
  );

  test('a fresh event with an idle queue follows the first authoritative route refresh', async () => {
    const { daemon, setPolicy, makeSink, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        companion: {
          refreshPolicy: async () => {
            setPolicy({ route: 'pc', routeGen: 2 });
            return true;
          },
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('PCに戻ってからの返事'));
    await flush(daemon);
    expect(makeSink).toHaveBeenCalledTimes(1);
    expect(remoteOps).toEqual([]);
  });

  test('the idle timer keeps accepted speech alive until playback is available', async () => {
    const playbackBusy = vi.fn(() => true);
    const onIdleExit = vi.fn();
    const { daemon } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        idleMs: 35,
        onIdleExit,
        companion: { orderedPlayback: () => true, playbackBusy, refreshPolicy: async () => true },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('一時停止中の返事'));
    await vi.waitFor(() => expect(playbackBusy).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 65));
    expect(onIdleExit).not.toHaveBeenCalled();
    playbackBusy.mockReturnValue(false);
    await flush(daemon);
    await vi.waitFor(() => expect(onIdleExit).toHaveBeenCalledTimes(1));
  });

  test('a busy phone with room in its own queue never holds back a muted inbox item', async () => {
    const { daemon, remoteOps, states } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        companion: {
          orderedPlayback: () => true,
          canQueuePlayback: () => true,
          playbackBusy: (/** @type {string} */ key) => key === 'agy:a',
          isMuted: (/** @type {string} */ key) => key === 'codex:b',
          refreshPolicy: async () => true,
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('聞こえる返事'));
    daemon.event(stopEvent('字幕だけの返事', 'b', 'codex'));
    await vi.waitFor(() => expect(remoteOps.filter(([type]) => type === 'end')).toHaveLength(2), {
      timeout: 850,
    });
    expect(states.map((s) => s.sessionKey)).toEqual(['agy:a', 'codex:b']);
  });

  test.each(['pc', 'single'])(
    'a new mobile selection cannot make a prior %s message audible',
    async (mode) => {
      const prior = normalizeCompanionPolicy({
        enabled: true,
        route: mode === 'pc' ? 'pc' : 'phone',
        routeGen: mode === 'pc' ? 1 : 2,
        selectionMode: 'single',
        selectedSession: 'agy:a',
        sharedSessions: ['agy:a', 'codex:b'],
      });
      const { daemon, remoteOps, makeSink } = setupCompanion(
        { route: 'phone', routeGen: 2, selectionMode: 'all-shared' },
        {
          companion: {
            admit: async () => ({ policy: prior, audience: ['phone'] }),
            refreshPolicy: async () => true,
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('選択前の返事', 'b', 'codex'));
      await flush(daemon);
      expect(makeSink).not.toHaveBeenCalled();
      expect(remoteOps).toHaveLength(0);
    }
  );

  test.each(['timeout', 'missing'])(
    'a failed admission is never rediscovered for the same private reply (%s)',
    async (mode) => {
      const { daemon, setPolicy, remoteOps, states } = setupCompanion(
        { selectionMode: 'all-shared', selectedSession: null, sharedSessions: ['agy:a'] },
        {
          companion: {
            admit: async () => {
              setPolicy({ sharedSessions: ['agy:a', 'codex:b'] });
              if (mode === 'timeout') throw Error('timeout');
              return null;
            },
            refreshPolicy: async () => true,
          },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('非公開だった文', 'b', 'codex'));
      await flush(daemon);
      expect(states).toEqual([]);
      expect(remoteOps).toEqual([]);
    }
  );

  test('preserves the first admission and listeners when the bridge starts after the daemon', async () => {
    const live = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 1,
      selectionMode: 'all-shared',
      sharedSessions: ['agy:a'],
      captions: true,
      autoShareNew: true,
    });
    const admit = vi.fn(async () => ({
      policy: live,
      connected: true,
      shareId: 'initial-admission',
      audience: ['original'],
    }));
    const { daemon, companion, setPolicy, states, captions } = setupCompanion(
      { enabled: false, route: 'pc', routeGen: 0, sharedSessions: [] },
      {
        companion: {
          admit,
          refreshPolicy: async () => {
            setPolicy(live);
            return true;
          },
        },
        speak: vi.fn(async () => false),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('おはようございます。'));
    await flush(daemon);
    expect(admit).toHaveBeenCalledOnce();
    expect(states[0]).toMatchObject({ shareId: 'initial-admission' });
    expect(companion.makeRemoteSink).toHaveBeenCalledWith(
      expect.objectContaining({
        shareId: 'initial-admission',
        audience: ['original'],
      })
    );
    expect(captions[0]).toMatchObject({ shareId: 'initial-admission' });
  });

  test('failed discovery preserves local playback without sharing PC captions', async () => {
    const { daemon, states, captions, remoteOps, makeSink } = setupCompanion(
      { route: 'pc', avatarTarget: 'both' },
      { companion: { admit: async () => null, refreshPolicy: async () => true } }
    );
    open.push(daemon);
    daemon.event(stopEvent('ローカルで再生'));
    await flush(daemon);
    expect(makeSink).toHaveBeenCalledTimes(1);
    expect(states).toEqual([]);
    expect(captions).toEqual([]);
    expect(remoteOps).toEqual([]);
  });

  test.each(['en', 'zh'])(
    'keeps the original phone permissions on %s speech and fallback',
    async (language) => {
      const policy = normalizeCompanionPolicy({
        enabled: true,
        route: 'phone',
        routeGen: 1,
        avatarTarget: 'phone',
        selectedSession: 'agy:a',
        sharedSessions: ['agy:a'],
        captions: true,
      });
      const admitted = { policy, shareId: 'first-share', audience: ['phone-a'] };
      const { daemon, companion, states, captions, remoteOps, makeSink } = setupCompanion(policy, {
        loadVoiceConfig: () => ({ ...voiceConfig, language }),
        companion: { admit: async () => admitted, refreshPolicy: async () => true },
        speak: vi.fn(async () => false),
      });
      open.push(daemon);
      daemon.event(stopEvent(language === 'zh' ? '工作完成了。' : 'The check is complete.'));
      await flush(daemon);
      expect(states[0]).toMatchObject({ shareId: admitted.shareId, sessionId: 's1' });
      expect(companion.makeRemoteSink).toHaveBeenCalledWith(
        expect.objectContaining({
          shareId: admitted.shareId,
          audience: admitted.audience,
          captions: true,
        })
      );
      expect(captions[0]).toMatchObject({
        shareId: admitted.shareId,
        sessionId: 's1',
        reason: 'tts-failed',
      });
      expect(remoteOps).toEqual([]);
      expect(makeSink).not.toHaveBeenCalled();
    }
  );

  test('the first ordered approval after a PC handoff cannot discard the preceding reply', async () => {
    const live = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 2,
      selectionMode: 'all-shared',
      sharedSessions: ['agy:a', 'codex:b'],
    });
    const { daemon, setPolicy, remoteOps, states } = setupCompanion(
      { route: 'pc' },
      {
        app: { ensure: async () => true },
        companion: {
          orderedPlayback: () => true,
          admit: async () => ({ policy: live, orderedPlayback: true, connected: true }),
          refreshPolicy: async () => {
            setPolicy(live);
            return true;
          },
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('先に受け取った返事'));
    daemon.event(approvalEvent());
    await flush(daemon);
    expect(states.map((s) => s.sessionKey)).toEqual(['agy:a', 'codex:b']);
    expect(remoteOps.filter(([op]) => op === 'end').map(([, m]) => m.sessionId)).toEqual([
      's1',
      's2',
    ]);
  });

  test.each(['speech', 'fallback'])(
    'text disabled at admission stays hidden for later %s',
    async (mode) => {
      const prior = normalizeCompanionPolicy({
        enabled: true,
        route: 'phone',
        routeGen: 1,
        selectedSession: 'agy:a',
        sharedSessions: ['agy:a'],
        captions: false,
      });
      const { daemon, remoteOps, captions } = setupCompanion(
        { captions: true },
        {
          loadSwitches: () => ({
            voice: mode === 'speech',
            avatar: true,
            bubble: true,
            progress: false,
          }),
          companion: { admit: async () => ({ policy: prior }), refreshPolicy: async () => true },
        }
      );
      open.push(daemon);
      daemon.event(stopEvent('字幕を許可する前の本文'));
      await flush(daemon);
      if (mode === 'speech') expect(remoteOps.find(([op]) => op === 'line')[1].text).toBeNull();
      else expect(captions[0].lines[0].text).toBeNull();
    }
  );

  test('selection updated while the engine is waiting protects the first ordered stream', async () => {
    const voice = Promise.withResolvers(),
      engine = Promise.withResolvers(),
      entered = Promise.withResolvers();
    let calls = 0;
    const speak = vi.fn(async (job, _cfg, { play, onLine, isAlive }) => {
      onLine(job.requests[0]);
      play(Buffer.alloc(8), 24000);
      await voice.promise;
      return isAlive();
    });
    const { daemon, setPolicy, remoteOps } = setupCompanion(
      {},
      {
        speak,
        engineUp: async () => {
          if (++calls > 1) {
            entered.resolve(true);
            await engine.promise;
          }
          return true;
        },
        companion: { orderedPlayback: () => true, refreshPolicy: async () => true },
      }
    );
    open.push(daemon);
    try {
      daemon.event(stopEvent('一件目'));
      await vi.waitFor(() => expect(remoteOps.some(([op]) => op === 'audio')).toBe(true));
      daemon.event(stopEvent('二件目'));
      await entered.promise;
      setPolicy({ selectionMode: 'all-shared', selectedSession: null });
      engine.resolve(true);
      await new Promise((r) => setImmediate(r));
      expect(speak).toHaveBeenCalledTimes(1);
      voice.resolve(true);
      await flush(daemon);
      expect(remoteOps.filter(([op]) => op === 'end')).toHaveLength(2);
    } finally {
      voice.resolve(true);
      engine.resolve(true);
    }
  });

  test('mute is rechecked when a reply finishes waiting for the voice engine', async () => {
    let muted = false;
    const waitA = Promise.withResolvers(),
      started = Promise.withResolvers();
    const waitB = Promise.withResolvers(),
      entered = Promise.withResolvers();
    const engineUp = vi
      .fn(async () => true)
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        entered.resolve(true);
        await waitB.promise;
        return true;
      });
    const speak = vi.fn(async (job, _config, { onLine, play, isAlive }) => {
      onLine(job.requests[0]);
      play(Buffer.alloc(16), 24000);
      started.resolve(true);
      await waitA.promise;
      return isAlive();
    });
    const { daemon, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        engineUp,
        speak,
        companion: {
          refreshPolicy: async () => true,
          isMuted: (/** @type {string} */ key) => muted && key === 'codex:b',
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('まだ読んでいるよ。'));
    await started.promise;
    daemon.event(stopEvent('エンジンの起動待ち。', 'b', 'codex'));
    await entered.promise;
    muted = true;
    waitB.resolve(true);
    await new Promise((r) => setImmediate(r));
    waitA.resolve(true);
    await flush(daemon);
    expect(remoteOps.filter(([op]) => op === 'cancel')).toEqual([]);
    expect(remoteOps.filter(([op]) => op === 'end').map(([, m]) => m.sessionId)).toEqual([
      's1',
      's2',
    ]);
  });

  test('an old cancelled job cannot clear the identity of the current muted voice', async () => {
    const gate = [Promise.withResolvers(), Promise.withResolvers()];
    const start = [Promise.withResolvers(), Promise.withResolvers()];
    let index = 0,
      muted = false;
    const speak = vi.fn(async (job, _config, { onLine, play, isAlive }) => {
      const id = index++;
      onLine(job.requests[0]);
      play(Buffer.alloc(16), 24000);
      start[id]?.resolve(true);
      await gate[id]?.promise;
      return isAlive();
    });
    const { daemon, remoteOps } = setupCompanion(
      {
        selectionMode: 'all-shared',
        selectedSession: null,
        sharedSessions: ['agy:a', 'codex:b', 'agy:c'],
      },
      {
        speak,
        companion: {
          refreshPolicy: async () => true,
          isMuted: (/** @type {string} */ key) => muted && key === 'codex:b',
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('古い読み上げ。'));
    await start[0].promise;
    daemon.event(stopEvent('途中でミュート。', 'b', 'codex'));
    await start[1].promise;
    muted = true;
    gate[0].resolve(true);
    await new Promise((r) => setImmediate(r));
    daemon.event(stopEvent('三件目。', 'c'));
    await new Promise((r) => setImmediate(r));
    gate[1].resolve(true);
    await flush(daemon);
    expect(remoteOps.filter(([op]) => op === 'cancel').map(([, m]) => m.sessionId)).toEqual(['s1']);
    expect(remoteOps.filter(([op]) => op === 'end').map(([, m]) => m.sessionId)).toEqual([
      's2',
      's3',
    ]);
  });

  test('a priority approval skips the waiting engine without losing a queued muted reply', async () => {
    const starting = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const { daemon, states, remoteOps } = setupCompanion(
      {
        selectionMode: 'all-shared',
        selectedSession: null,
        sharedSessions: ['agy:a', 'codex:b', 'agy:c'],
      },
      {
        engineUp: async () => {
          starting.resolve(true);
          await finish.promise;
          return true;
        },
        companion: {
          refreshPolicy: async () => true,
          isMuted: (/** @type {string} */ key) => key === 'codex:b',
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('起動中。'));
    await starting.promise;
    daemon.event(stopEvent('受信箱に残す。', 'b', 'codex'));
    daemon.event(approvalEvent('c', 'agy'));
    await new Promise((r) => setImmediate(r));
    const early = states.some((s) => s.kind === 'approval' && s.sessionKey === 'agy:c');
    finish.resolve(true);
    await flush(daemon);
    const b = states.find((s) => s.sessionKey === 'codex:b');
    expect(early).toBe(true);
    expect(b).toBeDefined();
    expect(remoteOps.some(([op, m]) => op === 'end' && m.sessionId === b.sessionId)).toBe(true);
    expect(states.filter((s) => s.kind === 'approval')).toHaveLength(1);
  });

  test.each(['new', 'early', 'both-offline'])(
    'a selected approval still has priority (%s)',
    async (mode) => {
      const first = Promise.withResolvers(),
        finish = Promise.withResolvers(),
        policy = Promise.withResolvers();
      let once = true;
      const refreshPolicy = vi.fn(async (candidate) => {
        if (mode === 'new' && candidate?.key === 'codex:b')
          setPolicy({ sharedSessions: ['agy:a', 'codex:b'] });
        if (mode === 'early' && once) {
          once = false;
          first.resolve(true);
          await policy.promise;
        }
        return true;
      });
      const { daemon, states, setPolicy, setConnected } = setupCompanion(
        {
          selectionMode: 'all-shared',
          selectedSession: null,
          sharedSessions: mode === 'new' ? ['agy:a'] : ['agy:a', 'codex:b'],
          autoShareNew: mode === 'new',
          route: mode === 'both-offline' ? 'both' : 'phone',
          avatarTarget: 'both',
        },
        {
          engineUp: async () => {
            first.resolve(true);
            await finish.promise;
            return true;
          },
          app: { ensure: async () => true },
          companion: { refreshPolicy, isMuted: () => false },
        }
      );
      open.push(daemon);
      if (mode === 'both-offline') setConnected(false);
      daemon.event(stopEvent('音声の準備。'));
      await first.promise;
      daemon.event(approvalEvent());
      policy.resolve(true);
      await new Promise((r) => setImmediate(r));
      const early = states.some((s) => s.kind === 'approval');
      finish.resolve(true);
      await flush(daemon);
      expect(early).toBe(true);
      expect(states.filter((s) => s.kind === 'approval')).toHaveLength(1);
    }
  );

  test('an eligible unmuted approval can still interrupt a cold remote engine wait', async () => {
    const starting = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const { daemon, states } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        engineUp: async () => {
          starting.resolve(true);
          await finish.promise;
          return true;
        },
        companion: { refreshPolicy: async () => true, isMuted: () => false },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('準備中。'));
    await starting.promise;
    daemon.event(approvalEvent());
    await new Promise((r) => setImmediate(r));
    const early = states.some((s) => s.kind === 'approval');
    finish.resolve(true);
    await flush(daemon);
    expect(early).toBe(true);
  });

  test('a muted approval cannot suppress a pending engine start, and stop clears waiting speech', async () => {
    const start = Promise.withResolvers(),
      engine = Promise.withResolvers(),
      speaking = Promise.withResolvers(),
      finish = Promise.withResolvers();
    const { daemon, remoteOps } = setupCompanion(
      { selectionMode: 'all-shared', selectedSession: null },
      {
        companion: {
          refreshPolicy: async () => true,
          isMuted: (/** @type {string} */ key) => key === 'codex:b',
        },
        engineUp: async () => {
          start.resolve(true);
          await engine.promise;
          return true;
        },
        speak: vi.fn(async (_job, _cfg, { play, isAlive }) => {
          play(Buffer.alloc(16), 24000);
          speaking.resolve(true);
          await finish.promise;
          return isAlive();
        }),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('先に話す'));
    await start.promise;
    daemon.event(approvalEvent());
    engine.resolve(true);
    await speaking.promise;
    await new Promise((r) => setTimeout(r, 10));
    daemon.stop();
    finish.resolve(true);
    await flush(daemon);
    expect(remoteOps.filter(([op]) => op === 'begin').map(([, m]) => m.sessionId)).toEqual(['s1']);
  });

  test('T02: keeps session A uninterrupted when unselected session B sends approval or stop, and drops id-less events', async () => {
    /** @type {() => void} */
    let finishA = () => {};
    const holdA = new Promise((r) => (finishA = () => r(undefined)));
    const { daemon, states, remoteOps, makeSink, app } = setupCompanion(
      {},
      {
        speak: vi.fn(async (job, _cfg, { play, onLine, isAlive }) => {
          onLine?.(job.requests[0]);
          play(Buffer.alloc(16), 24000);
          await holdA;
          return isAlive();
        }),
      }
    );
    open.push(daemon);

    daemon.event(stopEvent('セッションAの話だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    // Session B approval & stop and an ID-less stop arrive while A is speaking.
    daemon.event(approvalEvent('b', 'codex', 'Bash'));
    daemon.event(stopEvent('セッションBの返事だよ。', 'b', 'codex'));
    daemon.event({
      harness: 'claude',
      payload: { hook_event_name: 'Stop', last_assistant_message: 'IDなしだよ。' },
    });
    await new Promise((r) => setTimeout(r, 10));

    // A was NOT cancelled, Electron was NOT started, and local PC sink was NEVER touched.
    expect(remoteOps.some(([op]) => op === 'cancel')).toBe(false);
    expect(makeSink).not.toHaveBeenCalled();
    expect(app.ensure).not.toHaveBeenCalled();

    // B's state reached remote (with safe label, no raw path or command), ID-less did not.
    expect(states.map((s) => `${s.label}:${s.kind}`)).toEqual([
      'a-proj · agy:stop',
      'b-proj · codex:approval',
      'b-proj · codex:stop',
    ]);
    finishA();
    await flush(daemon);
    expect(remoteOps.filter(([op]) => op === 'begin')).toHaveLength(1);
    expect(remoteOps.some(([op]) => op === 'end')).toBe(true);
  });

  test('T02 captions off: omits caption text on remote audio and remote caption fallback', async () => {
    const { daemon, remoteOps, captions } = setupCompanion(
      { captions: false },
      { engineUp: async () => true }
    );
    open.push(daemon);
    daemon.event(stopEvent('秘密の本文だよ。', 'a', 'agy'));
    await flush(daemon);
    const lineOp = remoteOps.find(([op]) => op === 'line');
    expect(lineOp?.[1].text).toBeNull();
    expect(captions).toEqual([]);
  });

  test('T03: cancels in-flight session A when selection switches to B and plays B cleanly', async () => {
    /** @type {() => void} */
    let releaseA = () => {};
    const holdA = new Promise((r) => (releaseA = () => r(undefined)));
    let calls = 0;
    const { daemon, remoteOps, setPolicy } = setupCompanion(
      {},
      {
        speak: vi.fn(async (job, _cfg, { play, onLine, isAlive }) => {
          calls++;
          onLine?.(job.requests[0]);
          play(Buffer.alloc(16), 24000);
          if (calls === 1) {
            await holdA;
            return isAlive();
          }
          return true;
        }),
      }
    );
    open.push(daemon);

    daemon.event(stopEvent('Aの途中だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    // Switch selection to codex:b mid-speech.
    setPolicy({ selectedSession: 'codex:b', routeGen: 2 });
    releaseA();
    // Late event from A must not speak; B must speak on routeGen 2.
    daemon.event(stopEvent('遅れたAだよ。', 'a', 'agy'));
    daemon.event(stopEvent('Bから再開だよ。', 'b', 'codex'));
    await flush(daemon);

    expect(remoteOps.some(([op]) => op === 'cancel')).toBe(true);
    const lines = remoteOps.filter(([op]) => op === 'line').map(([, m]) => m);
    expect(lines.map((l) => l.text)).toEqual(['Aの途中だよ。', 'Bから再開だよ。']);
    expect(lines[1].routeGen).toBe(2);
  });

  test('T04: phone transport failure triggers Hold with zero PC speaker leakage', async () => {
    const { daemon, makeSink, onHold } = setupCompanion(
      {},
      {
        transport: {
          audio: vi.fn(async () => {
            throw new Error('bridge disconnected');
          }),
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('スマホへ送るよ。', 'a', 'agy'));
    await flush(daemon);
    expect(onHold).toHaveBeenCalledWith('bridge disconnected', 1);
    expect(makeSink).not.toHaveBeenCalled();

    // Subsequent event while in Hold stays completely silent on PC.
    daemon.event(stopEvent('ホールド中だよ。', 'a', 'agy'));
    await flush(daemon);
    expect(makeSink).not.toHaveBeenCalled();
  });

  test('T11 and 1d: delivers approval and reply captions remotely without Electron when TTS is down or voice is off', async () => {
    const { daemon, captions, makeSink, app } = setupCompanion(
      { selectedSession: 'codex:b' },
      {
        engineUp: async () => false,
        loadSwitches: () => ({ voice: true, avatar: true, bubble: true, progress: false }),
      }
    );
    open.push(daemon);
    daemon.event(approvalEvent('b', 'codex', 'Bash'));
    daemon.event(stopEvent('テスト結果だよ。', 'b', 'codex'));
    await flush(daemon);

    expect(app.ensure).not.toHaveBeenCalled();
    expect(makeSink).not.toHaveBeenCalled();
    expect(captions).toHaveLength(2);
    expect(captions[0]).toMatchObject({
      reason: 'approval-fallback',
      lines: [{ text: 'おじさん、コマンドの許可を確認中だよ', tag: null }],
    });
    expect(captions[1]).toMatchObject({
      reason: 'engine-down',
      lines: [{ text: 'テスト結果だよ。', tag: '[優しく]' }],
    });
  });

  test('1d: respects voice-off, both-off, control-on, and display-only PC avatar without local audio', async () => {
    let switches = { voice: false, avatar: true, bubble: true, progress: false, control: false };
    const { daemon, captions, makeSink, app, remoteOps } = setupCompanion(
      { avatarTarget: 'pc' },
      {
        loadSwitches: () => switches,
        app: { ensure: vi.fn(async () => true), send: vi.fn(async () => true) },
      }
    );
    open.push(daemon);

    // Voice off, avatar on -> remote caption delivered, no PC audio.
    daemon.event(stopEvent('字幕だけだよ。', 'a', 'agy'));
    await flush(daemon);
    expect(captions).toHaveLength(1);
    expect(captions[0].reason).toBe('voice-off');
    expect(makeSink).not.toHaveBeenCalled();

    // Both voice and avatar off -> nothing delivered.
    switches = { voice: false, avatar: false, bubble: true, progress: false, control: false };
    daemon.event(stopEvent('両方オフだよ。', 'a', 'agy'));
    await flush(daemon);
    expect(captions).toHaveLength(1);

    // Voice on + avatarTarget=pc + route=phone -> audio goes ONLY to remote, PC gets silent bubble/hook only.
    switches = { voice: true, avatar: true, bubble: true, progress: false, control: false };
    daemon.event(stopEvent('PCは表示だけだよ。', 'a', 'agy'));
    await flush(daemon);
    expect(makeSink).not.toHaveBeenCalled();
    expect(remoteOps.some(([op]) => op === 'begin')).toBe(true);
    expect(app.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'PCは表示だけだよ。' }));

    // Control on -> automatic hooks ignored, say stays local.
    switches = { voice: true, avatar: false, bubble: true, progress: false, control: true };
    daemon.event(stopEvent('コントロール中だよ。', 'a', 'agy'));
    await flush(daemon);
    expect(remoteOps.filter(([op]) => op === 'begin')).toHaveLength(1);
    const sayRes = await daemon.say({ text: 'ローカル発話だよ。' });
    expect(sayRes.ok).toBe(true);
    if (sayRes.ok) await sayRes.done;
    expect(makeSink).toHaveBeenCalledOnce();
  });

  test('Both route fans out single TTS synthesis to local and remote and isolates remote failure', async () => {
    const { daemon, makeSink, deps, remoteOps } = setupCompanion(
      { route: 'both', desiredRoute: 'both', avatarTarget: 'both' },
      {
        app: { ensure: vi.fn(async () => true), send: vi.fn(async () => true) },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('両方で流すよ。', 'a', 'agy'));
    await flush(daemon);
    expect(deps.speak).toHaveBeenCalledOnce();
    expect(makeSink).toHaveBeenCalledOnce();
    expect(remoteOps.some(([op]) => op === 'begin')).toBe(true);
    expect(remoteOps.some(([op]) => op === 'end')).toBe(true);
  });

  test('T04: sync makeRemoteSink failure holds cleanly on Phone and still plays locally on Both', async () => {
    const phone = setupCompanion(
      { route: 'phone' },
      {
        companion: {
          makeRemoteSink: vi.fn(() => {
            throw new Error('pipe unavailable');
          }),
        },
      }
    );
    open.push(phone.daemon);
    phone.daemon.event(stopEvent('初期化失敗テストだよ。', 'a', 'agy'));
    await flush(phone.daemon);
    expect(phone.onHold).toHaveBeenCalledWith('pipe unavailable', 1);
    expect(phone.makeSink).not.toHaveBeenCalled();

    const both = setupCompanion(
      { route: 'both', desiredRoute: 'both' },
      {
        companion: {
          makeRemoteSink: vi.fn(() => {
            throw new Error('pipe unavailable');
          }),
        },
      }
    );
    open.push(both.daemon);
    both.daemon.event(stopEvent('BothならPC継続だよ。', 'a', 'agy'));
    await flush(both.daemon);
    expect(both.makeSink).toHaveBeenCalledOnce();
  });

  test('1b/1d: resets progress cooldown on selection switch and exposes sanitized session list', async () => {
    let clock = 10_000;
    const { daemon, captions, setPolicy } = setupCompanion(
      { sharedSessions: ['dsh:a', 'dsh:b'], selectedSession: 'dsh:a' },
      {
        now: () => clock,
        loadSwitches: () => ({ voice: false, avatar: true, bubble: true, progress: true }),
      }
    );
    open.push(daemon);
    const makeProgress = (/** @type {string} */ session, /** @type {string} */ text) => ({
      harness: 'dsh',
      payload: {
        hook_event_name: 'PostToolUse',
        session_id: session,
        cwd: `C:\\Users\\secret\\${session}-repo`,
        last_assistant_message: text,
      },
    });

    daemon.event(makeProgress('a', '進捗Aだよ。'));
    await flush(daemon);
    expect(captions).toHaveLength(1);
    // Within cooldown, switching selection to dsh:b resets suppression so dsh:b delivers right away.
    clock += 500;
    setPolicy({ selectedSession: 'dsh:b', routeGen: 2 });
    daemon.event(makeProgress('b', '進捗Bだよ。'));
    await flush(daemon);
    expect(captions).toHaveLength(2);
    expect(daemon.sessions()).toEqual([
      { id: 's1', harness: 'dsh', label: 'a-repo · dsh', lastSeenAt: 10_000 },
      { id: 's2', harness: 'dsh', label: 'b-repo · dsh', lastSeenAt: 10_500 },
    ]);
  });

  test('logs async sendState/sendCaption errors and drops stale queued events when policy changes mid-flight', async () => {
    const errCase = setupCompanion(
      {},
      {
        engineUp: async () => false,
        companion: {
          sendState: vi.fn(async () => {
            throw new Error('state channel busy');
          }),
          sendCaption: vi.fn(async () => {
            throw new Error('caption channel busy');
          }),
        },
      }
    );
    open.push(errCase.daemon);
    errCase.daemon.event(stopEvent('エラーログ確認だよ。', 'a', 'agy'));
    await flush(errCase.daemon);
    expect(errCase.deps.log).toHaveBeenCalledWith('companion state: state channel busy');
    expect(errCase.deps.log).toHaveBeenCalledWith('companion caption: caption channel busy');

    /** @type {() => void} */
    let releaseFirst = () => {};
    const holdFirst = new Promise((r) => (releaseFirst = () => r(undefined)));
    let calls = 0;
    const staleCase = setupCompanion(
      {},
      {
        engineUp: async () => {
          calls++;
          if (calls === 1) await holdFirst;
          return false;
        },
      }
    );
    open.push(staleCase.daemon);
    staleCase.daemon.event(stopEvent('最初のイベントだよ。', 'a', 'agy'));
    staleCase.daemon.event(stopEvent('2件目は途中でドロップだよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    staleCase.setPolicy({ sharedSessions: [], selectedSession: null, routeGen: 2 });
    releaseFirst();
    await flush(staleCase.daemon);
    expect(staleCase.captions).toEqual([]);
  });

  test('speaks approval remotely when engine is up and falls back to remote caption on progress engine-down', async () => {
    let engineOn = true;
    const { daemon, remoteOps, captions, makeSink } = setupCompanion(
      { sharedSessions: ['dsh:a'], selectedSession: 'dsh:a' },
      {
        engineUp: async () => engineOn,
        loadSwitches: () => ({ voice: true, avatar: true, bubble: true, progress: true }),
      }
    );
    open.push(daemon);
    daemon.event(approvalEvent('a', 'dsh', 'Edit'));
    await flush(daemon);
    expect(remoteOps.some(([op]) => op === 'begin')).toBe(true);
    expect(makeSink).not.toHaveBeenCalled();

    engineOn = false;
    daemon.event({
      harness: 'dsh',
      payload: {
        hook_event_name: 'PostToolUse',
        session_id: 'a',
        last_assistant_message: '進捗フォールバックだよ。',
      },
    });
    await flush(daemon);
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({ reason: 'engine-down' });
  });

  test('r1-1: re-checks policy/routeGen after async awaits and cancels local playback when switching to hold/phone', async () => {
    /** @type {(v: boolean) => void} */
    let releaseEngine = () => {};
    const waitEngine = new Promise((r) => (releaseEngine = r));
    const { daemon, makeSink, setPolicy } = setupCompanion(
      { route: 'pc', desiredRoute: 'pc', routeGen: 1 },
      {
        engineUp: async () => waitEngine,
        startEngine: async () => true,
      }
    );
    open.push(daemon);

    // Event starts on route=pc and awaits replyEngine().
    daemon.event(stopEvent('PC待機中にホールド切替だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    // Transition to hold (routeGen 2) before engine resolves.
    setPolicy({ route: 'hold', routeGen: 2 });
    releaseEngine(true);
    await flush(daemon);
    expect(makeSink).not.toHaveBeenCalled();

    // Active local playback is cancelled when policy transitions from pc to hold.
    /** @type {() => void} */
    let releaseSpeak = () => {};
    const holdSpeak = new Promise((r) => (releaseSpeak = () => r(undefined)));
    const localRun = setupCompanion(
      { route: 'pc', desiredRoute: 'pc', routeGen: 1 },
      {
        speak: vi.fn(async (_job, _cfg, { play }) => {
          play(Buffer.alloc(16), 24000);
          await holdSpeak;
          return true;
        }),
      }
    );
    open.push(localRun.daemon);
    localRun.daemon.event(stopEvent('PCで再生中に移動だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    expect(localRun.localSinks).toHaveLength(1);
    localRun.setPolicy({ route: 'hold', routeGen: 2 });
    expect(localRun.localSinks[0].stop).toHaveBeenCalledOnce();
    releaseSpeak();
    await flush(localRun.daemon);
  });

  test('r1-2: remote init or write error in Both mode does NOT call onHold or silence later PC playback', async () => {
    const { daemon, makeSink, onHold } = setupCompanion(
      { route: 'both', desiredRoute: 'both', routeGen: 1 },
      {
        transport: {
          audio: vi.fn(async () => {
            throw new Error('phone dropped');
          }),
        },
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('1件目のBothだよ。', 'a', 'agy'));
    await flush(daemon);
    expect(onHold).not.toHaveBeenCalled();
    expect(makeSink).toHaveBeenCalledTimes(1);

    daemon.event(stopEvent('2件目もPCで鳴るよ。', 'a', 'agy'));
    await flush(daemon);
    expect(makeSink).toHaveBeenCalledTimes(2);
  });

  test('r1-3: display-only PC avatar sends valid /v1/command payloads (strips [tag] and separates cue)', async () => {
    const { daemon, app } = setupCompanion(
      { route: 'phone', avatarTarget: 'pc' },
      {
        app: { ensure: vi.fn(async () => true), send: vi.fn(async () => true) },
        speak: vi.fn(async (_job, _cfg, { play, onLine }) => {
          onLine?.('[優しく]えらいえらい。');
          play(Buffer.alloc(16), 24000);
          return true;
        }),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('えらいえらい。', 'a', 'agy'));
    await flush(daemon);
    const textCall = app.send.mock.calls.find(
      (/** @type {[Record<string, unknown>]} */ [cmd]) => 'text' in cmd
    );
    expect(textCall?.[0]).toEqual({
      text: 'えらいえらい。',
      for: expect.any(Number),
      tag: '[優しく]',
    });
    expect('cue' in (textCall?.[0] ?? {})).toBe(false);
  });

  test('uses the prepared speech job for captions even if the reply changes before synthesis', async () => {
    const event = stopEvent('前の返答だよ。');
    const { daemon, captions } = setupCompanion(
      {},
      {
        engineUp: async () => {
          // A transcript can advance while the speech engine starts up.
          event.payload.last_assistant_message = '最新の返答だよ。';
          return true;
        },
        speak: vi.fn(async () => false),
      }
    );
    open.push(daemon);
    daemon.event(event);
    await flush(daemon);
    expect(captions[0]).toMatchObject({
      reason: 'tts-failed',
      lines: [{ text: '最新の返答だよ。', tag: '[優しく]' }],
    });
  });

  test.each([
    ['最新の返答だよ。', '最新の返答だよ。', true],
    ['最新の返答だよ。 Bearer dummy', '最新の返答だよ。 Bearer [REDACTED]', false],
  ])('forwards prepared caption text and clean status for %s', async (input, expected, clean) => {
    const bubble = vi.fn(async (/** @type {string} */ text) => [{ text, tag: '[優しく]' }]);
    const { daemon, captions } = setupCompanion({}, { bubble, speak: vi.fn(async () => false) });
    open.push(daemon);
    daemon.event(stopEvent(input));
    await flush(daemon);
    expect(bubble).toHaveBeenCalledWith(
      expected,
      expect.anything(),
      expect.objectContaining({ clean })
    );
    expect(captions[0].lines[0].text).toBe(expected);
  });

  test('r1-5: TTS synthesis failure during speak falls back to remote tts-failed caption', async () => {
    const { daemon, captions, makeSink } = setupCompanion(
      { route: 'phone', avatarTarget: 'phone' },
      {
        engineUp: async () => true,
        speak: vi.fn(async () => false),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('合成失敗したよ。', 'a', 'agy'));
    await flush(daemon);
    expect(makeSink).not.toHaveBeenCalled();
    expect(captions).toHaveLength(1);
    expect(captions[0]).toMatchObject({
      reason: 'tts-failed',
      lines: [{ text: '合成失敗したよ。', tag: '[優しく]' }],
    });
  });

  test('r1-7: emits no remote state events when both voice and avatar switches are off', async () => {
    const { daemon, states } = setupCompanion(
      { route: 'phone', sharedSessions: ['agy:a', 'codex:b'], selectedSession: 'agy:a' },
      {
        loadSwitches: () => ({ voice: false, avatar: false, bubble: true, progress: false }),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('選択セッションだよ。', 'a', 'agy'));
    daemon.event(approvalEvent('b', 'codex', 'Bash'));
    daemon.event({
      harness: 'agy',
      payload: { hook_event_name: 'PreToolUse', session_id: 'a' },
    });
    await flush(daemon);
    expect(states).toEqual([]);
  });

  test('r2-1: enabling Companion from disabled cancels active PC playback and blocks in-flight PC handle()', async () => {
    /** @type {(v: boolean) => void} */
    let releaseEngine = () => {};
    const waitEngine = new Promise((r) => (releaseEngine = r));
    const pending = setupCompanion(
      { enabled: false, route: 'pc', desiredRoute: 'pc', routeGen: 0 },
      { engineUp: async () => waitEngine, startEngine: async () => true }
    );
    open.push(pending.daemon);
    pending.daemon.event(stopEvent('無効中に待機だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    pending.setPolicy({ enabled: true, route: 'hold', desiredRoute: 'hold', routeGen: 1 });
    releaseEngine(true);
    await flush(pending.daemon);
    expect(pending.makeSink).not.toHaveBeenCalled();

    /** @type {() => void} */
    let releaseSpeak = () => {};
    const holdSpeak = new Promise((r) => (releaseSpeak = () => r(undefined)));
    const active = setupCompanion(
      { enabled: false, route: 'pc', desiredRoute: 'pc', routeGen: 0 },
      {
        speak: vi.fn(async (_job, _cfg, { play }) => {
          play(Buffer.alloc(16), 24000);
          await holdSpeak;
          return true;
        }),
      }
    );
    open.push(active.daemon);
    active.daemon.event(stopEvent('無効中にPC再生中だよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    expect(active.localSinks).toHaveLength(1);
    active.setPolicy({ enabled: true, route: 'phone', desiredRoute: 'phone', routeGen: 1 });
    expect(active.localSinks[0].stop).toHaveBeenCalledOnce();
    releaseSpeak();
    await flush(active.daemon);
  });

  test('r2-2: calls sink.stop() when policy becomes stale mid-speak without runner.cancel()', async () => {
    let policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'pc',
      desiredRoute: 'pc',
      routeGen: 1,
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });
    const { daemon, localSinks } = setupCompanion(
      {},
      {
        companion: {
          getPolicy: () => policy,
          isConnected: () => true,
          makeRemoteSink: vi.fn(),
        },
        speak: vi.fn(async (_job, _cfg, { play, isAlive }) => {
          play(Buffer.alloc(16), 24000);
          // Mutate policy directly without calling syncCompanionPolicy(), then exit speak.
          policy = normalizeCompanionPolicy({ ...policy, route: 'hold', routeGen: 2 });
          expect(isAlive()).toBe(false);
          return false;
        }),
      }
    );
    open.push(daemon);
    daemon.event(stopEvent('シンク停止確認だよ。', 'a', 'agy'));
    await flush(daemon);
    expect(localSinks).toHaveLength(1);
    expect(localSinks[0].stop).toHaveBeenCalledOnce();
    expect(localSinks[0].finish).not.toHaveBeenCalled();
  });

  test('r2-4 and r2-5: honors live captions=false mid-flight and skips approval-fallback after remote sink drop', async () => {
    /** @type {(v: boolean) => void} */
    let releaseEngine = () => {};
    const waitEngine = new Promise((r) => (releaseEngine = r));
    const capCase = setupCompanion(
      { route: 'phone', captions: true },
      { engineUp: async () => waitEngine }
    );
    open.push(capCase.daemon);
    capCase.daemon.event(stopEvent('途中で字幕オフだよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    capCase.setPolicy({ captions: false });
    releaseEngine(false);
    await flush(capCase.daemon);
    expect(capCase.captions).toHaveLength(1);
    expect(capCase.captions[0].lines).toEqual([{ text: null, tag: '[優しく]' }]);

    // Approval remote sink failure without onHold must not emit approval-fallback on dropped link.
    const dropCase = setupCompanion(
      { route: 'phone', sharedSessions: ['codex:b'], selectedSession: 'codex:b' },
      {
        companion: {
          onHold: undefined,
          makeRemoteSink: vi.fn(() => {
            throw new Error('bridge closed');
          }),
        },
      }
    );
    open.push(dropCase.daemon);
    dropCase.daemon.event(approvalEvent('b', 'codex', 'Bash'));
    await flush(dropCase.daemon);
    expect(dropCase.captions).toEqual([]);
  });
});
