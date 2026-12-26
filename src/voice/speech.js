/**
 * Shape an agent reply into the requests the TTS engine speaks (docs/voice.md §1.3).
 *
 * Pure functions: no I/O, so the Stop hook can call them inside its time limit.
 */
import { REDACTED, redactSecrets } from '../agents/redact.js';

const EMPHASIS = /(\*\*|~~|\*)(?=\S)([^\n]*?\S)\1/g;

/** Normalize before the hook's first redaction too, since the dialogue box
 * may receive only the redacted copy. In **password:** the final ** would
 * otherwise be mistaken for the value.
 * @param {string} text @param {boolean} [english]
 */
export function redactReply(text, english = false) {
  if (!english) return redactSecrets(text);
  // A label may contain the separator, or the separator can follow the
  // entire link. Keep ordinary links intact for the markup pass.
  const labels = text.replace(/\[([^[\]\n]+)\]\([^\n)]*\)/g, (link, label, offset) => {
    const key = label.replace(/^[*_~]+|[*_~]+$/g, '').trim();
    return /[=:]$/.test(key) ||
      /^\s*[=:]/.test(text.slice(offset + link.length, offset + link.length + 32))
      ? key
      : link;
  });
  const plain = labels
    .replace(/(?<![\w*~])[_*~]+(?=[a-z0-9][\w-]*[*~]*\s*[:=])/gi, '')
    .replace(/([:=])[*_~]+(?=\s)/g, '$1')
    .replace(/([a-z0-9])[*_~]+(?=\s*[:=])/gi, '$1')
    .replace(EMPHASIS, '$2');
  return redactSecrets(plain);
}

/** A reply is spoken only when this share of its letters is kana or kanji (the language guard's MIN_SHARE). */
export const MIN_JAPANESE_SHARE = 0.2;

