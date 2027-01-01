// The layer mixer: turns protocol ops and per-frame inputs (cursor, speech) into what the player
// needs each frame. Pure, so the whole control model is unit-tested without WebGL.
//
// Layers, low to high (docs/avatar.md §5):
//   1 states       base values (setParameter), persistent
//   2 cue overlay  overrides, faded in and out with the cue (and crossfaded when replaced)
//   4 speech       mouth overrides while audio plays
//   5 direct       params and timelines, until released
// The runtime's own Idle clip, expressions, blink, breath, and gaze sit under the overrides.
import { applyState, defaultState, stateParams } from './motions.js';
import { breathValue } from './procedural.js';
import { sampleTrack } from './timeline.js';

export const BLINK = 1;
export const BREATH = 2;
export const GAZE = 4;

/** Parameters the runtime's gaze adds to after overrides; holding one turns gaze off. */
const GAZE_PARAMS = /^Param(Angle[XYZ]|EyeBall[XY]|BodyAngle[XYZ])$/;
const SPEECH_FADE = 0.15;
// Jaw travel at full volume for each vowel. The renderer only applies this
// mapping to a standard jaw with five independent, normalized vowel controls.
const VOWEL_OPEN = { ParamA: 1, ParamI: 0.23, ParamU: 0.33, ParamE: 0.5, ParamO: 0.78 };
const VOWELS = /** @type {(keyof typeof VOWEL_OPEN)[]} */ (Object.keys(VOWEL_OPEN));

/** Preserve the analyser's timing and volume, but don't let a loud I or U
 * open the jaw as far as A. Cubing the smoothed weights emphasizes the
 * leading vowel without snapping to a winner between sounds.
 * @param {Speech} speech @returns {Speech} */
function articulate(speech) {
  const { open, vowels } = speech;
  if (!vowels || !VOWELS.every((id) => Number.isFinite(vowels[id]))) return speech;
  const shaped = { ...vowels };
  let sum = 0,
    peak = 0;
  for (const id of VOWELS) {
    peak = Math.max(peak, vowels[id]);
    shaped[id] = vowels[id] ** 3;
    sum += shaped[id];
  }
  // A faint formant at the end of a syllable must not become a full pose.
  const confidence = Math.min(1, peak / 0.42, open / 0.12);
  const gain = sum > 0 ? confidence / sum : 0;
  let jaw = 0.35 * (1 - confidence);
  for (const id of VOWELS) {
    shaped[id] *= gain;
    jaw += shaped[id] * VOWEL_OPEN[id];
  }
  shaped.ParamRoundU = shaped.ParamU;
  shaped.ParamRoundO = shaped.ParamO;
  return { open: open * jaw, vowels: shaped };
}
const LOOK_TIME = 0.15;
const DEFAULT_RELEASE = 0.3;
/** Hook cues come at most this often (stop excepted). */
const HOOK_GAP = 2;

/**
 * @typedef {import('./motions.js').MotionSet} MotionSet
 * @typedef {import('./motions.js').Rig} Rig
 * @typedef {import('./motions.js').Cue} Cue
 * @typedef {import('./protocol.js').Op} Op
 * @typedef {{ value: number, weight: number }} Weighted
 * @typedef {{
 *   base: Record<string, number>, overrides: Record<string, Weighted>, lookAt: [number, number],
 *   behaviors: number, play?: string | null, expression?: string | null,
 *   text?: { text: string, seconds: number }
 * }} Frame
 * @typedef {{ open: number, vowels?: Record<string, number>, minOpen?:number }} Speech
 * @typedef {{ cursor?: [number, number], speech?: Speech | null }} Inputs
 * @typedef {{ tracks: Record<string, import('./timeline.js').Key[]>, duration: number, loop: boolean, t: number }} Timeline
 * @typedef {{
 *   from: number, to: number, weight0: number, fade: number, t: number, hold: number | null,
 *   timeline?: Timeline, release?: { from: Weighted, fade: number, t: number }, out: Weighted
 * }} Direct
 */

/**
 * Lays [upper] over [lower] like alpha compositing: the runtime blends one override per
 * parameter with what is under it, so stacked layers merge into one value and weight.
 * @param {Weighted | undefined} lower
 * @param {Weighted} upper
 * @returns {Weighted}
 */
export function compose(lower, upper) {
  if (!lower) return { ...upper };
  const weight = lower.weight + upper.weight - lower.weight * upper.weight;
  if (weight <= 0) return { value: upper.value, weight: 0 };
  const value =
    (lower.value * lower.weight * (1 - upper.weight) + upper.value * upper.weight) / weight;
  return { value, weight };
}

