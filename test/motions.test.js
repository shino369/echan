import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  MotionError,
  applyState,
  defaultState,
  loadMotionSet,
  mergeUserCues,
  minimalMotions,
  motionSet,
  stateParams,
  validateCue,
} from '../src/shared/motions.js';
import { RIG } from './support.js';

const SET = {
  schema: 1,
  idleClip: 'Idle',
  clipDurations: { Nod: 1.5 },
  looks: { user: [0, 0], away: [0.7, -0.3] },
  cues: {
    idle: { description: 'rest', look: 'cursor' },
    smile: { description: 'happy', expression: 'smile', duration: 3 },
    proud: {
      description: 'boast',
      expression: 'smug',
      clip: 'Nod',
      params: { ParamAngleZ: 5 },
      look: 'user',
      fade: 0.2,
      duration: 2,
    },
  },
  states: {
    outfit: {
      default: 'default',
      options: { default: { ParamOutfit: 0 }, shirt: { ParamOutfit: 1 } },
    },
    arms: { default: 'down', options: { down: { ParamArmPose: 0 }, up: { ParamArmPose: 1 } } },
    paws: {
      default: 'off',
      options: { off: { ParamPaws: 0 }, on: { ParamPaws: 1 } },
      requires: { on: { arms: 'up', outfit: 'shirt' } },
    },
  },
  tags: { '[優しく]': 'smile' },
  hooks: { stop: 'idle' },
};

const clone = () => structuredClone(SET);

