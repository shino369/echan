import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DEFAULTS } from '../../src/voice/config.js';
import {
  handleEvent,
  handleProgress,
  handleStop,
  lastProgressFromAgyTranscript,
  lastProgressFromClaudeTranscript,
  lastReplyFromAgyTranscript,
  progressOf,
  replyOf,
} from '../../src/voice/hook.js';
import { fresh } from '../support.js';

const config = { maxChars: 600, chunkChars: 80, port: 8199 };
/** @param {string} file @param {unknown[]} lines */
const jsonl = (file, lines) =>
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const japanese = 'できたよ、おじさん。テストも全部通ったの。';

/** A Claude Code transcript whose newest message says `text` and calls a tool. */
function claudeNote(text = 'テストを見てくるね。', uuid = 'n1') {
  const file = path.join(fresh(), 'session.jsonl');
  jsonl(file, [
    {
      type: 'assistant',
      uuid,
      message: {
        content: [
          { type: 'text', text },
          { type: 'tool_use', name: 'Read' },
        ],
      },
    },
  ]);
  return file;
}

/** An Antigravity transcript whose newest step says `text` and calls a tool. */
function agyNote(/** @type {string} */ text, step = 1) {
  const file = path.join(fresh(), 'transcript.jsonl');
  jsonl(file, [
    { type: 'PLANNER_RESPONSE', step_index: step, content: text, tool_calls: [{ name: 'x' }] },
  ]);
  return file;
}

