// The control protocol: validates one JSON command (or a batch) from the CLI and turns it into
// normalized ops for the controller. Cue-level commands use only names from the motion set;
// direct-level commands (`op`) reach every rig parameter, clamped to its range.
import { MotionError, applyState, validateCue } from './motions.js';
import { EASINGS, timelineDuration } from './timeline.js';

export const LIMITS = {
  batch: 32,
  cues: 4,
  textChars: 200,
  tracks: 80,
  keys: 256,
  timelineSeconds: 60,
  holdSeconds: 600,
};

/**
 * @typedef {import('./motions.js').MotionSet} MotionSet
 * @typedef {import('./motions.js').Rig} Rig
 * @typedef {import('./motions.js').Cue} Cue
 * @typedef {import('./timeline.js').Key} Key
 * @typedef {(
 *   | { kind: 'cue', cue: Cue, seconds: number, then?: true }
 *   | { kind: 'state', changes: Record<string, string> }
 *   | { kind: 'look', look: string }
 *   | { kind: 'text', text: string, seconds: number }
 *   | { kind: 'params', values: Record<string, number>, fade: number, hold: number | null }
 *   | { kind: 'timeline', tracks: Record<string, Key[]>, duration: number, loop: boolean }
 *   | { kind: 'release', params: 'all' | string[], fade: number }
 *   | { kind: 'expression', id: string | null }
 *   | { kind: 'clip', id: string | null }
 *   | { kind: 'behaviors', changes: Record<string, boolean> }
 *   | { kind: 'ui', changes: Record<string, boolean> }
 *   | { kind: 'define', cue: Cue, save: boolean }
 *   | { kind: 'hook', event: string }
 * )} Op
 * @typedef {{ set: MotionSet, rig: Rig }} Context
 */

const OPS = ['params', 'timeline', 'release', 'expression', 'clip', 'behaviors', 'define', 'ui'];
const CUE_FORMS = ['cue', 'cues', 'state', 'look', 'text', 'hook', 'op', 'batch'];
/** kyoten hook events; `motions.json` `hooks` maps them to cues. */
export const HOOK_EVENTS = ['pre_tool', 'post_tool', 'post_tool_error', 'stop'];

/** @param {unknown} x */
const isObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);

/** @param {Record<string, unknown>} obj @param {string[]} allowed */
function onlyKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key))
      throw new MotionError(`unknown key "${key}"`, `Use: ${allowed.join(', ')}`);
  }
}

/** @param {unknown} x @param {number} min @param {number} max */
const inRange = (x, min, max) =>
  typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max;

/** @param {unknown} value @param {string} name @param {number} min @param {number} max @param {number} fallback */
function seconds(value, name, min, max, fallback) {
  if (value === undefined) return fallback;
  if (!inRange(value, min, max)) throw new MotionError(`${name} must be ${min}..${max} seconds`);
  return /** @type {number} */ (value);
}

/** @param {Context} ctx @param {unknown} name */
function cueNamed(ctx, name) {
  const cue =
    typeof name === 'string' && Object.hasOwn(ctx.set.cues, name) ? ctx.set.cues[name] : undefined;
  if (!cue) {
    throw new MotionError(
      `unknown cue "${name}"`,
      `Use one of: ${Object.keys(ctx.set.cues).join(', ')}`
    );
  }
  return cue;
}

/** @param {Context} ctx @param {string} id */
function rangeOf(ctx, id) {
  const range = ctx.rig.parameters.find((p) => p.id === id);
  if (!range) throw new MotionError(`unknown parameter "${id}"`, 'List them: echan rig');
  return range;
}

/**
 * Clamps a direct value to its parameter range, noting when it did.
 * @param {Context} ctx @param {string} id @param {unknown} value @param {string[]} notes
 */
function clampParam(ctx, id, value, notes) {
  const range = rangeOf(ctx, id);
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new MotionError(`${id} must be a number`);
  const v = Math.min(range.max, Math.max(range.min, value));
  if (v !== value) notes.push(`${id} clamped to ${v} (range ${range.min}..${range.max})`);
  return v;
}

