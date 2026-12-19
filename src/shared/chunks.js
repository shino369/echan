// kyoten-voice chunk events: which sentence starts at which sample of which stream. The renderer
// shows the text and plays the tag's cue when that sample is heard.
import { MotionError } from './motions.js';
import { LIMITS } from './protocol.js';

/**
 * @typedef {{ generation: string | null, offset: number, cue: string | null, text: string }} Chunk
 */

const LEADING_TAG = /^\[[^\]\n]*\]/;

/** A kyoten-voice generation id: short, word characters, dots, and dashes. @param {string} s */
export const validGeneration = (s) => /^[\w.-]{1,128}$/.test(s);

/**
 * @param {unknown} body
 * @param {{ tags: Record<string, string>, cues?: Record<string, unknown> }} set
 * @returns {Chunk}
 */
export function parseChunk(body, set) {
  const fix = 'send {"offset":<first sample>,"generation":"…","tag":"[…]","text":"…","cue":"…"}';
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new MotionError('a chunk event is a JSON object', fix);
  const b = /** @type {Record<string, unknown>} */ (body);
  if (!Number.isInteger(b.offset) || /** @type {number} */ (b.offset) < 0)
    throw new MotionError('chunk offset must be a whole number of samples, 0 or more', fix);
  for (const key of ['tag', 'text']) {
    if (b[key] !== undefined && b[key] !== null && typeof b[key] !== 'string')
      throw new MotionError(`chunk ${key} must be a string`, fix);
  }
  const generation =
    b.generation === undefined || b.generation === null ? null : String(b.generation);
  if (generation !== null && !validGeneration(generation))
    throw new MotionError('chunk generation must be a short id (letters, digits, . _ -)', fix);
  // An explicit `cue` overrides the tag's cue: a cue name, or null to play none.
  /** @type {string | null | undefined} */
  let override;
  if (Object.hasOwn(b, 'cue')) {
    const cues = set.cues ?? {};
    if (b.cue === null) override = null;
    else if (typeof b.cue === 'string' && Object.hasOwn(cues, b.cue)) override = b.cue;
    else
      throw new MotionError(
        `unknown cue ${JSON.stringify(b.cue)}`,
        `Use one of: ${Object.keys(cues).join(', ')}`
      );
  }
  let text = /** @type {string} */ (b.text ?? '');
  const lead = text.match(LEADING_TAG)?.[0];
  const tag = /** @type {string | undefined} */ (b.tag) || lead;
  if (lead) text = text.slice(lead.length);
  text = text
    .replace(/<\/?[A-Za-z][\w-]*>/g, '')
    .trim()
    .slice(0, LIMITS.textChars);
  return {
    generation,
    offset: /** @type {number} */ (b.offset),
    cue:
      override !== undefined
        ? override
        : (tag && Object.hasOwn(set.tags, tag) && set.tags[tag]) || null,
    text,
  };
}

/** Chunks waiting for their sample to be heard. */
export class ChunkSchedule {
  constructor(limit = 64) {
    this.limit = limit;
    /** @type {Chunk[]} */
    this.pending = [];
  }

  /** @param {Chunk} chunk */
  add(chunk) {
    this.pending.push(chunk);
    if (this.pending.length > this.limit) this.pending.shift();
  }

  /** A new stream began: chunks for other streams will never play. @param {string | null} generation */
  start(generation) {
    if (generation !== null) this.pending = this.pending.filter((c) => c.generation === generation);
  }

  /**
   * Removes and returns, in offset order, the chunks of [generation] heard by [position].
   * @param {string | null} generation @param {number} position
   */
  due(generation, position) {
    const match = (/** @type {Chunk} */ c) =>
      c.generation === null || generation === null || c.generation === generation;
    const ready = this.pending.filter((c) => match(c) && c.offset <= position);
    if (!ready.length) return [];
    this.pending = this.pending.filter((c) => !ready.includes(c));
    return ready.sort((a, b) => a.offset - b.offset);
  }
}
