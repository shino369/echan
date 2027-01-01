// The motion set (motions.json): cues, persistent states, gaze targets, and the tag and hook maps,
// checked against the rig so every name a model may send is known before it is sent.

/** An authoring or protocol error with the valid values, so a caller can fix it in one retry. */
export class MotionError extends Error {
  /** @type {string} the problem without the fix */
  error;
  /** @type {string | undefined} how to fix it, usually the valid values */
  fix;

  /** @param {string} message @param {string} [fix] */
  constructor(message, fix) {
    // The fix is part of the message too: a small model may read only the message.
    super(fix ? `${message}. ${fix}` : message);
    this.error = message;
    this.fix = fix;
  }
}

/**
 * @typedef {{ id: string, min: number, max: number, default: number }} ParameterRange
 * @typedef {{
 *   clips: string[], clipAliases?: Record<string, string>, expressions: string[],
 *   hitAreas?: string[], parameters: ParameterRange[]
 * }} Rig
 * @typedef {{
 *   name: string, description: string, expression: string | null, clip: string | null,
 *   params: Record<string, number>, look: string | null, fade: number, duration: number
 * }} Cue
 * @typedef {{
 *   default: string, options: Record<string, Record<string, number>>,
 *   requires: Record<string, Record<string, string>>
 * }} StateGroup
 * @typedef {{
 *   idleClip: string | null, clipDurations: Record<string, number>,
 *   looks: Record<string, [number, number]>, cues: Record<string, Cue>,
 *   states: Record<string, StateGroup>, tags: Record<string, string>, hooks: Record<string, string>
 * }} MotionSet
 */

const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const CUE_KEYS = ['description', 'expression', 'clip', 'params', 'look', 'fade', 'duration'];
const SET_KEYS = [
  'schema',
  'idleClip',
  'clipDurations',
  'looks',
  'cues',
  'states',
  'tags',
  'hooks',
];
export const MAX_DURATION = 30;

/**
 * Refuses any key of [obj] outside [allowed], naming [where] when given.
 * @param {Record<string, unknown>} obj @param {string[]} allowed @param {string} [where]
 */
export function onlyKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      const message = `${where ? `${where}: ` : ''}unknown key "${key}"`;
      throw new MotionError(message, `Use: ${allowed.join(', ')}`);
    }
  }
}

/** A plain JSON object (not null, not an array). @param {unknown} x @returns {x is Record<string, any>} */
export const isObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Resolves a clip name (model3 motion group) or raw runtime id. @param {Rig} rig @param {string} clip */
export function resolveClip(rig, clip) {
  const aliases = rig.clipAliases ?? {};
  if (Object.hasOwn(aliases, clip)) return aliases[clip];
  if (rig.clips.includes(clip)) return clip;
  if (typeof clip === 'string' && clip.startsWith('raw:')) {
    return shadowedClips(rig).get(clip) ?? null;
  }
  return null;
}

/** Alternate addresses for raw ids shadowed by aliases. @param {Rig} rig */
function shadowedClips(rig) {
  const aliases = rig.clipAliases ?? {};
  const used = new Set([...Object.keys(aliases), ...rig.clips]);
  const addresses = new Map();
  for (const id of rig.clips) {
    if (!Object.hasOwn(aliases, id) || aliases[id] === id) continue;
    let address = `raw:${id}`;
    while (used.has(address)) address += '#';
    used.add(address);
    addresses.set(address, id);
  }
  return addresses;
}

/** Returns a reference that resolves back to the runtime clip id. @param {Rig} rig @param {string | null} id */
export function clipReference(rig, id) {
  if (id !== null && resolveClip(rig, id) !== id) {
    for (const [reference, clip] of shadowedClips(rig)) {
      if (clip === id) return reference;
    }
  }
  return id;
}

/** Group aliases and raw ids for motions without an alias. @param {Rig} rig */
export function clipChoices(rig) {
  const aliases = rig.clipAliases ?? {};
  const aliased = new Set(Object.values(aliases));
  return [
    ...Object.keys(aliases),
    ...rig.clips.filter((id) => !aliased.has(id) && !Object.hasOwn(aliases, id)),
    ...shadowedClips(rig).keys(),
  ];
}