/** @param {Context} ctx @param {Record<string, any>} c @param {string[]} notes @returns {Op[]} */
function parseCueForm(ctx, c, notes) {
  // `define` carries a `cue` key too, so an op is checked first.
  if ('op' in c) return parseOp(ctx, c, notes);
  if ('cue' in c) {
    onlyKeys(c, ['cue', 'for']);
    const cue = cueNamed(ctx, c.cue);
    return [{ kind: 'cue', cue, seconds: seconds(c.for, 'for', 0.3, 30, cue.duration) }];
  }
  if ('cues' in c) {
    onlyKeys(c, ['cues', 'for']);
    if (!Array.isArray(c.cues) || c.cues.length === 0 || c.cues.length > LIMITS.cues) {
      throw new MotionError(`cues must list 1..${LIMITS.cues} cue names`);
    }
    return c.cues.map((/** @type {unknown} */ name, /** @type {number} */ i) => {
      const cue = cueNamed(ctx, name);
      const seconds_ = seconds(c.for, 'for', 0.3, 30, cue.duration);
      // The first replaces the current cue; the rest queue after it.
      return i === 0
        ? { kind: 'cue', cue, seconds: seconds_ }
        : { kind: 'cue', cue, seconds: seconds_, then: true };
    });
  }
  if ('state' in c) {
    onlyKeys(c, ['state']);
    if (!isObject(c.state)) throw new MotionError('state must be an object such as {"arms": "up"}');
    applyState(ctx.set, {}, c.state);
    return [{ kind: 'state', changes: c.state }];
  }
  if ('look' in c) {
    onlyKeys(c, ['look']);
    const looks = ['cursor', ...Object.keys(ctx.set.looks)];
    if (!looks.includes(c.look))
      throw new MotionError(`unknown look "${c.look}"`, `Use one of: ${looks.join(', ')}`);
    return [{ kind: 'look', look: c.look }];
  }
  if ('text' in c) {
    onlyKeys(c, ['text', 'for', 'tag']);
    if (typeof c.text !== 'string' || !c.text.trim() || c.text.length > LIMITS.textChars) {
      throw new MotionError(`text must be 1..${LIMITS.textChars} characters`);
    }
    if (c.tag !== undefined && typeof c.tag !== 'string') {
      throw new MotionError('tag must be a voice tag such as "[優しく]"');
    }
    /** @type {Op[]} */
    const ops = [{ kind: 'text', text: c.text, seconds: seconds(c.for, 'for', 0.5, 30, 4) }];
    // A voice tag plays its cue with the line, as a spoken chunk would; unknown tags add nothing.
    const tagged = c.tag && Object.hasOwn(ctx.set.tags, c.tag) ? ctx.set.tags[c.tag] : null;
    if (tagged) {
      const cue = cueNamed(ctx, tagged);
      ops.unshift({ kind: 'cue', cue, seconds: cue.duration });
    }
    return ops;
  }
  if ('hook' in c) {
    onlyKeys(c, ['hook']);
    if (!HOOK_EVENTS.includes(c.hook))
      throw new MotionError(
        `unknown hook event "${c.hook}"`,
        `Use one of: ${HOOK_EVENTS.join(', ')}`
      );
    return [{ kind: 'hook', event: c.hook }];
  }
  return parseOp(ctx, c, notes);
}

/** @param {Context} ctx @param {Record<string, any>} c @param {string[]} notes @returns {Op[]} */
function parseOp(ctx, c, notes) {
  if (!('op' in c)) {
    throw new MotionError(
      'nothing to do',
      `Send one of: ${CUE_FORMS.map((k) => `{"${k}": …}`).join(', ')}`
    );
  }
  switch (c.op) {
    case 'params': {
      onlyKeys(c, ['op', 'values', 'fade', 'hold']);
      if (!isObject(c.values) || Object.keys(c.values).length === 0) {
        throw new MotionError('params needs values such as {"ParamAngleX": 10}');
      }
      /** @type {Record<string, number>} */
      const values = {};
      for (const [id, v] of Object.entries(c.values)) values[id] = clampParam(ctx, id, v, notes);
      const hold =
        c.hold === undefined || c.hold === null
          ? null
          : seconds(c.hold, 'hold', 0.1, LIMITS.holdSeconds, 0);
      return [{ kind: 'params', values, fade: seconds(c.fade, 'fade', 0, 2, 0.25), hold }];
    }
    case 'timeline':
      return [parseTimeline(ctx, c, notes)];
    case 'release': {
      onlyKeys(c, ['op', 'params', 'fade']);
      const params = c.params;
      if (params !== 'all' && !(Array.isArray(params) && params.length > 0)) {
        throw new MotionError('release params must be "all" or a list of parameter ids');
      }
      if (params !== 'all') for (const id of params) rangeOf(ctx, id);
      return [{ kind: 'release', params, fade: seconds(c.fade, 'fade', 0, 2, 0.3) }];
    }
    case 'expression': {
      onlyKeys(c, ['op', 'id']);
      if (c.id !== null && !ctx.rig.expressions.includes(c.id)) {
        throw new MotionError(
          `unknown expression "${c.id}"`,
          `Use one of: ${ctx.rig.expressions.join(', ')} or null`
        );
      }
      return [{ kind: 'expression', id: c.id }];
    }
    case 'clip': {
      onlyKeys(c, ['op', 'id']);
      if (c.id === null) return [{ kind: 'clip', id: null }];
      const aliases = ctx.rig.clipAliases ?? {};
      const id = aliases[c.id] ?? (ctx.rig.clips.includes(c.id) ? c.id : null);
      if (!id) {
        throw new MotionError(
          `unknown clip "${c.id}"`,
          `Use one of: ${Object.keys(aliases).join(', ')} or null`
        );
      }
      return [{ kind: 'clip', id }];
    }
    case 'behaviors':
    case 'ui': {
      const keys = c.op === 'behaviors' ? ['blink', 'breath', 'idle'] : ['bubble', 'hooks', 'mute'];
      onlyKeys(c, ['op', ...keys]);
      const changes = Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'op'));
      if (Object.keys(changes).length === 0)
        throw new MotionError(`${c.op} needs one of: ${keys.join(', ')}`);
      for (const [k, v] of Object.entries(changes)) {
        if (typeof v !== 'boolean') throw new MotionError(`${c.op} ${k} must be true or false`);
      }
      return [{ kind: c.op, changes }];
    }
    case 'define': {
      onlyKeys(c, ['op', 'cue', 'spec', 'save']);
      if (c.cue === 'idle') throw new MotionError('the idle cue cannot be redefined');
      const cue = validateCue(String(c.cue), c.spec, { rig: ctx.rig, looks: ctx.set.looks });
      return [{ kind: 'define', cue, save: c.save === true }];
    }
    default:
      throw new MotionError(`unknown op "${c.op}"`, `Use one of: ${OPS.join(', ')}`);
  }
}

