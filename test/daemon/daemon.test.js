import * as workers from '../../src/voice/english.js';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDaemon,
  ENGINE_RETRY_MS,
  MAX_EVENT_BYTES,
  MAX_QUEUE,
  startDaemonServer,
} from '../../src/daemon/daemon.js';
import { spokenParts } from '../../src/voice/spoken.js';
import { speakJob } from '../../src/voice/say.js';
import { playerSink } from '../../src/daemon/sinks.js';
import { pickTags } from '../../src/voice/tag.js';
import { loadConfig } from '../../src/voice/config.js';
import { daemonSocketPath } from '../../src/shared/paths.js';
import { request } from '../../src/shared/client.js';
import { fresh } from '../support.js';

const config = loadConfig(path.join(fresh(), 'config.json'));

it('English preview uses the daemon worker, respects voice and cannot unlock manual speech', async () => {
  const flags = { voice: true, avatar: false, control: false };
  /** @type {typeof config} */ const voice = { ...config, language: 'en' };
  const { daemon, spoken } = setup({ loadSwitches: () => flags, loadVoiceConfig: () => voice });
  try {
    const text = 'Hey Shino!';
    expect(await daemon.say({ text })).toMatchObject({ ok: false });
    expect(await daemon.say({ text: '123' }, true)).toMatchObject({ ok: false });
    expect(await daemon.say({ text, cue: 'wink' }, true)).toMatchObject({ ok: false });
    const result = await daemon.say({ text }, true);
    expect(result.ok).toBe(true);
    if (result.ok) await result.done;
    expect(spoken).toHaveLength(1);
    flags.voice = false;
    expect(await daemon.say({ text }, true)).toMatchObject({ ok: false });
    flags.voice = true;
    voice.language = 'ja';
    expect(await daemon.say({ text }, true)).toMatchObject({ ok: false });
  } finally {
    daemon.close();
  }
});

it('keeps native manual lines on the Japanese route even if they contain Latin words', async () => {
  for (const [model, text] of [
    ['irodori-tts-v5-pdd2', '[soft inhale]OK!'],
    ['drama-3-ja', '[吐息]OK!'],
    ['irodori-tts-v5-pdd2', '[囁き][soft inhale]3、2、1、OK！'],
  ]) {
    const voice = loadConfig('stub', {
      read: () => JSON.stringify({ tts: { model, language: 'ja', english: true } }),
    });
    const speak = vi.fn(async () => {});
    const { daemon } = setup({
      loadSwitches: () => ({ voice: true, avatar: false, control: true }),
      loadVoiceConfig: () => voice,
      speak,
    });
    try {
      const result = await daemon.say({ text });
      expect(result.ok).toBe(true);
      if (result.ok) await result.done;
      expect(speak).toHaveBeenCalledWith(
        expect.objectContaining({ requests: [expect.stringContaining('OK')] }),
        expect.objectContaining({ language: 'ja' }),
        expect.anything()
      );
    } finally {
      daemon.close();
    }
  }
});

/** @param {string} reply @param {string} [session] */
const stop = (reply, session = 's') => ({
  harness: 'claude',
  payload: { hook_event_name: 'Stop', session_id: session, last_assistant_message: reply },
});

/** @param {Record<string, any>} [raw] @param {string} [session] */
const approval = (raw = {}, session = 's') => ({
  harness: 'claude',
  event: 'approval',
  payload: {
    hook_event_name: 'PermissionRequest',
    session_id: session,
    tool_name: 'Bash',
    ...raw,
  },
});

/** @param {string} session @param {string} text */
function codexProgress(session, text) {
  const transcript_path = path.join(fresh(), 'rollout.jsonl');
  const turn_id = `turn-${session}`;
  const entry = {
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      turn_id,
      item: {
        type: 'AgentMessage',
        phase: 'commentary',
        id: 'msg-1',
        content: [{ type: 'Text', text }],
      },
    },
  };
  fs.writeFileSync(transcript_path, JSON.stringify(entry) + '\n');
  return {
    harness: 'codex',
    payload: { hook_event_name: 'PostToolUse', session_id: session, turn_id, transcript_path },
  };
}

/** @param {Partial<import('../../src/daemon/daemon.js').DaemonDeps>} over */
function setup(over = {}) {
  /** @type {any[]} */
  const sinks = [];
  /** @type {string[]} */
  const spoken = [];
  const deps = {
    loadSwitches: () => ({ voice: true, avatar: false }),
    loadVoiceConfig: () => config,
    engineUp: async () => true,
    speak: vi.fn(async (job, _config, { play, isAlive }) => {
      spoken.push(job.requests.join(''));
      if (isAlive()) play(Buffer.alloc(4), 8000);
    }),
    makeSink: () => {
      const sink = { play: vi.fn(), finish: vi.fn(async () => {}), stop: vi.fn() };
      sinks.push(sink);
      return sink;
    },
    log: vi.fn(),
    onIdleExit: vi.fn(),
    app: { ensure: vi.fn(async () => true), send: vi.fn(async () => true) },
    bubble: vi.fn(async (/** @type {string} */ reply) => [{ text: reply, tag: '[優しく]' }]),
    ...over,
  };
  const daemon = createDaemon(/** @type {any} */ (deps));
  return { daemon, deps: /** @type {any} */ (deps), sinks, spoken };
}

/** Lets queued events and the jobs they start run. */
/** @param {ReturnType<typeof createDaemon>} daemon */
const flush = async (daemon) => {
  await daemon.settled();
  await new Promise((r) => setTimeout(r, 0));
};

