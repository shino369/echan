import { beforeEach, describe, expect, test } from 'vitest';
import fs from 'fs';
import path from 'path';
import { TAIL_CHUNK_BYTES, findLastLine } from '../../src/agents/input.js';
import { fresh } from '../support.js';

/** @type {string} */
let dir;

beforeEach(() => {
  dir = fresh();
});

/**
 * @param {string} name
 * @param {unknown[]} entries JSON values, or raw strings written as they are
 */
function writeLines(name, entries) {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n')
  );
  return file;
}

describe('findLastLine', () => {
  test('should return the newest line that matches', () => {
    const file = writeLines('t.jsonl', [{ n: 1, ok: true }, { n: 2, ok: true }, { n: 3 }]);
    expect(findLastLine(file, (e) => e.ok === true)).toEqual({
      n: 2,
      ok: true,
    });
  });

  test('should skip lines that are not JSON, such as a half-written last line', () => {
    const file = writeLines('t.jsonl', [{ ok: true }, '{"ok": tr']);
    expect(findLastLine(file, (e) => e.ok === true)).toEqual({ ok: true });
  });

  test('should find a line across chunk boundaries, with multi-byte text', () => {
    const big = 'é'.repeat(TAIL_CHUNK_BYTES);
    const file = writeLines('t.jsonl', [
      { ok: true, text: `日本語 ${big}` },
      { text: big },
      { text: big },
    ]);
    expect(findLastLine(file, (e) => e.ok === true)?.text).toBe(`日本語 ${big}`);
  });

  test('should return null when nothing matches, path is invalid, or file is missing', () => {
    const file = writeLines('t.jsonl', [{ n: 1 }]);
    expect(findLastLine(file, (e) => e.ok === true)).toBeNull();
    expect(findLastLine(path.join(dir, 'none.jsonl'), () => true)).toBeNull();
    expect(findLastLine(writeLines('empty.jsonl', []), () => true)).toBeNull();
    expect(findLastLine('relative.jsonl', () => true)).toBeNull();
    expect(findLastLine(path.join(dir, 'not-jsonl.txt'), () => true)).toBeNull();
    fs.mkdirSync(path.join(dir, 'folder.jsonl'));
    expect(findLastLine(path.join(dir, 'folder.jsonl'), () => true)).toBeNull();
  });
});
