import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MotionError,
  applyState,
  defaultState,
  loadMotionSet,
  mergeUserCues,
  stateParams,
  validateCue,
} from '../src/shared/motions.js';

/** A small rig like E-chan's rig.json. */
export const RIG = {
  clips: ['modifier:m29:x', 'modifier:m31:x'],
  clipAliases: { Idle: 'modifier:m29:x', Nod: 'modifier:m31:x' },
  expressions: ['smile', 'smug'],
  hitAreas: ['HitAreaHead'],
  parameters: [
    { id: 'ParamAngleX', min: -30, max: 30, default: 0 },
    { id: 'ParamAngleZ', min: -15, max: 15, default: 0 },
    { id: 'ParamOutfit', min: 0, max: 2, default: 0 },
    { id: 'ParamArmPose', min: 0, max: 1, default: 0 },
    { id: 'ParamPaws', min: 0, max: 1, default: 0 },
  ],
};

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
