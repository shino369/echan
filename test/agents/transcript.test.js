import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_TAIL_BYTES, lastReplyFromTranscript } from '../../src/agents/transcript.js';

const dir = () => realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-tr-')));
/** @param {(object | string)[]} entries */
function transcript(entries) {
  const file = path.join(dir(), 't.jsonl');
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}
const assistant = (/** @type {string} */ id, /** @type {any[]} */ content, extra = {}) => ({
  type: 'assistant',
  message: { id, content },
  ...extra,
});

describe('lastReplyFromTranscript', () => {
  it('joins the text blocks of the last assistant message across entries', () => {
    const file = transcript([
      { type: 'user', message: { content: 'hi' } },
      assistant('m1', [{ type: 'text', text: 'old' }]),
      { type: 'user', message: { content: 'again' } },
      assistant('m2', [{ type: 'text', text: 'one' }]),
      assistant('m2', [{ type: 'tool_use', name: 'Bash' }]),
      assistant('m2', [{ type: 'text', text: 'two' }]),
    ]);
    expect(lastReplyFromTranscript(file)).toBe('one\ntwo');
  });

  it('skips sidechains and stops at an earlier message or a user entry', () => {
    const file = transcript([
      assistant('m1', [{ type: 'text', text: 'first' }]),
      assistant('m2', [{ type: 'text', text: 'second' }]),
      assistant('s', [{ type: 'text', text: 'sub' }], { isSidechain: true }),
      'not json',
    ]);
    expect(lastReplyFromTranscript(file)).toBe('second');
    expect(lastReplyFromTranscript(transcript([assistant('m', []), { type: 'user' }]))).toBeNull();
    expect(
      lastReplyFromTranscript(
        transcript([assistant('m', [{ type: 'text', text: 'x' }]), { type: 'user' }])
      )
    ).toBeNull();
  });

  it('reads only the tail of a long transcript', () => {
    const big = 'x'.repeat(TRANSCRIPT_TAIL_BYTES);
    const file = transcript([
      assistant('m0', [{ type: 'text', text: big }]),
      assistant('m1', [{ type: 'text', text: 'end' }]),
    ]);
    expect(lastReplyFromTranscript(file)).toBe('end');
  });

  it('refuses anything but an absolute .jsonl regular file', () => {
    const d = dir();
    mkdirSync(path.join(d, 'x.jsonl'));
    const real = transcript([assistant('m', [{ type: 'text', text: 'hi' }])]);
    symlinkSync(real, path.join(d, 'link.jsonl'));
    for (const bad of [
      null,
      5,
      'relative.jsonl',
      '/abs/file.txt',
      path.join(d, 'x.jsonl'),
      path.join(d, 'none.jsonl'),
      path.join(d, 'link.jsonl'),
    ])
      expect(lastReplyFromTranscript(bad)).toBeNull();
  });
});
