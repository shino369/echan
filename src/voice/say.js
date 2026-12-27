#!/usr/bin/env node
/**
 * Speak one reply (docs/voice.md §1.1): tag the requests, pack same-tag neighbours
 * safely, make each take with the engine, verify and polish it, and play it.
 * One playback at a time: a new say.js claims a new generation token and stops
 * the previous one first, so the newest reply always wins without overlaps.
 *
 * Usage: node say.js <job.json>   ({ requests: string[], reply?: string, harness: string })
 * With `reply` and a long reply, the spoken version is said instead (docs/voice.md §1.3).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { settingsPath, statePath } from '../shared/paths.js';
import { migrateLegacyConfigSafely } from '../shared/config.js';
import {
  IRODORI_DEFAULTS,
  STYLE_DEFAULTS,
  irodoriVersion,
  isPddModel,
  loadConfig,
} from './config.js';
import { claimGeneration, isCurrentGeneration, stopRecorded } from './proc.js';
import { needsSpoken, spokenParts } from './spoken.js';
import { DRAMA_TAGS } from './drama-tags.js';
import {
  balanceScopes,
  directScript,
  DELIVERY_EVENTS,
  hasLinkTarget,
  scriptRequests,
  V5_SCOPED_TAGS,
} from './speech.js';
import { checkMandarin } from './mandarin-asr.js';
import { mandarinMood } from './vox.js';
import { englishWords, figures } from './english-asr.js';
import { englishTake, stopEnglish } from './english.js';
import { pickTags, rulesTag } from './tag.js';
import { engineErrorDetail, wavFile } from './voice.js';

export const MIN_SECONDS = 0.3;
export const MAX_CHARS_PER_SECOND = 9;
export const MAX_RETRIES = 2;
export const DEFAULT_ASR_MIN_COVERAGE = 0.65;
export const SAY_NAMES = { say: ['say.js'], player: ['ffplay'] };

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.ECHAN_VOICE_DIR ? path.resolve(process.env.ECHAN_VOICE_DIR) : HERE;
export const STATE_DIR = path.join(DIR, 'state');

const SCOPED_NAMES = [...V5_SCOPED_TAGS].join('|');
/** Bracket tags and v5 scoped `<name>` tags are not spoken. */
const UNSPOKEN = new RegExp(`\\[[^\\]\\n]*\\]|</?(?:${SCOPED_NAMES})>`, 'g');
const SCOPED_TAG_RE = new RegExp(`</?(?:${SCOPED_NAMES})>`, 'g');
const SCOPED_TOKEN = new RegExp(`^</?(${SCOPED_NAMES})>$`);
const EMPTY_SCOPE = new RegExp(`<(${SCOPED_NAMES})></\\1>`, 'g');

/**
 * Whether a take looks cut off: under MIN_SECONDS, or more weighted characters
 * per second than speech can carry (text was dropped). Style tags are ignored.
 *
 * @param {number} bytes 16-bit mono PCM length
 * @param {number} rate samples per second
 * @param {string} input the request as sent
 */
export function looksCut(bytes, rate, input) {
  const seconds = bytes / 2 / rate;
  return seconds < MIN_SECONDS || spokenWeight(input) / seconds > MAX_CHARS_PER_SECOND;
}

/** Tail check frame and threshold: flagged 18 of 120 Irodori v5 takes and 0 of 80 v4.1 takes (study §2). */
const TAIL_FRAME_SECONDS = 0.05;
const TAIL_SOUNDING_DB = -35;

/**
 * Whether a take still sounds at its end (Irodori-TTS v5 sometimes stops
 * mid-word, and ASR fills the gap in from context): its last whole 50 ms
 * frame is within 35 dB of its loudest frame. A finished Irodori take drops
 * to its silence floor (near -50 dB on v5); Drama takes often end while
 * sounding, so this is Irodori only.
 *
 * @param {Buffer} pcm 16-bit mono PCM as made, before polishPcm
 * @param {number} rate samples per second
 */
export function tailSounding(pcm, rate) {
  const hop = Math.floor(rate * TAIL_FRAME_SECONDS);
  if (!(hop >= 1)) return false;
  const frames = Math.floor(Math.floor(pcm.length / 2) / hop);
  if (frames < 2) return false;
  let loudest = 0;
  let last = 0;
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) {
      const v = pcm.readInt16LE(2 * i);
      sum += v * v;
    }
    const rms = Math.sqrt(sum / hop);
    if (rms > loudest) loudest = rms;
    last = rms;
  }
  return loudest > 0 && last >= loudest * 10 ** (TAIL_SOUNDING_DB / 20);
}

/**
 * How much speech a request holds: kana and digits count 1, kanji 1.3 (closer
 * to Japanese mora count), Latin letters 1/2 (`Haiku` is three morae, not five);
 * tags, punctuation, and spaces are not spoken and count 0.
 *
 * @param {string} input
 */
function spokenWeight(input) {
  const text = input.replace(UNSPOKEN, '');
  const kanaNum = text.match(/[\p{Script=Hiragana}\p{Script=Katakana}ー\p{N}]/gu)?.length ?? 0;
  const kanji = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const latin = text.match(/[A-Za-z]/g)?.length ?? 0;
  return kanaNum + kanji * 1.3 + latin / 2;
}

/** A request that ends without one of these gets 。: without it Drama runs into what follows. */
const SENTENCE_END = /[。！？!?…、，」』）)】]$/;

/** @param {string} text */
const ended = (text) => (SENTENCE_END.test(text) ? text : `${text}。`);

/**
 * Join short requests to a neighbour (docs/voice.md §1.3): a short take plays before
 * the next one is made, so each short request left alone leaves a pause. Only
 * requests with the same tag (or none) are joined, so no take changes tone
 * midway, and every sentence ends with a stop (a dropped ♡ leaves none).
 * `minChars` 0 turns joining off. When `firstMaxChars` > 0, the very first
 * packed request stays within `min(maxChars, firstMaxChars)` so playback starts
 * quickly while later takes synthesize in the background.
 *
 * @param {import('./spoken.js').Part} part
 * @param {number} minChars a request shorter than this is joined
 * @param {number} maxChars a joined request stays within this
 * @param {number} [firstMaxChars]
 * @param {ReadonlySet<string>} [noPackTags] tags that must not be packed across sentences
 * @returns {import('./spoken.js').Part}
 */
