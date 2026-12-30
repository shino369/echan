import { describe, expect, it } from 'vitest';
import { emmaSpeech } from '../src/shared/emma-vowels.js';
import { BLINK, BREATH, GAZE, Mixer, compose } from '../src/shared/mixer.js';
import { loadMotionSet } from '../src/shared/motions.js';
import { parseCommand } from '../src/shared/protocol.js';
import { RIG } from './support.js';

const RAW = {
  schema: 1,
  idleClip: 'Idle',
  clipDurations: { Nod: 1 },
  looks: { user: [0, 0], away: [0.8, -0.4] },
  cues: {
    idle: { description: 'rest', look: 'cursor' },
    smile: {
      description: 'happy',
      expression: 'smile',
      params: { ParamAngleZ: 6 },
      fade: 0.5,
      duration: 2,
    },
    proud: { description: 'boast', expression: 'smug', clip: 'Nod', look: 'user', duration: 3 },
    hold: { description: 'stays', expression: 'smile' },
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
};

const RIG_WITH_MOUTH = {
  ...RIG,
  parameters: [
    ...RIG.parameters,
    { id: 'ParamAngleY', min: -30, max: 30, default: 0 },
    { id: 'ParamEyeBallX', min: -1, max: 1, default: 0 },
    { id: 'ParamMouthOpenY', min: 0, max: 1, default: 0 },
    { id: 'ParamA', min: 0, max: 1, default: 0 },
    { id: 'ParamI', min: 0, max: 1, default: 0 },
  ],
};

function setup() {
  const set = loadMotionSet(RAW, RIG_WITH_MOUTH);
  const mixer = new Mixer({ set, rig: RIG_WITH_MOUTH });
  const send = (/** @type {unknown} */ command) => {
    for (const op of parseCommand(command, { set: mixer.set, rig: RIG_WITH_MOUTH }).ops)
      mixer.apply(op);
  };
  /** Runs [seconds] in 1/60 s frames and returns the last frame. */
  const run = (/** @type {number} */ seconds, inputs = {}) => {
    let frame = mixer.tick(0, inputs);
    for (let t = 0; t < seconds - 1e-9; t += 1 / 60) frame = mixer.tick(1 / 60, inputs);
    return frame;
  };
  return { mixer, send, run };
}

describe('compose', () => {
  it('lays an upper value over a lower one by weight', () => {
    expect(compose(undefined, { value: 2, weight: 0.5 })).toEqual({ value: 2, weight: 0.5 });
    expect(compose({ value: 0, weight: 1 }, { value: 10, weight: 1 })).toEqual({
      value: 10,
      weight: 1,
    });
    const half = compose({ value: 0, weight: 1 }, { value: 10, weight: 0.5 });
    expect(half.weight).toBe(1);
    expect(half.value).toBeCloseTo(5);
    expect(compose({ value: 4, weight: 0 }, { value: 9, weight: 0 })).toEqual({
      value: 9,
      weight: 0,
    });
  });
});

describe('Mixer', () => {
  it('starts idle: state defaults, the idle clip, all behaviors, gaze at the cursor', () => {
    const { mixer, run } = setup();
    const first = mixer.tick(0, { cursor: [0.5, 0.5] });
    expect(first.base).toEqual({ ParamOutfit: 0, ParamArmPose: 0, ParamPaws: 0 });
    expect(first.play).toBe('modifier:m29:x');
    expect(first.behaviors).toBe(BLINK | GAZE);
    expect(first.overrides).toEqual({});
    const later = run(1, { cursor: [0.5, 0.5] });
    expect(later.play).toBeUndefined();
    expect(later.lookAt[0]).toBeCloseTo(0.5, 1);
    expect(mixer.state().cue).toBe('idle');
  });

  it('plays a cue: expression, faded overlay, then back to idle', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ cue: 'smile' });
    const start = mixer.tick(0);
    expect(start.expression).toBe('smile');
    expect(run(0.25).overrides.ParamAngleZ.weight).toBeCloseTo(0.5, 1);
    expect(run(0.5).overrides.ParamAngleZ).toEqual({ value: 6, weight: 1 });
    expect(mixer.state().cue).toBe('smile');
    const end = run(1.5);
    expect(mixer.state().cue).toBe('idle');
    expect(end.overrides.ParamAngleZ).toBeUndefined();
  });

  it('emits the expression change when a cue ends', () => {
    const { mixer, send } = setup();
    mixer.tick(0);
    send({ cue: 'smile', for: 0.5 });
    mixer.tick(0);
    /** @type {any[]} */
    const expressions = [];
    for (let i = 0; i < 60; i++) {
      const f = mixer.tick(1 / 60);
      if (f.expression !== undefined) expressions.push(f.expression);
    }
    expect(expressions).toEqual([null]);
  });

  it('plays a gesture clip and returns to the idle clip after it', () => {
    const { mixer, send } = setup();
    mixer.tick(0);
    send({ cue: 'proud' });
    expect(mixer.tick(0)).toMatchObject({ play: 'modifier:m31:x', expression: 'smug' });
    /** @type {any[]} */
    const plays = [];
    for (let i = 0; i < 90; i++) {
      const f = mixer.tick(1 / 60);
      if (f.play !== undefined) plays.push(f.play);
    }
    expect(plays).toEqual(['modifier:m29:x']);
  });

  it('queues cue lists and crossfades out a replaced cue', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ cues: ['smile', 'proud'] });
    expect(mixer.state().queue).toEqual(['proud']);
    run(2.1);
    expect(mixer.state().cue).toBe('proud');
    send({ cue: 'smile' });
    run(1);
    send({ cue: 'hold' });
    const f = mixer.tick(1 / 60);
    expect(f.overrides.ParamAngleZ.weight).toBeGreaterThan(0.9);
    expect(run(0.6).overrides.ParamAngleZ).toBeUndefined();
    expect(run(40)).toBeTruthy();
    expect(mixer.state().cue).toBe('hold');
  });

  it('looks where the cue or the look command says', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ look: 'away' });
    expect(run(1, { cursor: [-1, 1] }).lookAt[0]).toBeCloseTo(0.8, 1);
    send({ cue: 'proud' });
    expect(run(1).lookAt[0]).toBeCloseTo(0, 1);
    expect(mixer.state().look).toBe('user');
    send({ look: 'cursor' });
    run(3);
    expect(run(1, { cursor: [0.3, 0.2] }).lookAt[1]).toBeCloseTo(0.2, 1);
  });

  it('restores a saved valid look and ignores an unknown one', () => {
    const set = loadMotionSet(RAW, RIG);
    expect(new Mixer({ set, rig: RIG, look: 'away' }).state().look).toBe('away');
    expect(new Mixer({ set, rig: RIG, look: 'cursor' }).state().look).toBe('cursor');
    expect(new Mixer({ set, rig: RIG, look: 'unknown' }).state().look).toBe('cursor');
  });

  it('changes states with their requirements', () => {
    const { mixer, send } = setup();
    mixer.tick(0);
    send({ state: { paws: 'on' } });
    expect(mixer.tick(0).base).toEqual({ ParamOutfit: 1, ParamArmPose: 1, ParamPaws: 1 });
    expect(mixer.state().state).toEqual({ outfit: 'shirt', arms: 'up', paws: 'on' });
    mixer.setState({ outfit: 'default' });
    expect(mixer.state().state.paws).toBe('off');
  });

  it('holds direct params, fades them in, and releases them after hold', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ op: 'params', values: { ParamOutfit: 2, ParamAngleZ: 9 }, fade: 0.5, hold: 1 });
    expect(run(0.25).overrides.ParamAngleZ.weight).toBeCloseTo(0.5, 1);
    expect(run(0.5).overrides.ParamAngleZ).toEqual({ value: 9, weight: 1 });
    expect(mixer.state().held).toEqual(['ParamOutfit', 'ParamAngleZ']);
    expect(run(1).overrides.ParamAngleZ).toBeUndefined();
    expect(mixer.state().held).toEqual([]);
  });

  it('moves a held value smoothly to a new one', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ op: 'params', values: { ParamAngleZ: 0 }, fade: 0 });
    run(0.1);
    send({ op: 'params', values: { ParamAngleZ: 10 }, fade: 1 });
    const mid = run(0.5).overrides.ParamAngleZ;
    expect(mid.weight).toBe(1);
    expect(mid.value).toBeGreaterThan(2);
    expect(mid.value).toBeLessThan(8);
  });

  it('turns gaze off while a direct value holds a gaze parameter', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ op: 'params', values: { ParamAngleX: 20 }, fade: 0 });
    const f = run(0.1, { cursor: [1, 1] });
    expect(f.behaviors & GAZE).toBe(0);
    expect(f.lookAt).toEqual([0, 0]);
    send({ op: 'release', params: ['ParamAngleX'], fade: 0 });
    expect(run(0.1).behaviors & GAZE).toBe(GAZE);
  });

  it('releases all direct values with a fade', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ op: 'params', values: { ParamAngleZ: 5, ParamAngleY: 5 }, fade: 0 });
    run(0.1);
    send({ op: 'release', params: 'all', fade: 0.5 });
    expect(run(0.25).overrides.ParamAngleZ.weight).toBeCloseTo(0.5, 1);
    expect(run(0.5).overrides).toEqual({});
  });

  it('plays a timeline, loops it, and releases it at the end', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({
      op: 'timeline',
      tracks: {
        ParamAngleZ: [
          [0, 0],
          [1, 10, 'linear'],
        ],
      },
    });
    expect(run(0.5).overrides.ParamAngleZ.value).toBeCloseTo(5, 0);
    run(1);
    expect(run(0.5).overrides.ParamAngleZ).toBeUndefined();
    send({
      op: 'timeline',
      tracks: {
        ParamAngleZ: [
          [0, 0],
          [1, 10, 'linear'],
        ],
      },
      loop: true,
    });
    expect(run(1.5).overrides.ParamAngleZ.value).toBeCloseTo(5, 0);
    send({ op: 'params', values: { ParamAngleZ: 1 }, fade: 0 });
    expect(run(0.1).overrides.ParamAngleZ.value).toBe(1);
  });

  it('drives the mouth from speech and fades it after speech ends', () => {
    const { mixer, run } = setup();
    mixer.tick(0);
    const speaking = run(0.2, { speech: { open: 0.8, vowels: { ParamA: 0.9, ParamI: 0.1 } } });
    expect(speaking.overrides.ParamMouthOpenY).toEqual({ value: 0.8, weight: 1 });
    expect(speaking.overrides.ParamA.value).toBeCloseTo(0.9);
    expect(mixer.state().speaking).toBe(true);
    expect(run(0.08).overrides.ParamMouthOpenY.weight).toBeLessThan(1);
    expect(run(0.3).overrides.ParamMouthOpenY).toBeUndefined();
    expect(mixer.state().speaking).toBe(false);
  });

  describe('five-vowel speech', () => {
    const letters = [...'AIUEO'];
    const params = ['U', 'E', 'O', 'RoundU', 'RoundO'].map((name) => ({
      id: 'Param' + name,
      min: 0,
      max: 1,
      default: 0,
    }));
    const rig = { ...RIG_WITH_MOUTH, parameters: [...RIG_WITH_MOUTH.parameters, ...params] };
    const create = (mouth = ['ParamMouthOpenY']) =>
      new Mixer({ set: loadMotionSet(RAW, rig), rig, mouth });
    const pose = (mixer = create(), weights = [1, 0, 0, 0, 0], open = 1) => {
      const vowels = Object.fromEntries(letters.map((l, i) => ['Param' + l, weights[i]]));
      return mixer.tick(1 / 60, { speech: { open, vowels } }).overrides;
    };
    it('closes Emma’s jaw and vowel drawings together on quiet I and stream fade', () => {
      const mixer = new Mixer({ set: loadMotionSet(RAW, rig), rig, mapVowels: emmaSpeech });
      const i = [0, 1, 0, 0, 0];
      pose(mixer, i, 0.2);
      for (let n = 1; n < 30; n++) {
        const quiet = pose(mixer, i, 0.2);
        expect(quiet.ParamMouthOpenY.value).toBe(0);
        expect(quiet.ParamI.value).toBe(0);
      }
      expect(pose(mixer, i).ParamI.value).toBeCloseTo(1);
      for (let n = 0; n < 8; n++) {
        const fade = mixer.tick(1 / 60).overrides;
        const jaw = fade.ParamMouthOpenY.value * fade.ParamMouthOpenY.weight;
        expect(jaw === 0 || jaw >= 0.07).toBe(true);
        if (jaw === 0) expect(fade.ParamI.value).toBe(0);
      }
      mixer.hold('ParamMouthOpenY', 0, 0, null);
      const held = pose(mixer, i);
      expect(held.ParamMouthOpenY.value).toBe(0);
      expect(held.ParamI.value).toBe(0);
    });
    it('fades speech into the actual cue opening without a dip through zero', () => {
      const set = loadMotionSet(RAW, rig);
      set.cues.idle.params.ParamMouthOpenY = 0.08;
      const mixer = new Mixer({ set, rig, mapVowels: emmaSpeech });
      for (let i = 0; i < 80; i++) pose(mixer, [0, 1, 0, 0, 0]);
      for (let n = 1; n <= 9; n++) {
        const jaw = mixer.tick(1 / 60).overrides.ParamMouthOpenY;
        expect(jaw.value * jaw.weight).toBeCloseTo(0.2465 * (1 - n / 9) + (0.08 * n) / 9, 6);
      }
    });
    it('passes full speech through untouched for a rig with only two vowel controls', () => {
      const partial = new Mixer({
        set: loadMotionSet(RAW, RIG_WITH_MOUTH),
        rig: RIG_WITH_MOUTH,
        mapVowels: emmaSpeech,
      });
      expect(pose(partial, [0, 1, 0, 0, 0], 0.91).ParamMouthOpenY.value).toBe(0.91);
    });
    it('separates vowels even when the volume envelope saturates', () => {
      const mixer = create();
      const [a, i, u, e, o] = letters.map((l) =>
        pose(
          mixer,
          letters.map((k) => Number(l === k))
        )
      );
      const heights = [i, u, e, o, a].map((v) => v.ParamMouthOpenY.value);
      expect(heights[0]).toBeLessThan(0.35);
      expect(heights[4]).toBeGreaterThan(0.9);
      expect(heights).toEqual([...heights].sort((x, y) => x - y));
      expect(e.ParamMouthOpenY.value - i.ParamMouthOpenY.value).toBeGreaterThan(0.2);
      expect(o.ParamMouthOpenY.value - u.ParamMouthOpenY.value).toBeGreaterThan(0.25);
      expect(u.ParamRoundU.value).toBeCloseTo(1);
      expect(o.ParamRoundO.value).toBeCloseTo(1);
      expect(e.ParamRoundU.value).toBe(0);
    });
    it('keeps a strong vowel distinct while blending adjacent sounds continuously', () => {
      const mixer = create();
      const front = pose(mixer, [0.001, 0.435, 0.024, 0.016, 0.004], 0.98);
      expect(front.ParamI.value).toBeGreaterThan(0.85);
      expect(front.ParamMouthOpenY.value).toBeLessThan(0.35);
      const left = pose(mixer, [0, 0, 0.501, 0, 0.499]);
      const right = pose(mixer, [0, 0, 0.499, 0, 0.501]);
      expect(left.ParamU.value).toBeCloseTo(0.5, 1);
      expect(left.ParamRoundU.value).toBe(left.ParamU.value);
      expect(right.ParamRoundO.value).toBe(right.ParamO.value);
      expect(left.ParamMouthOpenY.value).toBeCloseTo(right.ParamMouthOpenY.value, 2);
    });
    it('retains loudness, fades uncertain shapes and leaves direct mouth control on top', () => {
      const mixer = create();
      const weak = pose(mixer, [0, 0.015, 0.01, 0, 0], 0.02);
      expect(weak.ParamI.value).toBeLessThan(0.05);
      expect(weak.ParamMouthOpenY.value).toBeLessThanOrEqual(0.02);
      const silent = pose(mixer, [0, 0, 0, 0, 0], 0);
      expect(silent.ParamMouthOpenY.value).toBe(0);
      expect(silent.ParamU.value).toBe(0);
      expect(pose(mixer, [1, 0, 0, 0, 0], 0.5).ParamMouthOpenY.value).toBeCloseTo(
        pose(mixer).ParamMouthOpenY.value / 2
      );
      mixer.hold('ParamMouthOpenY', 0.67, 0, null);
      expect(pose(mixer, [0, 1, 0, 0, 0]).ParamMouthOpenY.value).toBe(0.67);
    });
    it('leaves custom roles and volume-only input unchanged', () => {
      const mixer = create(['ParamAngleY']);
      expect(pose(mixer, [0, 1, 0, 0, 0], 0.91).ParamAngleY.value).toBe(0.91);
      expect(create().tick(0.1, { speech: { open: 0.8 } }).overrides.ParamMouthOpenY.value).toBe(
        0.8
      );
    });
  });

  it('lays direct values over cue overlays', () => {
    const { mixer, send, run } = setup();
    mixer.tick(0);
    send({ cue: 'smile' });
    send({ op: 'params', values: { ParamAngleZ: -10 }, fade: 0 });
    expect(run(0.6).overrides.ParamAngleZ).toEqual({ value: -10, weight: 1 });
  });

  it('applies expression, clip, behaviors, text, ui, and define ops', () => {
    const { mixer, send } = setup();
    mixer.tick(0);
    send({ op: 'expression', id: 'smug' });
    send({ op: 'clip', id: 'Nod' });
    send({ text: 'やっほー', for: 2 });
    expect(mixer.tick(0)).toMatchObject({
      expression: 'smug',
      play: 'modifier:m31:x',
      text: { text: 'やっほー', seconds: 2 },
    });
    send({ op: 'clip', id: null });
    expect(mixer.tick(0).play).toBeNull();
    send({ op: 'behaviors', blink: false, breath: false, idle: false });
    const off = mixer.tick(0);
    expect(off.behaviors).toBe(GAZE);
    expect(off.play).toBeNull();
    send({ op: 'behaviors', idle: true });
    expect(mixer.tick(0).play).toBe('modifier:m29:x');
    send({ op: 'ui', bubble: false });
    expect(mixer.state().ui).toEqual({ bubble: false, hooks: true, mute: false });
    send({ op: 'define', cue: 'wave', spec: { description: 'w', params: { ParamAngleZ: 3 } } });
    expect(mixer.set.cues.wave.params).toEqual({ ParamAngleZ: 3 });
    send({ cue: 'wave' });
    expect(mixer.state().cue).toBe('wave');
  });

  it('keeps the idle clip off when idle is disabled and a gesture ends', () => {
    const { mixer, send } = setup();
    mixer.tick(0);
    send({ op: 'behaviors', idle: false });
    mixer.tick(0);
    send({ cue: 'proud' });
    mixer.tick(0);
    /** @type {any[]} */
    const plays = [];
    for (let i = 0; i < 90; i++) {
      const f = mixer.tick(1 / 60);
      if (f.play !== undefined) plays.push(f.play);
    }
    expect(plays).toEqual([null]);
  });

  it('drives ParamBreath itself and never the runtime BREATH behavior', () => {
    const rig = {
      ...RIG_WITH_MOUTH,
      parameters: [...RIG_WITH_MOUTH.parameters, { id: 'ParamBreath', min: 0, max: 1, default: 0 }],
    };
    const mixer = new Mixer({ set: loadMotionSet(RAW, rig), rig });
    let f = mixer.tick(0);
    for (let i = 0; i < 144; i++) f = mixer.tick(1 / 60);
    expect(f.base.ParamBreath).toBeCloseTo(1, 1);
    expect(f.behaviors & BREATH).toBe(0);
    mixer.apply({ kind: 'behaviors', changes: { breath: false } });
    expect(mixer.tick(1).base.ParamBreath).toBe(0);
  });

  it('accepts restored ui and state', () => {
    const set = loadMotionSet(RAW, RIG_WITH_MOUTH);
    const mixer = new Mixer({
      set,
      rig: RIG_WITH_MOUTH,
      state: { arms: 'up' },
      ui: { bubble: false },
    });
    expect(mixer.state()).toMatchObject({
      state: { arms: 'up', paws: 'off' },
      ui: { bubble: false, hooks: true },
    });
    expect(mixer.state().behaviors).toEqual({ blink: true, breath: true, idle: true });
  });

  it('survives a model without an idle clip', () => {
    const set = loadMotionSet({ ...RAW, idleClip: undefined }, RIG_WITH_MOUTH);
    const mixer = new Mixer({ set, rig: RIG_WITH_MOUTH });
    expect(mixer.tick(0).play).toBeUndefined();
  });
});