describe('loadMotionSet', () => {
  it('normalizes cues, resolving clip names to runtime ids', () => {
    const set = loadMotionSet(SET, RIG);
    expect(set.idleClip).toBe('modifier:m29:x');
    expect(set.clipDurations).toEqual({ 'modifier:m31:x': 1.5 });
    expect(set.cues.proud).toEqual({
      name: 'proud',
      description: 'boast',
      expression: 'smug',
      clip: 'modifier:m31:x',
      params: { ParamAngleZ: 5 },
      look: 'user',
      fade: 0.2,
      duration: 2,
    });
    expect(set.cues.idle).toMatchObject({
      expression: null,
      clip: null,
      params: {},
      duration: 0,
      fade: 0.3,
    });
    expect(set.tags).toEqual({ '[優しく]': 'smile' });
    expect(set.hooks).toEqual({ stop: 'idle' });
  });

  it('accepts raw clip ids and works without optional sections', () => {
    const raw = {
      schema: 1,
      cues: { idle: { description: 'r' }, nod: { description: 'n', clip: 'modifier:m31:x' } },
    };
    const set = loadMotionSet(raw, RIG);
    expect(set.idleClip).toBeNull();
    expect(set.cues.nod.clip).toBe('modifier:m31:x');
    expect(set.states).toEqual({});
    expect(set.looks).toEqual({});
  });

  it('requires an idle cue and schema 1', () => {
    const raw = clone();
    delete (/** @type {any} */ (raw.cues).idle);
    expect(() => loadMotionSet(raw, RIG)).toThrow(/idle/);
    expect(() => loadMotionSet({ ...SET, schema: 2 }, RIG)).toThrow(/schema/);
    expect(() => loadMotionSet(null, RIG)).toThrow(/schema/);
  });

  it('names what is wrong in a cue', () => {
    const bad = (/** @type {any} */ spec) => {
      const raw = /** @type {any} */ (clone());
      raw.cues.bad = { description: 'x', ...spec };
      return () => loadMotionSet(raw, RIG);
    };
    expect(bad({ expression: 'cry' })).toThrow(/expression "cry".*smile, smug/);
    expect(bad({ clip: 'Dance' })).toThrow(/clip "Dance".*Idle, Nod/);
    expect(bad({ params: { ParamNope: 1 } })).toThrow(/parameter "ParamNope"/);
    expect(bad({ params: { ParamAngleZ: 40 } })).toThrow(/ParamAngleZ.*-15\.\.15/);
    expect(bad({ params: { ParamAngleZ: 'x' } })).toThrow(/ParamAngleZ/);
    expect(bad({ look: 'sky' })).toThrow(/look "sky".*cursor, user, away/);
    expect(bad({ duration: -1 })).toThrow(/duration/);
    expect(bad({ duration: 99 })).toThrow(/duration/);
    expect(bad({ fade: 9 })).toThrow(/fade/);
    expect(bad({ dance: true })).toThrow(/unknown key "dance"/);
    expect(bad({ description: 5 })).toThrow(/description/);
    const raw = /** @type {any} */ (clone());
    raw.cues['Bad Name'] = { description: 'x' };
    expect(() => loadMotionSet(raw, RIG)).toThrow(/cue name "Bad Name"/);
  });

  it('checks states, tags, hooks, looks, and the idle clip', () => {
    const raw = /** @type {any} */ (clone());
    raw.states.arms.default = 'sideways';
    expect(() => loadMotionSet(raw, RIG)).toThrow(/arms.*default "sideways"/);
    const raw2 = /** @type {any} */ (clone());
    raw2.states.paws.requires.on = { legs: 'up' };
    expect(() => loadMotionSet(raw2, RIG)).toThrow(/paws.*requires.*legs/);
    const raw3 = /** @type {any} */ (clone());
    raw3.states.paws.requires.on = { arms: 'sideways' };
    expect(() => loadMotionSet(raw3, RIG)).toThrow(/paws.*requires.*arms=sideways/);
    const raw4 = /** @type {any} */ (clone());
    raw4.states.arms.options.up = { ParamNope: 1 };
    expect(() => loadMotionSet(raw4, RIG)).toThrow(/ParamNope/);
    const raw5 = /** @type {any} */ (clone());
    raw5.states.paws.requires.gone = { arms: 'up' };
    expect(() => loadMotionSet(raw5, RIG)).toThrow(/paws.*requires.*gone/);
    expect(() => loadMotionSet({ ...SET, tags: { a: 'nope' } }, RIG)).toThrow(/tag "a".*nope/);
    expect(() => loadMotionSet({ ...SET, hooks: { stop: 'nope' } }, RIG)).toThrow(/hook "stop"/);
    expect(() => loadMotionSet({ ...SET, looks: { up: [2, 0] } }, RIG)).toThrow(/look "up"/);
    expect(() => loadMotionSet({ ...SET, idleClip: 'Dance' }, RIG)).toThrow(/idleClip/);
    expect(() => loadMotionSet({ ...SET, clipDurations: { Dance: 1 } }, RIG)).toThrow(
      /clipDurations/
    );
    expect(() => loadMotionSet({ ...SET, extra: 1 }, RIG)).toThrow(/unknown key "extra"/);
  });

  it('loads the shipped E-chan motion set against the real rig names', () => {
    const raw = JSON.parse(readFileSync(new URL('../motions.json', import.meta.url), 'utf8'));
    const echan = {
      clips: ['m29', 'm30', 'm31', 'm32', 'm33'],
      clipAliases: { Idle: 'm29', Blink: 'm30', Nod: 'm31', Shake: 'm32', Talk: 'm33' },
      expressions: 'smile sad angry surprised shy sleepy flustered teasing smug'.split(' '),
      parameters: [
        ...'AngleX AngleY BodyLean'
          .split(' ')
          .map((p) => ({ id: 'Param' + p, min: -30, max: 30, default: 0 })),
        { id: 'ParamAngleZ', min: -15, max: 15, default: 0 },
        ...'EyeLSmile EyeRSmile EarDroop EarTilt BrowLY BrowRY EyeLSquint EyeRSquint Tongue A MouthOpenY ArmPose Paws'
          .split(' ')
          .map((p) => ({ id: 'Param' + p, min: -1, max: 1, default: 0 })),
        { id: 'ParamEyeLOpen', min: 0, max: 2, default: 1 },
        { id: 'ParamOutfit', min: 0, max: 2, default: 0 },
      ],
    };
    const set = loadMotionSet(raw, echan);
    expect(Object.keys(set.cues).length).toBeGreaterThanOrEqual(20);
    expect(set.tags['[からかうように]']).toBe('teasing');
    // A wink shuts the eye like a blink; the smile-eye arc sits too high on this rig.
    expect(raw.cues.wink.params).toEqual({ ParamEyeLOpen: 0, ParamEyeLSmile: 0 });
  });
});

describe('validateCue', () => {
  it('validates one cue for define', () => {
    const ctx = { rig: RIG, looks: { user: [0, 0] } };
    expect(
      validateCue('wave', { description: 'wave', params: { ParamAngleZ: 3 } }, ctx).params
    ).toEqual({
      ParamAngleZ: 3,
    });
    expect(() => validateCue('wave', 'nope', ctx)).toThrow(MotionError);
  });
});