export class Mixer {
  /**
   * @param {{ set: MotionSet, rig: Rig, mouth?: string[], state?: Record<string, string>, ui?: Record<string, boolean>, look?: string,
   *   mapVowels?: (speech: Speech, dt: number, previous: Speech|null) => Speech }} options
   */
  constructor({
    set,
    rig,
    mouth = ['ParamMouthOpenY'],
    state = {},
    ui = {},
    look,
    mapVowels = articulate,
  }) {
    this.set = set;
    this.rig = rig;
    this.mouth = mouth;
    this.mapVowels = mapVowels;
    this.vowelJaw =
      mouth.length === 1 &&
      mouth[0] === 'ParamMouthOpenY' &&
      [...mouth, ...VOWELS].every((id) =>
        rig.parameters.some((p) => p.id === id && p.min === 0 && p.max === 1 && p.default === 0)
      );
    /** @type {Record<string, string>} */
    this.states = defaultState(set);
    try {
      this.states = applyState(set, this.states, state);
    } catch {
      // A saved state from an older motion set: keep the defaults.
    }
    this.ui = { bubble: true, hooks: true, mute: false, ...ui };
    this.flags = { blink: true, breath: true, idle: true };
    const validLook =
      look === 'cursor' || (typeof look === 'string' && Object.hasOwn(set.looks, look));
    this.baseLook = validLook ? look : (set.cues.idle.look ?? 'cursor');
    /** @type {[number, number]} */
    this.lookAt = [0, 0];
    /** @type {[number, number]} */
    this.cursor = [0, 0];
    this.active = { cue: set.cues.idle, t: 0, seconds: 0 };
    /** @type {{ cue: Cue, seconds: number }[]} */
    this.queue = [];
    /** @type {{ params: Record<string, number>, weight: number, fade: number }[]} */
    this.fading = [];
    /** @type {Map<string, Direct>} */
    this.direct = new Map();
    this.breathTime = 0;
    this.speechWeight = 0;
    this.time = 0;
    this.lastHook = -Infinity;
    /** @type {Speech | null} */
    this.lastSpeech = null;
    /** @type {{ left: number } | null} */
    this.gesture = null;
    /** @type {Partial<Pick<Frame, 'play' | 'expression' | 'text'>>} */
    this.events = set.idleClip ? { play: set.idleClip } : {};
    /** @type {string | null} */
    this.expression = set.cues.idle.expression;
  }

  /** The current weight of the active cue's overlay. */
  overlayWeight() {
    const { cue, t, seconds } = this.active;
    const fadeIn = cue.fade > 0 ? Math.min(1, t / cue.fade) : 1;
    const fadeOut = seconds > 0 && cue.fade > 0 ? Math.min(1, (seconds - t) / cue.fade) : 1;
    return Math.max(0, Math.min(fadeIn, fadeOut));
  }

  /** @param {Cue} cue @param {number} seconds */
  startCue(cue, seconds) {
    const weight = this.overlayWeight();
    if (weight > 0 && Object.keys(this.active.cue.params).length > 0) {
      this.fading.push({ params: this.active.cue.params, weight, fade: this.active.cue.fade });
    }
    this.active = { cue, t: 0, seconds };
    this.expression = cue.expression;
    this.events.expression = cue.expression;
    if (cue.clip) {
      this.events.play = cue.clip;
      this.gesture = { left: this.set.clipDurations[cue.clip] ?? (seconds || 2) };
    }
  }

  /** @param {Record<string, string>} changes */
  setState(changes) {
    this.states = applyState(this.set, this.states, changes);
  }

  /**
   * Applies one parsed op. Returns the cue a `define` op added, so the caller can save it.
   * @param {Op} op
   * @returns {{ defined?: Cue, save?: boolean, note?: string }}
   */
  apply(op) {
    switch (op.kind) {
      case 'cue':
        if (op.then) this.queue.push({ cue: op.cue, seconds: op.seconds });
        else {
          this.queue = [];
          this.startCue(op.cue, op.seconds);
        }
        break;
      case 'state':
        this.setState(op.changes);
        break;
      case 'look':
        this.baseLook = op.look;
        break;
      case 'text':
        this.events.text = { text: op.text, seconds: op.seconds };
        break;
      case 'params':
        for (const [id, to] of Object.entries(op.values)) this.hold(id, to, op.fade, op.hold);
        break;
      case 'timeline': {
        const timeline = { tracks: op.tracks, duration: op.duration, loop: op.loop, t: 0 };
        for (const id of Object.keys(op.tracks)) {
          const value = sampleTrack(op.tracks[id], 0);
          this.direct.set(id, {
            from: value,
            to: value,
            weight0: 1,
            fade: 0,
            t: 0,
            hold: null,
            timeline,
            out: { value, weight: 1 },
          });
        }
        break;
      }
      case 'release':
        for (const [id, entry] of this.direct) {
          if (op.params === 'all' || op.params.includes(id)) this.release(entry, op.fade);
        }
        break;
      case 'expression':
        this.expression = op.id;
        this.events.expression = op.id;
        break;
      case 'clip':
        this.events.play = op.id;
        this.gesture =
          op.id && this.set.clipDurations[op.id] ? { left: this.set.clipDurations[op.id] } : null;
        break;
      case 'behaviors':
        if (op.changes.idle !== undefined && op.changes.idle !== this.flags.idle) {
          this.events.play = op.changes.idle ? this.set.idleClip : null;
        }
        Object.assign(this.flags, op.changes);
        break;
      case 'ui':
        Object.assign(this.ui, op.changes);
        break;
      case 'define':
        this.set = { ...this.set, cues: { ...this.set.cues, [op.cue.name]: op.cue } };
        return { defined: op.cue, save: op.save };
      case 'hook':
        return { note: `hook ${op.event}: ${this.hook(op.event)}` };
    }
    return {};
  }