/**
 * Checks parameter values against the rig ranges.
 * @param {unknown} params @param {Rig} rig @param {string} where
 * @returns {Record<string, number>}
 */
export function checkParams(params, rig, where) {
  if (!isObject(params)) throw new MotionError(`${where}: params must be an object`);
  /** @type {Record<string, number>} */
  const out = {};
  for (const [id, value] of Object.entries(/** @type {object} */ (params))) {
    const range = rig.parameters.find((p) => p.id === id);
    if (!range) {
      throw new MotionError(`${where}: unknown parameter "${id}"`, 'List them: echan rig');
    }
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < range.min ||
      value > range.max
    ) {
      throw new MotionError(`${where}: ${id} must be a number in ${range.min}..${range.max}`);
    }
    out[id] = value;
  }
  return out;
}

/**
 * Validates one cue spec (from motions.json or a `define` command).
 * @param {string} name
 * @param {unknown} spec
 * @param {{ rig: Rig, looks: Record<string, unknown> }} ctx
 * @returns {Cue}
 */
export function validateCue(name, spec, { rig, looks }) {
  const where = `cue "${name}"`;
  if (!NAME.test(name)) {
    throw new MotionError(`cue name "${name}" must be lowercase letters, digits, or _ (≤ 32)`);
  }
  if (!isObject(spec)) throw new MotionError(`${where} must be an object`);
  const s = /** @type {Record<string, any>} */ (spec);
  onlyKeys(s, CUE_KEYS, where);
  if (typeof s.description !== 'string' || !s.description) {
    throw new MotionError(`${where}: description must be a non-empty string`);
  }
  const description = s.description.replace(/[\r\n\t\0]+/g, ' ').trim();
  if (!description || description.length > 200) {
    throw new MotionError(`${where}: description must be 1..200 characters`);
  }
  const expression = s.expression ?? null;
  if (expression !== null && !rig.expressions.includes(expression)) {
    throw new MotionError(
      `${where}: unknown expression "${expression}"`,
      `Use one of: ${rig.expressions.join(', ')}`
    );
  }
  let clip = null;
  if (s.clip != null) {
    clip = resolveClip(rig, s.clip);
    if (!clip)
      throw new MotionError(
        `${where}: unknown clip "${s.clip}"`,
        `Use one of: ${clipChoices(rig).join(', ')}`
      );
  }
  const look = s.look ?? null;
  const lookNames = ['cursor', ...Object.keys(looks)];
  if (look !== null && !lookNames.includes(look)) {
    throw new MotionError(
      `${where}: unknown look "${look}"`,
      `Use one of: ${lookNames.join(', ')}`
    );
  }
  const duration = s.duration ?? 0;
  if (typeof duration !== 'number' || !(duration >= 0 && duration <= MAX_DURATION)) {
    throw new MotionError(`${where}: duration must be 0..${MAX_DURATION} seconds (0 holds)`);
  }
  const fade = s.fade ?? 0.3;
  if (typeof fade !== 'number' || !(fade >= 0 && fade <= 2)) {
    throw new MotionError(`${where}: fade must be 0..2 seconds`);
  }
  return {
    name,
    description,
    expression,
    clip,
    params: checkParams(s.params ?? {}, rig, where),
    look,
    fade,
    duration,
  };
}

/**
 * A motion set any rig can play, for a brought-in model without its own motions.json: an idle
 * cue that follows the cursor, the Idle clip when the rig names one, and one cue per expression.
 * @param {Rig} rig
 */
export function minimalMotions(rig) {
  /** @type {Record<string, unknown>} */
  const cues = { idle: { description: 'rest, eyes on the cursor', look: 'cursor' } };
  for (const expression of rig.expressions) {
    const name = expression
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_')
      .replace(/^[^a-z]+/, '')
      .slice(0, 32);
    if (NAME.test(name) && !cues[name]) {
      cues[name] = { description: `the ${expression} expression`, expression, duration: 3 };
    }
  }
  // Exports without motions.json still need a stationary target to turn cursor tracking off.
  // Recognize Emma by her authored outfit switches, independent of the import folder name.
  const outfit = rig.parameters.find((p) => p.id === 'ParamOutfit');
  const wardrobe =
    outfit &&
    outfit.min <= 0 &&
    outfit.max >= 2 &&
    ['emma_B3_Lily', 'emma_C1_Nightfall', 'emma_D6_Nidone'].every((name) =>
      rig.expressions.includes(name)
    );
  return {
    schema: 1,
    ...(resolveClip(rig, 'Idle') && { idleClip: 'Idle' }),
    looks: { user: [0, 0] },
    ...(wardrobe && {
      states: {
        outfit: {
          default: 'lily',
          options: {
            lily: { ParamOutfit: 0 },
            nightfall: { ParamOutfit: 1 },
            nidone: { ParamOutfit: 2 },
          },
        },
      },
    }),
    cues,
  };
}