/** @param {Context} ctx @param {Record<string, any>} c @param {string[]} notes @returns {Op} */
function parseTimeline(ctx, c, notes) {
  onlyKeys(c, ['op', 'tracks', 'duration', 'loop']);
  const entries = isObject(c.tracks) ? Object.entries(c.tracks) : [];
  if (entries.length === 0 || entries.length > LIMITS.tracks) {
    throw new MotionError(`timeline needs 1..${LIMITS.tracks} tracks`);
  }
  /** @type {Record<string, Key[]>} */
  const tracks = {};
  for (const [id, keys] of entries) {
    if (!Array.isArray(keys) || keys.length === 0 || keys.length > LIMITS.keys) {
      throw new MotionError(`track ${id} needs 1..${LIMITS.keys} keys`);
    }
    let last = -1;
    tracks[id] = keys.map((key) => {
      if (
        !Array.isArray(key) ||
        !inRange(key[0], 0, LIMITS.timelineSeconds) ||
        typeof key[1] !== 'number'
      ) {
        throw new MotionError(
          `track ${id}: each key is [time, value, easing?] with time 0..${LIMITS.timelineSeconds} seconds`
        );
      }
      if (key[0] <= last) throw new MotionError(`track ${id}: key times must be increasing`);
      last = key[0];
      if (key[2] !== undefined && !EASINGS.includes(key[2])) {
        throw new MotionError(
          `track ${id}: unknown easing "${key[2]}"`,
          `Use one of: ${EASINGS.join(', ')}`
        );
      }
      const value = clampParam(ctx, id, key[1], notes);
      return /** @type {Key} */ (key[2] === undefined ? [key[0], value] : [key[0], value, key[2]]);
    });
  }
  const duration = seconds(
    c.duration,
    'duration',
    0.05,
    LIMITS.timelineSeconds,
    timelineDuration(tracks) || 0.05
  );
  return { kind: 'timeline', tracks, duration, loop: c.loop === true };
}

/**
 * @param {unknown} command parsed JSON
 * @param {Context} ctx
 * @returns {{ ops: Op[], notes: string[] }}
 */
export function parseCommand(command, ctx) {
  if (!isObject(command)) throw new MotionError('send a JSON object, such as {"cue": "smile"}');
  const c = /** @type {Record<string, any>} */ (command);
  /** @type {string[]} */
  const notes = [];
  if (!('batch' in c)) return { ops: parseCueForm(ctx, c, notes), notes };
  onlyKeys(c, ['batch']);
  if (!Array.isArray(c.batch) || c.batch.length === 0 || c.batch.length > LIMITS.batch) {
    throw new MotionError(`batch must hold 1..${LIMITS.batch} commands`);
  }
  /** @type {Op[]} */
  const ops = [];
  c.batch.forEach((/** @type {unknown} */ item, /** @type {number} */ i) => {
    if (isObject(item) && 'batch' in /** @type {object} */ (item)) {
      throw new MotionError('a batch cannot be nested');
    }
    try {
      const parsed = parseCommand(item, ctx);
      ops.push(...parsed.ops);
      notes.push(...parsed.notes);
    } catch (error) {
      const e = /** @type {MotionError} */ (error);
      throw new MotionError(`batch[${i}]: ${e.error}`, e.fix);
    }
  });
  return { ops, notes };
}
