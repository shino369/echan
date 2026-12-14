import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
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

const config = { maxChars: 600, chunkChars: 80, port: 8199 };
const fresh = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'echan-vh-')));
/** @param {string} file @param {unknown[]} lines */
const jsonl = (file, lines) =>
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const japanese = 'できたよ、おじさん。テストも全部通ったの。';

/** @param {Record<string, any>} over */
function deps(over = {}) {
  return /** @type {any} */ ({
    up: vi.fn(async () => true),
    start: vi.fn(),
    env: {},
    ...over,
  });
}

describe('replyOf', () => {
  test('should take last_assistant_message when the harness sends it', () => {
    expect(replyOf({ harness: 'codex', raw: { last_assistant_message: japanese } }, vi.fn())).toBe(
      japanese
    );
  });

  test('should read the Claude Code transcript when the message is missing', () => {
    const read = vi.fn(() => japanese);
    expect(replyOf({ harness: 'claude', raw: { transcript_path: '/t/s.jsonl' } }, read)).toBe(
      japanese
    );
    expect(read).toHaveBeenCalledWith('/t/s.jsonl');
  });

  test('should not read a transcript for other harnesses', () => {
    const read = vi.fn(() => japanese);
    expect(replyOf({ harness: 'codex', raw: { transcript_path: '/t/s.jsonl' } }, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  test('should read the Antigravity transcript on normal completion and skip canceled/errored stops', () => {
    const readAgy = vi.fn(() => japanese);
    expect(
      replyOf(
        {
          harness: 'agy',
          raw: {
            transcriptPath: '/t/transcript.jsonl',
            terminationReason: 'NO_TOOL_CALL',
          },
        },
        vi.fn(),
        readAgy
      )
    ).toBe(japanese);
    expect(readAgy).toHaveBeenCalledWith('/t/transcript.jsonl');
    expect(
      replyOf(
        {
          harness: 'agy',
          raw: {
            transcriptPath: '/t/transcript.jsonl',
            terminationReason: 'USER_CANCELED',
          },
        },
        vi.fn(),
        readAgy
      )
    ).toBeNull();
  });

  test('should give null without raw input', () => {
    expect(replyOf({ harness: 'claude' }, vi.fn())).toBeNull();
  });
});

describe('lastReplyFromAgyTranscript', () => {
  test('should return the last final PLANNER_RESPONSE and skip tool-calling steps', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-agy-t-'));
    try {
      const compact = path.join(dir, 'transcript.jsonl');
      const full = path.join(dir, 'transcript_full.jsonl');
      fs.writeFileSync(
        compact,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'short' })}\n`
      );
      fs.writeFileSync(
        full,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            content: '進捗だよ',
            tool_calls: [{ name: 'run_command' }],
          }),
          JSON.stringify({ type: 'PLANNER_RESPONSE', content: japanese }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            content: '途中経過',
            tool_calls: [{ name: 'read_file' }],
          }),
        ].join('\n') + '\n'
      );
      expect(lastReplyFromAgyTranscript(compact)).toBe(japanese);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
  });

  test('should speak a continuation stop like any other', async () => {
    const d = deps();
    const input = {
      harness: 'codex',
      raw: { stop_hook_active: true, last_assistant_message: japanese },
    };
    expect(await handleStop(input, config, d)).toEqual({ spoken: true });
  });

  test('should pass at once inside the plugin own headless call', async () => {
    const d = deps({ env: { KYOTEN_VOICE_TAGGER: '1' } });
    expect(
      await handleStop({ harness: 'claude', raw: { last_assistant_message: japanese } }, config, d)
    ).toEqual({
      spoken: false,
      reason: 'tagger call',
    });
    expect(d.up).not.toHaveBeenCalled();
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-agy-prog-'));
    try {
      const compact = path.join(dir, 'transcript.jsonl');
      const full = path.join(dir, 'transcript_full.jsonl');
      fs.writeFileSync(compact, '');
      fs.writeFileSync(
        full,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 10,
            content: '最初の進捗だよ。',
            tool_calls: [{ name: 'read_file' }],
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 12,
            content: 'テストを回してるよ♡',
            tool_calls: [{ name: 'run_command' }],
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 14,
            content: '最終返答だよ。',
          }),
        ].join('\n') + '\n'
      );
      expect(lastProgressFromAgyTranscript(compact)).toEqual({
        id: 'step:12',
        text: 'テストを回してるよ♡',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('should keep block order in a packed text and tool_use entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-claude-prog-'));
    try {
      const file = path.join(dir, 'session.jsonl');
      fs.writeFileSync(
        file,
        JSON.stringify({
          type: 'assistant',
          uuid: 'u-1',
          message: {
            content: [
              { type: 'text', text: 'コードを確認するね。' },
              { type: 'text', text: 'テストも回すよ。' },
              { type: 'tool_use', name: 'Read' },
            ],
          },
        }) + '\n'
      );
      expect(lastProgressFromClaudeTranscript(file)).toEqual({
        id: 'uuid:u-1',
        text: 'コードを確認するね。\nテストも回すよ。',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('should join text and tool_use entries split by message id into one progress note', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-claude-split-'));
    try {
      const file = path.join(dir, 'session.jsonl');
      fs.writeFileSync(
        file,
        [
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
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n') + '\n'
      );
      expect(lastProgressFromClaudeTranscript(file)).toEqual({
        id: 'uuid:u-1',
        text: 'コードを確認するね。',
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('should stay silent when the newest message has no progress text', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-claude-stale-'));
    try {
      const file = path.join(dir, 'session.jsonl');
      fs.writeFileSync(
        file,
        [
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
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n') + '\n'
      );
      expect(lastProgressFromClaudeTranscript(file)).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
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
    let playing = false;
    const d = deps({
      now: () => now,
      isPlaying: () => playing,
      readState: () => state,
      writeState: (/** @type {any} */ s) => (state = s),
      readAgyProgress: vi.fn(() => ({
        id: 'step:42',
        text: 'テストを実行してるよ、ちょっと待ってね♡',
      })),
    });

    // 1st call: speaks and omits `reply` so say.js skips LLM summary
    expect(
      await handleEvent(
        {
          event: 'post_tool',
          harness: 'agy',
          session: 'conv-1',
          raw: { transcriptPath: '/t.jsonl' },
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
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw: {} },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'already playing' });

    // Within cooldown: skipped
    playing = false;
    now = 12_000;
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw: {} },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'cooldown' });

    // After cooldown, same step id: deduplicated
    now = 20_000;
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-1', raw: {} },
        progCfg,
        d
      )
    ).toEqual({ spoken: false, reason: 'already spoken' });
  });

  test('should include redacted raw reply on progress jobs when jev is false', async () => {
    let state = {};
    const d = deps({
      now: () => 10_000,
      isPlaying: () => false,
      readState: () => state,
      writeState: (/** @type {any} */ s) => (state = s),
      readAgyProgress: vi.fn(() => ({
        id: 'step:99',
        text: '4ファイル（utils/plugins/hooks.js）に cli を実装するよ！',
      })),
    });
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-2', raw: {} },
        { ...progCfg, jev: false },
        d
      )
    ).toEqual({ spoken: true });
    expect(d.start.mock.calls[0][0]).toMatchObject({
      reply: '4ファイル（utils/plugins/hooks.js）に cli を実装するよ！',
      harness: 'agy',
      progress: true,
    });
  });

  test('should write progress state before awaiting engine up to narrow parallel races', async () => {
    let state = {};
    /** @type {string[]} */
    const events = [];
    const d = deps({
      now: () => 10_000,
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
      readAgyProgress: vi.fn(() => ({
        id: 'step:77',
        text: '並列ツール実行中だよ。',
      })),
    });
    expect(
      await handleProgress(
        { event: 'post_tool', harness: 'agy', session: 'conv-3', raw: {} },
        progCfg,
        d
      )
    ).toEqual({ spoken: true });
    expect(events).toEqual(['write', 'up']);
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

describe('replyOf and progressOf', () => {
  test('read agy transcript_path when transcriptPath is missing', () => {
    const read = vi.fn(() => 'reply');
    expect(replyOf({ harness: 'agy', raw: { transcript_path: '/t' } }, () => null, read)).toBe(
      'reply'
    );
    expect(read).toHaveBeenCalledWith('/t');
    const readAgy = vi.fn(() => null);
    progressOf({ harness: 'agy', raw: { transcript_path: '/p' } }, { readAgy });
    expect(readAgy).toHaveBeenCalledWith('/p');
  });

  test('give null for other harnesses and without readers', () => {
    expect(progressOf({ harness: 'codex', raw: {} })).toBeNull();
    expect(progressOf({ harness: 'claude' })).toBeNull();
    expect(progressOf({ harness: 'agy' })).toBeNull();
    expect(
      replyOf(
        { harness: 'agy', raw: {} },
        () => null,
        () => null
      )
    ).toBeNull();
    expect(replyOf({ harness: 'claude', raw: {} }, () => null)).toBeNull();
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
      env: {},
      isPlaying: () => false,
      readState: () => ({}),
      writeState: vi.fn(),
      readClaudeProgress: () => ({ id: 'n1', text: 'テストを見てくるね。' }),
      ...over,
    });

  test('stays quiet inside the writer call', async () => {
    expect(
      await handleProgress(
        { harness: 'claude' },
        config,
        deps({ env: { KYOTEN_VOICE_TAGGER: '1' } })
      )
    ).toEqual({
      spoken: false,
      reason: 'tagger call',
    });
  });

  test('keys notes by the session from the raw payload, or the note alone', async () => {
    const d = deps();
    await handleProgress(
      { harness: 'claude', session: null, raw: { session_id: 's9' } },
      config,
      d
    );
    expect(d.writeState).toHaveBeenCalledWith({ lastId: 's9:n1', lastAt: expect.any(Number) });
    const bare = deps();
    await handleProgress({ harness: 'claude', session: null, raw: {} }, config, bare);
    expect(bare.writeState).toHaveBeenCalledWith({ lastId: 'n1', lastAt: expect.any(Number) });
    const agy = deps({ readAgyProgress: () => ({ id: 'n2', text: 'みてくるね。' }) });
    await handleProgress(
      { harness: 'agy', session: null, raw: { conversationId: 'c1' } },
      config,
      agy
    );
    expect(agy.writeState).toHaveBeenCalledWith({ lastId: 'c1:n2', lastAt: expect.any(Number) });
  });

  test('skips notes with nothing to speak and an engine that is down', async () => {
    expect(
      await handleProgress(
        { harness: 'claude', raw: {} },
        config,
        deps({ readClaudeProgress: () => ({ id: 'x', text: 'ok' }) })
      )
    ).toEqual({ spoken: false, reason: 'nothing to speak' });
    expect(
      await handleProgress({ harness: 'claude', raw: {} }, config, deps({ up: async () => false }))
    ).toEqual({
      spoken: false,
      reason: 'engine down',
    });
  });

  test('routes post_tool events to the progress rules', async () => {
    const d = deps();
    await handleEvent({ event: 'post_tool', harness: 'claude', raw: {} }, config, d);
    expect(d.start.mock.calls[0][0]).toMatchObject({ harness: 'claude', progress: true });
  });
});
