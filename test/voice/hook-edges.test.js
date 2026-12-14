import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  handleEvent,
  handleProgress,
  lastProgressFromAgyTranscript,
  lastProgressFromClaudeTranscript,
  lastReplyFromAgyTranscript,
  progressOf,
  replyOf,
} from '../../src/voice/hook.js';

const fresh = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-vh-')));
/** @param {string} file @param {unknown[]} lines */
const jsonl = (file, lines) =>
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

describe('agy transcripts', () => {
  it('prefer transcript_full.jsonl next to transcript.jsonl', () => {
    const dir = fresh();
    const short = path.join(dir, 'transcript.jsonl');
    jsonl(short, [{ type: 'PLANNER_RESPONSE', content: 'cut…' }]);
    expect(lastReplyFromAgyTranscript(short)).toBe('cut…');
    jsonl(path.join(dir, 'transcript_full.jsonl'), [
      { type: 'PLANNER_RESPONSE', content: 'the whole reply' },
    ]);
    expect(lastReplyFromAgyTranscript(short)).toBe('the whole reply');
  });

  it('give null without a path', () => {
    expect(lastReplyFromAgyTranscript(undefined)).toBeNull();
    expect(lastReplyFromAgyTranscript('')).toBeNull();
    expect(lastProgressFromAgyTranscript(3)).toBeNull();
    expect(lastProgressFromAgyTranscript(path.join(fresh(), 'none.jsonl'))).toBeNull();
  });

  it('id a progress note by its text when it has no step index', () => {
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
  it('give null for no path, a missing file, or a folder', () => {
    expect(lastProgressFromClaudeTranscript(null)).toBeNull();
    expect(lastProgressFromClaudeTranscript(path.join(fresh(), 'none.jsonl'))).toBeNull();
    const dir = fresh();
    mkdirSync(path.join(dir, 'sub.jsonl'));
    expect(lastProgressFromClaudeTranscript(path.join(dir, 'sub.jsonl'))).toBeNull();
  });

  it('skip side chains and id a note without uuid by its text', () => {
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

  it('group entries by uuid when the message has no id', () => {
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
  it('read agy transcript_path when transcriptPath is missing', () => {
    const read = vi.fn(() => 'reply');
    expect(replyOf({ harness: 'agy', raw: { transcript_path: '/t' } }, () => null, read)).toBe(
      'reply'
    );
    expect(read).toHaveBeenCalledWith('/t');
    const readAgy = vi.fn(() => null);
    progressOf({ harness: 'agy', raw: { transcript_path: '/p' } }, { readAgy });
    expect(readAgy).toHaveBeenCalledWith('/p');
  });

  it('give null for other harnesses and without readers', () => {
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

  it('stays quiet inside the writer call', async () => {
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

  it('keys notes by the session from the raw payload, or the note alone', async () => {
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

  it('skips notes with nothing to speak and an engine that is down', async () => {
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

  it('routes progress events to the progress rules', async () => {
    const d = deps();
    await handleEvent({ event: 'progress', harness: 'claude', raw: {} }, config, d);
    expect(d.start.mock.calls[0][0]).toMatchObject({ harness: 'claude', progress: true });
    const agyNamed = deps({ readAgyProgress: () => ({ id: 'z', text: 'まってね。' }) });
    await handleEvent(
      { harness: 'agy', raw: { hookEventName: 'PostInvocation' } },
      config,
      agyNamed
    );
    expect(agyNamed.start).toHaveBeenCalledOnce();
  });
});