const JAPANESE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー]/gu;
const LETTER = /\p{L}/gu;
/** Inline code kept as a word: one short token with no path in it (`"jev"`, `Q4_K`). */
const SHORT_CODE = /^[\w.-]{1,24}$/;
/** Simple boolean setting pair (`jev: true`, `avatar: false`); no dots and space after `:`. */
const BOOL_KV = /^([A-Za-z_][\w-]{0,16}):\s+(true|false|null|on|off)$/;
/** Numeric setting pair (`scale: 3.9`, `port: 8199`): key must be in SAFE_NUM_KEYS so codes/OTPs are never spoken. */
const NUM_KV = /^([A-Za-z_][\w-]{0,16}):\s+(\d+(?:\.\d+)?)$/;
const SAFE_NUM_KEYS = new Set([
  'scale',
  'steps',
  'port',
  'width',
  'height',
  'x',
  'y',
  'fps',
  'rate',
  'size',
  'count',
  'limit',
  'max',
  'min',
  'timeout',
  'delay',
  'duration',
  'volume',
  'opacity',
  'speed',
  'weight',
  'level',
  'round',
  'version',
  'status',
  'chunkchars',
  'maxchars',
  'minchars',
  'packchars',
  'firstchunkchars',
  'inputchars',
  'timeoutms',
  'firstwaitms',
]);
const SECRET_KEY_RE = /(?:secret|token|key|pass|auth|otp|pin|cred)/i;
/** A `file.ext:line` or `file.ext:line:col` reference (`speech.test.js:42`, `DESIGN.md:12`). */
const FILE_LINE = /^[\w.-]+\.[a-z]{1,5}:\d+(?::\d+)?$/i;
/** A backticked http(s) URL (`https://example.com/a`). */
const URL_CODE = /^https?:\/\/\S+$/i;
/** Backticked Windows drive path (may contain spaces, e.g. `C:\Program Files\app.exe`). */
const WIN_PATH = /^[A-Za-z]:\\[^\n<>|?*"]+$/;
/** Backticked slash path (may contain non-ASCII filenames, e.g. `src/日本語.js`). */
const SLASH_PATH = /^(?:\.{0,2}\/|~\/|[\w.-]+\/)[^\s|&;<>()"'`]+$/;
const COMMIT_NOUN = /(?:コミット|ハッシュ|差分|リビジョン|PR)\s*$/;
const FILE_NOUN = /(?:ファイル|パス)\s*$/;
const URL_NOUN = /(?:リンク|URL)\s*$/i;
const COMMAND_NOUN = /コマンド\s*$/;
const PROCESS_NOUN = /(?:処理|条件|式|コード)\s*$/;
/** Shell/CLI command prefix for particle-followed dropped inline code. */
const CLI_COMMAND =
  /^(?:pnpm|npm|npx|yarn|node|git|gh|uv|python3?|pwsh|powershell|bash|sh|curl|ffmpeg|speech|echan|claude|codex|agy|dsh|vitest|playwright|eslint|prettier|tsc)\s+\S/;
const SPOKEN_CHECKS = new Map([
  ['pnpm check', 'チェック'],
  ['pnpm task verify', 'タスクの検証'],
]);

/** @param {string} s */
const isHexOnly = (s) => /^[0-9a-f]{7,40}$/.test(s);
/** @param {string} s */
const isMixedHexSha = (s) => isHexOnly(s) && /[0-9]/.test(s) && /[a-f]/.test(s);

/** True for a git commit SHA (`a98a01a`, or numeric `7038225` in commit context) or range (`9171193..7038225`). @param {string} s @param {boolean} inContext */
const isCommitHash = (s, inContext) => {
  const parts = s.split(/\.{2,3}/);
  if (parts.length === 2) return parts.every(isHexOnly);
  return parts.length === 1 && (inContext ? isHexOnly(parts[0]) : isMixedHexSha(parts[0]));
};

/** @param {string} word */
const isFilePath = (word) =>
  WIN_PATH.test(word) ||
  (!/\s/.test(word) &&
    (FILE_LINE.test(word) ||
      (SLASH_PATH.test(word) && /\p{L}/u.test(word)) ||
      stripPaths(word).trim() === ''));

/**
 * Function or method name of a single inline call (`toSpeech(text, UNCAPPED)` -> `toSpeech`,
 * `.filter(hasJapanese)` -> `filter`, `win.setAlwaysOnTop(...)` -> `setAlwaysOnTop`); ignores
 * parentheses inside quoted string literals and returns null for compound expressions like
 * `foo() + bar()`.
 * @param {string} word
 */
function callName(word) {
  const open = word.indexOf('(');
  if (open < 1 || !word.endsWith(')')) return null;
  let depth = 0;
  let quote = '';
  let prev = '(';
  for (let i = open; i < word.length; i += 1) {
    const ch = word[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '/' && '(,=:!?[&|;'.includes(prev)) {
      let inClass = false;
      for (i += 1; i < word.length; i += 1) {
        if (word[i] === '\\') i += 1;
        else if (word[i] === '[') inClass = true;
        else if (word[i] === ']') inClass = false;
        else if (word[i] === '/' && !inClass) break;
      }
      prev = '/';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      prev = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth === 0 && i < word.length - 1) return null;
    if (!/\s/.test(ch)) prev = ch;
  }
  if (depth !== 0 || quote) return null;
  const m = /^(?:[A-Za-z_][\w$-]{0,23}\.){0,3}\.?([A-Za-z_][\w-]{0,23})$/.exec(word.slice(0, open));
  return m ? m[1] : null;
}

/**
 * Shapes one backticked inline-code span and its optional trailing Japanese particle for TTS.
 * @param {string} code
 * @param {string} particle
 * @param {string} before
 */
function formatInlineCode(code, particle, before) {
  const word = code.trim().replace(/^["']|["']$/g, '');
  if (!word) return ` ${particle}`;
  if (redactSecrets(word) !== word) return ` ${particle}`;
  const spoken = particle ? SPOKEN_CHECKS.get(word.replace(/[ \t]+/g, ' ')) : undefined;
  if (spoken) return `${spoken}${particle}`;
  const hasCommitNoun = COMMIT_NOUN.test(before);
  if (isCommitHash(word, hasCommitNoun)) {
    return particle && !hasCommitNoun ? `コミット${particle.trimStart()}` : ` ${particle}`;
  }
  const fn = callName(word);
  if (fn) return `${fn}${particle}`;
  if (URL_CODE.test(word)) {
    return particle && !URL_NOUN.test(before) ? `リンク${particle.trimStart()}` : ` ${particle}`;
  }
  if (isFilePath(word)) {
    return particle && !FILE_NOUN.test(before)
      ? `そのファイル${particle.trimStart()}`
      : ` ${particle}`;
  }
  if (SHORT_CODE.test(word)) return `${word}${particle}`;
  const boolKv = BOOL_KV.exec(word);
  if (boolKv) {
    return SECRET_KEY_RE.test(boolKv[1]) ? ` ${particle}` : `${boolKv[1]} ${boolKv[2]}${particle}`;
  }
  const numKv = NUM_KV.exec(word);
  if (numKv) {
    if (SAFE_NUM_KEYS.has(numKv[1].toLowerCase())) return `${numKv[1]} ${numKv[2]}${particle}`;
    return ` ${particle}`;
  }
  if (particle) {
    if (CLI_COMMAND.test(word)) {
      return COMMAND_NOUN.test(before) ? ` ${particle}` : `コマンド${particle.trimStart()}`;
    }
    return PROCESS_NOUN.test(before) ? ` ${particle}` : `その処理${particle.trimStart()}`;
  }
  return ' ';
}
const OPEN = '「『（(【［[';
const CLOSE = '」』）)】］]';
const END = '。！？';
/**
 * A space between a number and its counter ("5 通り", "6 行", "5 つ"): Drama dropped or
 * garbled the number with it and read it without (measured 2026-12-04). Spaces around Latin words
 * stay: without them Drama cut "PNPM と LLM と ffmpeg を使うよ" short.
 */
const COUNTER_SPACE = /(?<=\p{N})[ \t]+(?=[\p{Script=Han}つ])/gu;
const LEADING_PUNCT = /^[\s：:・、，,。」』）)】］\]]+/;
/** A markdown table's delimiter row, with or without outer pipes (`--- | :---:`). */
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
/** Box-drawing walls, corners, and joints: rows of a drawn table or a file tree. Lone ─ stays (a Japanese dash). */
const BOX_FRAME = /[│┃║├┤┬┴┼└┘┌┐┏┓┗┛┣┫┳┻╋╔╗╚╝╠╣╦╩╬]/;
// One code point each: pictographs, card-suit hearts, and the emoji joiners (VS16 U+FE0F, ZWJ U+200D).
const PICTOGRAPHS = /(?:[\p{Extended_Pictographic}♡♢♤♧]|\uFE0F|\u200D)/gu;
/** Scoped tags Irodori-TTS v5 defines (`<name>…</name>`); a script line may use them directly. */
export const V5_SCOPED_TAGS = new Set([
  'soft',
  'whisper',
  'slow',
  'fast',
  'forceful',
  'emphasis',
  'stress',
]);
const SCOPED_NAMES = [...V5_SCOPED_TAGS].join('|');
const SCOPED_TAG_RE = new RegExp(`</?(?:${SCOPED_NAMES})>`, 'g');
const SCOPED_TOKEN_RE = new RegExp(`</?(${SCOPED_NAMES})>`, 'g');
const EMPTY_SCOPE_RE = new RegExp(`<(${SCOPED_NAMES})>\\s*</\\1>`, 'g');
const HTML_BLOCK = /<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// Only an identifiable link destination takes precedence over scripted dialogue.
const LINK_TARGET =
  /^(?:[a-z][\w+.-]*:\/\/|mailto:|tel:|#|(?:\.{0,2}|[a-z]:)[/\\])|^[^\s?#]+\.[a-z][a-z\d]*(?:[?#].*)?$/i;
const SCRIPT_HTML_BLOCK = new RegExp(`(?!<(?:${SCOPED_NAMES})>)${HTML_BLOCK.source}`, 'gi');
// Include opening punctuation up to the first spoken letter or number.
const TAG_RUN = /(?:(?:\[[^\]\n]*\]|<[^>\n]*>)[^\p{L}\p{N}[<]*)+/gu;
const SCRIPT_TAG_RE = new RegExp(`\\[[^\\]\\n]*\\]|</?(?:${SCOPED_NAMES})>`);

/**
 * Share of letters that are kana or kanji; 0 when there are no letters.
 *
 * @param {string} text
 * @returns {number}
 */
export function japaneseShare(text) {
  const letters = text.match(LETTER)?.length ?? 0;
  if (letters === 0) return 0;
  return (text.match(JAPANESE)?.length ?? 0) / letters;
}

/** @param {string} text */
const hasJapanese = (text) => new RegExp(JAPANESE.source, 'u').test(text);

/** `[\w.-]`: characters a path segment can hold. @param {number} code */
const isPathChar = (code) =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 46 ||
  code === 45;
/** @param {number} code */
const isLetter = (code) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
/** @param {number} code */
const isDigit = (code) => code >= 48 && code <= 57;
/** @param {number} code */
const isPathSlash = (code) => code === 47 || code === 92;

/**
 * End of the `[\w.-]+` run starting at `i`.
 *
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function pathWordEnd(text, i) {
  let p = i + 1;
  while (p < text.length && isPathChar(text.charCodeAt(p))) p += 1;
  return p;
}

/**
 * End of the digits run starting at `i`.
 *
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function digitEnd(text, i) {
  let p = i;
  while (p < text.length && isDigit(text.charCodeAt(p))) p += 1;
  return p;
}

/**
 * End of one or more `[\\/][\w.-]+` segments starting at `i`, then optional `:digits(:digits)?`;
 * -1 when no segment starts there.
 *
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function pathTailEnd(text, i) {
  const n = text.length;
  let p = i;
  let segments = 0;
  while (p < n && isPathSlash(text.charCodeAt(p))) {
    const start = p + 1;
    if (start >= n || !isPathChar(text.charCodeAt(start))) break;
    p = pathWordEnd(text, start);
    segments += 1;
  }
  if (segments === 0) return -1;
  if (p < n && text.charCodeAt(p) === 58) {
    const first = digitEnd(text, p + 1);
    if (first > p + 1) {
      p = first;
      if (p < n && text.charCodeAt(p) === 58) {
        const second = digitEnd(text, p + 1);
        if (second > p + 1) p = second;
      }
    }
  }
  return p;
}

/**
 * Replace path-like tokens containing a letter with a space; numeric paths (`20/24`)
 * stay. Matches the former regex exactly in linear time, without backtracking over
 * a long word that has no slash.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripPaths(text) {
  if (!text.includes('/') && !text.includes('\\')) return text;
  const n = text.length;
  let out = '';
  let last = 0;
  let i = 0;
  while (i < n) {
    const code = text.charCodeAt(i);
    let start = -1;
    let end = -1;
    if (code === 126) {
      // `~` prefix (optionally followed by a slash), then a path tail.
      let p = i + 1;
      if (p < n && isPathSlash(text.charCodeAt(p))) p += 1;
      if (p < n && isPathChar(text.charCodeAt(p))) {
        const tail = pathTailEnd(text, pathWordEnd(text, p));
        if (tail >= 0) {
          start = i;
          end = tail;
        }
      }
      if (start < 0) {
        i += 1;
        continue;
      }
    } else if (isPathSlash(code)) {
      // A leading slash, then a segment and a tail: `/a/b`.
      const p = i + 1;
      const tail =
        p < n && isPathChar(text.charCodeAt(p)) ? pathTailEnd(text, pathWordEnd(text, p)) : -1;
      if (tail < 0) {
        i += 1;
        continue;
      }
      start = i;
      end = tail;
    } else if (isPathChar(code)) {
      const wordEnd = pathWordEnd(text, i);
      if (
        wordEnd < n &&
        text.charCodeAt(wordEnd) === 58 &&
        isLetter(text.charCodeAt(wordEnd - 1))
      ) {
        // A drive prefix (`C:`) can start mid-word right before its colon.
        let p = wordEnd + 1;
        if (p < n && isPathSlash(text.charCodeAt(p))) p += 1;
        const tail =
          p < n && isPathChar(text.charCodeAt(p)) ? pathTailEnd(text, pathWordEnd(text, p)) : -1;
        if (tail >= 0) {
          start = wordEnd - 1;
          end = tail;
        }
      } else if (wordEnd < n && isPathSlash(text.charCodeAt(wordEnd))) {
        const tail = pathTailEnd(text, wordEnd);
        if (tail >= 0) {
          start = i;
          end = tail;
        }
      }
      if (start < 0) {
        const boundary = wordEnd < n ? text.charCodeAt(wordEnd) : -1;
        i = boundary === 58 || isPathSlash(boundary) ? wordEnd + 1 : wordEnd;
        continue;
      }
    } else {
      i += 1;
      continue;
    }
    out += text.slice(last, start);
    const path = text.slice(start, end);
    out += /[A-Za-z]/.test(path) ? ' ' : path;
    last = end;
    i = end;
  }
  return last === 0 ? text : out + text.slice(last);
}

/**
 * Remove everything that is not prose: code, tables, HTML, images, URLs, paths,
 * markdown symbols, pictographs, and secrets.
 *
 * @param {string} text
 * @param {{ clean?: boolean, english?: boolean, keepNumbers?: boolean, keepScopes?: boolean, dropInlineCode?: boolean, isTag?: (tag: string) => boolean }} [options] See toSpeech and scriptRequests.
 * @returns {string}
 */
function stripMarkup(
  text,
  {
    clean = false,
    english = false,
    keepNumbers = false,
    keepScopes = false,
    dropInlineCode = false,
    isTag,
  } = {}
) {
  const kept = [];
  let fence = null;
  let table = false;
  let dropped = false;
  for (const line of text.split(/\r?\n/)) {
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null;
      dropped = true;
      continue;
    }
    if (open) {
      fence = open[1];
      dropped = true;
      continue;
    }
    if (/^\s*\|/.test(line) || BOX_FRAME.test(line)) {
      dropped = true;
      continue;
    }
    if (TABLE_DELIMITER.test(line)) {
      if (kept.at(-1)?.includes('|')) kept.pop();
      table = true;
      dropped = true;
      continue;
    }
    if (table && line.includes('|')) {
      dropped = true;
      continue;
    }
    table = false;
    kept.push(line);
  }
  // Inline code first: a secret-like `TOKEN=value` inside it must not eat the closing
  // backtick, or every later pair flips and prose is dropped while code is read.
  const joined = kept.join('\n');
  let codeChanged = false;
  const prose = joined.replace(
    /`+([^`\n]*)`+([ \t]*(?:から|まで|より|[はがをでにともへの]))?/g,
    (match, code, particle = '', offset = 0) => {
      if (dropInlineCode) {
        codeChanged = true;
        return ` ${particle}`;
      }
      const before = joined.slice(Math.max(0, offset - 16), offset);
      const keptText = formatInlineCode(code, particle, before);
      if (keptText !== match) codeChanged = true;
      return keptText;
    }
  );
  // A clean input can skip re-redacting only when stripping changed nothing before
  // redaction; markup removal can bring text together into a new secret pattern.
  const safe =
    clean && !dropped && !codeChanged && prose === text ? prose : redactReply(prose, english);
  const withoutPaths = stripPaths(
    (english ? safe : safe.split(REDACTED).join(' '))
      .replace(keepScopes ? SCRIPT_HTML_BLOCK : HTML_BLOCK, ' ')
      .replace(/<[^>]+>/g, (tag) => {
        const scoped = /^<(\/?)([a-z][\w-]*)>$/.exec(tag);
        return keepScopes && scoped && V5_SCOPED_TAGS.has(scoped[2]) ? tag : ' ';
      })
      .replace(/(!?)\[([^\]]*)\]\(([^)]*)\)/g, (match, image, label, target) => {
        // In a script, [soft inhale](Are you awake?) is dialogue. Still strip
        // actual Markdown destinations such as URLs, paths and anchors.
        if (isTag?.(`[${label}]`) && !LINK_TARGET.test(target.trim())) return match;
        return image ? ' ' : label || match;
      })
      .replace(/https?:\/\/[^<\s()（）「」、。]+/g, ' ')
  );
  const normalized = withoutPaths
    .replace(/\b[\w-]+\.[a-z]{1,5}:\d+\b/gi, ' ')
    // A manual countdown like "3. 2. 1." looks like an ordered list.
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|(\d+[.)]\s+))/gm, keepNumbers ? '$1' : '')
    .replace(EMPHASIS, '$2')
    .replace(new RegExp(`(?:${PICTOGRAPHS.source})+[ \\t]+`, 'gu'), '\n')
    // A heart ends the persona's sentence: "終わったよ♡手で" would run together once it is dropped.
    .replace(
      /(?<=[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}ー])[♡♥❤💕💖💗]+️?(?=[\p{L}\p{N}])/gu,
      '。'
    )
    .replace(PICTOGRAPHS, '');
  // Removing emphasis or a link can expose an assignment. Check again
  // before splitting or turning the underscore in API_KEY into a space.
  // Strip delivery scopes before the final assignment check, while keys
  // such as API_KEY still contain their underscores.
  const cleaned = english
    ? redactSecrets(normalized.replace(SCOPED_TAG_RE, '')).split(REDACTED).join(' ')
    : normalized;
  const preserveCase = english && englishProse(cleaned);
  return (
    cleaned
      // Forms Drama reads badly (measured, voice-plugin task s1): "#81" as a
      // hashtag, "Q4_K_M" mumbled, a vowel-less word such as "pnpm" cut short.
      .replace(/#(?=\d)/g, '')
      .replace(/(?<=[A-Za-z0-9])_(?=[A-Za-z0-9])/g, ' ')
      .replace(
        keepScopes
          ? /\[[^\]\n]*\]|\b[bcdfghjklmnpqrstvwxz]{2,6}\b/g
          : /\b[bcdfghjklmnpqrstvwxz]{2,6}\b/g,
        (match) => (preserveCase || match.startsWith('[') ? match : match.toUpperCase())
      )
      .replace(/[（(「『[]\s*(?:(?:→|->|=>|[-–—・:,、])\s*)*[）)」』\]]/g, '')
  );
}

/**
 * Cut one line after 。！？ outside brackets, keeping the closing brackets and
 * repeated marks that follow with the sentence.
 *
 * @param {string} line
 * @returns {string[]}
 */
function sentencesOf(line) {
  const out = [];
  let current = '';
  let depth = 0;
  let ended = false;
  for (const ch of line) {
    if (ended && !END.includes(ch) && !(CLOSE.includes(ch) && depth === 0)) {
      out.push(current);
      current = '';
      ended = false;
    }
    current += ch;
    if (OPEN.includes(ch)) depth += 1;
    else if (CLOSE.includes(ch)) depth = Math.max(0, depth - 1);
    else if (END.includes(ch) && depth === 0) ended = true;
  }
  if (current) out.push(current);
  return out;
}

const SOFT_BREAK = /[，,;；:：→」』）)】］\]]/;
const DROP_BREAK = /[・]/;
const WORD_CHAR = /[A-Za-z0-9._-]/;

/**
 * Splits one clause longer than `limit` without cutting inside a Latin/digit word.
 * Prefers soft punctuation/separators in the upper half, then whitespace in the
 * upper half, then a non-word boundary before falling back to a hard cut.
 *
 * @param {string} piece
 * @param {number} limit
 * @param {boolean} protectTags
 * @returns {string[]}
 */
function sliceLongPiece(piece, limit, protectTags) {
  let rest = piece.trim();
  const width = Number.isFinite(limit) ? Math.floor(limit) : Infinity;
  if (width < 1) return rest ? [rest] : [];
  const parts = [];
  while (rest.length > width) {
    // Adjacent tags describe the same words. If the prefix fills the budget,
    // allow a normal chunk of speech after it instead of sending tags alone.
    const spans = (protectTags ? [...rest.matchAll(TAG_RUN)] : []).map((m) => [
      /** @type {number} */ (m.index),
      /** @type {number} */ (m.index) + m[0].length,
    ]);
    const prefix = spans[0]?.[0] === 0 ? spans[0][1] : 0;
    const max = prefix >= width ? prefix + width : width;
    if (rest.length <= max) break;
    const minSoft = Math.max(1, Math.floor(max / 2));
    const blocked = (/** @type {number} */ k) => spans.some(([s, e]) => k > s && k <= e);
    let cut = -1;
    let dropSep = false;

    // 1. Prefer punctuation / closing brackets / middle dot in the upper half.
    for (let k = max; k >= minSoft; k -= 1) {
      if (DROP_BREAK.test(rest[k]) && !blocked(k)) {
        cut = k;
        dropSep = true;
        break;
      }
      const ch = rest[k - 1];
      if (SOFT_BREAK.test(ch) && !blocked(k)) {
        cut = k;
        break;
      }
      if (DROP_BREAK.test(ch) && k > 1 && !blocked(k - 1)) {
        cut = k - 1;
        dropSep = true;
        break;
      }
    }

    // 2. Otherwise prefer a whitespace boundary in the upper half so early words are not orphaned.
    if (cut < 0) {
      for (let k = max; k >= minSoft; k -= 1) {
        if (/\s/.test(rest[k]) && !blocked(k)) {
          cut = k;
          break;
        }
        if (k > 1 && /\s/.test(rest[k - 1]) && !blocked(k - 1)) {
          cut = k - 1;
          break;
        }
      }
    }

    // 3. Avoid cutting inside a Latin/digit token (e.g. "VTubeStudio" or "Echan_v2.3").
    if (cut < 0 && WORD_CHAR.test(rest[max - 1]) && WORD_CHAR.test(rest[max])) {
      let k = max - 1;
      while (k > 0 && WORD_CHAR.test(rest[k - 1])) k -= 1;
      if (k > 0 && !blocked(k)) cut = k;
    }

    // 4. Hard cut fallback (never split a UTF-16 surrogate pair).
    if (cut <= 0) {
      cut = max;
      dropSep = false;
      const code = rest.charCodeAt(cut - 1);
      // Keep the first spoken code point with its tags even if it needs two units.
      if (code >= 0xd800 && code <= 0xdbff) cut += cut === prefix + 1 ? 1 : -1;
    }

    // 5. Never cut inside a [tag] or a <scoped> tag, or right after one.
    const span = spans.find(([s, e]) => cut > s && cut <= e);
    if (span) {
      cut = span[0];
      dropSep = false;
    }

    const head = (dropSep ? rest.slice(0, cut).replace(/[・\s]+$/, '') : rest.slice(0, cut)).trim();
    if (head) parts.push(head);
    const tail = rest.slice(cut);
    rest = (dropSep ? tail.replace(/^[・\s]+/, '') : tail).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Split text into requests: one per sentence (cut at 。！？, at . ! ? before a
 * space, and at line breaks); a sentence over `chunkChars` is cut at 、 (and
 * never inside a Latin/digit word when a clause still exceeds `chunkChars`).
 *
 * @param {string} text
 * @param {number} chunkChars
 * @param {boolean} [protectTags]
 * @returns {string[]}
 */
export function splitRequests(text, chunkChars, protectTags = true) {
  const sentences = text
    .split(/\n+/)
    .flatMap(sentencesOf)
    .flatMap((part) => part.split(/(?<=[.!?])\s+/))
    .map((s) => s.replace(/\s+/g, ' ').replace(LEADING_PUNCT, '').replace(COUNTER_SPACE, '').trim())
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
  return sentences.flatMap((sentence) => {
    if (sentence.length <= chunkChars) return [sentence];
    const pieces = sentence.match(/[^、]+(?:、|$)/g) ?? [sentence];
    const out = [];
    for (const piece of pieces) {
      const parts = sliceLongPiece(piece, chunkChars, protectTags);
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        const last = out.length - 1;
        if (
          i === 0 &&
          last >= 0 &&
          out[last].endsWith('、') &&
          (out[last].length + part.length <= chunkChars ||
            (protectTags && SCRIPT_TAG_RE.test(out[last]) && !hasSpeech(out[last])))
        ) {
          out[last] += part;
        } else {
          out.push(part);
        }
      }
    }
    return out.map((s) => s.trim()).filter(Boolean);
  });
}

/** @param {string} text */
const stripScriptTags = (text) => text.replace(SCOPED_TAG_RE, '').replace(/\[[^\]\n]*\]/g, '');

/** Whether a request holds letters or numbers besides tags. @param {string} text */
const hasSpeech = (text) => /[\p{L}\p{N}]/u.test(stripScriptTags(text));

/**
 * Keep trailing events, closing tags and punctuation with the preceding sentence.
 * @param {string[]} requests
 */
function mergeEventRequests(requests) {
  /** @type {string[]} */
  const out = [];
  for (const request of requests) {
    if (out.length > 0 && !hasSpeech(request)) {
      out[out.length - 1] += request;
    } else {
      out.push(request);
    }
  }
  return out;
}

/**
 * Makes every request carry its own scoped tags: scopes opened in an earlier request are
 * reopened here, and scopes still open at its end are closed, so splitting a line into
 * sentences never leaves a missing or stray `<name>` tag.
 * @param {string[]} requests
 */
export function balanceScopes(requests) {
  /** @type {string[]} */
  const open = [];
  /** @type {string[]} */
  const out = [];
  for (const request of mergeEventRequests(requests)) {
    let body = open.map((name) => `<${name}>`).join('');
    let last = 0;
    for (const m of request.matchAll(SCOPED_TOKEN_RE)) {
      body += request.slice(last, m.index);
      last = /** @type {number} */ (m.index) + m[0].length;
      const name = /** @type {string} */ (m[1]);
      if (m[0].startsWith('</')) {
        const at = open.lastIndexOf(name);
        if (at < 0) continue;
        open.splice(at, 1);
        body += m[0];
      } else {
        open.push(name);
        body += m[0];
      }
    }
    body += request.slice(last);
    body += [...open]
      .reverse()
      .map((name) => `</${name}>`)
      .join('');
    body = body.replace(EMPTY_SCOPE_RE, '');
    if (hasSpeech(body) || /\[[^\]\n]*\]/.test(body)) out.push(body);
  }
  return out;
}

/**
 * A script is explicitly requested, so keep numbers and non-Japanese lines and apply no
 * reply-length limit. Still redact and shape the text before sending it to the engine.
 * For v5 scopes every stop ends the effect, even inside quotes or without a space.
 * On Irodori-TTS v5 the line may keep the model's scoped tags (`<soft>…</soft>`, …) and
 * free-form tags (`[gentle, breathy]`); every sentence carries its own scoped tags.
 * @param {string} text
 * @param {number} chunkChars
 * @param {boolean} scoped
 * @param {boolean} [v5]
 * @param {(tag: string) => boolean} [isTag]
 */
export function scriptRequests(text, chunkChars, scoped, v5 = false, isTag) {
  const shaped = stripMarkup(text, { keepNumbers: true, keepScopes: true, isTag });
  const prose = v5 ? shaped : shaped.replace(SCOPED_TAG_RE, '');
  const requests = splitRequests(
    scoped || (v5 && prose.includes('<'))
      ? prose.replace(/[。！？!?]+[」』）)】］\]]*/gu, '$&\n')
      : prose,
    chunkChars
  );
  return v5 ? balanceScopes(requests) : requests;
}

/**
 * Choose once per job. Japanese with technical terms keeps its existing
 * voice and sample rate. Only Latin prose opts in.
 * @param {string} text
 */
export function englishProse(text) {
  // A countdown can carry Latin delivery tags but no English words.
  return (
    /[a-z]/i.test(stripScriptTags(text)) && !/\p{L}/u.test(text.replace(/\p{Script=Latin}/gu, ''))
  );
}

/** Keep English punctuation and word boundaries when joining short sentences.
 * @param {string} prose @param {number} maxChars
 */
function englishRequests(prose, maxChars) {
  if (!(maxChars > 0) || /^\s*[\w-]+\s*=\s*$/.test(prose)) return [];
  const width = Math.min(140, maxChars);
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const part of splitRequests(prose, width, false)) {
    const last = out.length - 1;
    used += part.length + (last >= 0 ? 1 : 0);
    if (used > maxChars) break;
    if (last >= 0 && out[last].length + 1 + part.length <= width) out[last] += ' ' + part;
    else out.push(part);
  }
  return out;
}

/** @param {string} text @param {(tag:string)=>boolean} isTag */
export function englishScript(text, isTag) {
  // Do not reinterpret a Japanese script or a tagged countdown as English
  // just because Markdown cleanup removes words inside parentheses.
  if (!englishProse(text)) return null;
  // Parse dialogue with the same tag/link rules as scriptRequests. Strip
  // scopes only afterwards so [event]<slow>(words)</slow> never becomes a link.
  const prose = stripMarkup(text, {
    keepNumbers: true,
    keepScopes: true,
    english: true,
    isTag,
  });
  return englishProse(prose) ? englishRequests(prose, Infinity) : null;
}

/**
 * The requests to speak for one reply, untagged; empty when nothing should be spoken.
 *
 * @param {unknown} text the agent's reply
 * @param {{ maxChars: number, chunkChars: number, english?: boolean }} config
 * @param {{ clean?: boolean }} [options] `clean`: `redactSecrets(text)` already returned `text`
 * @returns {string[]}
 */
export function toSpeech(text, config, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const prose = stripMarkup(text, { ...options, english: config.english });
  const shareText = text.includes('`')
    ? stripMarkup(text, { ...options, dropInlineCode: true })
    : prose;
  if (config.english && englishProse(shareText) && englishProse(prose)) {
    return englishRequests(prose, config.maxChars);
  }
  if (japaneseShare(shareText) < MIN_JAPANESE_SHARE) return [];
  const out = [];
  let total = 0;
  for (const request of splitRequests(prose, config.chunkChars, false)) {
    if (!hasJapanese(request)) continue;
    if (total + request.length > config.maxChars) break;
    out.push(request);
    total += request.length;
  }
  return out;
}