  /**
   * A kyoten hook event: plays its mapped cue unless hooks are off, she is speaking (voice tags
   * lead then), another cue is playing (pre_tool), or one came less than 2 s ago. A repeat of the
   * playing cue extends it instead of restarting it. `stop` and `approval` are never rate-limited:
   * an approval prompt follows pre_tool at once and must still show. Returns what happened.
   * @param {string} event
   */
  hook(event) {
    if (!this.ui.hooks) return 'skipped (hooks off)';
    const name = this.set.hooks[event];
    if (!name) return 'no cue';
    if (this.speechWeight > 0) return 'skipped (speaking)';
    const cue = this.set.cues[name];
    const active = this.active.cue.name;
    if (event !== 'stop' && event !== 'approval') {
      if (active === name) {
        if (this.active.seconds > 0) this.active.seconds = this.active.t + cue.duration;
        this.lastHook = this.time;
        return name;
      }
      if (this.time - this.lastHook < HOOK_GAP) return 'skipped (rate limit)';
      if (event === 'pre_tool' && active !== 'idle') return `skipped (busy with ${active})`;
    }
    this.queue = [];
    this.startCue(cue, cue.duration);
    this.lastHook = this.time;
    return name;
  }

  /** @param {string} id @param {number} to @param {number} fade @param {number | null} hold */
  hold(id, to, fade, hold) {
    const prev = this.direct.get(id);
    const from = prev && prev.out.weight > 0 ? prev.out : { value: to, weight: 0 };
    this.direct.set(id, {
      from: from.value,
      to,
      weight0: from.weight,
      fade,
      t: 0,
      hold,
      out: from,
    });
  }

  /** @param {Direct} entry @param {number} fade */
  release(entry, fade) {
    entry.release = { from: { ...entry.out }, fade, t: 0 };
  }

