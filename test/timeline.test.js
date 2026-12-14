import { describe, expect, it } from 'vitest';
import { EASINGS, ease, sampleTrack, timelineDuration } from '../src/shared/timeline.js';

describe('ease', () => {
  it('maps 0 and 1 to themselves for every easing', () => {
    for (const name of EASINGS) {
      expect(ease(name, 0)).toBeCloseTo(name === 'step' ? 0 : 0);
      expect(ease(name, 1)).toBeCloseTo(1);
    }
  });

  it('shapes the middle', () => {
    expect(ease('linear', 0.25)).toBe(0.25);
    expect(ease('easeIn', 0.5)).toBeLessThan(0.5);
    expect(ease('easeOut', 0.5)).toBeGreaterThan(0.5);
    expect(ease('easeInOut', 0.5)).toBeCloseTo(0.5);
    expect(ease('easeInOut', 0.25)).toBeLessThan(0.25);
    expect(ease('easeInOut', 0.75)).toBeGreaterThan(0.75);
    expect(ease('step', 0.99)).toBe(0);
  });

  it('clamps outside 0..1', () => {
    expect(ease('linear', -1)).toBe(0);
    expect(ease('linear', 2)).toBe(1);
  });
});

describe('sampleTrack', () => {
  const track = /** @type {[number, number, string?][]} */ ([
    [0, 0],
    [1, 10, 'linear'],
    [2, 0, 'step'],
  ]);

  it('holds the first value before the first key and the last after the end', () => {
    expect(sampleTrack([[0.5, 3]], 0)).toBe(3);
    expect(sampleTrack(track, -1)).toBe(0);
    expect(sampleTrack(track, 5)).toBe(0);
  });

  it('interpolates with the easing of the key it moves toward', () => {
    expect(sampleTrack(track, 0.5)).toBe(5);
    expect(sampleTrack(track, 1.5)).toBe(10);
    expect(sampleTrack(track, 2)).toBe(0);
    expect(
      sampleTrack(
        [
          [0, 0],
          [1, 1, 'easeOut'],
        ],
        0.5
      )
    ).toBeGreaterThan(0.5);
  });

  it('defaults to easeInOut', () => {
    expect(
      sampleTrack(
        [
          [0, 0],
          [1, 1],
        ],
        0.25
      )
    ).toBeCloseTo(ease('easeInOut', 0.25));
  });
});

describe('timelineDuration', () => {
  it('is the last key time across tracks', () => {
    expect(
      timelineDuration({
        a: [
          [0, 1],
          [2, 3],
        ],
        b: [[0.5, 1]],
      })
    ).toBe(2);
    expect(timelineDuration({})).toBe(0);
  });
});
