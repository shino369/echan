import { describe, expect, it } from 'vitest';
import { ChunkSchedule, parseChunk, validGeneration } from '../src/shared/chunks.js';
import { StreamClock } from '../src/shared/lipsync.js';
import { MotionError } from '../src/shared/motions.js';

const set = /** @type {any} */ ({ tags: { '[からかうように]': 'teasing', '[囁き]': 'whisper' } });

describe('parseChunk', () => {
  it('maps the tag to a cue and cleans the spoken text', () => {
    expect(
      parseChunk(
        {
          generation: '17',
          offset: 17640,
          rate: 44100,
          tag: '[からかうように]',
          text: '[からかうように]おじさん<whisper>ざぁこ♡</whisper>',
        },
        set
      )
    ).toEqual({ generation: '17', offset: 17640, cue: 'teasing', text: 'おじさんざぁこ♡' });
  });

  it('accepts a chunk without generation, tag, or text', () => {
    expect(parseChunk({ offset: 0 }, set)).toEqual({
      generation: null,
      offset: 0,
      cue: null,
      text: '',
    });
    expect(parseChunk({ offset: 5, tag: '[眠そうに]', text: 'ふぁ' }, set).cue).toBeNull();
    expect(parseChunk({ offset: 5, generation: 3 }, set).generation).toBe('3');
  });

  it('takes the tag from the text when no tag is given', () => {
    expect(parseChunk({ offset: 1, text: '[囁き]ねぇ' }, set)).toMatchObject({
      cue: 'whisper',
      text: 'ねぇ',
    });
  });

  it('cuts long text', () => {
    expect(parseChunk({ offset: 1, text: 'あ'.repeat(500) }, set).text).toHaveLength(200);
  });

  it('lets an explicit cue override the tag cue, and null plays no cue', () => {
    const withCues = /** @type {any} */ ({
      tags: { '[囁き]': 'whisper' },
      cues: { whisper: {}, pat: {} },
    });
    expect(parseChunk({ offset: 0, text: '[囁き]ねぇ', cue: 'pat' }, withCues)).toMatchObject({
      cue: 'pat',
      text: 'ねぇ',
    });
    expect(parseChunk({ offset: 0, text: '[囁き]ねぇ', cue: null }, withCues).cue).toBeNull();
    expect(() => parseChunk({ offset: 0, cue: 'nope' }, withCues)).toThrow(MotionError);
    expect(() => parseChunk({ offset: 0, cue: 'nope' }, withCues)).toThrow(
      /Use one of: whisper, pat/
    );
    expect(() => parseChunk({ offset: 0, cue: 5 }, withCues)).toThrow(/unknown cue/);
    expect(() => parseChunk({ offset: 0, cue: 'pat' }, set)).toThrow(MotionError);
  });

  for (const body of [
    null,
    [],
    { offset: -1 },
    { offset: 1.5 },
    { offset: 'x' },
    { offset: 1, text: 5 },
    { offset: 1, tag: 5 },
    { offset: 1, generation: 'a b' },
  ]) {
    it(`refuses ${JSON.stringify(body)}`, () => {
      expect(() => parseChunk(body, set)).toThrow(MotionError);
    });
  }
});

describe('validGeneration', () => {
  it('allows short word-like ids only', () => {
    expect(validGeneration('1702-ab.c_d')).toBe(true);
    expect(validGeneration('')).toBe(false);
    expect(validGeneration('x'.repeat(129))).toBe(false);
    expect(validGeneration('a/b')).toBe(false);
  });
});

describe('ChunkSchedule', () => {
  const chunk = (/** @type {string | null} */ generation, /** @type {number} */ offset) => ({
    generation,
    offset,
    cue: null,
    text: `${generation}@${offset}`,
  });

  it('releases chunks of the playing stream once their offset is heard', () => {
    const s = new ChunkSchedule();
    s.start('1');
    s.add(chunk('1', 100));
    s.add(chunk('1', 0));
    expect(s.due('1', 50).map((c) => c.text)).toEqual(['1@0']);
    expect(s.due('1', 99)).toEqual([]);
    expect(s.due('1', 100).map((c) => c.text)).toEqual(['1@100']);
    expect(s.due('1', 1000)).toEqual([]);
  });

  it('keeps chunks that arrive before their stream starts', () => {
    const s = new ChunkSchedule();
    s.start('1');
    s.add(chunk('2', 0));
    expect(s.due('1', 10)).toEqual([]);
    s.start('2');
    expect(s.due('2', 0).map((c) => c.text)).toEqual(['2@0']);
  });

  it('drops chunks of other generations when a stream starts', () => {
    const s = new ChunkSchedule();
    s.add(chunk('1', 10));
    s.add(chunk('2', 10));
    s.start('2');
    s.start(null);
    expect(s.due(null, 100).map((c) => c.text)).toEqual(['2@10']);
  });

  it('matches chunks without a generation to any stream', () => {
    const s = new ChunkSchedule();
    s.start('9');
    s.add(chunk(null, 0));
    expect(s.due('9', 0)).toHaveLength(1);
  });

  it('keeps at most [limit] chunks', () => {
    const s = new ChunkSchedule(2);
    for (let i = 0; i < 5; i++) s.add(chunk('1', i));
    expect(s.due('1', 100).map((c) => c.offset)).toEqual([3, 4]);
  });
});

describe('StreamClock.position', () => {
  it('counts the samples heard so far, across gaps', () => {
    const clock = new StreamClock(1000, 0.1);
    expect(clock.position(0)).toBe(0);
    clock.schedule(100, 0);
    expect(clock.position(0.05)).toBe(0);
    expect(clock.position(0.15)).toBe(50);
    expect(clock.position(1)).toBe(100);
    clock.schedule(100, 1);
    expect(clock.position(1.15)).toBe(150);
    expect(clock.position(9)).toBe(200);
  });
});

describe('parseChunk with inherited names', () => {
  it('maps no cue for a tag like "constructor"', () => {
    expect(parseChunk({ offset: 0, tag: 'constructor' }, set).cue).toBeNull();
    expect(parseChunk({ offset: 0, text: '[toString]x' }, { tags: {} }).cue).toBeNull();
  });
});
