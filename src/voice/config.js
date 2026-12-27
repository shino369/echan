/**
 * The voice synthesis settings: built-in defaults (docs/voice.md §6), overridden by the `tts`
 * object (and top-level `progress` boolean) in `<dataDir>/config.json`. Paths starting with ~ are
 * under the home folder; other relative paths resolve against `voiceDir` (`src/voice/`).
 */
import { SUMMARY_MODELS } from '../shared/summary.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isObject } from '../shared/motions.js';

const DEFAULT_VOICE_DIR = fileURLToPath(new URL('.', import.meta.url));

export const STYLE_DEFAULTS = {
  tagger: 'jev',
  speaker: 'A cheeky but caring anime girl, talking to the user she helps with coding.',
  tags: {
    '[甘えるように]': {
      covers: 'her usual sweet, friendly way of talking: informing, asking, inviting, explaining',
      not: 'lines with a clear emotion such as teasing, praise, pride, worry, or exasperation',
    },
    '[優しく]': {
      covers: "praising the listener's effort or comforting them",
      not: 'praising herself',
    },
    '[からかうように]': {
      covers: 'teasing or mocking the listener, pointing out their mistake playfully',
      not: 'boasting about her own skill or result; sighing at a repeated problem',
    },
    '[呆れたように]': {
      covers: 'exasperation or a sigh at the listener repeating a problem or ignoring advice',
      not: 'light teasing about a single mistake',
    },
    '[囁き]': {
      covers: 'whispering a secret or something intimate, close to the ear',
      not: 'normal-volume talk',
    },
    '[心配そうに]': {
      covers: "worry or concern about a failure, error, or the listener's wellbeing",
      not: 'comfort after the work is done',
    },
    '[得意げに]': {
      covers: 'pride in her own work, skill, or result; boasting',
      not: 'praising the listener; teasing the listener',
    },
  },
  default: '[甘えるように]',
  rules: [
    { match: 'えらい|よしよし|がんばった|おつかれ|お疲れ', tag: '[優しく]' },
    { match: 'わかんないの|ほらほら|ミスってる', tag: '[からかうように]' },
    { match: '当然よね|ふふん|あたしにかかれば', tag: '[得意げに]' },
    { match: 'おじさんさぁ|おじさんさあ|はぁ', tag: '[呆れたように]' },
    { match: 'ないしょ|内緒|ここだけの話', tag: '[囁き]' },
    { match: '失敗|落ちた|エラー', tag: '[心配そうに]' },
  ],
  firstWaitMs: 1000,
  timeoutMs: 10000,
};

/** Where speech.cpp's installer puts the binary: install.sh on macOS and Linux, install.ps1 on Windows. */
const SPEECH_DEFAULT = {
  posix: '~/.local/bin/speech',
  win32: '~/AppData/Local/Programs/speech.cpp/current/speech.exe',
};

/** Default voice file when running an Irodori-TTS model (distinct codec from Drama-3). */
export const IRODORI_DEFAULT_VOICE_FILE = 'voices/echan-irodori.voice.gguf';

/** speech.cpp's `codec_decoder` choices for `irodori-tts-v5-pdd4` / `-pdd2` (speech.cpp 0.19.0). */
export const CODEC_DECODERS = /** @type {readonly string[]} */ (
  Object.freeze(['original', 'w768-48k', 'w384-48k'])
);

/**
 * Named voices: `voice` in config.json picks the file that matches the
 * engine's codec (Drama-3, or Irodori-TTS v4.1/v5, which share one). An
 * explicit `voiceFile` always wins.
 */
export const VOICE_PRESETS = Object.freeze({
  echan: {
    drama: 'voices/echan.voice.gguf',
    irodori: IRODORI_DEFAULT_VOICE_FILE,
    summary: 'E-chan, the default voice',
  },
  'echan-calm': {
    drama: 'voices/echan-calm.voice.gguf',
    irodori: 'voices/echan-calm-irodori.voice.gguf',
    summary: 'E-chan, calmer and lower',
  },
});

