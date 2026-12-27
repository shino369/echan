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