  /**
   * Advances [dt] seconds and returns the frame to apply before the runtime update.
   * @param {number} dt
   * @param {Inputs} [inputs]
   * @returns {Frame}
   */
  tick(dt, inputs = {}) {
    if (inputs.cursor) this.cursor = inputs.cursor;
    this.time += dt;
    this.advanceCue(dt);

    /** @type {Record<string, Weighted>} */
    const overrides = {};
    /** @param {string} id @param {Weighted} w */
    const lay = (id, w) => {
      if (w.weight > 0) overrides[id] = compose(overrides[id], w);
    };

    this.fading = this.fading.filter((f) => (f.weight -= f.fade > 0 ? dt / f.fade : 1) > 0);
    for (const f of this.fading)
      for (const [id, value] of Object.entries(f.params)) lay(id, { value, weight: f.weight });
    const overlay = this.overlayWeight();
    for (const [id, value] of Object.entries(this.active.cue.params))
      lay(id, { value, weight: overlay });

    if (inputs.speech) {
      this.lastSpeech = this.vowelJaw
        ? this.mapVowels(inputs.speech, dt, this.speechWeight > 0 ? this.lastSpeech : null)
        : inputs.speech;
      this.speechWeight = 1;
    } else {
      this.speechWeight = Math.max(0, this.speechWeight - dt / SPEECH_FADE);
    }
    // Evaluate direct controls first so speech knows when the jaw is
    // being held shut. Their values still take priority at composition.
    let gazeHeld = false;
    const timelines = new Set(
      [...this.direct.values()].map((e) => e.timeline).filter((tl) => tl !== undefined)
    );
    for (const tl of timelines) tl.t += dt;
    for (const [id, entry] of this.direct) {
      const out = this.evaluate(id, entry, dt);
      if (!out) {
        this.direct.delete(id);
        continue;
      }
      if (GAZE_PARAMS.test(id)) gazeHeld = true;
    }

    if (this.lastSpeech && this.speechWeight > 0) {
      // A vowel alone can expose the open drawing. Close the whole pose
      // at the rig's safe minimum without losing interpolation history.
      const { open, minOpen = 0, vowels } = this.lastSpeech;
      const cue = overrides.ParamMouthOpenY;
      const below = cue ? cue.value * cue.weight : 0;
      const level = open * this.speechWeight + below * (1 - this.speechWeight);
      const jaw = this.direct.get('ParamMouthOpenY')?.out;
      const closed = level < minOpen || (jaw && level + (jaw.value - level) * jaw.weight < minOpen);
      const mouth = { ...vowels };
      for (const id of this.mouth) mouth[id] = open;
      for (const [id, value] of Object.entries(mouth)) {
        if (this.rig.parameters.some((p) => p.id === id))
          lay(id, closed ? { value: 0, weight: 1 } : { value, weight: this.speechWeight });
      }
    }
    for (const [id, entry] of this.direct) lay(id, entry.out);

    const mode = this.lookMode();
    const target = gazeHeld ? [0, 0] : mode === 'cursor' ? this.cursor : this.set.looks[mode];
    const k = 1 - Math.exp(-dt / LOOK_TIME);
    this.lookAt = gazeHeld
      ? [0, 0]
      : [
          this.lookAt[0] + (target[0] - this.lookAt[0]) * k,
          this.lookAt[1] + (target[1] - this.lookAt[1]) * k,
        ];

    // The runtime BREATH behavior also rolls the head and body, so breathing is driven here.
    const behaviors = (this.flags.blink ? BLINK : 0) | (gazeHeld ? 0 : GAZE);
    const base = stateParams(this.set, this.states);
    if (this.rig.parameters.some((p) => p.id === 'ParamBreath')) {
      if (this.flags.breath) this.breathTime += dt;
      base.ParamBreath = this.flags.breath ? breathValue(this.breathTime) : 0;
    }
    const frame = {
      base,
      overrides,
      lookAt: /** @type {[number, number]} */ ([...this.lookAt]),
      behaviors,
      ...this.events,
    };
    this.events = {};
    return frame;
  }

  /** @param {number} dt */
  advanceCue(dt) {
    this.active.t += dt;
    if (this.active.seconds > 0 && this.active.t >= this.active.seconds) {
      const next = this.queue.shift();
      if (next) this.startCue(next.cue, next.seconds);
      else this.startCue(this.set.cues.idle, 0);
    }
    if (this.gesture && (this.gesture.left -= dt) <= 0) {
      this.gesture = null;
      this.events.play = this.flags.idle ? this.set.idleClip : null;
    }
  }

  /**
   * One direct entry's value and weight this frame, or null when it is done.
   * @param {string} id @param {Direct} entry @param {number} dt
   * @returns {Weighted | null}
   */
  evaluate(id, entry, dt) {
    entry.t += dt;
    if (entry.release) {
      const r = entry.release;
      r.t += dt;
      const weight = r.fade > 0 ? r.from.weight * (1 - r.t / r.fade) : 0;
      if (weight <= 0) return null;
      entry.out = { value: r.from.value, weight };
      return entry.out;
    }
    if (entry.timeline) {
      const tl = entry.timeline;
      if (!tl.loop && tl.t > tl.duration) {
        this.release(entry, DEFAULT_RELEASE);
        return this.evaluate(id, entry, 0);
      }
      const t = tl.loop ? tl.t % tl.duration : tl.t;
      entry.out = { value: sampleTrack(tl.tracks[id], t), weight: 1 };
      return entry.out;
    }
    if (entry.hold !== null && entry.t >= entry.hold) {
      this.release(entry, entry.fade);
      return this.evaluate(id, entry, 0);
    }
    const k = entry.fade > 0 ? Math.min(1, entry.t / entry.fade) : 1;
    entry.out = {
      value: entry.from + (entry.to - entry.from) * k,
      weight: entry.weight0 + (1 - entry.weight0) * k,
    };
    return entry.out;
  }

  lookMode() {
    return this.active.cue.name === 'idle'
      ? this.baseLook
      : (this.active.cue.look ?? this.baseLook);
  }

  /** What /v1/state reports. */
  state() {
    return {
      cue: this.active.cue.name,
      expression: this.expression,
      queue: this.queue.map((q) => q.cue.name),
      look: this.lookMode(),
      state: { ...this.states },
      held: [...this.direct.keys()],
      behaviors: { ...this.flags },
      ui: { ...this.ui },
      speaking: this.speechWeight > 0,
    };
  }
}