describe('hook cues', () => {
  const HOOKED = {
    ...RAW,
    cues: {
      ...RAW.cues,
      focus: { description: 'working', look: 'away', duration: 6 },
      worried: { description: 'oops', expression: 'smug', duration: 3 },
      surprised: { description: 'alert', expression: 'smile', look: 'user', duration: 2 },
    },
    hooks: {
      pre_tool: 'focus',
      post_tool_error: 'worried',
      approval: 'surprised',
      stop: 'idle',
    },
  };
  function hooked() {
    const set = loadMotionSet(HOOKED, RIG_WITH_MOUTH);
    const mixer = new Mixer({ set, rig: RIG_WITH_MOUTH });
    const hook = (/** @type {string} */ event) => {
      const [op] = parseCommand({ hook: event }, { set, rig: RIG_WITH_MOUTH }).ops;
      return mixer.apply(op).note;
    };
    const wait = (/** @type {number} */ s, inputs = {}) => {
      for (let t = 0; t < s - 1e-9; t += 1 / 60) mixer.tick(1 / 60, inputs);
    };
    return { mixer, hook, wait };
  }

  it('plays the mapped cue and skips events without one', () => {
    const { mixer, hook } = hooked();
    expect(hook('pre_tool')).toBe('hook pre_tool: focus');
    expect(mixer.state().cue).toBe('focus');
    expect(hook('post_tool')).toBe('hook post_tool: no cue');
  });

  it('keeps focus going while tools run, without restarting it', () => {
    const { mixer, hook, wait } = hooked();
    hook('pre_tool');
    wait(5);
    expect(hook('pre_tool')).toBe('hook pre_tool: focus');
    wait(5);
    expect(mixer.state().cue).toBe('focus');
    expect(mixer.active.t).toBeGreaterThan(5);
  });

  it('rate-limits to one cue per 2 s, except stop', () => {
    const { mixer, hook, wait } = hooked();
    hook('pre_tool');
    wait(0.5);
    expect(hook('post_tool_error')).toBe('hook post_tool_error: skipped (rate limit)');
    wait(2);
    expect(hook('post_tool_error')).toBe('hook post_tool_error: worried');
    expect(hook('stop')).toBe('hook stop: idle');
    expect(mixer.state().cue).toBe('idle');
  });

  it('plays an approval cue right after pre_tool, without the rate limit', () => {
    const { mixer, hook, wait } = hooked();
    expect(hook('pre_tool')).toBe('hook pre_tool: focus');
    wait(0.2);
    expect(hook('approval')).toBe('hook approval: surprised');
    expect(mixer.state().cue).toBe('surprised');
  });

  it('leaves a cue an agent asked for alone on pre_tool', () => {
    const { mixer, hook } = hooked();
    mixer.apply(parseCommand({ cue: 'smile' }, { set: mixer.set, rig: RIG_WITH_MOUTH }).ops[0]);
    expect(hook('pre_tool')).toBe('hook pre_tool: skipped (busy with smile)');
    expect(mixer.state().cue).toBe('smile');
  });

  it('does nothing while she speaks or when hooks are off', () => {
    const { mixer, hook, wait } = hooked();
    wait(0.1, { speech: { open: 0.5 } });
    expect(hook('pre_tool')).toBe('hook pre_tool: skipped (speaking)');
    wait(1);
    mixer.apply({ kind: 'ui', changes: { hooks: false } });
    expect(hook('stop')).toBe('hook stop: skipped (hooks off)');
  });
});