/** @param {Record<string, any>} over */
function deps(over = {}) {
  return /** @type {any} */ ({
    up: vi.fn(async () => true),
    start: vi.fn(),
    ...over,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('replyOf', () => {
  test('should take last_assistant_message when the harness sends it', () => {
    expect(replyOf({ harness: 'codex', raw: { last_assistant_message: japanese } })).toBe(japanese);
  });

  test('should read the Claude Code transcript when the message is missing', () => {
    const file = path.join(fresh(), 's.jsonl');
    jsonl(file, [{ type: 'assistant', message: { content: [{ type: 'text', text: japanese }] } }]);
    expect(replyOf({ harness: 'claude', raw: { transcript_path: file } })).toBe(japanese);
    expect(replyOf({ harness: 'claude', raw: {} })).toBeNull();
  });

  test('should not read a transcript for other harnesses', () => {
    const file = path.join(fresh(), 's.jsonl');
    jsonl(file, [{ type: 'assistant', message: { content: [{ type: 'text', text: japanese }] } }]);
    expect(replyOf({ harness: 'codex', raw: { transcript_path: file } })).toBeNull();
  });

  test('should read the Antigravity transcript on normal completion and skip canceled/errored stops', () => {
    const file = path.join(fresh(), 'transcript.jsonl');
    jsonl(file, [{ type: 'PLANNER_RESPONSE', content: japanese }]);
    const agy = (/** @type {Record<string, unknown>} */ raw) => replyOf({ harness: 'agy', raw });
    expect(agy({ transcriptPath: file, terminationReason: 'NO_TOOL_CALL' })).toBe(japanese);
    expect(agy({ transcript_path: file })).toBe(japanese);
    expect(agy({ transcriptPath: file, terminationReason: 'USER_CANCELED' })).toBeNull();
    expect(agy({})).toBeNull();
  });

  test('should give null without raw input', () => {
    expect(replyOf({ harness: 'claude' })).toBeNull();
  });
});

describe('lastReplyFromAgyTranscript', () => {
  test('should return the last final PLANNER_RESPONSE and skip tool-calling steps', () => {
    const dir = fresh();
    const compact = path.join(dir, 'transcript.jsonl');
    const full = path.join(dir, 'transcript_full.jsonl');
    jsonl(compact, [{ type: 'PLANNER_RESPONSE', content: 'short' }]);
    jsonl(full, [
      { type: 'PLANNER_RESPONSE', content: '進捗だよ', tool_calls: [{ name: 'run_command' }] },
      { type: 'PLANNER_RESPONSE', content: japanese },
      { type: 'PLANNER_RESPONSE', content: '途中経過', tool_calls: [{ name: 'read_file' }] },
    ]);
    expect(lastReplyFromAgyTranscript(compact)).toBe(japanese);
  });
});

describe('handleStop', () => {
  test('should start say.js with the shaped requests, the redacted reply, and the harness', async () => {
    const d = deps();
    const reply = `${japanese} API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456`;
    const out = await handleStop(
      { harness: 'claude', raw: { last_assistant_message: reply } },
      config,
      d
    );
    expect(out).toEqual({ spoken: true });
    const job = d.start.mock.calls[0][0];
    expect(job.requests).toEqual(['できたよ、おじさん。', 'テストも全部通ったの。']);
    expect(job.harness).toBe('claude');
    expect(job.reply).toContain('できたよ');
    expect(job.reply).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
    expect(job.clean).toBe(false);
  });

  test('should mark a clean reply so the writer does not redact it again', async () => {
    const d = deps();
    expect(
      await handleStop({ harness: 'claude', raw: { last_assistant_message: japanese } }, config, d)
    ).toEqual({ spoken: true });
    const job = d.start.mock.calls[0][0];
    expect(job.reply).toBe(japanese);
    expect(job.clean).toBe(true);
  });

  test('should speak a continuation stop like any other', async () => {
    const d = deps();
    const input = {
      harness: 'codex',
      raw: { stop_hook_active: true, last_assistant_message: japanese },
    };
    expect(await handleStop(input, config, d)).toEqual({ spoken: true });
  });

  test('should do nothing when the engine is down', async () => {
    const d = deps({ up: vi.fn(async () => false) });
    expect(
      await handleStop({ harness: 'claude', raw: { last_assistant_message: japanese } }, config, d)
    ).toEqual({
      spoken: false,
      reason: 'engine down',
    });
    expect(d.start).not.toHaveBeenCalled();
  });

  test('should skip a reply that is not Japanese', async () => {
    const d = deps();
    const out = await handleStop(
      { harness: 'claude', raw: { last_assistant_message: 'All tests pass.' } },
      config,
      d
    );
    expect(out).toEqual({ spoken: false, reason: 'nothing to speak' });
    expect(d.start).not.toHaveBeenCalled();
  });

  test('should skip when there is no reply', async () => {
    const d = deps();
    expect(await handleStop({ harness: 'codex', raw: {} }, config, d)).toEqual({
      spoken: false,
      reason: 'no reply',
    });
  });
});

describe('progress transcripts', () => {
  test('should extract the newest tool-calling PLANNER_RESPONSE with step id from agy transcript', () => {
    const dir = fresh();
    const compact = path.join(dir, 'transcript.jsonl');
    const full = path.join(dir, 'transcript_full.jsonl');
    fs.writeFileSync(compact, '');
    jsonl(full, [
      {
        type: 'PLANNER_RESPONSE',
        step_index: 10,
        content: '最初の進捗だよ。',
        tool_calls: [{ name: 'read_file' }],
      },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 12,
        content: 'テストを回してるよ♡',
        tool_calls: [{ name: 'run_command' }],
      },
      { type: 'PLANNER_RESPONSE', step_index: 14, content: '最終返答だよ。' },
    ]);
    expect(lastProgressFromAgyTranscript(compact)).toEqual({
      id: 'step:12',
      text: 'テストを回してるよ♡',
    });
  });

  test('should keep block order in a packed text and tool_use entry', () => {
    const dir = fresh();
    const file = path.join(dir, 'session.jsonl');
    jsonl(file, [
      {
        type: 'assistant',
        uuid: 'u-1',
        message: {
          content: [
            { type: 'text', text: 'コードを確認するね。' },
            { type: 'text', text: 'テストも回すよ。' },
            { type: 'tool_use', name: 'Read' },
          ],
        },
      },
    ]);
    expect(lastProgressFromClaudeTranscript(file)).toEqual({
      id: 'uuid:u-1',
      text: 'コードを確認するね。\nテストも回すよ。',
    });
  });

  test('should join text and tool_use entries split by message id into one progress note', () => {
    const dir = fresh();
    const file = path.join(dir, 'session.jsonl');
    jsonl(file, [
      {
        type: 'assistant',
        uuid: 'u-1',
        message: {
          id: 'm-1',
          content: [{ type: 'text', text: 'コードを確認するね。' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'u-2',
        message: {
          id: 'm-1',
          content: [{ type: 'tool_use', name: 'Read' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'u-3',
        message: {
          id: 'm-1',
          content: [{ type: 'tool_use', name: 'Bash' }],
        },
      },
    ]);
    expect(lastProgressFromClaudeTranscript(file)).toEqual({
      id: 'uuid:u-1',
      text: 'コードを確認するね。',
    });
  });

  test('should stay silent when the newest message has no progress text', () => {
    const dir = fresh();
    const file = path.join(dir, 'session.jsonl');
    jsonl(file, [
      {
        type: 'assistant',
        uuid: 'u-1',
        message: {
          id: 'm-1',
          content: [{ type: 'text', text: '前のターンの進捗メモ' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'u-2',
        message: {
          id: 'm-1',
          content: [{ type: 'tool_use', name: 'Read' }],
        },
      },
      { type: 'user', message: { content: 'next prompt' } },
      {
        type: 'assistant',
        uuid: 'u-3',
        message: {
          id: 'm-2',
          content: [{ type: 'text', text: '完了したよ' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'u-4',
        message: {
          id: 'm-3',
          content: [{ type: 'tool_use', name: 'Bash' }],
        },
      },
    ]);
    expect(lastProgressFromClaudeTranscript(file)).toBeNull();
  });
});

describe('handleProgress and handleEvent', () => {
  const progCfg = /** @type {any} */ ({
    ...config,
    progress: {
      enabled: true,
      cooldownMs: 4000,
      skipWhilePlaying: true,
      maxChars: 140,
    },
  });

  test('should skip when progress playback is disabled', async () => {
    const d = deps();
    const out = await handleProgress(
      { event: 'post_tool', harness: 'agy', raw: {} },
      { ...progCfg, progress: { ...progCfg.progress, enabled: false } },
      d
    );
    expect(out).toEqual({ spoken: false, reason: 'progress disabled' });
    expect(d.start).not.toHaveBeenCalled();
  });

  test('should speak a new progress note via fast path, then deduplicate and respect cooldown and skipWhilePlaying', async () => {
    let state = {};
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let playing = false;
    const d = deps({
      isPlaying: () => playing,
      readState: () => state,
      writeState: (/** @type {any} */ s) => (state = s),
    });
    const raw = { transcriptPath: agyNote('テストを実行してるよ、ちょっと待ってね♡', 42) };

    // 1st call: speaks and omits `reply` so say.js skips LLM summary
    expect(
      await handleEvent(
        {
          event: 'post_tool',
          harness: 'agy',
          session: 'conv-1',
          raw,
        },
        progCfg,
        d
      )
    ).toEqual({ spoken: true });
    expect(d.start).toHaveBeenCalledTimes(1);
    expect(d.start.mock.calls[0][0]).toEqual({
      requests: ['テストを実行してるよ、ちょっと待ってね'],
      harness: 'agy',
      progress: true,
    });

    // While playing: skipped
    playing = true;
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'already playing' });

    // Within cooldown: skipped
    playing = false;
    now = 12_000;
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'cooldown' });

    // After cooldown, same step id: deduplicated
    now = 20_000;
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'already spoken' });
    expect(state).toEqual({ lastId: 'conv-1:step:42', lastAt: 10_000 });
  });

  test('should include redacted raw reply on progress jobs when jev is false', async () => {
    let state = {};
    const d = deps({
      isPlaying: () => false,
      readState: () => state,
      writeState: (/** @type {any} */ s) => (state = s),
    });
    const transcriptPath = agyNote('4ファイル（utils/plugins/hooks.js）に cli を実装するよ！', 99);
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-2', raw: { transcriptPath } },
        { ...progCfg, jev: false },
        d
      )
    ).toEqual({ spoken: true });
    expect(d.start.mock.calls[0][0]).toMatchObject({
      reply: '4ファイル（utils/plugins/hooks.js）に cli を実装するよ！',
      clean: true,
      harness: 'agy',
      progress: true,
    });
  });

  test('should write progress state before awaiting engine up to narrow parallel races', async () => {
    let state = {};
    /** @type {string[]} */
    const events = [];
    const d = deps({
      isPlaying: () => false,
      readState: () => state,
      writeState: (/** @type {any} */ s) => {
        events.push('write');
        state = s;
      },
      up: vi.fn(async () => {
        events.push('up');
        return true;
      }),
    });
    const transcriptPath = agyNote('並列ツール実行中だよ。', 77);
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-3', raw: { transcriptPath } },
        progCfg,
        d
      )
    ).toEqual({ spoken: true });
    expect(events).toEqual(['write', 'up']);
  });
});

describe('Codex progress notes', () => {
  /** @type {import('../../src/voice/config.js').VoiceConfig} */
  const progressConfig = {
    ...DEFAULTS,
    ...config,
    engine: 'drama',
    progress: { enabled: true, cooldownMs: 0, skipWhilePlaying: false, maxChars: 140 },
  };
  const commentary = {
    type: 'AgentMessage',
    id: 'msg-1',
    phase: 'commentary',
    content: [{ type: 'Text', text: 'フックの音声を確認するね。' }],
  };

  /** @param {string} turnId @param {object} item */
  const itemCompleted = (turnId, item) => ({
    type: 'event_msg',
    payload: { type: 'item_completed', turn_id: turnId, item },
  });

  test('reads the latest commentary in the hook turn once across tool completions', async () => {
    const transcript_path = path.join(fresh(), 'rollout.jsonl');
    jsonl(transcript_path, [
      itemCompleted('turn-1', {
        ...commentary,
        id: 'older',
        content: [{ type: 'Text', text: 'もう読んだ途中経過だよ。' }],
      }),
      itemCompleted('turn-1', commentary),
      itemCompleted('turn-1', { type: 'CommandExecution', id: 'exec-1' }),
    ]);
    const event = {
      event: 'post_tool',
      harness: 'codex',
      session: 'session-1',
      raw: { transcript_path, turn_id: 'turn-1' },
    };
    /** @type {import('../../src/voice/hook.js').ProgressState} */
    let state = {};
    const d = deps({
      isPlaying: () => false,
      readState: () => state,
      writeState: (/** @type {typeof state} */ next) => (state = next),
    });

    expect(await handleEvent(event, progressConfig, d)).toEqual({ spoken: true });
    expect(d.start).toHaveBeenCalledWith({
      requests: ['フックの音声を確認するね。'],
      harness: 'codex',
      progress: true,
    });
    expect(await handleEvent(event, progressConfig, d)).toEqual({
      spoken: false,
      reason: 'already spoken',
    });
    expect(d.start).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['an older turn', itemCompleted('turn-2', commentary)],
    ['a final reply', itemCompleted('turn-1', { ...commentary, phase: 'final_answer' })],
    ['a new user message', itemCompleted('turn-1', { type: 'UserMessage' })],
    ['an empty commentary', itemCompleted('turn-1', { ...commentary, content: [] })],
    ['a completed turn', { type: 'event_msg', payload: { type: 'task_complete' } }],
  ])('skips stale commentary when the newest entry is %s', async (_name, entry) => {
    const transcript_path = path.join(fresh(), 'rollout.jsonl');
    jsonl(transcript_path, [itemCompleted('turn-1', commentary), entry]);
    const d = deps({ isPlaying: () => false, readState: () => ({}) });

    expect(
      await handleEvent(
        { event: 'post_tool', harness: 'codex', raw: { transcript_path, turn_id: 'turn-1' } },
        progressConfig,
        d
      )
    ).toEqual({ spoken: false, reason: 'no progress note' });
    expect(d.start).not.toHaveBeenCalled();
  });
});

describe('agy transcripts', () => {
  test('prefer transcript_full.jsonl next to transcript.jsonl', () => {
    const dir = fresh();
    const short = path.join(dir, 'transcript.jsonl');
    jsonl(short, [{ type: 'PLANNER_RESPONSE', content: 'cut…' }]);
    expect(lastReplyFromAgyTranscript(short)).toBe('cut…');
    jsonl(path.join(dir, 'transcript_full.jsonl'), [
      { type: 'PLANNER_RESPONSE', content: 'the whole reply' },
    ]);
    expect(lastReplyFromAgyTranscript(short)).toBe('the whole reply');
  });

  test('give null without a path', () => {
    expect(lastReplyFromAgyTranscript(undefined)).toBeNull();
    expect(lastReplyFromAgyTranscript('')).toBeNull();
    expect(lastProgressFromAgyTranscript(3)).toBeNull();
    expect(lastProgressFromAgyTranscript(path.join(fresh(), 'none.jsonl'))).toBeNull();
  });

  test('id a progress note by its text when it has no step index', () => {
    const file = path.join(fresh(), 'run.jsonl');
    jsonl(file, [
      { type: 'PLANNER_RESPONSE', content: '見てくるね', tool_calls: [{}], step_index: null },
    ]);
    expect(lastProgressFromAgyTranscript(file)).toEqual({
      id: expect.stringMatching(/^hash:[0-9a-f]{12}$/),
      text: '見てくるね',
    });
  });
});

describe('Claude Code progress transcripts', () => {
  test('give null for no path, a missing file, or a folder', () => {
    expect(lastProgressFromClaudeTranscript(null)).toBeNull();
    expect(lastProgressFromClaudeTranscript(path.join(fresh(), 'none.jsonl'))).toBeNull();
    const dir = fresh();
    fs.mkdirSync(path.join(dir, 'sub.jsonl'));
    expect(lastProgressFromClaudeTranscript(path.join(dir, 'sub.jsonl'))).toBeNull();
  });

  test('skip side chains and id a note without uuid by its text', () => {
    const file = path.join(fresh(), 't.jsonl');
    jsonl(file, [
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: '確認するね' }, { type: 'tool_use' }] },
      },
      { type: 'user', message: { content: 'x' } },
      {
        type: 'assistant',
        isSidechain: true,
        message: { id: 'side', content: [{ type: 'text', text: 'side' }] },
      },
    ]);
    expect(lastProgressFromClaudeTranscript(file)).toEqual({
      id: expect.stringMatching(/^hash:/),
      text: '確認するね',
    });
  });

  test('group entries by uuid when the message has no id', () => {
    const file = path.join(fresh(), 't.jsonl');
    jsonl(file, [
      {
        type: 'assistant',
        uuid: 'u1',
        message: { content: [{ type: 'text', text: '  ' }, { type: 'tool_use' }] },
      },
    ]);
    expect(lastProgressFromClaudeTranscript(file)).toBeNull();
  });
});