/**
 * The model's own motions.json; else E-chan's, when this rig can play it; else a minimal set.
 * @param {{ motions: unknown, ownMotions?: boolean }} config @param {Rig} rig
 */
export function motionSet(config, rig) {
  try {
    return loadMotionSet(config.motions, rig);
  } catch (error) {
    if (config.ownMotions) throw error;
    console.warn(
      `motions.json does not fit this model (${/** @type {Error} */ (error).message}); using a minimal set`
    );
    return loadMotionSet(minimalMotions(rig), rig);
  }
}

/**
 * @param {unknown} raw parsed motions.json
 * @param {Rig} rig
 * @returns {MotionSet}
 */
export function loadMotionSet(raw, rig) {
  if (!isObject(raw) || /** @type {any} */ (raw).schema !== 1) {
    throw new MotionError('motions.json needs "schema": 1');
  }
  const r = /** @type {Record<string, any>} */ (raw);
  onlyKeys(r, SET_KEYS, 'motions.json');

  /** @type {Record<string, [number, number]>} */
  const looks = {};
  for (const [name, xy] of Object.entries(r.looks ?? {})) {
    const ok =
      Array.isArray(xy) &&
      xy.length === 2 &&
      xy.every((v) => typeof v === 'number' && Math.abs(v) <= 1);
    if (!ok || !NAME.test(name))
      throw new MotionError(`look "${name}" must be [x, y] with each in -1..1`);
    looks[name] = /** @type {[number, number]} */ (xy);
  }

  /** @type {Record<string, Cue>} */
  const cues = {};
  for (const [name, spec] of Object.entries(r.cues ?? {}))
    cues[name] = validateCue(name, spec, { rig, looks });
  if (!cues.idle) throw new MotionError('motions.json needs an "idle" cue (the resting state)');

  let idleClip = null;
  if (r.idleClip != null) {
    idleClip = resolveClip(rig, r.idleClip);
    if (!idleClip)
      throw new MotionError(
        `idleClip "${r.idleClip}" is not a clip`,
        `Use one of: ${clipChoices(rig).join(', ')}`
      );
  }
  /** @type {Record<string, number>} */
  const clipDurations = {};
  for (const [clip, seconds] of Object.entries(r.clipDurations ?? {})) {
    const id = resolveClip(rig, clip);
    if (!id || typeof seconds !== 'number' || seconds <= 0) {
      throw new MotionError(`clipDurations: "${clip}" must be a clip with seconds > 0`);
    }
    clipDurations[id] = seconds;
  }

  const states = loadStates(r.states ?? {}, rig);
  const cueNames = Object.keys(cues).join(', ');
  /** @param {Record<string, unknown>} map @param {string} kind */
  const cueMap = (map, kind) => {
    /** @type {Record<string, string>} */
    const out = {};
    for (const [key, cue] of Object.entries(map)) {
      if (typeof cue !== 'string' || !Object.hasOwn(cues, cue)) {
        throw new MotionError(
          `${kind} "${key}" maps to unknown cue "${cue}"`,
          `Use one of: ${cueNames}`
        );
      }
      out[key] = cue;
    }
    return out;
  };
  return {
    idleClip,
    clipDurations,
    looks,
    cues,
    states,
    tags: cueMap(r.tags ?? {}, 'tag'),
    hooks: cueMap(r.hooks ?? {}, 'hook'),
  };
}