describe('states', () => {
  const set = loadMotionSet(SET, RIG);

  it('starts from each default', () => {
    expect(defaultState(set)).toEqual({ outfit: 'default', arms: 'down', paws: 'off' });
  });

  it('pulls in requirements and resets dependants whose requirement broke', () => {
    const on = applyState(set, defaultState(set), { paws: 'on' });
    expect(on).toEqual({ outfit: 'shirt', arms: 'up', paws: 'on' });
    expect(applyState(set, on, { arms: 'down' })).toEqual({
      outfit: 'shirt',
      arms: 'down',
      paws: 'off',
    });
    // An explicit change beats a pulled requirement, and the dependant then resets.
    expect(applyState(set, defaultState(set), { paws: 'on', arms: 'down' })).toEqual({
      outfit: 'shirt',
      arms: 'down',
      paws: 'off',
    });
  });

  it('rejects unknown groups and options with the valid ones', () => {
    expect(() => applyState(set, defaultState(set), { hat: 'on' })).toThrow(
      /state "hat".*outfit, arms, paws/
    );
    expect(() => applyState(set, defaultState(set), { arms: 'left' })).toThrow(
      /arms=left.*down, up/
    );
  });

  it('lists the parameters of a state', () => {
    expect(stateParams(set, { outfit: 'shirt', arms: 'up', paws: 'on' })).toEqual({
      ParamOutfit: 1,
      ParamArmPose: 1,
      ParamPaws: 1,
    });
  });
});

describe('mergeUserCues', () => {
  it('adds valid user cues and reports invalid ones', () => {
    const set = loadMotionSet(SET, RIG);
    const { set: merged, errors } = mergeUserCues(
      set,
      {
        cues: {
          wave: { description: 'w', params: { ParamAngleZ: 2 } },
          bad: { description: 'b', clip: 'X' },
        },
      },
      RIG
    );
    expect(merged.cues.wave.params).toEqual({ ParamAngleZ: 2 });
    expect(merged.cues.bad).toBeUndefined();
    expect(set.cues.wave).toBeUndefined();
    expect(errors).toEqual([expect.stringMatching(/bad.*clip "X"/)]);
  });

  it('ignores a file without cues', () => {
    const set = loadMotionSet(SET, RIG);
    expect(mergeUserCues(set, null, RIG).errors).toEqual([]);
  });
});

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
      looks: { user: [0, 0] },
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
      looks: { user: [0, 0] },
      cues: { idle: { description: 'rest, eyes on the cursor', look: 'cursor' } },
    });
  });
});

describe('motionSet', () => {
  it('enables a fixed look and all three tray outfits for Emma without a local motion file', () => {
    const emma = {
      ...OTHER,
      expressions: ['emma_B3_Lily', 'emma_C1_Nightfall', 'emma_D6_Nidone'],
      parameters: [...OTHER.parameters, { id: 'ParamOutfit', min: 0, max: 2, default: 0 }],
    };
    const set = loadMotionSet(minimalMotions(emma), emma);
    expect(set.looks.user).toEqual([0, 0]);
    expect(set.cues.idle.look).toBe('cursor');
    for (const [value, outfit] of ['lily', 'nightfall', 'nidone'].entries()) {
      expect(stateParams(set, applyState(set, defaultState(set), { outfit }))).toEqual({
        ParamOutfit: value,
      });
    }
    const noSlot = { ...emma, parameters: OTHER.parameters };
    expect(loadMotionSet(minimalMotions(noSlot), noSlot).states).toEqual({});
    expect(loadMotionSet(minimalMotions(OTHER), OTHER).states).toEqual({});
  });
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

  it('rejects oversized descriptions, invalid state names, and requires on defaults', () => {
    const base = { schema: 1, cues: { idle: { description: 'ok' } } };
    expect(() =>
      loadMotionSet({ ...base, cues: { idle: { description: 'x'.repeat(201) } } }, RIG)
    ).toThrow(/1\.\.200/);
    expect(() =>
      loadMotionSet({ ...base, states: { BadName: { default: 'a', options: { a: {} } } } }, RIG)
    ).toThrow(/state name/);
    expect(() =>
      loadMotionSet(
        { ...base, states: { ok: { default: 'BadOpt', options: { BadOpt: {} } } } },
        RIG
      )
    ).toThrow(/option/);
    expect(() =>
      loadMotionSet(
        {
          ...base,
          states: {
            a: { default: 'off', options: { off: {}, on: {} }, requires: { off: { b: 'on' } } },
            b: { default: 'off', options: { off: {}, on: {} } },
          },
        },
        RIG
      )
    ).toThrow(/default option .* cannot have requires/);
  });
});
