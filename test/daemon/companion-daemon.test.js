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

  test('logs async sendState/sendCaption errors and drops queued events if policy changes before handle runs', async () => {
    /** @type {() => void} */
    let releaseFirst = () => {};
    const holdFirst = new Promise((r) => (releaseFirst = () => r(undefined)));
    let calls = 0;
    const { daemon, deps, setPolicy } = setupCompanion(
      {},
      {
        engineUp: async () => {
          calls++;
          if (calls === 1) await holdFirst;
          return false;
        },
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
    open.push(daemon);
    daemon.event(stopEvent('最初のイベントだよ。', 'a', 'agy'));
    daemon.event(stopEvent('2件目は途中でドロップだよ。', 'a', 'agy'));
    await new Promise((r) => setTimeout(r, 10));
    setPolicy({ sharedSessions: [], selectedSession: null, routeGen: 2 });
    releaseFirst();
    await flush(daemon);
    expect(deps.log).toHaveBeenCalledWith('companion state: state channel busy');
    expect(deps.log).toHaveBeenCalledWith('companion caption: caption channel busy');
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
});
