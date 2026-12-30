// Connects the mixer to the PSD2Live player: each frame the mixer's base values, overrides, gaze,
// behaviors, and clip and expression changes go to the runtime before its own update. Also answers
// the main process's requests (commands, state, rig, cues, snapshot).
import { parseChunk } from '../shared/chunks.js';
import { Mixer } from '../shared/mixer.js';
import { emmaMouthIndex, emmaSpeech, shapeEmmaMouth } from '../shared/emma-vowels.js';
import {
  MotionError,
  clipChoices,
  clipReference,
  mergeUserCues,
  motionSet,
} from '../shared/motions.js';
import { BodyFollow } from '../shared/procedural.js';
import { parseCommand } from '../shared/protocol.js';

/**
 * @typedef {import('../shared/mixer.js').Frame} Frame
 * @typedef {import('../shared/mixer.js').Speech} Speech
 * @typedef {import('../shared/motions.js').Rig} Rig
 */

/** Reads the authored LipSync role from the loaded rig. @param {any} player */
function mouthParameters({ rt, rig, parameters }) {
  if (typeof rt.p2l_role_parameters !== 'function') return undefined;
  const key = new TextEncoder().encode('LipSync\0');
  const indexesSize = parameters.length * Uint32Array.BYTES_PER_ELEMENT;
  const size = indexesSize + key.length;
  const scratch = rt.p2l_alloc(size);
  if (!scratch) return undefined;
  try {
    const keyAt = scratch + indexesSize;
    new Uint8Array(rt.memory.buffer, keyAt, key.length).set(key);
    const count = rt.p2l_role_parameters(rig, keyAt, scratch, parameters.length);
    if (count <= 0 || count > parameters.length) return undefined;
    return Array.from(new Uint32Array(rt.memory.buffer, scratch, count), (i) => parameters[i]);
  } finally {
    rt.p2l_dealloc(scratch, size);
  }
}

/**
 * @param {{
 *   player: any, rig: Rig & { canvas?: unknown }, config: any,
 *   host: any, bubble: { say: (text: string, seconds: number) => void, setEnabled: (on: boolean) => void },
 *   audio?: {
 *     speech: (dt: number) => Speech | null, end: (id: number) => Promise<void>,
 *     addChunk: (chunk: import('../shared/chunks.js').Chunk) => void
 *   }
 * }} options
 */