describe('createDaemon', () => {
  /** @type {ReturnType<typeof createDaemon>[]} */
  const open = [];
  afterEach(() => open.splice(0).forEach((d) => d.close()));

  it('never runs an agent in the playback account for a hook without a writer', async () => {
    const { daemon, deps } = setup();
    open.push(daemon);
    daemon.event(stop('動作確認だよ。'));
    await flush(daemon);
    const effective = deps.speak.mock.calls[0][1];
    const run = vi.fn(async () => ({ code: 0, stdout: '別のアカウントだよ。' }));
    const options = { harness: 'claude', run };
    const [part] = await Promise.all(spokenParts('原文だよ。', effective, options));
    await pickTags(
      ['原文だよ。', '続きだよ。'],
      { ...effective, style: { ...effective.style, tagger: 'agent' } },
      options
    );
    expect(run).not.toHaveBeenCalled();
    expect(part.requests).toEqual(['原文だよ。']);
  });

  it.each([true, false])(
    'pairs native and fork DSH replies once (native first %s)',
    async (nativeFirst) => {
      const { daemon, spoken } = setup();
      open.push(daemon);
      const reply = 'できたよ。';
      const bridge = {
        ...stop(reply).payload,
        transcript_path: '',
        dsh_model: { profile: 'web', provider: 'local', model: 'qwen' },
      };
      const native = { harness: 'dsh', payload: { ...bridge, dsh_native: true } };
      const legacy = { harness: 'claude', payload: bridge };
      for (const body of nativeFirst ? [native, legacy] : [legacy, native]) daemon.event(body);
      await flush(daemon);
      expect(spoken).toEqual([reply]);
      daemon.event(native);
      daemon.event(native);
      await flush(daemon);
      expect(spoken).toEqual([reply, reply, reply]);
    }
  );

  it.each([true, false])(
    'uses the native DSH route and writer when a kyoten bridge lacks a route (native first %s)',
    async (nativeFirst) => {
      vi.useFakeTimers();
      vi.stubEnv('ECHAN_HOME', fresh('ec-'));
      try {
        const { daemon, deps } = setup();
        open.push(daemon);
        const raw = { ...stop('要約する返事だよ。').payload, transcript_path: '' };
        const bridge = {
          writerId: 'aaaaaa0000',
          payload: { event: 'stop', harness: 'dsh', session: 's', raw },
        };
        const route = { profile: 'web', provider: 'splash', model: 'qwen' };
        const native = {
          writerId: 'bbbbbb0000',
          harness: 'dsh',
          payload: { ...raw, dsh_native: true, dsh_model: route },
        };
        daemon.event(nativeFirst ? native : bridge);
        await vi.advanceTimersByTimeAsync(100);
        expect(deps.speak).toHaveBeenCalledTimes(nativeFirst ? 1 : 0);
        daemon.event(nativeFirst ? bridge : native);
        await vi.advanceTimersByTimeAsync(1);
        expect(deps.speak).toHaveBeenCalledOnce();
        expect(deps.speak.mock.calls[0][1].spoken).toMatchObject({
          dsh: route,
          writerId: native.writerId,
        });
        await vi.advanceTimersByTimeAsync(1000);
        expect(deps.speak).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    }
  );

  it.each(['次の返事だよ。', '最初の返事だよ。'])(
    'pairs both bridge replies when the second reply arrives before native delivery: %s',
    async (second) => {
      const { daemon, spoken, deps } = setup();
      open.push(daemon);
      const replies = ['最初の返事だよ。', second];
      for (const text of replies) daemon.event({ harness: 'dsh', payload: stop(text).payload });
      for (const [i, text] of replies.entries()) {
        daemon.event({
          harness: 'dsh',
          payload: {
            ...stop(text).payload,
            dsh_native: true,
            dsh_model: { profile: 'web', provider: 'local', model: 'qwen-' + i },
          },
        });
      }
      await flush(daemon);
      expect(spoken).toEqual(replies);
      expect(deps.speak.mock.calls[0][1].spoken.dsh?.model).toBe('qwen-0');
      expect(deps.speak.mock.calls[1][1].spoken.dsh?.model).toBe('qwen-1');
    }
  );

  it('uses a routed replacement in the last queue slot and rejects unrelated replies', async () => {
    const { daemon, deps } = setup();
    open.push(daemon);
    for (let i = 1; i < MAX_QUEUE; i++) {
      daemon.event({ harness: 'claude', payload: { hook_event_name: 'PreToolUse' } });
    }
    const payload = stop('最後の返事だよ。').payload;
    const route = { profile: 'web', provider: 'local', model: 'qwen' };
    expect(daemon.event({ harness: 'dsh', payload })).toEqual({ ok: true });
    expect(
      daemon.event({ harness: 'dsh', payload: stop('新しい返事だよ。').payload })
    ).toMatchObject({ ok: false });
    expect(
      daemon.event({ harness: 'dsh', payload: { ...payload, dsh_native: true, dsh_model: route } })
    ).toEqual({ ok: true });
    await flush(daemon);
    expect(deps.speak).toHaveBeenCalledOnce();
    expect(deps.speak.mock.calls[0][1].spoken.dsh).toEqual(route);
  });

  it('plays a legacy DSH stop alone after a bounded wait and suppresses a late native copy', async () => {
    vi.useFakeTimers();
    try {
      const { daemon, spoken } = setup();
      open.push(daemon);
      const payload = stop('昔の返事だよ。').payload;
      daemon.event({ harness: 'dsh', payload });
      await vi.advanceTimersByTimeAsync(500);
      expect(spoken).toEqual(['昔の返事だよ。']);
      daemon.event({
        harness: 'dsh',
        payload: {
          ...payload,
          dsh_native: true,
          dsh_model: { profile: 'web', provider: 'local', model: 'qwen' },
        },
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(spoken).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not play a waiting legacy DSH stop after cancellation', async () => {
    const { daemon, spoken } = setup();
    open.push(daemon);
    daemon.event({ harness: 'dsh', payload: stop('中止してね。').payload });
    await new Promise((resolve) => setImmediate(resolve));
    daemon.stop();
    await flush(daemon);
    expect(spoken).toEqual([]);
  });

  it('pairs simultaneous DSH stops even when the engine takes more than ten seconds to start', async () => {
    let clock = 0;
    const { daemon, spoken } = setup({
      now: () => clock,
      engineUp: async () => clock > 0,
      startEngine: async () => {
        clock += 11000;
        return true;
      },
    });
    open.push(daemon);
    const payload = stop('同じ返事だよ。').payload;
    daemon.event({ harness: 'dsh', payload });
    daemon.event({ harness: 'dsh', payload: { ...payload, dsh_native: true } });
    await flush(daemon);
    expect(spoken).toEqual(['同じ返事だよ。']);
    daemon.event({ harness: 'dsh', payload });
    clock += 11000;
    daemon.event({ harness: 'dsh', payload: { ...payload, dsh_native: true } });
    await flush(daemon);
    expect(spoken).toHaveLength(3);
  });

  it('speaks a reply through the sink and drains it', async () => {
    const { daemon, deps, sinks, spoken } = setup();
    open.push(daemon);
    expect(daemon.event(stop('おじさん、できたよ。'))).toEqual({ ok: true });
    await flush(daemon);
    expect(spoken).toEqual(['おじさん、できたよ。']);
    expect(sinks[0].play).toHaveBeenCalledOnce();
    expect(sinks[0].finish).toHaveBeenCalledOnce();
    expect(deps.log).toHaveBeenCalledWith('claude stop: speaking');
  });

  it('does nothing with both switches off', async () => {
    const { daemon, deps } = setup({ loadSwitches: () => ({ voice: false, avatar: false }) });
    open.push(daemon);
    daemon.event(stop('おわったよ。'));
    daemon.event({ harness: 'claude', payload: { hook_event_name: 'PreToolUse' } });
    daemon.event(approval());
    await flush(daemon);
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.app.ensure).not.toHaveBeenCalled();
    expect(deps.app.send).not.toHaveBeenCalled();
  });

  it('ignores every hook event in full control mode', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, control: true }),
    });
    open.push(daemon);
    daemon.event(stop('おじさん、できたよ。'));
    daemon.event(approval());
    daemon.event({ harness: 'claude', payload: { hook_event_name: 'PreToolUse' } });
    await flush(daemon);
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.app.ensure).not.toHaveBeenCalled();
    expect(deps.app.send).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('claude stop: control mode');
    expect(deps.log).toHaveBeenCalledWith('claude approval: control mode');
    expect(deps.log).toHaveBeenCalledWith('claude pre_tool: control mode');
  });

  it('speaks a short approval line directly, with no writer', async () => {
    const { daemon, deps, spoken } = setup();
    open.push(daemon);
    expect(daemon.event(approval())).toEqual({ ok: true });
    await flush(daemon);
    expect(spoken).toEqual(['おじさん、コマンドの許可待ちだよ']);
    const job = deps.speak.mock.calls[0][0];
    expect(job.reply).toBeUndefined();
    expect(job.progress).toBeUndefined();
    expect(deps.speak.mock.calls[0][1].style).toBeNull();
    expect(deps.log).toHaveBeenCalledWith('claude approval: speaking');
    expect(deps.app.send).not.toHaveBeenCalled();
  });

  it.each([
    ['claude', 'おじさん、ファイル編集の許可待ちだよ'],
    ['codex', 'おじさん、ファイル編集の許可を確認中だよ'],
  ])('uses the normalized %s harness for kyoten approval wording', async (harness, line) => {
    const { daemon, spoken } = setup();
    open.push(daemon);
    daemon.event({
      harness: 'claude',
      payload: {
        event: 'approval',
        harness,
        session: 'k',
        raw: { hook_event_name: 'PermissionRequest', tool_name: 'Edit' },
      },
    });
    await flush(daemon);
    expect(spoken).toEqual([line]);
  });

  it('sends the approval hook cue and speaks through the app when the avatar is on', async () => {
    const makeSink = vi.fn(() => ({
      play: vi.fn(),
      line: vi.fn(),
      finish: vi.fn(async () => {}),
      stop: vi.fn(),
    }));
    const { daemon, deps, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      makeSink,
    });
    open.push(daemon);
    daemon.event(approval());
    await flush(daemon);
    expect(deps.app.send).toHaveBeenCalledWith({ hook: 'approval' });
    expect(makeSink).toHaveBeenCalledWith(expect.anything(), true);
    expect(spoken).toEqual(['おじさん、コマンドの許可待ちだよ']);
    expect(deps.app.send).toHaveBeenCalledOnce();
  });

  it('avatar only: puts the approval line in the dialogue box', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true }),
      engineUp: vi.fn(async () => true),
    });
    open.push(daemon);
    daemon.event(approval({ tool_name: 'Read' }));
    await flush(daemon);
    expect(deps.engineUp).not.toHaveBeenCalled();
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.app.send).toHaveBeenCalledWith({ hook: 'approval' });
    expect(deps.app.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'おじさん、ファイル読み込みの許可待ちだよ' })
    );
    expect(deps.log).toHaveBeenCalledWith('claude approval: dialogue box');
  });

  it('falls back to the dialogue box when the approval engine is down', async () => {
    const { daemon, deps, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      engineUp: async () => false,
    });
    open.push(daemon);
    daemon.event(approval());
    await flush(daemon);
    expect(spoken).toEqual([]);
    expect(deps.log).toHaveBeenCalledWith('claude approval: engine down');
    expect(deps.log).toHaveBeenCalledWith('claude approval: dialogue box');
    expect(deps.app.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'おじさん、コマンドの許可待ちだよ' })
    );
  });

  it('retries a starting avatar and displays one complete untagged approval despite speech limits', async () => {
    const send = vi.fn(async () => true);
    const ensure = vi.fn(async () => true).mockResolvedValueOnce(false);
    const { daemon } = setup({
      loadSwitches: () => ({ voice: false, avatar: true }),
      loadVoiceConfig: () => ({ ...config, maxChars: 15, chunkChars: 8 }),
      app: { ensure, send },
    });
    open.push(daemon);
    vi.useFakeTimers();
    try {
      daemon.event(approval({ tool_name: 'Read' }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(ensure).toHaveBeenCalledTimes(2);
      expect(send.mock.calls).toEqual([
        [{ hook: 'approval' }],
        [{ text: 'おじさん、ファイル読み込みの許可待ちだよ', for: expect.any(Number) }],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds the avatar wait and still plays voice without the app', async () => {
    const ensure = vi.fn(async () => false);
    const { daemon, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      app: { ensure, send: vi.fn(async () => true) },
    });
    open.push(daemon);
    vi.useFakeTimers();
    try {
      daemon.event(approval());
      await vi.advanceTimersByTimeAsync(6000);
      expect(ensure.mock.calls.length).toBeGreaterThan(1);
      expect(spoken).toEqual(['おじさん、コマンドの許可待ちだよ']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['stop', 'progress'])(
    'delivers an approval while an earlier %s waits for engine startup',
    async (kind) => {
      const starting = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let up = false;
      const startEngine = vi.fn(async () => {
        entered.resolve(undefined);
        await starting.promise;
        up = true;
        return true;
      });
      const { daemon, deps, spoken } = setup({
        loadSwitches: () => ({ voice: true, avatar: true, progress: true }),
        engineUp: async () => up,
        startEngine,
      });
      open.push(daemon);
      daemon.event(
        kind === 'stop' ? stop('先の返事だよ。', 'first') : codexProgress('first', '進めているよ。')
      );
      await entered.promise;
      daemon.event(approval({}, 'second'));
      try {
        await new Promise((r) => setImmediate(r));
        expect(deps.app.send).toHaveBeenCalledWith({ hook: 'approval' });
        expect(deps.app.send).toHaveBeenCalledWith(
          expect.objectContaining({ text: 'おじさん、コマンドの許可待ちだよ' })
        );
      } finally {
        starting.resolve(undefined);
      }
      await flush(daemon);
      expect(startEngine).toHaveBeenCalledOnce();
      expect(spoken).toEqual([]);
      expect(deps.bubble).not.toHaveBeenCalled();
      daemon.event(stop('次の返事だよ。', 'third'));
      await flush(daemon);
      expect(spoken).toEqual(['次の返事だよ。']);
    }
  );

  it('shows approvals during one shared engine startup and does not speak them later', async () => {
    const starting = Promise.withResolvers();
    let up = false;
    const startEngine = vi.fn(async () => {
      await starting.promise;
      up = true;
      return true;
    });
    const { daemon, deps, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      engineUp: async () => up,
      startEngine,
    });
    open.push(daemon);
    daemon.event(approval());
    await new Promise((r) => setImmediate(r));
    daemon.event(approval({ tool_name: 'Edit' }));
    await new Promise((r) => setImmediate(r));
    try {
      expect(startEngine).toHaveBeenCalledOnce();
      expect(deps.app.send).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'おじさん、コマンドの許可待ちだよ' })
      );
      expect(deps.app.send).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'おじさん、ファイル編集の許可待ちだよ' })
      );
    } finally {
      starting.resolve(undefined);
    }
    await flush(daemon);
    expect(spoken).toEqual([]);
  });

  it('does not revive a cancelled approval when synthesis ends without audio', async () => {
    const synthesis = Promise.withResolvers();
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      speak: async () => {
        await synthesis.promise;
      },
    });
    open.push(daemon);
    daemon.event(approval());
    await flush(daemon);
    daemon.stop();
    synthesis.resolve(undefined);
    await flush(daemon);
    expect(deps.app.send.mock.calls).toEqual([[{ hook: 'approval' }]]);
  });

  it('honors turning voice off while a voice-only approval waits for the engine', async () => {
    let voice = true;
    let up = false;
    const starting = Promise.withResolvers();
    const { daemon, spoken } = setup({
      loadSwitches: () => ({ voice, avatar: false }),
      engineUp: async () => up,
      startEngine: async () => {
        await starting.promise;
        up = true;
        return true;
      },
    });
    open.push(daemon);
    daemon.event(approval());
    await new Promise((r) => setImmediate(r));
    voice = false;
    starting.resolve(undefined);
    await flush(daemon);
    expect(spoken).toEqual([]);
  });

  it('keeps the dialogue box out of an approval when the bubble is off', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true, bubble: false }),
    });
    open.push(daemon);
    daemon.event(approval());
    await flush(daemon);
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.app.send).toHaveBeenCalledWith({ hook: 'approval' });
    expect(deps.log).not.toHaveBeenCalledWith('claude approval: dialogue box');
  });

  it('voice and avatar: speaks through the app sink and sends hook reactions', async () => {
    const makeSink = vi.fn(() => ({
      play: vi.fn(),
      line: vi.fn(),
      finish: vi.fn(async () => {}),
      stop: vi.fn(),
    }));
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      makeSink,
    });
    open.push(daemon);
    daemon.event({ harness: 'claude', payload: { hook_event_name: 'PreToolUse' } });
    daemon.event({
      harness: 'claude',
      payload: { hook_event_name: 'PostToolUse', tool_response: { exit_code: 1 } },
    });
    daemon.event(stop('できたよ。'));
    await flush(daemon);
    expect(deps.app.send.mock.calls.map((/** @type {any[]} */ c) => c[0])).toEqual([
      { hook: 'pre_tool' },
      { hook: 'post_tool_error' },
      { hook: 'stop' },
    ]);
    expect(makeSink).toHaveBeenCalledWith(
      { ...config, spoken: { ...config.spoken, writerId: null } },
      true
    );
    expect(deps.speak.mock.calls[0][2].onLine).toBeTypeOf('function');
    expect(deps.bubble).not.toHaveBeenCalled();
  });

  it('voice only, or the app not up yet: speaks through the player', async () => {
    const makeSink = vi.fn(() => ({ play: vi.fn(), finish: vi.fn(async () => {}), stop: vi.fn() }));
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      makeSink,
      app: { ensure: vi.fn(async () => false), send: vi.fn(async () => true) },
    });
    open.push(daemon);
    daemon.event(stop('できたよ。'));
    await flush(daemon);
    expect(makeSink).toHaveBeenCalledWith(
      { ...config, spoken: { ...config.spoken, writerId: null } },
      false
    );
    expect(deps.app.send).not.toHaveBeenCalled();
  });

  it('avatar only: puts the reply in the dialogue box, with no engine', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true }),
      engineUp: vi.fn(async () => true),
    });
    open.push(daemon);
    daemon.event(stop('token=abcdefghijklmnopqrstuvwxyz0123456789 のこと、できたよ。'));
    await flush(daemon);
    await new Promise((r) => setTimeout(r, 0));
    expect(deps.engineUp).not.toHaveBeenCalled();
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.bubble.mock.calls[0][0]).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(deps.bubble.mock.calls[0][2]).toMatchObject({ clean: false });
    expect(deps.app.send).toHaveBeenCalledWith({ hook: 'stop' });
    expect(deps.app.send).toHaveBeenCalledWith(
      expect.objectContaining({ tag: '[優しく]', for: expect.any(Number) })
    );
    expect(deps.log).toHaveBeenCalledWith('claude stop: dialogue box');
  });

  it('falls back to the dialogue box when the engine is down', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      engineUp: async () => false,
    });
    open.push(daemon);
    daemon.event(stop('できたよ。'));
    daemon.event({ harness: 'codex', payload: { hook_event_name: 'Stop' } });
    await flush(daemon);
    expect(deps.bubble).toHaveBeenCalledOnce();
    expect(deps.log).toHaveBeenCalledWith('claude stop: engine down');
  });

  it('starts the engine when voice is on and it is down, then speaks', async () => {
    let up = false;
    const startEngine = vi.fn(async () => {
      up = true;
      return true;
    });
    const { daemon, deps, spoken } = setup({ engineUp: async () => up, startEngine });
    open.push(daemon);
    daemon.event(stop('おまたせ。'));
    daemon.event(stop('もう一回。', 's2'));
    await flush(daemon);
    expect(startEngine).toHaveBeenCalledOnce();
    expect(spoken).toEqual(['おまたせ。', 'もう一回。']);
    expect(deps.log).toHaveBeenCalledWith('engine down: starting it');
  });

  it('trusts the engine port when voice on exits non-zero after a tagger-only failure', async () => {
    let up = false;
    const startEngine = vi.fn(async () => {
      up = true;
      return false;
    });
    const { daemon, deps, spoken } = setup({ engineUp: async () => up, startEngine });
    open.push(daemon);
    daemon.event(stop('できたよ。'));
    await flush(daemon);
    expect(startEngine).toHaveBeenCalledOnce();
    expect(spoken).toEqual(['できたよ。']);
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.log).not.toHaveBeenCalledWith('engine did not start; next try in 60 s');
  });

  it('falls back to the dialogue box when the engine will not start, and waits to retry', async () => {
    let clock = 0;
    const startEngine = vi.fn(async () => false);
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true }),
      engineUp: async () => false,
      startEngine,
      now: () => clock,
    });
    open.push(daemon);
    daemon.event(stop('できたよ。'));
    daemon.event(stop('まだ？', 's2'));
    await flush(daemon);
    expect(startEngine).toHaveBeenCalledOnce();
    expect(deps.bubble).toHaveBeenCalledTimes(2);
    expect(deps.log).toHaveBeenCalledWith('engine did not start; next try in 60 s');
    clock = ENGINE_RETRY_MS;
    daemon.event(stop('こんどは？', 's3'));
    await flush(daemon);
    expect(startEngine).toHaveBeenCalledTimes(2);
    startEngine.mockRejectedValueOnce(new Error('spawn failed'));
    clock = 2 * ENGINE_RETRY_MS;
    daemon.event(stop('さいご。', 's4'));
    await flush(daemon);
    expect(startEngine).toHaveBeenCalledTimes(3);
  });

  it('keeps the dialogue box out of progress notes when progress is off', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true, bubble: true, progress: false }),
    });
    open.push(daemon);
    daemon.event(codexProgress('s1', '確認してるよ。'));
    await flush(daemon);
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.app.send).toHaveBeenCalledWith({ hook: 'post_tool' });
  });

  it('shows post_tool progress notes in the dialogue box when voice is off and bubble+progress are on', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true, bubble: true, progress: true }),
      loadVoiceConfig: () => ({
        ...config,
        progress: { ...config.progress, enabled: true, cooldownMs: 0, skipWhilePlaying: false },
      }),
    });
    open.push(daemon);
    const event = codexProgress('s1', '最初のテストを実行するね。');
    daemon.event(event);
    await flush(daemon);
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.bubble).toHaveBeenCalledTimes(1);
    expect(deps.bubble.mock.calls[0][0]).toBe('最初のテストを実行するね。');
    expect(deps.bubble.mock.calls[0][2]).toMatchObject({
      harness: 'codex',
      progress: true,
      clean: true,
    });
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: dialogue box');

    // Same progress note is deduplicated.
    daemon.event(event);
    await flush(daemon);
    expect(deps.bubble).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: already spoken');
  });

  it('falls back post_tool progress notes to the dialogue box when engine is down and bubble is on', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, bubble: true, progress: true }),
      loadVoiceConfig: () => ({
        ...config,
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
      engineUp: async () => false,
    });
    open.push(daemon);
    daemon.event(codexProgress('s1', 'ビルドを確認してるよ。'));
    await flush(daemon);
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.bubble).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: engine down');
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: dialogue box');
  });

  it('skips bubble generation for stop and post_tool when bubble flag is false', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: false, avatar: true, bubble: false, progress: true }),
      loadVoiceConfig: () => ({
        ...config,
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
    });
    open.push(daemon);
    daemon.event(codexProgress('s1', '途中経過だよ。'));
    daemon.event(stop('終わったよ。'));
    await flush(daemon);
    expect(deps.speak).not.toHaveBeenCalled();
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: output off');
  });

  it('passes redacted reply on post_tool when jev is false and stays silent when bubble and progress are both off', async () => {
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: false, bubble: false, progress: true }),
      loadVoiceConfig: () => ({
        ...config,
        jev: false,
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
    });
    open.push(daemon);
    daemon.event(codexProgress('s1', 'token=abcdefghijklmnopqrstuvwxyz0123456789 だよ。'));
    await flush(daemon);
    expect(deps.speak).toHaveBeenCalledOnce();
    expect(deps.speak.mock.calls[0][0].reply).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
    expect(deps.speak.mock.calls[0][0].clean).toBe(false);

    const silent = setup({
      loadSwitches: () => ({ voice: false, avatar: true, bubble: false, progress: false }),
    });
    open.push(silent.daemon);
    silent.daemon.event(codexProgress('s2', '出ないよ。'));
    await flush(silent.daemon);
    expect(silent.deps.log).not.toHaveBeenCalled();
  });

  it('speaks post_tool when voice+progress are on even with bubble false, and skips bubble when engine is down', async () => {
    let up = true;
    const { daemon, deps, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, bubble: false, progress: true }),
      loadVoiceConfig: () => ({
        ...config,
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
      engineUp: async () => up,
    });
    open.push(daemon);
    daemon.event(codexProgress('s1', '声だけ喋るよ。'));
    await flush(daemon);
    expect(spoken).toEqual(['声だけ喋るよ。']);
    expect(deps.bubble).not.toHaveBeenCalled();

    up = false;
    daemon.event(codexProgress('s2', 'エンジン停止中だよ。'));
    await flush(daemon);
    expect(deps.bubble).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('codex post_tool: engine down');
  });

  it('logs why a reply was not spoken', async () => {
    const { daemon, deps } = setup({ engineUp: async () => false });
    open.push(daemon);
    daemon.event(stop('hi'));
    await flush(daemon);
    expect(deps.log).toHaveBeenCalledWith('claude stop: engine down');
  });

  it('cancels the reply playing when a new one arrives', async () => {
    /** @type {() => void} */
    let release = () => {};
    const { daemon, sinks, spoken } = setup({
      speak: async (job, _c, { isAlive }) => {
        spoken.push(job.requests.join(''));
        if (spoken.length === 1) await new Promise((r) => (release = () => r(undefined)));
        expect(isAlive()).toBe(spoken.length > 1);
      },
    });
    open.push(daemon);
    daemon.event(stop('一つ目。'));
    await flush(daemon);
    daemon.event(stop('二つ目。', 's2'));
    await flush(daemon);
    release();
    await flush(daemon);
    expect(spoken).toEqual(['一つ目。', '二つ目。']);
    expect(sinks[0].stop).toHaveBeenCalledOnce();
    expect(sinks[0].finish).not.toHaveBeenCalled();
    expect(sinks[1].finish).toHaveBeenCalledOnce();
  });

  it.each(['stop', 'progress'])(
    'drops pending %s on a language switch while the engine is starting',
    async (kind) => {
      const ready = Promise.withResolvers();
      const entered = Promise.withResolvers();
      const voice = {
        ...config,
        language: /** @type {'ja'|'zh'} */ (kind === 'progress' ? 'ja' : 'zh'),
        progress: { ...config.progress, enabled: true },
      };
      let started = false;
      const { daemon, spoken } = setup({
        loadVoiceConfig: () => voice,
        engineUp: async () => started,
        startEngine: async () => {
          entered.resolve(undefined);
          await ready.promise;
          started = true;
          return true;
        },
      });
      open.push(daemon);
      const event = kind === 'stop' ? stop('測試完成。') : codexProgress('switch', '測試完成。');
      daemon.event(event);
      await entered.promise;
      daemon.event(stop('先前的訊息。'));
      daemon.stop();
      ready.resolve(undefined);
      await flush(daemon);
      expect(spoken).toEqual([]);
      daemon.event(event);
      await flush(daemon);
      expect(spoken).toEqual(['測試完成。']);
    }
  );
  it('stops speaking on request and reports its status', async () => {
    /** @type {() => void} */
    let release = () => {};
    const { daemon, sinks } = setup({
      speak: () => new Promise((r) => (release = () => r(undefined))),
    });
    open.push(daemon);
    daemon.event(stop('長い返事。'));
    await flush(daemon);
    expect(daemon.status()).toMatchObject({ ok: true, speaking: true, switches: { voice: true } });
    expect(daemon.stop()).toEqual({ ok: true });
    expect(sinks[0].stop).toHaveBeenCalledOnce();
    expect(daemon.status().speaking).toBe(false);
    release();
  });

  it('keeps Codex pre and post snapshots in order while the same transcript advances', async () => {
    const { daemon, spoken } = setup({
      loadVoiceConfig: () => ({
        ...config,
        language: 'en',
        progress: { ...config.progress, enabled: true, cooldownMs: 0, skipWhilePlaying: false },
      }),
    });
    open.push(daemon);
    const event = codexProgress('advancing', 'Checking the weather.');
    const pre = { ...event, event: 'pre_tool' };
    daemon.event(pre);
    daemon.event(event);
    const next = JSON.parse(fs.readFileSync(event.payload.transcript_path, 'utf8'));
    next.payload.item.id = 'msg-2';
    next.payload.item.content[0].text = 'Checking the forecast.';
    fs.appendFileSync(event.payload.transcript_path, JSON.stringify(next) + '\n');
    daemon.event(pre);
    daemon.event(event);
    await flush(daemon);
    expect(spoken).toEqual(['Checking the weather.', 'Checking the forecast.']);
  });
  it('skips pre-tool progress if the voice config is temporarily unreadable', async () => {
    let broken = true;
    const { daemon, spoken } = setup({
      loadVoiceConfig: () => {
        if (broken) throw Error('bad model');
        return {
          ...config,
          language: 'en',
          progress: { ...config.progress, enabled: true, cooldownMs: 0 },
        };
      },
    });
    open.push(daemon);
    const event = codexProgress('recovery', 'Checking the forecast.');
    expect(daemon.event({ ...event, event: 'pre_tool' })).toEqual({ ok: true });
    await flush(daemon);
    expect(spoken).toEqual([]);
    broken = false;
    daemon.event(event);
    await flush(daemon);
    expect(spoken).toEqual(['Checking the forecast.']);
  });
  it('starts Mandarin progress before the tool, skipping speech.cpp and preserving Traditional text', async () => {
    const engineUp = vi.fn(async () => false);
    const { daemon, spoken } = setup({
      engineUp,
      loadVoiceConfig: () => ({
        ...config,
        language: 'zh',
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
      loadSwitches: () => ({ voice: true, avatar: true, progress: true }),
    });
    open.push(daemon);
    const event = codexProgress('mandarin', '正在檢查軟體更新。');
    daemon.event({ ...event, event: 'pre_tool' });
    await flush(daemon);
    expect(spoken).toEqual(['正在檢查軟體更新。']);
    daemon.event(event);
    await flush(daemon);
    expect(spoken).toHaveLength(1);
    expect(engineUp).not.toHaveBeenCalled();
  });
  it.each(['en', 'zh'])(
    'keeps a redacted bubble if the %s voice cannot start',
    async (language) => {
      const { daemon, deps } = setup({
        loadVoiceConfig: () => ({ ...config, language: /** @type {'en'|'zh'} */ (language) }),
        loadSwitches: () => ({ voice: true, avatar: true, bubble: true }),
        speak: async () => false,
      });
      open.push(daemon);
      daemon.event(stop('Update completed. **API_KEY：** testvalue'));
      await flush(daemon);
      expect(deps.app.send).toHaveBeenCalledWith(
        expect.objectContaining({ text: expect.stringContaining('Update completed.') })
      );
      expect(JSON.stringify(deps.app.send.mock.calls)).not.toContain('testvalue');
    }
  );
  it('only warms the selected voice while automatic speech is on and idle', async () => {
    const warm = vi.spyOn(workers, 'warmVoice').mockResolvedValue(undefined);
    const flags = { voice: false, avatar: true, control: false };
    const { daemon, spoken, deps } = setup({
      loadSwitches: () => flags,
      loadVoiceConfig: () => ({ ...config, language: 'en' }),
    });
    open.push(daemon);
    const signal = { event: 'warmup', payload: {} };
    try {
      daemon.event(signal);
      flags.voice = true;
      flags.control = true;
      daemon.event(signal);
      expect(warm).not.toHaveBeenCalled();
      flags.control = false;
      expect(daemon.event(signal)).toEqual({ ok: true });
      expect(warm).toHaveBeenCalledWith(expect.objectContaining({ language: 'en' }));
      warm.mockRejectedValue(new Error('bad model'));
      expect(daemon.event(signal)).toEqual({ ok: true });
      await flush(daemon);
      expect(spoken).toEqual([]);
      expect(deps.app.send).not.toHaveBeenCalled();
    } finally {
      warm.mockRestore();
    }
  });
  it('starts English Codex progress before the tool, deduplicates after, and needs no speech.cpp probe', async () => {
    const engineUp = vi.fn(async () => false);
    const { daemon, spoken, deps } = setup({
      engineUp,
      loadVoiceConfig: () => ({
        ...config,
        language: 'en',
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
      loadSwitches: () => ({ voice: true, avatar: true, progress: true }),
    });
    open.push(daemon);
    const event = codexProgress('start', 'Checking the forecast. **password:** testvalue');
    daemon.event({ ...event, event: 'pre_tool' });
    await flush(daemon);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toContain('Checking the forecast.');
    expect(spoken[0]).not.toContain('testvalue');
    expect(deps.speak.mock.calls[0][0].progress).toBe(true);
    daemon.event(event);
    await flush(daemon);
    expect(spoken).toHaveLength(1);
    expect(engineUp).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('codex pre_tool: speaking');
  });
  it('keeps English progress opt-in and falls back to post-tool for late commentary', async () => {
    const flags = { voice: true, avatar: false, progress: false };
    const { daemon, spoken } = setup({
      loadVoiceConfig: () => ({ ...config, language: 'en' }),
      loadSwitches: () => flags,
    });
    open.push(daemon);
    const event = codexProgress('late', 'The tests are running.');
    daemon.event({ ...event, event: 'pre_tool' });
    await flush(daemon);
    expect(spoken).toEqual([]);
    flags.progress = true;
    daemon.event({
      ...event,
      event: 'pre_tool',
      payload: { ...event.payload, turn_id: 'different' },
    });
    await flush(daemon);
    expect(spoken).toEqual([]);
    daemon.event(event);
    await flush(daemon);
    expect(spoken).toEqual(['The tests are running.']);
  });
  it('captures Codex commentary before a queued turn finishes', async () => {
    const { daemon, spoken } = setup({
      loadVoiceConfig: () => ({ ...config, progress: { ...config.progress, enabled: true } }),
    });
    open.push(daemon);
    const text = '最初のテストを実行するね。';
    const event = codexProgress('s1', text);

    expect(daemon.event(event)).toEqual({ ok: true });
    fs.appendFileSync(
      event.payload.transcript_path,
      '{"type":"event_msg","payload":{"type":"task_complete"}}\n'
    );
    await flush(daemon);

    expect(spoken).toEqual([text]);
  });

  it('remembers Codex commentary when a different session speaks in between', async () => {
    const { daemon, spoken } = setup({
      loadVoiceConfig: () => ({
        ...config,
        progress: { ...config.progress, enabled: true, cooldownMs: 0 },
      }),
    });
    open.push(daemon);
    const firstText = '最初のテストを実行するね。';
    const secondText = '次のテストを実行するね。';
    const first = codexProgress('s1', firstText);
    const second = codexProgress('s2', secondText);

    for (const event of [first, second, first]) {
      daemon.event(event);
      await flush(daemon);
    }

    expect(spoken).toEqual([firstText, secondText]);
  });

  it('skips progress notes while a reply plays', async () => {
    const progressConfig = {
      ...config,
      progress: { ...config.progress, enabled: true, cooldownMs: 0, skipWhilePlaying: true },
    };
    /** @type {() => void} */
    let release = () => {};
    const { daemon, deps } = setup({
      loadVoiceConfig: () => progressConfig,
      speak: () => new Promise((r) => (release = () => r(undefined))),
    });
    open.push(daemon);
    const note = {
      event: 'post_tool',
      harness: 'claude',
      session: 's',
      raw: { transcript_path: '/nonexistent' },
    };
    daemon.event({ payload: note });
    await flush(daemon);
    expect(deps.log).toHaveBeenCalledWith('claude post_tool: no progress note');
    daemon.event(stop('長い返事。'));
    await flush(daemon);
    daemon.event({ payload: note });
    await flush(daemon);
    expect(deps.log).toHaveBeenCalledWith('claude post_tool: already playing');
    release();
  });

  it('refuses bodies that are not hook events and logs a failing handler', async () => {
    const { daemon, deps } = setup({
      loadVoiceConfig: () => {
        throw new Error('bad config.json');
      },
    });
    open.push(daemon);
    expect(daemon.event({ nope: 1 })).toEqual({ ok: false, error: 'not a hook event' });
    daemon.event(stop('hi'));
    await flush(daemon);
    expect(deps.log).toHaveBeenCalledWith('event: bad config.json');
    deps.loadVoiceConfig = () => {
      throw 'text';
    };
  });

  it('exits after the idle time unless a reply is playing', async () => {
    vi.useFakeTimers();
    try {
      /** @type {() => void} */
      let release = () => {};
      const { daemon, deps } = setup({
        idleMs: 1000,
        speak: () => new Promise((r) => (release = () => r(undefined))),
      });
      open.push(daemon);
      vi.advanceTimersByTime(999);
      expect(deps.onIdleExit).not.toHaveBeenCalled();
      daemon.event(stop('まだ話してるよ。'));
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(1000);
      expect(deps.onIdleExit).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(deps.onIdleExit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  const manual = () => ({ voice: true, avatar: false, control: true });

  it('drops hooks on both sides of a control switch during engine startup', async () => {
    const flags = { ...manual(), control: false };
    const ready = Promise.withResolvers();
    const { daemon, spoken } = setup({
      loadSwitches: () => ({ ...flags }),
      engineUp: () => ready.promise,
    });
    open.push(daemon);
    daemon.event(stop('自動返信。'));
    await new Promise((r) => setImmediate(r));
    flags.control = true;
    ready.resolve(true);
    await flush(daemon);
    daemon.event(stop('制御中。'));
    flags.control = false;
    await flush(daemon);
    expect(spoken).toEqual([]);
  });

  it.each(['empty', 'partial', 'complete'])('reports %s scripted synthesis', async (mode) => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 503 }));
    try {
      fetch.mockResolvedValueOnce(new Response(mode === 'empty' ? null : new Uint8Array(16)));
      if (mode === 'complete') fetch.mockResolvedValueOnce(new Response(new Uint8Array(16)));
      const { daemon } = setup({
        loadSwitches: manual,
        loadVoiceConfig: () => ({
          ...config,
          model: 'irodori-tts-v5',
          engine: 'irodori',
          verifyTakes: false,
        }),
        speak: speakJob,
      });
      open.push(daemon);
      const answer = await daemon.say({ text: '　[優しく]One. Two.' });
      expect(answer.ok && (await answer.done)).toEqual({ spoken: mode === 'complete' });
      if (mode === 'complete') {
        expect(
          fetch.mock.calls.map(([, options]) => JSON.parse(String(options?.body)).input)
        ).toEqual(['[gentle]One.', '[gentle]Two.']);
      }
    } finally {
      fetch.mockRestore();
    }
  });

  it('reports no speech when the external player cannot start', async () => {
    const { daemon } = setup({
      loadSwitches: manual,
      makeSink: () =>
        playerSink({ leadMs: 0, player: [path.join(fresh(), 'missing')] }, { log: vi.fn() }),
    });
    open.push(daemon);
    const answer = await daemon.say({ text: 'こんにちは。' });
    expect(answer.ok && (await answer.done)).toEqual({ spoken: false });
  });

  it('waits for a starting avatar before choosing the audio destination', async () => {
    const ensure = vi.fn(async () => true).mockResolvedValueOnce(false);
    const makeSink = vi.fn(() => ({ play: vi.fn(), finish: async () => {}, stop: vi.fn() }));
    const { daemon } = setup({
      loadSwitches: () => ({ ...manual(), avatar: true }),
      app: { ensure, send: vi.fn() },
      makeSink,
    });
    open.push(daemon);
    const answer = await daemon.say({ text: 'こんにちは。' });
    expect(answer.ok && (await answer.done)).toEqual({ spoken: true });
    expect(makeSink).toHaveBeenCalledWith(config, true);
  });

  it.each(['stop', 'close'])(
    'unblocks a pending preview on %s without waiting for engine startup',
    async (action) => {
      const ready = Promise.withResolvers();
      const entered = Promise.withResolvers();
      let asr = config.asr;
      const { daemon, spoken } = setup({
        loadVoiceConfig: () => ({ ...config, language: 'zh', asr }),
        engineUp: async () => false,
        startEngine: async () => {
          entered.resolve(undefined);
          await ready.promise;
          return false;
        },
      });
      open.push(daemon);
      const pending = daemon.say({ text: '先前的測試。' }, true);
      await entered.promise;
      try {
        if (action === 'stop') daemon.stop();
        else daemon.close();
        const cancelled = vi.fn();
        pending.then(cancelled);
        await new Promise((resolve) => setImmediate(resolve));
        expect(cancelled).toHaveBeenCalledWith({ ok: false, error: 'say cancelled' });
        if (action === 'stop') {
          asr = null;
          const next = await daemon.say({ text: '新的測試。' }, true);
          expect(next.ok && (await next.done)).toEqual({ spoken: true });
          expect(spoken).toEqual(['新的測試。']);
        }
      } finally {
        ready.resolve(undefined);
        await pending;
      }
    }
  );

  it.each(['en', 'zh'])(
    'skips the Japanese engine for %s manual speech without ASR',
    async (language) => {
      const engineUp = vi.fn(async () => false);
      const { daemon } = setup({
        loadSwitches: manual,
        engineUp,
        loadVoiceConfig: () => ({
          ...config,
          language: /** @type {'en'|'zh'} */ (language),
          asr: null,
        }),
      });
      open.push(daemon);
      const reply = await daemon.say({ text: 'Ready.' });
      expect(reply.ok && (await reply.done)).toEqual({ spoken: true });
      expect(engineUp).not.toHaveBeenCalled();
    }
  );

  it.each(['stop', 'close', 'control', 'voice'])(
    'cancels pending say on %s during startup',
    async (action) => {
      const ready = Promise.withResolvers();
      const flags = manual();
      const { daemon, spoken } = setup({
        loadSwitches: () => ({ ...flags }),
        engineUp: () => ready.promise,
      });
      open.push(daemon);
      const pending = daemon.say({ text: 'こんにちは。' });
      await Promise.resolve();
      if (action === 'stop') daemon.stop();
      else if (action === 'close') daemon.close();
      else if (action === 'control') flags.control = false;
      else flags.voice = false;
      ready.resolve(true);
      expect(await pending).toMatchObject({ ok: false });
      await flush(daemon);
      expect(spoken).toEqual([]);
    }
  );

  it('rejects say when the shared queue fills and accepts it again after draining', async () => {
    const { daemon } = setup({ loadSwitches: manual });
    open.push(daemon);
    for (let i = 0; i < MAX_QUEUE; i++) void daemon.say({ text: 'こんにちは。' });
    expect(await daemon.say({ text: 'こんにちは。' })).toEqual({
      ok: false,
      error: 'daemon queue full',
    });
    await daemon.settled();
    expect(await daemon.say({ text: 'こんにちは。' })).toMatchObject({ ok: true });
  });

  it('say speaks an explicit line with its tag and cue, and settles done when playback ends', async () => {
    /** @type {any[]} */
    const lines = [];
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, control: true }),
      makeSink: () => ({
        play: vi.fn(),
        line: (input, cue) => lines.push([input, cue]),
        finish: vi.fn(async () => {}),
        stop: vi.fn(),
      }),
      speak: vi.fn(async (job, _config, { play, onLine, isAlive }) => {
        for (let i = 0; i < job.requests.length; i++) {
          onLine?.(`${job.tags?.[i] ?? ''}${job.requests[i]}`);
        }
        if (isAlive()) play(Buffer.alloc(4), 8000);
      }),
    });
    open.push(daemon);
    const answer = await daemon.say({ text: '[囁き]しーっ、お耳を貸してね。', cue: 'pat' });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(await answer.done).toEqual({ spoken: true });
    const job = deps.speak.mock.calls[0][0];
    expect(job.requests).toEqual(['しーっ、お耳を貸してね。']);
    expect(job.tags).toEqual(['[囁き]']);
    expect(job.harness).toBe('say');
    expect(job.cue).toBe('pat');
    expect(deps.app.ensure).toHaveBeenCalledOnce();
    expect(lines).toEqual([['[囁き]しーっ、お耳を貸してね。', 'pat']]);
    expect(deps.log).toHaveBeenCalledWith('say: speaking');

    const suppressed = await daemon.say({ text: '[囁き]もういっかい。', cue: null });
    expect(suppressed.ok).toBe(true);
    if (!suppressed.ok) return;
    await suppressed.done;
    expect(deps.speak.mock.calls[1][0].cue).toBeNull();
    expect(lines[1]).toEqual(['[囁き]もういっかい。', null]);
  });

  it('say shows only the spoken words in the dialogue box for v5 free-form and scoped tags', async () => {
    /** @type {any[]} */
    const lines = [];
    const v5 = loadConfig('/unused', {
      read: () => JSON.stringify({ tts: { model: 'irodori-tts-v5' } }),
      home: '/home/me',
    });
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, control: true }),
      loadVoiceConfig: () => v5,
      makeSink: () => ({
        play: vi.fn(),
        line: (input, cue) => lines.push([input, cue]),
        finish: vi.fn(async () => {}),
        stop: vi.fn(),
      }),
      speak: vi.fn(async (job, _config, { play, onLine, isAlive }) => {
        for (let i = 0; i < job.requests.length; i++) {
          onLine?.(`${job.tags?.[i] ?? ''}${job.requests[i]}`);
        }
        if (isAlive()) play(Buffer.alloc(4), 8000);
      }),
    });
    open.push(daemon);
    const answer = await daemon.say({
      text: '[囁き][gentle, intimate]こんばんは。[soft inhale]お耳を貸してね。<soft>ねえ。</soft>',
    });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    await answer.done;
    expect(deps.speak.mock.calls[0][0].requests).toEqual([
      '[gentle, intimate]こんばんは。',
      '[soft inhale]お耳を貸してね。',
      '<soft>ねえ。</soft>',
    ]);
    expect(lines).toEqual([
      ['[囁き]こんばんは。', undefined],
      ['[囁き]お耳を貸してね。', undefined],
      ['[囁き]ねえ。', undefined],
    ]);
    // A free-form tag has no cue, even if the avatar maps the same name.
    const free = await daemon.say({ text: '[gentle]おやすみ。' });
    if (!free.ok) throw new Error(free.error);
    await free.done;
    expect(lines.at(-1)).toEqual(['おやすみ。', undefined]);
    const override = await daemon.say({ text: '[gentle]ねえ。', cue: 'pat' });
    if (!override.ok) throw new Error(override.error);
    await override.done;
    expect(lines.at(-1)).toEqual(['ねえ。', 'pat']);
  });

  it('say plays no cue for an inline tag when the line has no leading tag', async () => {
    /** @type {any[]} */
    const lines = [];
    const v5 = loadConfig('/unused', {
      read: () => JSON.stringify({ tts: { model: 'irodori-tts-v5' } }),
      home: '/home/me',
    });
    const { daemon, deps } = setup({
      loadSwitches: () => ({ voice: true, avatar: true, control: true }),
      loadVoiceConfig: () => v5,
      makeSink: () => ({
        play: vi.fn(),
        line: (input, cue) => lines.push([input, cue]),
        finish: vi.fn(async () => {}),
        stop: vi.fn(),
      }),
      speak: vi.fn(async (job, _config, { play, onLine, isAlive }) => {
        for (let i = 0; i < job.requests.length; i++) {
          onLine?.(`${job.tags?.[i] ?? ''}${job.requests[i]}`);
        }
        if (isAlive()) play(Buffer.alloc(4), 8000);
      }),
    });
    open.push(daemon);
    const answer = await daemon.say({ text: 'こんばんは。[優しく]ねえ。' });
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    await answer.done;
    expect(deps.speak.mock.calls[0][0].tags).toEqual([null, null]);
    expect(lines).toEqual([
      ['こんばんは。', undefined],
      ['ねえ。', undefined],
    ]);
  });

  it('say refuses invalid lines, control or voice off, an unknown tag, and an engine that will not start', async () => {
    const off = setup({ loadSwitches: () => ({ voice: true, avatar: false, control: false }) });
    open.push(off.daemon);
    expect(await off.daemon.say({ text: '[囁き]ねえ。' })).toEqual({
      ok: false,
      error: 'control mode is off',
      fix: 'echan control on',
    });
    expect(await off.daemon.say(null)).toEqual({
      ok: false,
      error: 'say takes { text: "[囁き]…" }',
      fix: 'echan say "[囁き]こんにちは"',
    });
    expect(await off.daemon.say({ text: '   ' })).toMatchObject({ ok: false });
    expect(await off.daemon.say({ text: '[囁き]ねえ。', cue: 5 })).toEqual({
      ok: false,
      error: 'cue must be a cue name or null',
      fix: 'echan cues',
    });

    const voiced = setup({ loadSwitches: () => ({ voice: true, avatar: false, control: true }) });
    open.push(voiced.daemon);
    const unknown = await voiced.daemon.say({ text: '[ねむい]ねえ。' });
    expect(unknown).toMatchObject({ ok: false, error: 'unknown voice tag [ねむい]' });
    expect(!unknown.ok && unknown.fix).toContain('use one of:');
    expect(!unknown.ok && unknown.fix).toContain('[囁き]');
    expect(await voiced.daemon.say({ text: '[囁き]' })).toMatchObject({
      ok: false,
      error: 'nothing to speak',
    });

    const noVoice = setup({
      loadSwitches: () => ({ voice: false, avatar: false, control: true }),
    });
    open.push(noVoice.daemon);
    expect(await noVoice.daemon.say({ text: '[囁き]ねえ。' })).toEqual({
      ok: false,
      error: 'voice is off',
      fix: 'echan voice on',
    });

    const down = setup({
      loadSwitches: () => ({ voice: true, avatar: false, control: true }),
      engineUp: async () => false,
    });
    open.push(down.daemon);
    expect(await down.daemon.say({ text: '[囁き]ねえ。' })).toEqual({
      ok: false,
      error: 'engine down',
      fix: 'echan voice on',
    });

    const broken = setup({
      loadSwitches: () => ({ voice: true, avatar: true, control: true }),
      app: {
        ensure: async () => {
          throw new Error('boom');
        },
        send: async () => false,
      },
    });
    open.push(broken.daemon);
    expect(await broken.daemon.say({ text: '[囁き]ねえ。' })).toEqual({
      ok: false,
      error: 'say failed',
    });
    expect(broken.deps.log).toHaveBeenCalledWith('say: boom');

    const badConfig = setup({
      loadSwitches: () => ({ voice: true, avatar: false, control: true }),
      loadVoiceConfig: () => {
        throw new Error('rawModelInput.toLowerCase is not a function');
      },
    });
    open.push(badConfig.daemon);
    const invalid = await badConfig.daemon.say({ text: '[囁き]ねえ。' });
    expect(invalid).toMatchObject({
      ok: false,
      error: expect.stringContaining('could not load the voice config'),
    });
    expect(!invalid.ok && invalid.fix).toContain('config.json');
  });
});