/**
 * An own voice's name: its file in voices/ is `<name>.voice.gguf`. A plain folder-safe name of 1-80
 * characters: no leading `-`, dot or whitespace, no trailing dot or whitespace, never `=` (which
 * separates `--add-voice <name>=<path>`), no control or Windows-forbidden characters, and not a
 * Windows reserved device name (CON, NUL, COM1, …), so Japanese and internal-spaced names work.
 */
export const OWN_VOICE_NAME =
  /^(?![-.])(?!.*[\\/<>:"|?*=\p{Cc}])(?!.*[.\s]$)(?!\s)(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))[\s\S]{1,80}$/iu;

/** Named `--model` presets accepted on the CLI and in `config.json`. */
export const MODEL_PRESETS = Object.freeze({
  'drama-3-ja': {
    model: '~/Models/drama-3-japanese/Drama-35B-A3B-Japanese-v3-Q4_K.gguf',
    engine: /** @type {'drama'} */ ('drama'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Drama-3-Japanese Q4_K (~22 GB VRAM, most expressive)',
  },
  drama: {
    model: '~/Models/drama-3-japanese/Drama-35B-A3B-Japanese-v3-Q4_K.gguf',
    engine: /** @type {'drama'} */ ('drama'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Alias for drama-3-ja',
  },
  'irodori-tts-mf': {
    model: 'irodori-tts-mf',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v4.1 Small MF (4 steps, fastest, ~2 GB VRAM)',
  },
  'irodori-tts-16': {
    model: 'irodori-tts',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (16),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v4.1 Small RF (16 steps, fast/quality balance, ~2 GB VRAM)',
  },
  'irodori-tts-40': {
    model: 'irodori-tts',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (40),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v4.1 Small RF (40 steps, highest Small quality, ~2 GB VRAM)',
  },
  'irodori-tts-v5': {
    model: 'irodori-tts-v5',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (40),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v5 Small (40 steps, recommended v5 preset, ~1.8 GiB; speech.cpp 0.15.0+)',
  },
  'irodori-tts-v5-16': {
    model: 'irodori-tts-v5',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (16),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v5 Small (16 steps, faster first audio, ~1.8 GiB; speech.cpp 0.15.0+)',
  },
  'irodori-tts-v5-pdd4': {
    model: 'irodori-tts-v5-pdd4',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ ('w768-48k'),
    summary:
      'Irodori-TTS v5 PDD 4-step (DeNA distill, w768-48k decoder, ~1.8 GiB; speech.cpp 0.19.0+)',
  },
  'irodori-tts-v5-pdd2': {
    model: 'irodori-tts-v5-pdd2',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ ('w768-48k'),
    summary:
      'Irodori-TTS v5 PDD 2-step (DeNA distill, w768-48k decoder, short texts, ~1.8 GiB; 0.19.0+)',
  },
  'irodori-tts-large': {
    model: 'irodori-tts-large',
    engine: /** @type {'irodori'} */ ('irodori'),
    steps: /** @type {number | null} */ (null),
    codecDecoder: /** @type {string | null} */ (null),
    summary: 'Irodori-TTS v4 Large Q8_0 (~3.9 GB VRAM)',
  },
});

/**
 * Expand a preset name such as `irodori-tts-40` or `drama-3-ja`, or pass
 * through a raw catalog name / `.gguf` file path.
 *
 * @param {string} name
 * @returns {{
 *   preset: string | null, model: string, engine: 'drama' | 'irodori', steps: number | null,
 *   codecDecoder: string | null
 * }}
 */
export function resolveModelPreset(name) {
  const trimmed = name.trim();
  if (!trimmed) throw new Error('model name must not be empty');
  const key = trimmed.toLowerCase();
  if (Object.hasOwn(MODEL_PRESETS, key)) {
    const p = MODEL_PRESETS[/** @type {keyof typeof MODEL_PRESETS} */ (key)];
    return {
      preset: key,
      model: p.model,
      engine: p.engine,
      steps: p.steps,
      codecDecoder: p.codecDecoder,
    };
  }
  return {
    preset: null,
    model: trimmed,
    engine: detectEngine(trimmed),
    steps: null,
    codecDecoder: null,
  };
}

export const IRODORI_DEFAULTS = {
  /** Optional style caption passed as `instructions` (steers delivery over the voice file). Empty omits it. */
  instructions: '',
  /** Optional diffusion step count (`null` uses the model default: 4 for MF, 40 for RF; 16 balances RF speed/quality). */
  steps: /** @type {number | null} */ (null),
  /** Optional speaking rate multiplier (`null` uses the model default 1.0; valid 0.25–4.0). */
  speed: /** @type {number | null} */ (null),
  /**
   * Optional speech.cpp `codec_decoder` for `irodori-tts-v5-pdd4` / `-pdd2`: `original`,
   * `w768-48k`, or `w384-48k`. `null` omits the option (speech.cpp's default `original`).
   */
  codecDecoder: /** @type {string | null} */ (null),
  /** Map Drama `[tag]` names to Irodori inline emoji; unmapped tags are stripped so Irodori never reads them aloud. */
  tagEmoji: /** @type {Record<string, string>} */ ({
    '[甘えるように]': '😊',
    '[優しく]': '🫶',
    '[からかうように]': '😏',
    '[呆れたように]': '🙄',
    '[囁き]': '👂',
    '[心配そうに]': '🥺',
    '[得意げに]': '😎',
  }),
  /**
   * Irodori-TTS v5 reads Japanese tags aloud and ignores emoji, so on v5 each
   * plugin tag maps to an English tag from its tags.csv (all tier 1). A `<name>`
   * value wraps the rest of that sentence in `<name>` … `</name>`. Unmapped tags are stripped.
   */
  tagMap: /** @type {Record<string, string>} */ ({
    '[甘えるように]': '[cutesy tone]',
    '[優しく]': '[gentle]',
    '[からかうように]': '[playfully teasing]',
    '[呆れたように]': '[playfully exasperated]',
    '[囁き]': '<whisper>',
    '[心配そうに]': '[concerned]',
    '[得意げに]': '[playfully smug]',
  }),
};

export const VOICE_LANGUAGES = { ja: '日本語', en: 'English', zh: '中文（普通話）' };
/** @typedef {keyof typeof VOICE_LANGUAGES} VoiceLanguage */

// Names shared by voice status and both native menus. Whisper routes
// are selected by a manual cue, never by the Japanese preset controls.
export const FIXED_VOICES = {
  en: {
    model: 'KittenTTS 2',
    voice: 'Sweet Soft',
    whisperModel: 'Drama 3',
    whisperVoice: 'Night Train',
  },
  zh: { model: 'VoxCPM2', voice: 'Sugar', whisperModel: 'VoxCPM2', whisperVoice: 'Air' },
};

export const DEFAULTS = {
  language: /** @type {VoiceLanguage} */ ('ja'),
  speech: SPEECH_DEFAULT.posix,
  /** TTS engine family: `'auto'` detects `'irodori'` from the model name, otherwise `'drama'`. */
  engine: /** @type {'auto' | 'drama' | 'irodori'} */ ('auto'),
  /** Optional `speech serve --device` value (`auto`, `gpu`, `cpu`, or a `speech devices` name); null omits the flag. */
  device: /** @type {string | null} */ (null),
  model: '~/Models/drama-3-japanese/Drama-35B-A3B-Japanese-v3-Q4_K.gguf',
  voiceFile: 'voices/echan.voice.gguf',
  voice: 'echan',
  port: 8199,
  irodori: IRODORI_DEFAULTS,
  maxChars: 600,
  /**
   * Max characters per synthesis request. Keeping takes <= 50 chars lowers
   * Drama-3-Japanese early-EOS / dropped-word rates and reduces wait time.
   */
  chunkChars: 50,
  /**
   * Sentences with the same tag are joined while a request is shorter than this
   * (and within chunkChars). 0: off.
   */
  packChars: 45,
  /**
   * Keep the very first request short (unpacked beyond this) so first audio
   * starts quickly while subsequent requests synthesize in the background. 0: off.
   */
  firstChunkChars: 35,
  /** Silence after each take: 250 ms sounded rushed and clipped; the user picked 500 ms (2026-12-04). */
  gapMs: 500,
  /** Silence before the first audio of a reply, so a Bluetooth output is awake for the first sound. */
  leadMs: 400,
  /** Edge fade-in/out in milliseconds applied to each PCM take to prevent clicks at boundaries. */
  fadeMs: 12,
  /** Per-request timeout for `/v1/audio/speech` so a stalled engine never leaves say.js wedged. */
  synthTimeoutMs: 45000,
  /** How long `echan voice off` / `echan off` wait for the engine port to stop answering. */
  stopTimeoutMs: 15000,
  verifyTakes: true,
  /**
   * ASR model the engine also loads to check each take for lost words (docs/voice.md §6.3):
   * `qwen3-asr-0.6b` or `cohere-transcribe-2.0` (any `speech models` name passes
   * through); null or false: off, so takes play without waiting for the check.
   * A check that takes longer than asrTimeoutMs gives no answer, and the take plays.
   */
  asr: /** @type {string | null} */ ('qwen3-asr-0.6b'),
  asrTimeoutMs: 3000,
  /** Minimum normalized character length ratio (heard / expected) for takes >= 8 chars. */
  asrMinCoverage: 0.65,
  /**
   * When true (default), short replies and progress notes use Jev for fast
   * tagging and direct speech. When false, Jev is disabled and every reply
   * (including short replies and progress notes) is rewritten into natural
   * spoken Japanese by the harness's low-tier LLM (Haiku / Luna / Helium).
   */
  jev: true,
  /** Long replies (docs/voice.md §1.3): "summary" (one call), "chunks" (1-2 sentences per part), or "full" (read as shaped). */
  speak: 'summary',
  spoken: {
    /** "agent" (follows harness), "agy" (Antigravity CLI stream-json), or "local" (llama-server). */
    writer: 'agent',
    byHarness:
      /** @type {Record<string, string | { harness?: string, model?: string, profile?: string }>} */ ({}),
    minChars: 200,
    maxChars: 200,
    chunkChars: 200,
    inputChars: 6000,
    timeoutMs: 20000,
  },
  /**
   * Optional playback of intermediate progress notes spoken before tool calls
   * (PostToolUse / PostInvocation). Opt-in; set `progress: true` or
   * `progress: { enabled: true, ... }` in config.json. Always uses the fast
   * direct path (Jev/rules -> Drama, no LLM summary) and yields to Stop replies.
   */
  progress: {
    enabled: false,
    cooldownMs: 4000,
    skipWhilePlaying: true,
    maxChars: 140,
  },
  player: /** @type {string[] | null} */ (null),
  /** voice.js make: the caption that designs the voice and the neutral line it reads (no tags). */
  make: {
    caption:
      '若い女の子の、甘くてとてもかわいいアニメ声。すぐ近くで、やわらかく、ささやき気味に、親しげに話している。少しからかうように、いたずらっぽく話している。',
    line: 'おはよう、おじさん。今日もいっしょにがんばろうね！ほらほら、そんなのもわかんないの？ちょっとくらい失敗しても、ぜんぜん大丈夫なんだから。えらいえらい。',
  },
  /** @type {typeof STYLE_DEFAULTS | null} */
  style: STYLE_DEFAULTS,
  tagger: {
    jev: { url: 'https://api.typesafe.ai', model: 'jev-1.14.0' },
    agy: { bin: 'agy', model: SUMMARY_MODELS.agy },
    local: {
      url: 'http://127.0.0.1:8198',
      server: 'llama-server',
      model: '~/Models/llm/Qwen3.5-4B-Q4_K_M.gguf',
    },
  },
};

/** @typedef {Omit<typeof DEFAULTS, 'engine'> & { engine: 'drama' | 'irodori' }} VoiceConfig */

/**
 * Resolve the TTS engine family (`'drama'` or `'irodori'`) from an explicit
 * setting or the model name/path.
 *
 * @param {string} model
 * @param {string} [explicit]
 * @returns {'drama' | 'irodori'}
 */
export function detectEngine(model, explicit = 'auto') {
  if (explicit === 'irodori' || explicit === 'drama') return explicit;
  return /irodori/i.test(path.basename(model)) ? 'irodori' : 'drama';
}

/**
 * The Irodori-TTS generation a model runs: `5` when its name or file name
 * contains `v5` (`irodori-tts-v5`, `irodori-tts-v5:q4_k`, a local `…v5….gguf`),
 * else `4` (v4 and v4.1). Tags and voice design differ between them.
 *
 * @param {string} model
 * @returns {4 | 5}
 */
export function irodoriVersion(model) {
  return /v5/i.test(path.basename(model)) ? 5 : 4;
}

/**
 * Whether `model` runs one of speech.cpp's PDD models (`irodori-tts-v5-pdd4`, `-pdd2`, or a file
 * named after one). They take `codec_decoder` and refuse `steps`.
 * @param {string} model
 */
export function isPddModel(model) {
  return /pdd/i.test(path.basename(model));
}

/**
 * Whether `model` is a filesystem path rather than a `speech models` catalog
 * name such as `irodori-tts-mf` or `irodori-tts:q8_0`.
 *
 * @param {string} model
 */
function isModelPath(model) {
  return (
    model === '~' ||
    model.startsWith('~/') ||
    model.includes('/') ||
    model.includes('\\') ||
    /\.gguf$/i.test(model)
  );
}

/**
 * @param {string} p
 * @param {string} dir
 * @param {string} home
 */
function resolvePath(p, dir, home) {
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(1));
  return path.isAbsolute(p) ? p : path.join(dir, p);
}

/**
 * Load voice synthesis configuration from the single `<dataDir>/config.json` (`tts` object +
 * top-level `progress` boolean). Relative asset paths resolve against `voiceDir`.
 *
 * @param {string} configFile path to `<dataDir>/config.json`
 * @param {{
 *   voiceDir?: string,
 *   read?: (file: string, enc: 'utf8') => string,
 *   home?: string,
 *   platform?: NodeJS.Platform,
 * }} [options]
 * @returns {VoiceConfig}
 */
export function loadConfig(configFile, options = {}) {
  const dir = options.voiceDir ?? DEFAULT_VOICE_DIR;
  const read = options.read ?? ((f, e) => fs.readFileSync(f, e));
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  /** @type {Record<string, any>} */
  let raw = {};
  try {
    const parsed = JSON.parse(read(configFile, 'utf8'));
    if (isObject(parsed)) raw = parsed;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      throw error;
    }
  }
  /** @type {Partial<typeof DEFAULTS>} */
  const user = isObject(raw.tts) ? raw.tts : {};
  const style = user.style === null ? null : { ...STYLE_DEFAULTS, ...(user.style ?? {}) };
  const tagger = {
    jev: { ...DEFAULTS.tagger.jev, ...(user.tagger?.jev ?? {}) },
    agy: { ...DEFAULTS.tagger.agy, ...(user.tagger?.agy ?? {}) },
    local: { ...DEFAULTS.tagger.local, ...(user.tagger?.local ?? {}) },
  };
  const make = { ...DEFAULTS.make, ...(user.make ?? {}) };
  const spoken = { ...DEFAULTS.spoken, ...(user.spoken ?? {}) };
  const rawModelInput = user.model ?? DEFAULTS.model;
  const presetMatch = Object.hasOwn(MODEL_PRESETS, rawModelInput.toLowerCase())
    ? MODEL_PRESETS[/** @type {keyof typeof MODEL_PRESETS} */ (rawModelInput.toLowerCase())]
    : null;
  const rawModel = presetMatch ? presetMatch.model : rawModelInput;
  const engine = detectEngine(
    rawModel,
    user.engine ?? (presetMatch ? presetMatch.engine : DEFAULTS.engine)
  );
  const irodori = {
    ...IRODORI_DEFAULTS,
    ...(presetMatch?.steps !== null && presetMatch?.steps !== undefined
      ? { steps: presetMatch.steps }
      : {}),
    ...(presetMatch?.codecDecoder ? { codecDecoder: presetMatch.codecDecoder } : {}),
    ...(user.irodori ?? {}),
    tagEmoji: {
      ...IRODORI_DEFAULTS.tagEmoji,
      ...(user.irodori?.tagEmoji ?? {}),
    },
    tagMap: {
      ...IRODORI_DEFAULTS.tagMap,
      ...(user.irodori?.tagMap ?? {}),
    },
  };
  if (
    irodori.codecDecoder !== null &&
    !(typeof irodori.codecDecoder === 'string' && CODEC_DECODERS.includes(irodori.codecDecoder))
  ) {
    irodori.codecDecoder = presetMatch?.codecDecoder ?? null;
  }
  // PDD models refuse `steps`; only PDD models take `codecDecoder`.
  if (engine === 'irodori' && isPddModel(rawModel)) irodori.steps = null;
  else irodori.codecDecoder = null;
  const rawProgressTuning = /** @type {unknown} */ (user.progress);
  const tuning = isObject(rawProgressTuning) ? rawProgressTuning : {};
  const progress = {
    ...DEFAULTS.progress,
    ...(typeof tuning.cooldownMs === 'number' ? { cooldownMs: tuning.cooldownMs } : {}),
    ...(typeof tuning.skipWhilePlaying === 'boolean'
      ? { skipWhilePlaying: tuning.skipWhilePlaying }
      : {}),
    ...(typeof tuning.maxChars === 'number' ? { maxChars: tuning.maxChars } : {}),
    enabled: typeof raw.progress === 'boolean' ? raw.progress : DEFAULTS.progress.enabled,
  };
  const speech = platform === 'win32' ? SPEECH_DEFAULT.win32 : SPEECH_DEFAULT.posix;
  const voice = user.voice ?? DEFAULTS.voice;
  const voiceKey = typeof voice === 'string' ? voice.trim().toLowerCase() : '';
  const voicePreset = Object.hasOwn(VOICE_PRESETS, voiceKey)
    ? VOICE_PRESETS[/** @type {keyof typeof VOICE_PRESETS} */ (voiceKey)]
    : VOICE_PRESETS.echan;
  const defaultVoiceFile = voicePreset[engine];
  const config = {
    ...DEFAULTS,
    speech,
    voiceFile: defaultVoiceFile,
    ...user,
    model: rawModel,
    language:
      user.language === 'en' || user.language === 'zh'
        ? user.language
        : user.language === undefined && raw.tts?.english === true
          ? 'en'
          : DEFAULTS.language,
    engine,
    irodori,
    style,
    tagger,
    make,
    spoken,
    progress,
  };
  // Allow room for the explanation after a short English opener. This
  // budget spans multiple takes, so the first one can still play early.
  if (config.language === 'en' && typeof tuning.maxChars !== 'number')
    config.progress.maxChars = 300;
  if (/** @type {unknown} */ (config.asr) === false) config.asr = null;
  if (config.jev === false && config.style && (config.style.tagger ?? 'jev') === 'jev') {
    config.style = { ...config.style, tagger: 'agent' };
  }
  config.speech =
    config.speech.includes('/') || config.speech.includes('\\')
      ? resolvePath(config.speech, dir, home)
      : config.speech;
  config.model = isModelPath(config.model) ? resolvePath(config.model, dir, home) : config.model;
  config.voiceFile = resolvePath(config.voiceFile, dir, home);
  config.tagger.local.model = resolvePath(config.tagger.local.model, dir, home);
  return config;
}
