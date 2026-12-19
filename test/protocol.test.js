import { describe, expect, it, test } from 'vitest';
import { loadMotionSet } from '../src/shared/motions.js';
import { LIMITS, parseCommand } from '../src/shared/protocol.js';
import { RIG } from './support.js';

const set = loadMotionSet(
  {
    schema: 1,
    idleClip: 'Idle',
    looks: { user: [0, 0] },
    cues: {
      idle: { description: 'rest', look: 'cursor' },
      smile: { description: 'happy', expression: 'smile', duration: 3 },
    },
    states: {
      arms: { default: 'down', options: { down: { ParamArmPose: 0 }, up: { ParamArmPose: 1 } } },
    },
    tags: { '[甘えるように]': 'smile' },
  },
  RIG
);
const ctx = { set, rig: RIG };
const parse = (/** @type {unknown} */ c) => parseCommand(c, ctx);

describe('cue level', () => {
  it('parses a cue, a cue list, a state change, a look, and a text line', () => {
    expect(parse({ cue: 'smile' }).ops).toEqual([{ kind: 'cue', cue: set.cues.smile, seconds: 3 }]);
    expect(parse({ cue: 'smile', for: 1.5 }).ops[0]).toMatchObject({ seconds: 1.5 });
    expect(
      parse({ cues: ['smile', 'idle'] }).ops.map((o) => /** @type {any} */ (o).cue.name)
    ).toEqual(['smile', 'idle']);
    expect(parse({ cues: ['smile', 'idle'] }).ops[1]).toMatchObject({ then: true });
    expect(parse({ state: { arms: 'up' } }).ops).toEqual([
      { kind: 'state', changes: { arms: 'up' } },
    ]);
    expect(parse({ look: 'user' }).ops).toEqual([{ kind: 'look', look: 'user' }]);
    expect(parse({ look: 'cursor' }).ops).toEqual([{ kind: 'look', look: 'cursor' }]);
    expect(parse({ text: 'こんにちは' }).ops).toEqual([
      { kind: 'text', text: 'こんにちは', seconds: 4 },
    ]);
    expect(parse({ text: 'a', for: 10 }).ops[0]).toMatchObject({ seconds: 10 });
  });

  it('plays the cue of a voice tag with a text line, and ignores unknown tags', () => {
    expect(parse({ text: 'ねえ', tag: '[甘えるように]', for: 2 }).ops).toEqual([
      { kind: 'cue', cue: set.cues.smile, seconds: 3 },
      { kind: 'text', text: 'ねえ', seconds: 2 },
    ]);
    expect(parse({ text: 'ねえ', tag: '[叫ぶ]' }).ops).toEqual([
      { kind: 'text', text: 'ねえ', seconds: 4 },
    ]);
    expect(() => parse({ text: 'ねえ', tag: 3 })).toThrow(/tag must be a voice tag/);
  });

  it('explains what to send instead', () => {
    expect(() => parse({ cue: 'dance' })).toThrow(/unknown cue "dance".*idle, smile/);
    expect(() => parse({ cue: 'smile', for: 0.1 })).toThrow(/for/);
    expect(() => parse({ cues: [] })).toThrow(/cues/);
    expect(() => parse({ cues: Array(5).fill('smile') })).toThrow(/cues/);
    expect(() => parse({ state: { arms: 'left' } })).toThrow(/arms=left.*down, up/);
    expect(() => parse({ state: 'up' })).toThrow(/state/);
    expect(() => parse({ look: 'sky' })).toThrow(/look "sky".*cursor, user/);
    expect(() => parse({ text: '' })).toThrow(/text/);
    expect(() => parse({ text: 'x'.repeat(LIMITS.textChars + 1) })).toThrow(/text/);
    expect(() => parse({ cue: 'smile', mood: 1 })).toThrow(/unknown key "mood"/);
    expect(() => parse({})).toThrow(/Send one of/);
    expect(() => parse('smile')).toThrow(/JSON object/);
    expect(() => parse({ op: 'dance' })).toThrow(/unknown op "dance".*params/);
  });
});