export function packPart(
  part,
  minChars,
  maxChars,
  firstMaxChars = 0,
  noPackTags = /** @type {ReadonlySet<string>} */ (new Set())
) {
  /** @type {import('./spoken.js').Part} */
  const out = { requests: [], tags: [] };
  part.requests.forEach((raw, i) => {
    const text = ended(raw);
    const last = out.requests.length - 1;
    const tag = part.tags[i];
    const limit = last === 0 && firstMaxChars > 0 ? Math.min(maxChars, firstMaxChars) : maxChars;
    if (
      minChars > 0 &&
      last >= 0 &&
      !(tag && noPackTags.has(tag)) &&
      !(out.tags[last] && noPackTags.has(out.tags[last])) &&
      (tag === null || tag === out.tags[last]) &&
      (out.requests[last].length < minChars || text.length < minChars) &&
      out.requests[last].length + text.length <= limit
    ) {
      out.requests[last] += text;
      return;
    }
    out.requests.push(text);
    out.tags.push(tag);
  });
  return out;
}

/**
 * Trim excess near-silence from the ends of a 16-bit mono PCM buffer (keeping
 * a small natural margin) and apply a short linear fade-in/out to prevent
 * clicks at chunk boundaries.
 *
 * @param {Buffer} pcm
 * @param {number} rate
 * @param {number} [fadeMs]
 * @returns {Buffer}
 */
export function polishPcm(pcm, rate, fadeMs = 12) {
  const sampleCount = Math.floor(pcm.length / 2);
  if (sampleCount === 0) return pcm;
  const threshold = 120; // ~-48 dBFS on 16-bit PCM
  const margin = Math.round((rate * 30) / 1000);
  let start = 0;
  let end = sampleCount;
  if (sampleCount > margin * 4) {
    let firstLoud = -1;
    for (let i = 0; i < sampleCount; i++) {
      if (Math.abs(pcm.readInt16LE(i * 2)) >= threshold) {
        firstLoud = i;
        break;
      }
    }
    if (firstLoud >= 0) {
      let lastLoud = firstLoud;
      for (let i = sampleCount - 1; i >= firstLoud; i--) {
        if (Math.abs(pcm.readInt16LE(i * 2)) >= threshold) {
          lastLoud = i;
          break;
        }
      }
      start = Math.max(0, firstLoud - margin);
      end = Math.min(sampleCount, lastLoud + 1 + margin);
    }
  }
  const out = Buffer.from(pcm.subarray(start * 2, end * 2));
  const outSamples = out.length / 2;
  const fadeSamples = Math.min(
    Math.round((rate * Math.max(0, fadeMs)) / 1000),
    Math.floor(outSamples / 4)
  );
  for (let i = 0; i < fadeSamples; i++) {
    const gain = i / fadeSamples;
    const head = Math.round(out.readInt16LE(i * 2) * gain);
    out.writeInt16LE(head, i * 2);
    const tailIdx = (outSamples - 1 - i) * 2;
    const tail = Math.round(out.readInt16LE(tailIdx) * gain);
    out.writeInt16LE(tail, tailIdx);
  }
  return out;
}

/**
 * The player argv for raw PCM on stdin; `{rate}` in config.player is replaced.
 *
 * @param {string[] | null} custom
 * @param {number} rate
 * @returns {[string, string[]]}
 */
export function playerArgs(custom, rate) {
  if (custom?.length) {
    const filled = custom.map((a) => a.replaceAll('{rate}', String(rate)));
    return [filled[0], filled.slice(1)];
  }
  return [
    'ffplay',
    [
      '-loglevel',
      'error',
      '-nodisp',
      '-autoexit',
      '-f',
      's16le',
      '-ar',
      String(rate),
      '-ch_layout',
      'mono',
      '-i',
      '-',
    ],
  ];
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {number} rate @param {number} ms */
const silencePcm = (rate, ms) => Buffer.alloc(2 * Math.round((rate * ms) / 1000));

/** Katakana folded to hiragana, long-vowel marks dropped: the ASR writes either. */
const fold = (/** @type {string} */ text) =>
  text
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/ー/g, '');

/** Strip tags, punctuation, brackets, and spaces to compare spoken content length. */
const spokenChars = (/** @type {string} */ text) =>
  fold(text.replace(UNSPOKEN, '')).replace(/[^\p{Script=Hiragana}\p{Script=Han}A-Za-z0-9]/gu, '');

/** Whether a request holds letters or numbers besides tags. @param {string} text */
const hasSpeech = (text) => /[\p{L}\p{N}]/u.test(text.replace(UNSPOKEN, ''));

/**
 * Keep closing quotes attached to each sentence for both QA and retries.
 * @param {string} input
 */