describe('startDaemonServer', () => {
  it('answers events, status, stop, and exit on a private socket', async () => {
    const dir = fresh();
    const token = 'd'.repeat(64);
    const socketPath = daemonSocketPath({ env: { ...process.env, ECHAN_HOME: dir }, token });
    const { daemon } = setup();
    const onExit = vi.fn();
    const { close } = await startDaemonServer({ socketPath, daemon, onExit, token });
    try {
      expect((await request({ socketPath, path: '/v1/status' })).status).toBe(401);
      /** @param {string} route @param {unknown} json */
      const post = (route, json) =>
        request({ socketPath, method: 'POST', path: route, json, token });
      expect((await post('/v1/event', stop('はい。'))).json).toEqual({ ok: true });
      expect((await post('/v1/event', { x: 1 })).status).toBe(400);
      const big = await request({
        socketPath,
        method: 'POST',
        path: '/v1/event',
        raw: Buffer.alloc(MAX_EVENT_BYTES + 1, 0x20),
        token,
      });
      expect(big.status).toBe(400);
      expect(
        (
          await request({
            socketPath,
            method: 'POST',
            path: '/v1/event',
            raw: Buffer.from('{'),
            token,
          })
        ).status
      ).toBe(400);
      expect((await request({ socketPath, path: '/v1/status', token })).json).toMatchObject({
        ok: true,
      });
      expect((await post('/v1/stop', {})).json).toEqual({ ok: true });
      expect((await request({ socketPath, path: '/v1/nothing', token })).status).toBe(404);
      expect((await post('/v1/exit', {})).json).toEqual({ ok: true });
      await new Promise((r) => setImmediate(r));
      expect(onExit).toHaveBeenCalledOnce();
    } finally {
      daemon.close();
      await close();
    }
  });

  it('answers /v1/say: queues without wait, waits with it, and reports refusals', async () => {
    const dir = fresh();
    const token = 'e'.repeat(64);
    const socketPath = daemonSocketPath({ env: { ...process.env, ECHAN_HOME: dir }, token });
    const { daemon, spoken } = setup({
      loadSwitches: () => ({ voice: true, avatar: false, control: true }),
    });
    const { close } = await startDaemonServer({ socketPath, daemon, onExit: vi.fn(), token });
    try {
      /** @param {unknown} json */
      const post = (json) => request({ socketPath, method: 'POST', path: '/v1/say', json, token });
      const queued = await post({ text: '[囁き]しーっ。' });
      expect(queued.status).toBe(200);
      expect(queued.json).toEqual({ ok: true });
      const waited = await post({ text: '[囁き]ねえ。', wait: true });
      expect(waited.status).toBe(200);
      expect(waited.json).toEqual({ ok: true, spoken: true });
      expect(spoken).toEqual(expect.arrayContaining(['しーっ。', 'ねえ。']));
      const unknown = await post({ text: '[ねむい]ねえ。' });
      expect(unknown.status).toBe(400);
      expect(unknown.json.error).toMatch(/unknown voice tag/);
      expect(typeof unknown.json.fix).toBe('string');
      expect(
        (
          await request({
            socketPath,
            method: 'POST',
            path: '/v1/say',
            token,
            raw: Buffer.from('{'),
          })
        ).status
      ).toBe(400);
      const big = await request({
        socketPath,
        method: 'POST',
        path: '/v1/say',
        raw: Buffer.alloc(MAX_EVENT_BYTES + 1, 0x20),
        token,
      });
      expect(big.status).toBe(400);
    } finally {
      daemon.close();
      await close();
    }
  });

  it('answers 500 when say itself throws unexpectedly', async () => {
    const dir = fresh();
    const token = 'f'.repeat(64);
    const socketPath = daemonSocketPath({ env: { ...process.env, ECHAN_HOME: dir }, token });
    const { daemon } = setup();
    const broken = {
      ...daemon,
      say: async () => {
        throw new Error('boom');
      },
    };
    const { close } = await startDaemonServer({
      socketPath,
      daemon: /** @type {any} */ (broken),
      onExit: vi.fn(),
      token,
    });
    try {
      const res = await request({
        socketPath,
        method: 'POST',
        path: '/v1/say',
        json: { text: '[囁き]ねえ。' },
        token,
      });
      expect(res.status).toBe(500);
      expect(res.json).toEqual({ ok: false, error: 'boom' });
    } finally {
      daemon.close();
      await close();
    }
  });

  it('refuses events once the queue reaches MAX_QUEUE', async () => {
    /** @type {() => void} */
    let release = () => {};
    const hold = new Promise((r) => (release = () => r(undefined)));
    const { daemon } = setup({
      loadSwitches: () => ({ voice: false, avatar: true }),
      app: { ensure: async () => (await hold, false), send: async () => false },
    });
    for (let i = 0; i < MAX_QUEUE; i++) {
      expect(daemon.event(stop(`line ${i}`))).toEqual({ ok: true });
    }
    expect(daemon.event(stop('overflow'))).toEqual({ ok: false, error: 'daemon queue full' });
    release();
    await daemon.settled();
    daemon.close();
  });

  it('lets session B approval interrupt session A reply when companion is disabled', async () => {
    /** @type {(up: boolean) => void} */
    let releaseEngine = () => {};
    const starting = new Promise((r) => (releaseEngine = r));
    let engineCalls = 0;
    const { daemon, spoken } = setup({
      engineUp: async () => ++engineCalls > 1,
      startEngine: () => starting,
    });
    try {
      daemon.event(stop('セッションAの返事だよ。', 'session-a'));
      await new Promise((r) => setTimeout(r, 0));
      daemon.event(approval({ tool_name: 'Bash' }, 'session-b'));
      releaseEngine(true);
      await flush(daemon);
      expect(spoken).toEqual(['おじさん、コマンドの許可待ちだよ']);
    } finally {
      daemon.close();
    }
  });

  it('cancels session A mid-speech when session B sends an approval with companion disabled', async () => {
    /** @type {() => void} */
    let finishA = () => {};
    const holdA = new Promise((r) => (finishA = () => r(undefined)));
    let calls = 0;
    const { daemon, spoken, sinks } = setup({
      speak: vi.fn(async (job, _config, { play, isAlive }) => {
        calls++;
        spoken.push(job.requests.join(''));
        if (calls === 1) {
          play(Buffer.alloc(4), 8000);
          await holdA;
          return;
        }
        if (isAlive()) play(Buffer.alloc(4), 8000);
      }),
    });
    try {
      daemon.event(stop('セッションAの長い返事だよ。', 'session-a'));
      await new Promise((r) => setTimeout(r, 0));
      expect(sinks).toHaveLength(1);
      daemon.event(approval({ tool_name: 'Edit' }, 'session-b'));
      await flush(daemon);
      expect(sinks[0].stop).toHaveBeenCalledOnce();
      expect(spoken).toEqual([
        'セッションAの長い返事だよ。',
        'おじさん、ファイル編集の許可待ちだよ',
      ]);
      finishA();
    } finally {
      daemon.close();
    }
  });
});