describe('DSH progress notes', () => {
  test('should read the assistant text the DSH bridge attaches to PostToolUse', () => {
    expect(
      progressOf({
        harness: 'dsh',
        raw: { last_assistant_message: 'ちょっと確認するね。' },
      })
    ).toEqual({ id: expect.stringMatching(/^hash:[0-9a-f]{12}$/), text: 'ちょっと確認するね。' });
  });

  test('should stay silent when the DSH payload carries no progress text', () => {
    expect(progressOf({ harness: 'dsh', raw: {} })).toBeNull();
    expect(progressOf({ harness: 'dsh', raw: { last_assistant_message: '  ' } })).toBeNull();
  });
});

describe('handleProgress edges', () => {
  const config = /** @type {any} */ ({
    chunkChars: 50,
    port: 1,
    progress: { enabled: true, cooldownMs: 0, skipWhilePlaying: false, maxChars: 120 },
  });
  const deps = (/** @type {Record<string, unknown>} */ over = {}) =>
    /** @type {any} */ ({
      up: async () => true,
      start: vi.fn(),
      isPlaying: () => false,
      readState: () => ({}),
      writeState: vi.fn(),
      ...over,
    });

  test('keys notes by the session from the raw payload, or the note alone', async () => {
    const transcript_path = claudeNote();
    const d = deps();
    await handleProgress(
      { harness: 'claude', session: null, raw: { session_id: 's9', transcript_path } },
      config,
      d
    );
    expect(d.writeState).toHaveBeenCalledWith({
      lastId: 's9:uuid:n1',
      lastAt: expect.any(Number),
    });
    const bare = deps();
    await handleProgress(
      { harness: 'claude', session: null, raw: { transcript_path } },
      config,
      bare
    );
    expect(bare.writeState).toHaveBeenCalledWith({ lastId: 'uuid:n1', lastAt: expect.any(Number) });
    const agy = deps();
    await handleProgress(
      {
        harness: 'agy',
        session: null,
        raw: { conversationId: 'c1', transcript_path: agyNote('みてくるね。', 2) },
      },
      config,
      agy
    );
    expect(agy.writeState).toHaveBeenCalledWith({
      lastId: 'c1:step:2',
      lastAt: expect.any(Number),
    });
  });

  test('finds no note for other harnesses or without a transcript', async () => {
    const none = { spoken: false, reason: 'no progress note' };
    const transcript_path = claudeNote();
    expect(
      await handleProgress({ harness: 'codex', raw: { transcript_path } }, config, deps())
    ).toEqual(none);
    expect(await handleProgress({ harness: 'claude' }, config, deps())).toEqual(none);
    expect(await handleProgress({ harness: 'agy' }, config, deps())).toEqual(none);
  });

  test('skips notes with nothing to speak and an engine that is down', async () => {
    expect(
      await handleProgress(
        { harness: 'claude', raw: { transcript_path: claudeNote('ok') } },
        config,
        deps()
      )
    ).toEqual({ spoken: false, reason: 'nothing to speak' });
    expect(
      await handleProgress(
        { harness: 'claude', raw: { transcript_path: claudeNote() } },
        config,
        deps({ up: async () => false })
      )
    ).toEqual({
      spoken: false,
      reason: 'engine down',
    });
  });

  test('routes post_tool events to the progress rules', async () => {
    const d = deps();
    await handleEvent(
      { event: 'post_tool', harness: 'claude', raw: { transcript_path: claudeNote() } },
      config,
      d
    );
    expect(d.start.mock.calls[0][0]).toMatchObject({ harness: 'claude', progress: true });
  });
});
