import { describe, expect, test } from 'vitest';
import { stripPaths } from '../../src/voice/speech.js';

// Reference copy of the original regex; stripPaths must keep identical output on every input.
const LEGACY = /(?:~|\.{1,2}|[A-Za-z]:)?[\\/]?[\w.-]+(?:[\\/][\w.-]+)+(?::\d+(?::\d+)?)?/g;

/** @param {string} text */
function legacyStripPaths(text) {
  return text.replace(LEGACY, (path) => (/[A-Za-z]/.test(path) ? ' ' : path));
}

describe('stripPaths', () => {
  test.each([
    'src/utils/plugins/hooks.js:12:3',
    '~/x/y',
    '~user/x/y',
    'foo~/x/y',
    'foo~bar/a/b',
    './a/b',
    '../a/b',
    '.a/b',
    'C:\\a\\b',
    'C:/a/b',
    'C:a/b',
    'fooC:\\a\\b',
    'foo:C:\\a\\b',
    'foo:/a/b',
    '(/a/b)',
    'x/a/b',
    'x./a/b',
    '/123/456',
    '123/456',
    'a\\b\\c',
    '\\\\server\\share\\a',
    'http://a/b/c',
    'a/b:12',
    'a/b:12:34',
    'a/b:12:',
    'a/b:12:34:56',
    'a/b:123abc',
    'a/b:12a/b',
    '1.2.3',
    'foo.bar',
    '~/a',
    '~a/b',
    '~a',
    'a~b/c',
    'x:C:/a/b',
    'x/~/a/b',
    'x\\C:\\a\\b',
    'C:/a/b/c',
    'C:\\a\\b\\c',
    '.hidden/file',
    'a-b/c-d',
    'a.../b',
    'a//b',
    'a///b',
    '//a/b',
    '/a//b',
    'a/b//c',
    'foo/a:12/b/cplugins...autils。',
    './a',
    '..',
    '.../',
    'C:/a',
    'C:\\a',
    'C::/a/b',
    ':12:3/:/b/cfoo:12a/foo',
    '../C:1plugins\\src',
  ])('matches the legacy regex on tricky input %#', (text) => {
    expect(stripPaths(text)).toBe(legacyStripPaths(text));
  });

  test('matches the legacy regex over a deterministic fuzz corpus', () => {
    for (const text of fuzzSamples(2000)) {
      expect(stripPaths(text)).toBe(legacyStripPaths(text));
    }
  });

  test('replaces paths with letters with a space and keeps numeric paths', () => {
    expect(stripPaths('docs/DESIGN.md:12')).toBe(' ');
    expect(stripPaths('C:\\Users\\me\\proj\\src\\a.js')).toBe(' ');
    expect(stripPaths('6 行ずつで 20/24 だよ。')).toBe('6 行ずつで 20/24 だよ。');
    expect(stripPaths('a//b')).toBe('a//b');
    expect(stripPaths('foo/a:12/b/c')).toBe('  ');
    expect(stripPaths('fooC:\\a\\b')).toBe('foo ');
  });

  test('handles a long word followed by a path in linear time', () => {
    const blob = 'TOKEN'.repeat(20_000);
    const started = performance.now();
    const result = stripPaths(`${blob} x/y`);
    const elapsed = performance.now() - started;

    expect(result).toBe(`${blob}  `);
    expect(elapsed).toBeLessThan(100);
  });
});

const ATOMS = [
  'a',
  'b',
  'Z',
  '1',
  '0',
  '9',
  '.',
  '..',
  '...',
  '-',
  '_',
  '/',
  '\\',
  '//',
  '\\\\',
  '~',
  '~u',
  ':',
  '::',
  ':12',
  ':1:2',
  'C:',
  'c:',
  'foo',
  'bar',
  'src',
  'utils',
  'hooks.js',
  'a/b',
  'x/y/z',
  ' ',
  '\n',
  'あ',
  '。',
  '→',
  '(',
  ')',
  '[',
  ']',
  '|',
  'https://x.y/z',
];

/** @param {number} count @returns {string[]} */
function fuzzSamples(count) {
  let state = 0xabcdef01;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const length = 1 + Math.floor(next() * 12);
    let text = '';
    for (let j = 0; j < length; j += 1) {
      text += ATOMS[Math.floor(next() * ATOMS.length)];
    }
    samples.push(text);
  }
  return samples;
}