describe('direct level', () => {
  it('parses params, clamping to the rig ranges and reporting it', () => {
    const { ops, notes } = parse({
      op: 'params',
      values: { ParamAngleX: 45, ParamAngleZ: 3 },
      hold: 2,
    });
    expect(ops).toEqual([
      { kind: 'params', values: { ParamAngleX: 30, ParamAngleZ: 3 }, fade: 0.25, hold: 2 },
    ]);
    expect(notes).toEqual(['ParamAngleX clamped to 30 (range -30..30)']);
    expect(
      parse({ op: 'params', values: { ParamAngleX: 1 }, hold: null, fade: 0 }).ops[0]
    ).toMatchObject({
      hold: null,
      fade: 0,
    });
    expect(parse({ op: 'params', values: { ParamAngleX: 1 } }).ops[0]).toMatchObject({
      hold: null,
    });
  });

  it('rejects bad params', () => {
    expect(() => parse({ op: 'params', values: { ParamNope: 1 } })).toThrow(/ParamNope.*echan rig/);
    expect(() => parse({ op: 'params', values: { ParamAngleX: 'a' } })).toThrow(/ParamAngleX/);
    expect(() => parse({ op: 'params', values: {} })).toThrow(/values/);
    expect(() => parse({ op: 'params', values: { ParamAngleX: 1 }, hold: -1 })).toThrow(/hold/);
    expect(() => parse({ op: 'params', values: { ParamAngleX: 1 }, fade: 5 })).toThrow(/fade/);
  });

  it('parses a timeline with sorted keys', () => {
    const { ops } = parse({
      op: 'timeline',
      tracks: {
        ParamAngleX: [
          [0, 0],
          [0.5, 40, 'easeOut'],
          [1, 0],
        ],
      },
      loop: true,
    });
    expect(ops).toEqual([
      {
        kind: 'timeline',
        tracks: {
          ParamAngleX: [
            [0, 0],
            [0.5, 30, 'easeOut'],
            [1, 0],
          ],
        },
        duration: 1,
        loop: true,
      },
    ]);
    expect(
      parse({ op: 'timeline', tracks: { ParamAngleX: [[0, 1]] }, duration: 2 }).ops[0]
    ).toMatchObject({
      duration: 2,
      loop: false,
    });
  });

  it('rejects bad timelines', () => {
    const tl = (/** @type {any} */ extra) => () => parse({ op: 'timeline', ...extra });
    expect(tl({ tracks: {} })).toThrow(/tracks/);
    expect(tl({ tracks: { ParamAngleX: [] } })).toThrow(/ParamAngleX.*keys/);
    expect(
      tl({
        tracks: {
          ParamAngleX: [
            [1, 0],
            [0.5, 1],
          ],
        },
      })
    ).toThrow(/increasing/);
    expect(tl({ tracks: { ParamAngleX: [[0, 0, 'bounce']] } })).toThrow(/easing "bounce".*linear/);
    expect(tl({ tracks: { ParamAngleX: [[0, 'x']] } })).toThrow(/\[time, value/);
    expect(tl({ tracks: { ParamAngleX: [[LIMITS.timelineSeconds + 1, 0]] } })).toThrow(/seconds/);
    expect(tl({ tracks: { ParamNope: [[0, 0]] } })).toThrow(/ParamNope/);
    expect(
      tl({
        tracks: { ParamAngleX: Array.from({ length: LIMITS.keys + 1 }, (_, i) => [i / 100, 0]) },
      })
    ).toThrow(/keys/);
    expect(tl({ tracks: { ParamAngleX: [[0, 0]] }, duration: 0 })).toThrow(/duration/);
  });

  it('parses release, expression, clip, behaviors, ui', () => {
    expect(parse({ op: 'release', params: 'all' }).ops).toEqual([
      { kind: 'release', params: 'all', fade: 0.3 },
    ]);
    expect(parse({ op: 'release', params: ['ParamAngleX'], fade: 1 }).ops[0]).toMatchObject({
      params: ['ParamAngleX'],
      fade: 1,
    });
    expect(parse({ op: 'expression', id: 'smug' }).ops).toEqual([
      { kind: 'expression', id: 'smug' },
    ]);
    expect(parse({ op: 'expression', id: null }).ops).toEqual([{ kind: 'expression', id: null }]);
    expect(parse({ op: 'clip', id: 'Nod' }).ops).toEqual([{ kind: 'clip', id: 'modifier:m31:x' }]);
    expect(parse({ op: 'clip', id: null }).ops).toEqual([{ kind: 'clip', id: null }]);
    expect(parse({ op: 'behaviors', blink: false, idle: true }).ops).toEqual([
      { kind: 'behaviors', changes: { blink: false, idle: true } },
    ]);
    expect(parse({ op: 'ui', bubble: false }).ops).toEqual([
      { kind: 'ui', changes: { bubble: false } },
    ]);
  });

  it('rejects bad release, expression, clip, behaviors, ui', () => {
    expect(() => parse({ op: 'release', params: ['ParamNope'] })).toThrow(/ParamNope/);
    expect(() => parse({ op: 'release', params: 'some' })).toThrow(/release/);
    expect(() => parse({ op: 'expression', id: 'cry' })).toThrow(/cry.*smile, smug/);
    expect(() => parse({ op: 'clip', id: 'Dance' })).toThrow(/Dance.*Idle, Nod/);
    expect(() => parse({ op: 'behaviors', blink: 'yes' })).toThrow(/blink/);
    expect(() => parse({ op: 'behaviors' })).toThrow(/behaviors/);
    expect(() => parse({ op: 'ui', bubble: 1 })).toThrow(/bubble/);
    expect(() => parse({ op: 'ui', theme: true })).toThrow(/unknown key "theme"/);
  });

  it('parses define with a validated cue', () => {
    const { ops } = parse({
      op: 'define',
      cue: 'wave',
      spec: { description: 'w', expression: 'smile' },
      save: true,
    });
    expect(ops).toEqual([
      {
        kind: 'define',
        cue: expect.objectContaining({ name: 'wave', expression: 'smile' }),
        save: true,
      },
    ]);
    expect(parse({ op: 'define', cue: 'wave', spec: { description: 'w' } }).ops[0]).toMatchObject({
      save: false,
    });
    expect(() => parse({ op: 'define', cue: 'idle', spec: { description: 'w' } })).toThrow(/idle/);
    expect(() =>
      parse({ op: 'define', cue: 'wave', spec: { description: 'w', clip: 'X' } })
    ).toThrow(/clip "X"/);
  });
});

describe('batch', () => {
  it('flattens a batch and its notes', () => {
    const { ops, notes } = parse({
      batch: [{ cue: 'smile' }, { op: 'params', values: { ParamAngleX: -99 } }],
    });
    expect(ops.map((o) => o.kind)).toEqual(['cue', 'params']);
    expect(notes).toHaveLength(1);
  });

  it('limits batches and refuses nesting', () => {
    expect(() => parse({ batch: [] })).toThrow(/batch/);
    expect(() => parse({ batch: Array(LIMITS.batch + 1).fill({ cue: 'smile' }) })).toThrow(/batch/);
    expect(() => parse({ batch: [{ batch: [{ cue: 'smile' }] }] })).toThrow(/nested/);
    expect(() => parse({ batch: [{ cue: 'smile' }], cue: 'smile' })).toThrow(/unknown key "cue"/);
    expect(() => parse({ batch: [{ cue: 'nope' }] })).toThrow(/batch\[0\].*nope/);
  });
});

describe('hook events', () => {
  it('accepts the kyoten hook events', () => {
    for (const event of ['pre_tool', 'post_tool', 'post_tool_error', 'stop', 'approval'])
      expect(parse({ hook: event }).ops).toEqual([{ kind: 'hook', event }]);
  });

  it('refuses other events and keys', () => {
    expect(() => parse({ hook: 'session_start' })).toThrow(/pre_tool, post_tool/);
    expect(() => parse({ hook: 'stop', cue: 'smile' })).toThrow(/unknown key/);
  });
});

describe('names inherited from Object', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
    it(`refuses "${name}" as a cue, state, or clip`, () => {
      expect(() => parse({ cue: name })).toThrow(/unknown cue/);
      expect(() => parse({ cues: [name] })).toThrow(/unknown cue/);
      expect(() => parse({ state: { [name]: 'up' } })).toThrow(/unknown state/);
      expect(() => parse({ state: { arms: name } })).toThrow(/unknown option/);
      expect(() => parse({ op: 'clip', id: name })).toThrow(/unknown clip/);
    });
  }

  it('lists rig.clips when clipAliases is empty', () => {
    const noAliasRig = { ...RIG, clipAliases: {} };
    expect(() => parseCommand({ op: 'clip', id: 'nope' }, { set, rig: noAliasRig })).toThrow(
      /unknown clip/
    );
    expect(parseCommand({ op: 'clip', id: RIG.clips[0] }, { set, rig: noAliasRig }).ops).toEqual([
      { kind: 'clip', id: RIG.clips[0] },
    ]);
  });

  test('includes an unaliased motion in the fix when named motions also exist', () => {
    const rig = { ...RIG, clips: ['Idle#1', 'Idle#0'], clipAliases: { Idle: 'Idle#0' } };
    expect(() => parseCommand({ op: 'clip', id: 'missing' }, { set, rig })).toThrow(
      /Use one of: Idle, Idle#1 or null/
    );
  });

  test('addresses a previously imported motion shadowed by a group alias', () => {
    const rig = { ...RIG, clips: ['Idle', 'Idle#1'], clipAliases: { Idle: 'Idle#1' } };
    expect(parseCommand({ op: 'clip', id: 'Idle' }, { set, rig }).ops).toEqual([
      { kind: 'clip', id: 'Idle#1' },
    ]);
    expect(parseCommand({ op: 'clip', id: 'raw:Idle' }, { set, rig }).ops).toEqual([
      { kind: 'clip', id: 'Idle' },
    ]);
    expect(() => parseCommand({ op: 'clip', id: 'missing' }, { set, rig })).toThrow(/raw:Idle/);
  });
});