function englishSentences(input) {
  return input.split(/(?<!\b(?:Mr|Ms|Mrs|Dr|Prof|Sr|Jr|[a-z]\.[a-z])\.)(?<=[.!?]["'”’)\]]*)\s+/iu);
}

/**
 * Start playback while the rest of an automatic reply is still rendering.
 * Prefer complete sentences. Avoid tiny prompts that destabilize Kitten.
 * @param {string[]} requests @param {number} target
 */
function firstEnglishSentence(requests, target) {
  const first = requests[0];
  if (!first || !target || first.length <= target) return requests;
  const sentences = englishSentences(first);
  let head = sentences.shift() ?? '';
  // Avoid a cut after an initial, while QA still verifies "plan B."
  while ((head.length < 16 || /\b[a-z]\.$/i.test(head)) && sentences.length)
    head += ' ' + sentences.shift();
  // A full English sentence can take several seconds. For long compound
  // sentences, start at a natural pause, never inside a number or a list.
  const clause =
    head.length >= 68 &&
    head.match(/^(.{22,64}?,)\s+((?:and|but|so|while|then|because|yet)\s+.{14,})$/i);
  if (clause) return [clause[1], [clause[2], ...sentences].join(' '), ...requests.slice(1)];
  const rest = sentences.join(' ');
  return rest.length >= 12 ? [head, rest, ...requests.slice(1)] : requests;
}

/**
 * Split the request body for a per-sentence retry. Inline events stay in place.
 * Keep trailing tags with the preceding sentence and balance scopes per piece.
 * Null when the request is a single sentence.
 *
 * @param {string} input
 * @returns {string[] | null}
 */
function retryPieces(input, english = false, mandarin = false) {
  const raw = english
    ? englishSentences(input)
    : mandarin
      ? (input.match(/[^。！？!?]+(?:[。！？!?]+[」』）)】］\]”’"']*)?/gu) ?? [])
      : (input.match(/[^。！？!?]+[。！？!?]*/g) ?? []);
  if (raw.length <= 1) return null;
  const pieces = balanceScopes(raw);
  return pieces.length > 1 ? pieces : null;
}

/**
 * Character-length coverage ratio of the ASR transcript vs the request (0..1).
 *
 * @param {string} input
 * @param {string} heard
 * @returns {number}
 */
export function heardCoverage(input, heard) {
  const want = spokenChars(input).length;
  if (want === 0) return 1;
  return Math.min(1, spokenChars(heard).length / want);
}

/** Compare Chinese in a common script, keeping the original text for display.
 * @param {string} input @param {string} heard @param {number} minCoverage */
export function heardMandarin(input, heard, minCoverage) {
  return checkMandarin(input.replace(UNSPOKEN, ''), heard.replace(UNSPOKEN, ''), minCoverage);
}

/**
 * Whether a transcript holds every sentence of the request:
 * 1. The last two kana of each sentence must appear, in order (catches early EOS).
 * 2. For requests with >= 8 spoken characters, the normalized character-length
 *    ratio must meet `minCoverage` (catches dropped openings and mid-sentence words).
 *
 * @param {string} input the request as sent (tags allowed)
 * @param {string} heard the transcript of the take
 * @param {number} [minCoverage]
 */
export function heardAll(input, heard, minCoverage = DEFAULT_ASR_MIN_COVERAGE, english = false) {
  if (english) {
    // Reject dropped endings, allowing punctuation, contractions and ASR
    // spelling variants of the name used in the reference.
    const words = (/** @type {string} */ s) => englishWords(s.replace(UNSPOKEN, ''));
    const got = words(heard);
    const expected = words(input);
    if (!got.length || got.join('').length < expected.join('').length * minCoverage) return false;
    if (figures(expected) !== figures(got)) return false;
    let next = 0;
    // Require every occurrence of sentence-ending words in order. A
    // later "wait" in "Wait. We cannot wait..." cannot cover both.
    const tails = new Set(englishSentences(input).map((sentence) => words(sentence).at(-1)));
    for (const word of expected) {
      if (!tails.has(word)) continue;
      const pos = got.indexOf(word, next);
      if (pos < 0) return false;
      next = pos + 1;
    }
    return expected.at(-1) === got.at(-1);
  }
  const text = fold(heard);
  let from = 0;
  for (const sentence of input.replace(UNSPOKEN, '').split(/[。！？!?]/)) {
    const tail = fold(sentence)
      .replace(/[\s、，,.…「」『』（）()っぁぃぅぇぉ]+$/u, '')
      .match(/\p{Script=Hiragana}{2}$/u)?.[0];
    if (!tail) continue;
    const at = text.indexOf(tail, from);
    if (at < 0) return false;
    from = at + tail.length;
  }
  const wantLen = spokenChars(input).length;
  if (wantLen >= 8 && heardCoverage(input, heard) < minCoverage) return false;
  return true;
}

/**
 * Score a candidate take so that even if all retries fail, the least-damaged
 * take is played instead of blindly playing the final retry.
 *
 * @param {string} input
 * @param {{ pcm: Buffer, rate: number }} take
 * @param {boolean} cut
 * @param {string | null} heard
 * @param {boolean} heardOk
 * @returns {number}
 */
function scoreTake(input, take, cut, heard, heardOk) {
  if (!cut && heardOk) return 1000;
  const seconds = take.pcm.length / 2 / take.rate;
  const expectedSec = Math.max(0.4, spokenWeight(input) / 6);
  const lenScore = Math.min(1, seconds / expectedSec) * 100;
  const covScore = heard === null ? 50 : heardCoverage(input, heard) * 100;
  return (cut ? 0 : 200) + (heardOk ? 150 : 0) + lenScore + covScore;
}

/**
 * @typedef {{
 *   synth: (input: string, seed?: number) => Promise<{ pcm: Buffer, rate: number }>,
 *   play: (pcm: Buffer, rate: number) => void,
 *   onLine?: (input: string) => void,
 *   gapMs: number,
 *   fadeMs?: number,
 *   verifyTakes: boolean,
 *   english?: boolean,
 *   mandarin?: boolean,
 *   automaticEnglish?: boolean,
 *   tailCheck?: boolean,
 *   asrMinCoverage?: number,
 *   transcribe?: (pcm: Buffer, rate: number) => Promise<string | null>,
 *   isAlive?: () => boolean,
 *   log?: (line: string) => void,
 * }} SpeakDeps
 */

// Vox can occasionally produce long near-silence with a few isolated clicks.
// Require at least 10 ms of samples above the same floor used for trimming.
/** @param {Buffer} pcm @param {number} rate */
function audible(pcm, rate) {
  let loud = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) >= 120 && ++loud >= rate / 100) return true;
  }
  return false;
}

/**
 * Make one request, check every attempt (including the final retry), split
 * multi-sentence failures sentence by sentence, and play the best take.
 *
 * @param {string} text
 * @param {string | null} tag Only the line tag repeats on each retry piece.
 * @param {SpeakDeps} deps
 * @param {(line: string) => void} log
 */
async function speakOne(text, tag, deps, log, splitRetry = false) {
  const input = (tag ?? '') + text;
  const alive = deps.isAlive ?? (() => true);
  if (!alive()) return;
  const minCoverage = deps.asrMinCoverage ?? DEFAULT_ASR_MIN_COVERAGE;
  const fadeMs = deps.fadeMs ?? 0;

  let bestTake = null;
  let bestScore = -1;

  for (let attempt = 0; attempt <= (deps.verifyTakes ? MAX_RETRIES : 0); attempt++) {
    if (!alive()) return;
    const seed = attempt === 0 && !splitRetry ? undefined : Math.floor(Math.random() * 2 ** 31);
    const take = await deps.synth(input, seed);
    if (!alive()) return;

    if (deps.mandarin && !audible(take.pcm, take.rate)) {
      log('silent Mandarin take, attempt ' + (attempt + 1));
      continue;
    }
    if (!deps.verifyTakes) {
      bestTake = take;
      break;
    }

    const short = looksCut(take.pcm.length, take.rate, input);
    const cutEnding = !short && deps.tailCheck === true && tailSounding(take.pcm, take.rate);
    const cut = short || cutEnding;
    /** @type {string | null} */
    let heard = null;
    let heardOk = true;
    if (cut) {
      log(
        `${cutEnding ? 'cut ending' : 'cut take'} (${(take.pcm.length / 2 / take.rate).toFixed(2)} s), attempt ${attempt + 1}: ${input}`
      );
      heardOk = false;
    } else if (deps.transcribe) {
      heard = await deps.transcribe(take.pcm, take.rate);
      if (!alive()) return;
      if (
        heard !== null &&
        !(deps.mandarin
          ? heardMandarin(input, heard, minCoverage)
          : heardAll(input, heard, minCoverage, deps.english))
      ) {
        heardOk = false;
        log(
          `take lost words (cov ${(heardCoverage(input, heard) * 100).toFixed(0)}%, heard "${heard}"), attempt ${attempt + 1}: ${input}`
        );
      }
    }

    const score = scoreTake(input, take, cut, heard, heardOk);
    if (score > bestScore) {
      bestScore = score;
      bestTake = take;
    }
    if (!cut && heardOk) break;

    // A joined request is remade one sentence at a time on its first failure:
    // the first short take is ready quickly, avoiding long retry silence.
    if (attempt < MAX_RETRIES) {
      const pieces = retryPieces(text, deps.english, deps.mandarin);
      if (pieces) {
        for (const piece of pieces) {
          if (!alive()) return;
          // Remade Kitten sentences are still retries. Supplying a seed
          // selects stable sampling and bypasses accelerated decoding.
          await speakOne(piece, tag, deps, log, deps.automaticEnglish);
        }
        return;
      }
    }
  }

  if (!alive()) return;
  if (!bestTake) throw Error('no audible take');
  const audio = fadeMs > 0 ? polishPcm(bestTake.pcm, bestTake.rate, fadeMs) : bestTake.pcm;
  if (!audio.length) throw new Error('engine returned empty audio');
  // The line (with its tag) starts where this take starts: the avatar shows it then.
  deps.onLine?.(input);
  deps.play(audio, bestTake.rate);
  if (deps.gapMs > 0 && alive()) {
    deps.play(silencePcm(bestTake.rate, deps.gapMs), bestTake.rate);
  }
}

/**
 * Speak requests in order. Request 1 waits at most `firstWaitMs` for the
 * tagger; when tags arrive, same-tag sentences are safely packed after tagging
 * (never before, so different emotions never merge and Jev is never skipped).
 *
 * @param {string[]} requests
 * @param {SpeakDeps & {
 *   tags: Promise<{ tags: (string | null)[] }>,
 *   fallback: (i: number) => string | null,
 *   firstWaitMs: number,
 *   packChars?: number,
 *   chunkChars?: number,
 *   firstChunkChars?: number,
 *   noPackTags?: ReadonlySet<string>,
 * }} deps
 */
export async function speakAll(requests, deps) {
  const log = deps.log ?? (() => {});
  const alive = deps.isAlive ?? (() => true);
  /** @type {(string | null)[] | null} */
  let tags = null;
  const settled = deps.tags.then(
    (r) => {
      tags = r.tags;
    },
    (error) => log(`tagger failed: ${error instanceof Error ? error.message : error}`)
  );
  await Promise.race([settled, sleep(deps.firstWaitMs)]);
  if (!alive()) return;

  const packChars = deps.packChars ?? 0;
  const chunkChars = deps.chunkChars ?? 50;
  const firstChunkChars = deps.firstChunkChars ?? 0;

  /** @param {number} from @param {boolean} isFirst */
  const emitPackedFrom = async (from, isFirst) => {
    const ready = /** @type {(string | null)[] | null} */ (tags);
    const slice = requests.slice(from);
    const sliceTags = slice.map((_, offset) => {
      const idx = from + offset;
      return ready && ready[idx] !== undefined ? ready[idx] : deps.fallback(idx);
    });
    const packed =
      packChars > 0
        ? packPart(
            { requests: slice, tags: sliceTags },
            packChars,
            chunkChars,
            isFirst ? firstChunkChars : 0,
            deps.noPackTags
          )
        : { requests: slice, tags: sliceTags };
    for (let j = 0; j < packed.requests.length; j++) {
      if (!alive()) return;
      await speakOne(packed.requests[j], packed.tags[j], deps, log);
    }
  };

  if (tags !== null) {
    await emitPackedFrom(0, true);
    return;
  }

  // Tagger has not answered yet: speak sentence by sentence until it does,
  // then safely pack any remaining sentences with the arrived tags.
  for (let i = 0; i < requests.length; i++) {
    if (!alive()) return;
    if (tags !== null) {
      await emitPackedFrom(i, false);
      return;
    }
    const tag = deps.fallback(i);
    const text = packChars > 0 ? ended(requests[i]) : requests[i];
    await speakOne(text, tag, deps, log);
  }
}

/**
 * Speak the parts of a spoken version (docs/voice.md §1.3) in order, each once it is
 * written; a request with no tag uses `fallback(text)` (the rules).
 *
 * @param {Promise<import('./spoken.js').Part>[]} parts
 * @param {SpeakDeps & {
 *   fallback: (text: string) => string | null,
 * }} deps
 */
export async function speakParts(parts, deps) {
  const log = deps.log ?? (() => {});
  const alive = deps.isAlive ?? (() => true);
  for (const next of parts) {
    if (!alive()) return;
    const part = await next;
    if (!alive()) return;
    for (let i = 0; i < part.requests.length; i++) {
      if (!alive()) return;
      const tag = part.tags[i] ?? deps.fallback(part.requests[i]);
      await speakOne(part.requests[i], tag, deps, log);
    }
  }
}

const PLAYER_SILENCE_MS = 200;
const PLAYER_DRAIN_MS = 500;

/**
 * Start the player on the first write and send `leadMs` of silence for Bluetooth wake-up.
 * Keep the PCM pipe fed with silence while synthesis or retries are still running, then give
 * the audio device time to drain the end of the reply before ffplay exits.
 *
 * @param {(rate: number) => { write: (pcm: Buffer) => void }} start
 * @param {number} leadMs
 */
export function lazyPlayer(start, leadMs) {
  /** @type {{ write: (pcm: Buffer) => void } | null} */
  let out = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let refill;
  let queuedUntil = 0;
  let playerRate = 0;
  let finished = false;

  /** @param {Buffer} pcm @param {number} rate */
  function write(pcm, rate) {
    clearTimeout(refill);
    out?.write(pcm);
    const now = performance.now();
    queuedUntil = Math.max(now, queuedUntil) + (pcm.length * 1000) / (rate * 2);
    refill = setTimeout(
      () => {
        write(silencePcm(rate, PLAYER_SILENCE_MS), rate);
      },
      Math.max(0, queuedUntil - now - PLAYER_SILENCE_MS / 2)
    );
    refill.unref();
  }

  /** @param {Buffer} pcm @param {number} rate */
  function play(pcm, rate) {
    if (finished) return;
    if (!out) {
      out = start(rate);
      playerRate = rate;
      if (leadMs > 0) write(silencePcm(rate, leadMs), rate);
    }
    write(pcm, rate);
  }

  function stop() {
    finished = true;
    clearTimeout(refill);
  }

  function finish() {
    if (!finished && out) out.write(silencePcm(playerRate, PLAYER_DRAIN_MS));
    stop();
  }

  return { play, finish, stop };
}

/**
 * Whether a job should go through the LLM spoken-rewrite path (`spokenParts`)
 * instead of direct `toSpeech` + tagger playback. When `config.jev === false`,
 * every reply (including short replies and progress notes) is rewritten by the
 * configured writer (e.g. Haiku / Luna / Helium for `writer: "agent"`).
 *
 * @param {{ reply?: unknown, progress?: boolean }} job
 * @param {string[]} requests
 * @param {import('./config.js').VoiceConfig} config
 * @returns {boolean}
 */
export function shouldUseSpoken(job, requests, config) {
  if (!config.style || typeof job.reply !== 'string') return false;
  if (config.speak === 'full') return false;
  if (config.jev === false) return true;
  return !job.progress && needsSpoken(requests, config);
}

const LEADING_TAG = /^\[[^\]\n]*\]/;

/** A free-form Irodori-TTS v5 tag: a short lowercase English description (`[gentle, breathy]`). */
export const V5_FREE_TAG = /^\[[a-z][a-z0-9 ,'-]*\]$/;

/** @param {string} tag */
export const isV5FreeTag = (tag) => tag.length <= 60 && V5_FREE_TAG.test(tag);

/**
 * Only a configured leading voice tag repeats for every request and selects a cue.
 * Keep native tags in the text, even at the start, so a sound plays just once.
 *
 * @param {string} text
 * @param {import('./config.js').VoiceConfig} config
 * @returns {{ ok: true, requests: string[], tag: string | null } | { ok: false, error: string, fix: string }}
 */
export function sayLine(text, config) {
  text = text.trim();
  const first = text.match(LEADING_TAG)?.[0] ?? null;
  const lead =
    config.language !== 'ja' && first && hasLinkTarget(text, first.length) ? null : first;
  if (config.language !== 'ja') {
    // English and Mandarin never interpret the inactive Japanese model's free tags.
    const directTag = (/** @type {string} */ candidate) =>
      Object.hasOwn(STYLE_DEFAULTS.tags, candidate) || DELIVERY_EVENTS.has(candidate);
    const tag =
      lead === '[whisper]' || lead === '[whispers]'
        ? '[囁き]'
        : lead === '[gentle]'
          ? '[優しく]'
          : lead;
    const supported = tag && Object.hasOwn(STYLE_DEFAULTS.tags, tag);
    if (tag && !directTag(tag)) {
      return {
        ok: false,
        error: 'unknown voice tag ' + tag,
        fix: 'use [whisper], [gentle] or an E-chan tag',
      };
    }
    const requests = directScript(
      lead ? text.slice(lead.length).trimStart() : text,
      directTag,
      config.language
    );
    if (!requests.length)
      return { ok: false, error: 'nothing to speak', fix: 'give a spoken line' };
    return { ok: true, requests, tag: supported ? tag : null };
  }
  const v5 = config.engine === 'irodori' && irodoriVersion(config.model) === 5;
  const mapping = config.irodori[irodoriVersion(config.model) === 5 ? 'tagMap' : 'tagEmoji'];
  const allowed =
    config.engine === 'irodori'
      ? Object.keys(mapping).filter(
          (tag) => typeof mapping[tag] === 'string' && mapping[tag].trim()
        )
      : Object.keys(config.style?.tags ?? STYLE_DEFAULTS.tags);
  /** @param {string} candidate */
  const nativeTag = (candidate) =>
    (v5 && isV5FreeTag(candidate)) || (config.engine === 'drama' && DRAMA_TAGS.has(candidate));
  /** @param {string} candidate */
  const isTag = (candidate) => nativeTag(candidate) || allowed.includes(candidate);
  const tag = lead && allowed.includes(lead) ? lead : null;
  if (lead && !tag && !nativeTag(lead)) {
    return {
      ok: false,
      error: `unknown voice tag ${lead}`,
      fix: allowed.length
        ? `use one of: ${allowed.join(' ')}${v5 ? ' or a free-form English tag like [gentle, breathy]' : ''} — e.g. echan say "${allowed[0]}こんにちは"`
        : 'omit the tag or configure a voice tag',
    };
  }
  const body = tag ? text.slice(tag.length).trimStart() : text;
  const requests = scriptRequests(
    body,
    config.chunkChars,
    tag !== null && scopedTags(config).has(tag),
    v5,
    isTag,
    true
  );
  if (!requests.some(hasSpeech)) {
    return {
      ok: false,
      error: 'nothing to speak',
      fix: 'give a line, e.g. echan say "[囁き]こんにちは"',
    };
  }
  return { ok: true, requests, tag };
}

/**
 * The dialogue-box text of a full-control line: the line's leading `[tag]` stays (the app maps
 * it to the tag's cue and strips it from the text) while every other tag the voice uses —
 * including a `[tag]` that starts a later sentence of a tagless line — is dropped.
 *
 * @param {string} input
 * @param {string | null} [lead] the line's leading tag, or null when the line had none
 * @returns {string}
 */
export function displayLine(input, lead = null) {
  const keep = lead && input.startsWith(lead) ? lead : '';
  return (
    keep +
    input
      .slice(keep.length)
      .replace(/\[[^\]\n]*\]/g, '')
      .replace(SCOPED_TAG_RE, '')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

const V5_SCOPE_TAG = /^<([A-Za-z][\w-]*)>$/;
/** Text left after a stop (a trailing event tag, spacing) that a closing scope can still wrap. */
const ONLY_TAGS = /^(?:\[[^\]\n]*\]|<[^>\n]*>|\s)*$/;

/**
 * Plugin tags mapped to a v5 `<name>` scope (such as `<whisper>`), which closes
 * at the first sentence stop. Returning these lets `packPart` keep each scoped
 * sentence in its own request so later sentences never lose their scope.
 *
 * @param {{ engine?: string, model?: string, irodori?: typeof IRODORI_DEFAULTS }} [config]
 * @returns {Set<string>}
 */
export function scopedTags(config) {
  if (config?.engine !== 'irodori' || irodoriVersion(config.model ?? '') !== 5) {
    return new Set();
  }
  const tagMap = config.irodori?.tagMap ?? IRODORI_DEFAULTS.tagMap;
  return new Set(
    Object.entries(tagMap)
      .filter(([, value]) => V5_SCOPE_TAG.test(value))
      .map(([tag]) => tag)
  );
}

/**
 * Convert the plugin's `[tag]` markers for Irodori-TTS so it never reads a tag
 * name aloud. v4: inline emoji (`tagEmoji`). v5: English tags (`tagMap`); a
 * `<name>` value wraps the rest of its sentence (up to `。！？!?`, the next tag,
 * or the end) in `<name>` … `</name>`, so a whisper never spans the whole
 * request and v5 still starts early. Unmapped tags are stripped, except that
 * script lines (`freeTags`) pass v5's own free-form English tags through and
 * keep literal scoped tags (`<soft>` … `</soft>`) nested inside a mapped scope.
 *
 * @param {string} input
 * @param {Pick<typeof IRODORI_DEFAULTS, 'tagEmoji'> & Partial<typeof IRODORI_DEFAULTS>} [irodori]
 * @param {4 | 5} [version]
 * @param {{ freeTags?: boolean }} [options]
 * @returns {string}
 */
export function formatIrodoriInput(
  input,
  irodori = IRODORI_DEFAULTS,
  version = 4,
  { freeTags = false } = {}
) {
  if (version !== 5) {
    return input.replace(/\[[^\]\n]*\]/g, (tag) => irodori.tagEmoji[tag] ?? '');
  }
  const tagMap = irodori.tagMap ?? IRODORI_DEFAULTS.tagMap;
  let out = '';
  let close = '';
  let last = 0;
  // Literal scoped tags open in this request, and the depth at which `close` opened;
  // a mapped scope opened inside literal scopes closes before the literal tag does.
  let literal = 0;
  let scopeDepth = 0;
  for (const m of input.matchAll(/\[[^\]\n]*\]|[。！？!?]+|<[^>\n]*>/g)) {
    out += input.slice(last, m.index);
    last = m.index + m[0].length;
    const token = m[0];
    if (token.startsWith('[')) {
      if (Object.hasOwn(tagMap, token)) {
        const mapped = tagMap[token] ?? '';
        const scope = V5_SCOPE_TAG.exec(mapped);
        if (close === '' || literal <= scopeDepth) {
          out += close;
          close = scope ? `</${scope[1]}>` : '';
          scopeDepth = literal;
          out += mapped;
        } else if (!scope) {
          // A literal scope opened inside the mapped scope keeps it open; a non-scope
          // mapped tag still applies inside it.
          out += mapped;
        }
      } else if (freeTags && isV5FreeTag(token)) {
        out += token;
      } else if (literal <= scopeDepth) {
        out += close;
        close = '';
      }
    } else if (token.startsWith('<')) {
      if (SCOPED_TOKEN.exec(token)) {
        if (token.startsWith('</')) {
          if (close !== '' && literal <= scopeDepth) {
            out += close;
            close = '';
          }
          literal = Math.max(0, literal - 1);
        } else {
          literal += 1;
        }
      }
      out += token;
    } else {
      out += token;
      if (literal <= scopeDepth && !ONLY_TAGS.test(input.slice(last))) {
        out += close;
        close = '';
      }
    }
  }
  return (out + input.slice(last) + close).replace(EMPTY_SCOPE, '');
}

/**
 * Build the JSON body for `POST /v1/audio/speech` for either Drama-3 or Irodori-TTS.
 *
 * @param {string} voice
 * @param {string} input
 * @param {{ engine?: string, model?: string, irodori?: typeof IRODORI_DEFAULTS }} [config]
 * @param {number} [seed]
 * @param {{ freeTags?: boolean }} [options]
 * @returns {Record<string, unknown>}
 */
export function speechRequestBody(voice, input, config, seed, options) {
  const isIrodori = config?.engine === 'irodori';
  const irodori = config?.irodori ?? IRODORI_DEFAULTS;
  /** @type {Record<string, unknown>} */
  const body = {
    input: isIrodori
      ? formatIrodoriInput(input, irodori, irodoriVersion(config?.model ?? ''), options)
      : input,
    voice,
    response_format: 'pcm',
    ...(seed === undefined ? {} : { seed }),
  };
  if (isIrodori) {
    const pdd = isPddModel(config?.model ?? '');
    if (irodori.instructions) body.instructions = irodori.instructions;
    if (
      !pdd &&
      typeof irodori.steps === 'number' &&
      Number.isFinite(irodori.steps) &&
      irodori.steps > 0
    ) {
      body.steps = irodori.steps;
    }
    if (typeof irodori.speed === 'number' && Number.isFinite(irodori.speed) && irodori.speed > 0) {
      body.speed = irodori.speed;
    }
    if (pdd && typeof irodori.codecDecoder === 'string' && irodori.codecDecoder) {
      body.codec_decoder = irodori.codecDecoder;
    }
  }
  return body;
}

/**
 * One request to `speech serve`, buffered whole, aborted if the engine stalls
 * past `timeoutMs` so a hung request never leaves say.js and say.pid wedged.
 *
 * @param {number} port
 * @param {string} voice
 * @param {string} input
 * @param {number} [seed]
 * @param {number} [timeoutMs]
 * @param {typeof fetch} [fetchImpl]
 * @param {{ engine?: string, model?: string, irodori?: typeof IRODORI_DEFAULTS }} [config]
 * @param {{ freeTags?: boolean }} [options]
 */
export async function synthesize(
  port,
  voice,
  input,
  seed,
  timeoutMs = 45000,
  fetchImpl = fetch,
  config,
  options
) {
  const res = await fetchImpl(`http://127.0.0.1:${port}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(speechRequestBody(voice, input, config, seed, options)),
  });
  if (!res.ok) {
    const detail = await engineErrorDetail(res);
    throw new Error(`engine HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const fallbackRate = config?.engine === 'irodori' ? 48000 : 44100;
  return {
    pcm: Buffer.from(await res.arrayBuffer()),
    rate: Number(res.headers.get('x-sample-rate')) || fallbackRate,
  };
}

/**
 * The engine's transcript of a take, or null when it gives none in time.
 *
 * @param {number} port
 * @param {Buffer} pcm
 * @param {number} rate
 * @param {number} timeoutMs
 * @returns {Promise<string | null>}
 */
async function transcribeTake(port, pcm, rate, timeoutMs, language = 'ja') {
  try {
    const form = new FormData();
    form.append('file', new Blob([wavFile(pcm, rate)], { type: 'audio/wav' }), 'take.wav');
    form.append('language', language);
    const res = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = /** @type {{ text?: unknown }} */ (await res.json());
    return typeof body.text === 'string' ? body.text : null;
  } catch {
    return null;
  }
}

/**
 * Speak one job (a reply or a progress note) to `play`: the spoken rewrite when the config asks
 * for it, else the tagged sentences. Stops as soon as `isAlive` turns false. Never throws.
 *
 * @param {import('./hook.js').Job} job
 * @param {import('./config.js').VoiceConfig} config
 * @param {{
 *   play: (pcm: Buffer, rate: number) => void, onLine?: (input: string) => void,
 *   isAlive: () => boolean, log: (line: string) => void,
 * }} deps
 * @returns {Promise<void | false>} false on synthesis failure
 */
/* c8 ignore start -- talks to the engine and the writer; covered by daemon e2e and live runs */
export async function speakJob(job, config, { play, onLine, isAlive, log }) {
  const requests = job.requests;
  const style = config.style;
  // Full-control jobs carry their tags already: no tagger, no rules fallback, and their lines
  // may carry Irodori-TTS v5 free-form English tags.
  const explicit = Array.isArray(job.tags);
  const direct = config.language === 'en' || config.language === 'zh';
  /** @type {ReturnType<typeof mandarinMood> | undefined} */
  let mood;
  const synth = (/** @type {string} */ input, /** @type {number | undefined} */ seed) =>
    direct
      ? englishTake(
          config,
          explicit && job.tags?.[0] ? input.replace(LEADING_TAG, '') : input,
          job.tags?.[0] === '[囁き]',
          seed,
          isAlive,
          !explicit,
          ...(mood ? /** @type {const} */ ([mood]) : [])
        )
      : synthesize(
          config.port,
          config.voice,
          input,
          seed,
          config.synthTimeoutMs,
          fetch,
          config,
          explicit ? { freeTags: true } : undefined
        );
  const quickProgress = direct && job.progress && !explicit;
  const transcribe =
    config.asr && !quickProgress
      ? (/** @type {Buffer} */ pcm, /** @type {number} */ rate) =>
          transcribeTake(config.port, pcm, rate, config.asrTimeoutMs, config.language)
      : undefined;
  const common = {
    synth,
    play,
    onLine,
    transcribe,
    gapMs: config.gapMs,
    fadeMs: config.fadeMs,
    verifyTakes: config.verifyTakes,
    english: config.language === 'en',
    mandarin: config.language === 'zh',
    automaticEnglish: config.language === 'en' && !explicit,
    tailCheck: !direct && config.engine === 'irodori',
    asrMinCoverage: config.asrMinCoverage,
    isAlive,
    log,
  };
  const noPackTags = scopedTags(config);
  try {
    if (direct) {
      // Pick from the whole job before the first-sentence split. Retries reuse this mood.
      if (config.language === 'zh' && !explicit && style !== null) {
        mood = mandarinMood(requests.join(' '));
      }
      // Read the selected language directly, without a Japanese rewrite.
      let directLines = requests;
      if (!explicit && config.firstChunkChars > 0) {
        if (config.language === 'en')
          directLines = firstEnglishSentence(requests, config.firstChunkChars);
        else if (requests[0]?.length > config.firstChunkChars) {
          // Keep a short Mandarin opening in one performance, avoiding a second pitch reset.
          const first = requests[0].match(/^(.{5,}?[。！？][。！？」』）)】］\]”’"']*)(.*)$/u);
          if (first && first[2].length >= 6)
            directLines = [first[1], first[2], ...requests.slice(1)];
        }
      }
      await speakAll(directLines, {
        ...common,
        tags: Promise.resolve({ tags: job.tags ?? [] }),
        fallback: () => null,
        firstWaitMs: 0,
      });
    } else if (shouldUseSpoken(job, requests, config)) {
      const spokenConfig = job.progress
        ? {
            ...config,
            style: /** @type {import('./tag.js').Style} */ (config.style),
            speak: 'progress',
            spoken: {
              ...config.spoken,
              maxChars: config.progress.maxChars,
            },
          }
        : {
            ...config,
            style: /** @type {import('./tag.js').Style} */ (config.style),
          };
      // shouldUseSpoken only passes jobs that carry the reply text.
      const parts = spokenParts(/** @type {string} */ (job.reply), spokenConfig, {
        harness: job.harness,
        isAlive,
        log,
        clean: job.clean === true,
      }).map((part, idx) =>
        part.then((p) =>
          packPart(
            p,
            config.packChars,
            config.chunkChars,
            idx === 0 ? config.firstChunkChars : 0,
            noPackTags
          )
        )
      );
      log(`spoken ${spokenConfig.speak} (${config.spoken.writer}): ${parts.length} part(s)`);
      await speakParts(parts, {
        ...common,
        fallback: (text) => rulesTag(text, spokenConfig.style),
      });
    } else {
      await speakAll(requests, {
        ...common,
        tags: explicit
          ? Promise.resolve({ tags: /** @type {(string | null)[]} */ (job.tags) })
          : pickTags(requests, config, { harness: job.harness }),
        fallback: explicit ? () => null : (i) => (style ? rulesTag(requests[i], style) : null),
        firstWaitMs: explicit ? 0 : (style?.firstWaitMs ?? 0),
        packChars: explicit ? 0 : config.packChars,
        chunkChars: config.chunkChars,
        firstChunkChars: config.firstChunkChars,
        noPackTags,
      });
    }
  } catch (error) {
    log(`say: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}
/* c8 ignore stop */

/** @param {string} line */
function logLine(line) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.appendFileSync(path.join(STATE_DIR, 'voice.log'), `${new Date().toISOString()} ${line}\n`);
}

/* c8 ignore start -- process entry point: spawns the player and talks to the engine; covered by voice.js test runs */
async function main() {
  const jobFile = process.argv[2];
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  fs.rmSync(jobFile, { force: true });
  const configFile = settingsPath();
  await migrateLegacyConfigSafely(configFile, {
    legacyVoiceFile: path.join(DIR, 'config.json'),
    stateFile: statePath(),
  });
  const config = loadConfig(configFile, { voiceDir: DIR });
  const pidFile = path.join(STATE_DIR, 'say.pid');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // Preview jobs already claimed their generation before probing the engine.
  // A stale child must not replace the stop or touch a newer player.
  if (job.generation && config.language !== 'ja') return;
  const generation = job.generation ?? claimGeneration(STATE_DIR);
  const isAlive = () => isCurrentGeneration(STATE_DIR, generation);
  if (!isAlive()) return;
  stopRecorded(pidFile, SAY_NAMES);
  if (!isAlive()) return;
  /** @type {import('node:child_process').ChildProcess | null} */
  let player = null;
  /** @type {Promise<void> | undefined} */
  let playerDone;
  const record = () => {
    if (!isAlive()) return;
    fs.writeFileSync(
      pidFile,
      JSON.stringify({ pid: process.pid, player: player?.pid, generation })
    );
  };
  record();
  const stop = () => {
    player?.kill();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  const playback = lazyPlayer((rate) => {
    if (!isAlive()) return { write: () => {} };
    const [cmd, args] = playerArgs(config.player, rate);
    const child = spawn(cmd, args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    child.on('error', (error) => logLine(`player: ${error.message}`));
    child.stdin.on('error', (error) => logLine(`player input: ${error.message}`));
    playerDone = new Promise((resolve) => {
      child.once('close', () => {
        playback.stop();
        resolve();
      });
    });
    player = child;
    record();
    if (!isAlive()) {
      child.kill();
      return { write: () => {} };
    }
    return { write: (/** @type {Buffer} */ pcm) => child.stdin.write(pcm) };
  }, config.leadMs);
  const result = await speakJob(job, config, { play: playback.play, isAlive, log: logLine });
  stopEnglish();
  if (result === false) {
    console.error('Speech failed. Check the voice log and engine settings.');
    process.exitCode = 1;
  }
  if (!isAlive()) {
    playback.stop();
    /** @type {import('node:child_process').ChildProcess | null} */ (player)?.kill();
    return;
  }
  playback.finish();
  /** @type {import('node:child_process').ChildProcess | null} */ (player)?.stdin?.end();
  await playerDone;
  try {
    const now = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
    if (now.pid === process.pid) fs.rmSync(pidFile, { force: true });
  } catch {
    // replaced or gone
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    logLine(`say: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  });
}
/* c8 ignore stop */