export function createAvatar({ player, rig, config, host, bubble, audio }) {
  const loaded = mergeUserCues(motionSet(config, rig), config.userMotions, rig);
  for (const error of loaded.errors) console.warn('motions.user.json:', error);
  const saved = config.saved ?? {};
  const mouthIndex = emmaMouthIndex(player, rig);
  const mixer = new Mixer({
    set: loaded.set,
    rig,
    mouth: mouthParameters(player),
    mapVowels: mouthIndex >= 0 ? emmaSpeech : undefined,
    state: saved.state,
    ui: saved.ui,
    look: saved.look,
  });
  const rt = player.rt;
  /** @type {Map<string, number>} */
  const index = new Map(
    player.parameters.map((/** @type {string} */ id, /** @type {number} */ i) => [id, i])
  );
  const body = new BodyFollow();
  /** @type {Record<string, number>} */
  let bodyBase = {};
  /** @type {[number, number]} */
  let cursor = [0, 0];
  host.onCursor((/** @type {[number, number]} */ gaze) => (cursor = gaze));
  bubble.setEnabled(mixer.ui.bubble);

  /** @param {Frame} frame */
  function apply(frame) {
    rt.p2l_clear_parameter_overrides(player.rig);
    for (const values of [frame.base, bodyBase]) {
      for (const [id, value] of Object.entries(values))
        if (index.has(id)) player.setParameter(id, value);
    }
    for (const [id, { value, weight }] of Object.entries(frame.overrides)) {
      const i = index.get(id);
      if (i !== undefined) rt.p2l_set_parameter_override(player.rig, i, value, weight);
    }
    player.lookAt(frame.lookAt[0], frame.lookAt[1]);
    player.behaviors(frame.behaviors);
    if ('play' in frame) player.play(frame.play ?? null);
    if ('expression' in frame) player.expression(frame.expression ?? null);
    if (frame.text) bubble.say(frame.text.text, frame.text.seconds);
  }

  const value = (/** @type {Float32Array | number[]} */ values, /** @type {string} */ id) => {
    const i = index.get(id);
    return i === undefined ? 0 : values[i];
  };
  const update = player.update.bind(player);
  player.update = (/** @type {number} */ dt) => {
    apply(mixer.tick(dt, { cursor, speech: audio ? audio.speech(dt) : null }));
    update(dt);
    const v = player.parameterValues();
    const speech = mixer.lastSpeech;
    if (
      mouthIndex >= 0 &&
      speech?.vowels &&
      speech.minOpen &&
      mixer.speechWeight > 0 &&
      speech.open >= speech.minOpen &&
      value(v, 'ParamMouthOpenY') >= speech.minOpen
    ) {
      shapeEmmaMouth(
        player.meshVertices(mouthIndex),
        (value(v, 'ParamAngleZ') * Math.PI) / 180,
        speech.vowels,
        mixer.speechWeight,
        mixer.direct,
        player.meshes[mouthIndex].indices
      );
    }
    bodyBase = body.step(dt, {
      X: value(v, 'ParamAngleX'),
      Y: value(v, 'ParamAngleY'),
      Z: value(v, 'ParamAngleZ'),
    });
  };

  let lastReport = '';
  function report() {
    const options = Object.fromEntries(
      Object.entries(mixer.set.states).map(([g, s]) => [g, Object.keys(s.options)])
    );
    const looks = ['cursor', ...Object.keys(mixer.set.looks)];
    const info = { state: mixer.states, ui: mixer.ui, look: mixer.baseLook, looks, options };
    const json = JSON.stringify(info);
    if (json === lastReport) return;
    lastReport = json;
    bubble.setEnabled(mixer.ui.bubble);
    host.changed(info);
  }
  report();

  const cues = () =>
    Object.values(mixer.set.cues).map((c) => ({
      name: c.name,
      description: c.description,
      duration: c.duration,
    }));

  /** Runs one protocol command (also used by clicks and the tray). @param {unknown} command */
  function run(command) {
    const { ops, notes } = parseCommand(command, { set: mixer.set, rig });
    for (const op of ops) {
      const result = mixer.apply(op);
      if (result.note) notes.push(result.note);
      if (result.defined && result.save) {
        const { name, ...spec } = result.defined;
        host.defined({ name, spec: { ...spec, clip: clipReference(rig, spec.clip) } });
      }
    }
    report();
    return { ok: true, notes, cue: mixer.state().cue };
  }

  /** @param {number} scale */
  function snapshot(scale) {
    player.draw();
    const canvas = /** @type {HTMLCanvasElement} */ (player.canvas);
    const s = Math.min(1, Math.max(0.1, Number.isFinite(scale) ? scale : 1));
    if (s === 1) return canvas.toDataURL('image/png');
    const small = document.createElement('canvas');
    small.width = Math.round(canvas.width * s);
    small.height = Math.round(canvas.height * s);
    /** @type {CanvasRenderingContext2D} */ (small.getContext('2d')).drawImage(
      canvas,
      0,
      0,
      small.width,
      small.height
    );
    return small.toDataURL('image/png');
  }

  host.onRequest(async (/** @type {string} */ kind, /** @type {any} */ payload) => {
    try {
      switch (kind) {
        case 'command':
          return run(payload);
        case 'state': {
          const v = player.parameterValues();
          const values = Object.fromEntries(
            player.parameters.map((/** @type {string} */ id, /** @type {number} */ i) => [
              id,
              Math.round(v[i] * 1000) / 1000,
            ])
          );
          return { ok: true, ...mixer.state(), values };
        }
        case 'rig':
          return {
            ok: true,
            parameters: rig.parameters,
            expressions: rig.expressions,
            clips: clipChoices(rig),
            hitAreas: rig.hitAreas ?? [],
            cues: cues(),
            states: Object.fromEntries(
              Object.entries(mixer.set.states).map(([g, s]) => [g, Object.keys(s.options)])
            ),
            looks: ['cursor', ...Object.keys(mixer.set.looks)],
          };
        case 'cues':
          return { ok: true, cues: cues() };
        case 'chunk':
          audio?.addChunk(parseChunk(payload, mixer.set));
          return { ok: true };
        case 'audioEnd':
          await audio?.end(Number(payload?.id));
          return { ok: true };
        case 'snapshot':
          return { ok: true, png: snapshot(Number(payload?.scale)) };
        default:
          return { ok: false, error: `unknown request ${kind}` };
      }
    } catch (error) {
      if (error instanceof MotionError) return { ok: false, error: error.error, fix: error.fix };
      throw error;
    }
  });

  return { mixer, run };
}
