import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { motionSet } from '../src/renderer/avatar.js';
import { loadMotionSet, minimalMotions } from '../src/shared/motions.js';
import { RIG } from './motions.test.js';

const ECHAN = JSON.parse(readFileSync('motions.json', 'utf8'));
/** Another live2d-from-image export: none of E-chan's parameters, odd expression names. */
const OTHER = {
  clips: ['Idle'],
  expressions: ['Happy Face', '2wink', 'happy_face', '日本語'],
  hitAreas: [],
  parameters: [{ id: 'ParamAngleX', min: -30, max: 30, default: 0 }],
};

describe('minimalMotions', () => {
  it('gives an idle cue, the Idle clip, and one cue per usable expression name', () => {
    const raw = minimalMotions(OTHER);
    expect(raw).toEqual({
      schema: 1,
      idleClip: 'Idle',
      cues: {
        idle: { description: 'rest, eyes on the cursor', look: 'cursor' },
        happy_face: {
          description: 'the Happy Face expression',
          expression: 'Happy Face',
          duration: 3,
        },
        wink: { description: 'the 2wink expression', expression: '2wink', duration: 3 },
      },
    });
    expect(Object.keys(loadMotionSet(raw, OTHER).cues)).toEqual(['idle', 'happy_face', 'wink']);
    expect(minimalMotions({ ...OTHER, clips: [], expressions: [] })).toEqual({
      schema: 1,
      cues: { idle: { description: 'rest, eyes on the cursor', look: 'cursor' } },
    });
  });
});

describe('motionSet', () => {
  it("uses E-chan's set when the rig plays it, else the minimal one", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const minimal = { schema: 1, cues: { idle: { description: 'x' } } };
      expect(Object.keys(motionSet({ motions: minimal }, RIG).cues)).toEqual(['idle']);
      const fallback = motionSet({ motions: ECHAN }, OTHER);
      expect(Object.keys(fallback.cues)).toEqual(['idle', 'happy_face', 'wink']);
      expect(warn).toHaveBeenCalledOnce();
      expect(() => motionSet({ motions: ECHAN, ownMotions: true }, OTHER)).toThrow();
    } finally {
      warn.mockRestore();
    }
  });
});