/** @param {Record<string, any>} raw @param {Rig} rig @returns {Record<string, StateGroup>} */
function loadStates(raw, rig) {
  /** @type {Record<string, StateGroup>} */
  const states = {};
  for (const [group, spec] of Object.entries(raw)) {
    if (!NAME.test(group)) {
      throw new MotionError(`state name "${group}" must be lowercase letters, digits, or _ (≤ 32)`);
    }
    /** @type {Record<string, Record<string, number>>} */
    const options = {};
    for (const [option, params] of Object.entries(spec.options ?? {})) {
      if (!NAME.test(option)) {
        throw new MotionError(
          `state ${group}: option "${option}" must be lowercase letters, digits, or _ (≤ 32)`
        );
      }
      options[option] = checkParams(params, rig, `state ${group}=${option}`);
    }
    if (typeof spec.default !== 'string' || !Object.hasOwn(options, spec.default)) {
      throw new MotionError(`state ${group}: default "${spec.default}" is not an option`);
    }
    states[group] = { default: spec.default, options, requires: spec.requires ?? {} };
  }
  for (const [group, spec] of Object.entries(states)) {
    for (const [option, needs] of Object.entries(spec.requires)) {
      if (!Object.hasOwn(spec.options, option))
        throw new MotionError(`state ${group}: requires names unknown option "${option}"`);
      if (option === spec.default) {
        throw new MotionError(`state ${group}: default option "${option}" cannot have requires`);
      }
      for (const [other, value] of Object.entries(needs)) {
        if (!Object.hasOwn(states, other))
          throw new MotionError(`state ${group}: requires unknown state "${other}"`);
        if (typeof value !== 'string' || !Object.hasOwn(states[other].options, value)) {
          throw new MotionError(`state ${group}: requires unknown option ${other}=${value}`);
        }
      }
    }
  }
  return states;
}

/** @param {MotionSet} set @returns {Record<string, string>} */
export function defaultState(set) {
  return Object.fromEntries(Object.entries(set.states).map(([g, s]) => [g, s.default]));
}

/**
 * Applies [changes] to [current]: requirements of the new options are pulled in first, explicit
 * changes win over them, then any option whose requirement no longer holds resets to its default.
 * @param {MotionSet} set
 * @param {Record<string, string>} current
 * @param {Record<string, string>} changes
 */
export function applyState(set, current, changes) {
  const groups = Object.keys(set.states);
  for (const [group, option] of Object.entries(changes)) {
    if (!Object.hasOwn(set.states, group))
      throw new MotionError(`unknown state "${group}"`, `Use one of: ${groups.join(', ')}`);
    if (typeof option !== 'string' || !Object.hasOwn(set.states[group].options, option)) {
      const valid = Object.keys(set.states[group].options).join(', ');
      throw new MotionError(`unknown option ${group}=${option}`, `Use one of: ${valid}`);
    }
  }
  const next = { ...current };
  for (const [group, option] of Object.entries(changes))
    Object.assign(next, set.states[group].requires[option]);
  Object.assign(next, changes);
  const maxPasses = Object.keys(set.states).length + 1;
  for (let pass = 0, changed = true; changed && pass < maxPasses; pass++) {
    changed = false;
    for (const [group, spec] of Object.entries(set.states)) {
      const needs = spec.requires[next[group]] ?? {};
      if (
        next[group] !== spec.default &&
        Object.entries(needs).some(([other, value]) => next[other] !== value)
      ) {
        next[group] = spec.default;
        changed = true;
      }
    }
  }
  return next;
}

/** @param {MotionSet} set @param {Record<string, string>} state @returns {Record<string, number>} */
export function stateParams(set, state) {
  return Object.assign({}, ...Object.entries(state).map(([g, o]) => set.states[g].options[o]));
}

/**
 * Adds the cues of motions.user.json (saved by `define`) to a copy of [set].
 * @param {MotionSet} set @param {unknown} user @param {Rig} rig
 */
export function mergeUserCues(set, user, rig) {
  /** @type {string[]} */
  const errors = [];
  const cues = { ...set.cues };
  for (const [name, spec] of Object.entries(/** @type {any} */ (user)?.cues ?? {})) {
    try {
      cues[name] = validateCue(name, spec, { rig, looks: set.looks });
    } catch (error) {
      errors.push(/** @type {Error} */ (error).message);
    }
  }
  return { set: { ...set, cues }, errors };
}
