/**
 * Shape an agent reply into the requests the TTS engine speaks (docs/voice.md §1.3).
 *
 * Pure functions: no I/O, so the Stop hook can call them inside its time limit.
 */
import { DRAMA_TAGS } from './drama-tags.js';
import { REDACTED, isNumericTokenCount, isSecretLabel, redactSecrets } from '../agents/redact.js';

// Only explicit delivery events are special inside direct prose. Free-form
// Japanese tags use the Japanese parser. A key label like [page down] is prose.
export const DELIVERY_EVENTS = new Set([
  ...DRAMA_TAGS,
  '[playfully smug]',
  '[pause]',
  '[sigh]',
  '[soft inhale]',
  '[soft inhalation]',
  '[soft breathy giggle]',
  '[gentle, breathy]',
  '[cutesy tone]',
  '[gentle]',
  '[playfully teasing]',
  '[playfully exasperated]',
  '[concerned]',
  '[smug]',
  '[whisper]',
  '[whispers]',
]);

/** Strip the same three Markdown delimiters without rescanning an unmatched
 * suffix for each opener. A closer must follow a non-space on this line.
 * @param {string} text */
function stripEmphasis(text) {
  if (!/[*~_]/.test(text)) return text;
  return text
    .split('\n')
    .map((line) => {
      let out = '',
        last = 0;
      const unmatched = new Set();
      for (let i = 0; i < line.length; i++) {
        if (line[i] !== '*' && line[i] !== '~' && line[i] !== '_') continue;
        const assigned = assignedKey(line, i);
        if (line[i] === '_' && !assigned) continue;
        for (const mark of line[i] === '~' ? ['~~'] : [line[i].repeat(2), line[i]]) {
          const start = i + mark.length;
          if (unmatched.has(mark) || !line.startsWith(mark, i) || !/\S/.test(line[start] ?? ''))
            continue;
          let end = line.indexOf(mark, start + 1);
          // An underscore within a word cannot close an emphasized value.
          while (
            end !== -1 &&
            (/\s/.test(line[end - 1]) ||
              (mark.startsWith('_') && /[a-z0-9_]/i.test(line[end + mark.length] ?? '')))
          )
            end = line.indexOf(mark, end + 1);
          if (end === -1) {
            unmatched.add(mark);
            continue;
          }
          const value = line.slice(start, end);
          out +=
            line.slice(last, i) +
            (assigned && !isNumericTokenCount(assigned, value) ? REDACTED : value);
          last = end + mark.length;
          i = last - 1;
          break;
        }
      }
      return out + line.slice(last);
    })
    .join('\n');
}

/** Pair parentheses once, including on lines with many incomplete links.
 * @param {string} text
 */
function linkEnds(text) {
  /** @type {number[]} */
  const stack = [];
  /** @type {Map<number, number>} */
  const ends = new Map();
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') stack.length = 0;
    else if (text[i] === '\\' && /[()\\]/.test(text[i + 1])) i++;
    else if (text[i] === '(') stack.push(i);
    else if (text[i] === ')') {
      const open = stack.pop();
      if (open !== undefined) ends.set(open, i + 1);
    }
  }
  return ends;
}

/** @param {string} text
 * @param {(match:string,label:string,offset:number,input:string,target:string)=>string} replace */
function mapLinks(text, replace) {
  if (!text.includes('](')) return text;
  const ends = linkEnds(text);
  const link = /!?\[([^[\]\n]*)\]\(/g;
  let out = '',
    last = 0;
  for (let m = link.exec(text); m; m = link.exec(text)) {
    const end = ends.get(link.lastIndex - 1);
    if (end === undefined) continue;
    out +=
      text.slice(last, m.index) +
      replace(text.slice(m.index, end), m[1], m.index, text, text.slice(link.lastIndex, end - 1));
    last = link.lastIndex = end;
  }
  return out + text.slice(last);
}

// Never consume another opening bracket while searching for a tag's end.
const HTML_TAG = /<(\/?)([a-z][\w-]*)(?![\w-])[^<>]*>/gi;
const VOID_TAG = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

/** Index pairs once, without recursion. A stray close cannot invalidate the
 * surrounding element, and a missing inner close cannot hide an outer pair.
 * @param {string} text
 * @param {(start:number, name:string, from:number, to:number) => string | null} replace
 */
function mapElements(text, replace) {
  if (!text.includes('</')) return text;
  /** @typedef {{name:string,start:number,end:number,from:number,to:number}} Span */
  /** @type {Span[]} */
  const elements = [];
  /** @type {Span[]} */
  const stack = [];
  /** @type {Map<string,number>} */
  const counts = new Map();
  let visible = 0,
    last = 0;
  for (const tag of text.matchAll(HTML_TAG)) {
    visible += text.slice(last, tag.index).replace(/\s/g, '').length;
    last = tag.index + tag[0].length;
    const name = tag[2].toLowerCase();
    if (VOID_TAG.test(name) || tag[0].endsWith('/>')) continue;
    if (!tag[1]) {
      const span = { name, start: tag.index, end: 0, from: visible, to: 0 };
      stack.push(span);
      elements.push(span);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    } else if (counts.get(name)) {
      while (stack.length) {
        const open = /** @type {Span} */ (stack.pop());
        counts.set(open.name, (counts.get(open.name) ?? 1) - 1);
        if (open.name === name) {
          open.end = last;
          open.to = visible;
          break;
        }
      }
    }
  }
  let out = '';
  last = 0;
  for (const { start, end, name, from, to } of elements) {
    if (!end || start < last) continue;
    const replacement = replace(start, name, from, to);
    if (replacement === null) continue; // Still visit any nested labels.
    out += text.slice(last, start) + replacement;
    last = end;
  }
  return out + text.slice(last);
}

/** @param {string} input @param {number} offset */
function assignedKey(input, offset) {
  const before = /(?<=(["'「」『』“”‘’]?([\w-]+)["'「」『』“”‘’]?\s*[:=：＝])\s*)/y;
  before.lastIndex = offset;
  const key = before.exec(input);
  if (key && isSecretLabel(key[1])) return key[2];
  const auth = /(?<=\b(?:Authorization\s*[:：]\s*Basic|Bearer)\s+)/iy;
  auth.lastIndex = offset;
  return auth.test(input) ? 'Authorization' : null;
}

/** Find labels on the visible text once. Offsets count non-space characters
 * so padding inside a wrapper doesn't change which range it encloses.
 * @param {string} text */
function unwrapHtmlLabels(text) {
  if (!text.includes('</')) return text;
  const view = text.replace(HTML_TAG, '');
  const key = /(?<![\w-])(["'「」『』“”‘’]?[\w-]+["'「」『』“”‘’]?)\s*([:=：＝])/g;
  /** @type {{from:number,to:number}[]} */
  const labels = [];
  let last = 0,
    offset = 0;
  for (const match of view.matchAll(key)) {
    if (!isSecretLabel(match[0]) && !/^authorization$/i.test(match[1])) continue;
    offset += view.slice(last, match.index).replace(/\s/g, '').length;
    last = match.index;
    labels.push({ from: offset, to: offset + match[1].length + 1 });
  }
  if (!labels.length) return text;
  const compact = view.replace(/\s/g, '');
  let i = 0;
  return mapElements(text, (_start, _name, from, to) => {
    // Spans arrive in opening order. A label may cross sibling tags.
    while (labels[i] && labels[i].to <= from) i++;
    const range = labels[i];
    return range && from >= range.from && to <= range.to ? compact.slice(from, to) : null;
  });
}

// Consume the whole code span, including shorter backtick runs in its value.
const CODE_SPAN = /(?<!`)(`+)(?!`)([^\r\n]*?)(?:(?<!`)\1(?!`)|(?=[\r\n]|$))/g;

/** Unwrap assignment labels before code, HTML or links can discard the key.
 * Leave ordinary code spans intact so backticks around values stay paired.
 * @param {string} text
 */
function normalizeLabels(text) {
  /** @param {string} label @param {string} rest */
  const unwrap = (label, rest) => {
    const key = label
      .trim()
      .replace(/^[`*_~]+|(?<![`*_~])[`*_~]+$/g, '')
      .trim();
    if (isSecretLabel(key)) return key;
    return isSecretLabel(key + '=') && /^[*_~]*(?:<\/?[\w-]+>\s*)*\s*[:=：＝]/.test(rest)
      ? key
      : null;
  };
  /** @param {string} match @param {string} label @param {number} offset @param {string} input */
  const format = (match, label, offset, input) =>
    unwrap(label, input.slice(offset + match.length)) ?? match;
  // Resolve either **key**: or **key:** before looking at value markup.
  // Pair only the label delimiters; a following emphasis can enclose the value.
  const keyed = text.replace(
    /(?<![\w*~])([*_~]{1,3})(["'「」『』“”‘’]?[a-z0-9][\w-]*?["'「」『』“”‘’]?)(?:\1\s*([:=：＝])|([:=：＝])[ \t]*\1)/gi,
    (match, _mark, key, outside, inside) =>
      isSecretLabel(key + '=') || /^authorization$/i.test(key) ? key + (outside ?? inside) : match
  );
  const linked = mapLinks(
    keyed.replace(CODE_SPAN, (match, _ticks, code, offset, input) =>
      format(match, code, offset, input)
    ),
    (match, label, offset, input) =>
      assignedKey(input, offset) ? REDACTED : format(match, label, offset, input)
  ).replace(/\[([^[\]\n]+)\]/g, format);
  const labels = unwrapHtmlLabels(linked)
    .replace(/(?<![\w-])([\w-]+)(?:[ \t]*\[[^[\]\n]+\])+[ \t]*(?=[:=：＝])/g, (match, key) =>
      isSecretLabel(key + '=') ? key : match
    )
    .replace(/(?:\[[^[\]\n]+\][ \t]*)+/g, (events, offset, input) =>
      assignedKey(input, offset)
        ? events.replace(/\[[^[\]\n]+\]/g, (/** @type {string} */ tag) =>
            DELIVERY_EVENTS.has(tag) ? '' : tag
          )
        : events
    );
  // A link or code span may be a complete multiword value. Check after
  // unwrapping labels and events, when its key is finally visible.
  const values = mapLinks(labels, (match, _label, offset, input) =>
    assignedKey(input, offset) ? REDACTED : match
  );
  return values.replace(CODE_SPAN, (match, _ticks, code, offset, input) => {
    const key = assignedKey(input, offset);
    return key && !isNumericTokenCount(key, code) ? REDACTED : match;
  });
}

/** Also protect decorated assignments when English speech is off. Leave
 * ordinary Japanese dialogue and native delivery markup alone.
 * @param {string} text */
function decoratedAssignment(text) {
  return /[:=：＝]|\bbearer\s/i.test(text) && /[<[`*_~]/.test(text);
}

/** Normalize before the hook's first redaction too, since the dialogue box
 * may receive only the redacted copy.
 * @param {string} text @param {boolean} [direct]
 */
export function redactReply(text, direct = false) {
  if (!direct && !decoratedAssignment(text)) return redactSecrets(text);
  const noBreaks = text.replace(HTML_TAG, (tag, _close, name) =>
    VOID_TAG.test(name) || tag.endsWith('/>') ? ' ' : tag
  );
  const plain = stripEmphasis(
    stripEmphasis(normalizeLabels(noBreaks))
      .replace(
        /(?<![\w*~])[_*~]+(?=["'「」『』“”‘’]?[a-z0-9][\w-]*["'「」『』“”‘’]?[*~]*\s*[:=：＝])/gi,
        ''
      )
      .replace(/([:=：＝])[ \t]*[*_~]+(?=\s|["'「『“‘`<]|$)/g, '$1')
      .replace(/([a-z0-9]["'「」『』“”‘’]?)[*_~]+(?=\s*[:=：＝])/gi, '$1')
  );
  // Paired markup contains a value, unlike a standalone <placeholder>.
  const paired = mapElements(plain, (start) => (assignedKey(plain, start) ? REDACTED : null));
  const masked = redactSecrets(paired);
  // A bare formatting tag is not a <placeholder>. Check the exposed text
  // too, retaining original scopes whenever they did not hide a value.
  const flat = masked
    .replace(SCOPED_TAG_RE, '')
    .replace(/<\/?(?:b|i|span|div|strong|em|p)(?![\w-])[^<>]*>/gi, '');
  if (flat !== masked) {
    const safe = redactSecrets(flat);
    if (safe !== flat) return safe;
  }
  return masked;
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
  if (word.includes(REDACTED) || redactSecrets(word) !== word) return ` ${particle}`;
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
// Only an identifiable link destination takes precedence over scripted dialogue.
const LINK_TARGET =
  /^(?:[a-z][\w+.-]*:\/\/|mailto:|tel:|#|(?:\.{0,2}|[a-z]:)[/\\])|^[^\s?#]+\.[a-z][a-z\d]*(?:[?#].*)?$/i;
/** @param {string} target */
function isDestination(target) {
  return LINK_TARGET.test(target.trim().replace(/\s+(?:"[^"]*"|'[^']*'|\([^()]*\))$/, ''));
}
/** @param {string} text @param {number} open */
export function hasLinkTarget(text, open) {
  if (text[open] !== '(') return false;
  const end = linkEnds(text).get(open);
  return end !== undefined && isDestination(text.slice(open + 1, end - 1));
}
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
 * @param {{ clean?: boolean, direct?: boolean, protectLabels?: boolean, keepNumbers?: boolean, keepScopes?: boolean, dropInlineCode?: boolean, isTag?: (tag: string) => boolean }} [options] See toSpeech and scriptRequests.
 * @returns {string}
 */
function stripMarkup(
  text,
  {
    clean = false,
    direct = false,
    protectLabels = direct,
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
  const lines = kept.join('\n');
  protectLabels ||= decoratedAssignment(lines);
  // Keep the value delimiters for the first redaction. Dropping a value
  // like `abc!` first would mask the following word in "Never deploy".
  const joined = protectLabels ? redactReply(lines, true) : lines;
  let codeChanged = false;
  const prose = joined.replace(
    /`+([^`\n]*)`+([ \t]*(?:から|まで|より|[はがをでにともへの]))?/g,
    (match, code, particle = '', offset = 0) => {
      if (protectLabels && assignedKey(joined, offset)) {
        codeChanged = true;
        return REDACTED + particle;
      }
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
    (protectLabels && !codeChanged) || (clean && !dropped && !codeChanged && prose === text)
      ? prose
      : redactReply(prose, protectLabels);
  const blocks = mapElements(
    protectLabels ? safe : safe.split(REDACTED).join(' '),
    (_start, name) => (keepScopes && V5_SCOPED_TAGS.has(name) ? null : ' ')
  );
  const noHtml = blocks.replace(/<[^<>]+>/g, (tag, offset) => {
    const scoped = /^<(\/?)([a-z][\w-]*)>$/.exec(tag);
    if (keepScopes && scoped && V5_SCOPED_TAGS.has(scoped[2])) return tag;
    // Keep the value slot occupied through the last redaction pass.
    return protectLabels && assignedKey(blocks, offset) ? REDACTED : ' ';
  });
  const withoutPaths = stripPaths(
    mapLinks(noHtml, (match, label, _offset, _text, target) => {
      // In a script, [soft inhale](Are you awake?) is dialogue. Still strip
      // actual Markdown destinations such as URLs, paths and anchors.
      if (isTag?.(`[${label}]`) && !isDestination(target)) return match;
      return match.startsWith('!') ? ' ' : label || match;
    }).replace(/https?:\/\/[^<\s()（）「」、。]+/g, ' ')
  );
  const normalized = stripEmphasis(
    withoutPaths
      .replace(/(?<![\w-])[\w-]+\.[a-z]{1,5}:\d+\b/gi, ' ')
      // A manual countdown like "3. 2. 1." looks like an ordered list.
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|(\d+[.)]\s+))/gm, keepNumbers ? '$1' : '')
  )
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
  const plain = normalized.replace(SCOPED_TAG_RE, '');
  // Unwrap direct script words before the last privacy check. Keep the
  // marker intact until after that check, just like ordinary speech.
  const flat =
    direct && keepScopes
      ? plain.replace(/\[([^\]\n]*)\]/g, (tag, label) =>
          tag === REDACTED ? tag : isTag?.(tag) ? '' : label
        )
      : plain;
  const checked = protectLabels ? redactSecrets(flat) : flat;
  const masked = direct || checked !== flat ? checked : normalized;
  if (
    direct &&
    masked.includes(REDACTED) &&
    !/[\p{L}\p{N}]/u.test(
      masked.replace(
        /(?<![\w-])["'「」『』“”‘’]?[\w-]+["'「」『』“”‘’]?\s*[:=：＝]\s*\[REDACTED\]/g,
        ''
      )
    )
  )
    return '';
  const cleaned = protectLabels ? masked.split(REDACTED).join(' ') : masked;
  const preserveCase = direct;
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
 * @param {boolean} [protectLabels]
 */
export function scriptRequests(text, chunkChars, scoped, v5 = false, isTag, protectLabels = false) {
  const shaped = stripMarkup(text, { keepNumbers: true, keepScopes: true, isTag, protectLabels });
  const prose = v5 ? shaped : shaped.replace(SCOPED_TAG_RE, '');
  const requests = splitRequests(
    scoped || (v5 && prose.includes('<'))
      ? prose.replace(/[。！？!?]+[」』）)】］\]]*/gu, '$&\n')
      : prose,
    chunkChars
  );
  return v5 ? balanceScopes(requests) : requests;
}

/** Group direct speech without the Japanese summarizer. Leave enough
 * room for the Vox frame budget even with slower Mandarin delivery.
 * @param {string} prose @param {number} maxChars @param {string} language
 */
function directRequests(prose, maxChars, language) {
  if (!(maxChars > 0) || /^\s*[\w-]+\s*=\s*$/.test(prose)) return [];
  const width = Math.min(language === 'zh' ? 48 : 140, maxChars);
  /** @type {string[]} */
  const out = [];
  let used = 0;
  for (const part of splitRequests(prose, width, false)) {
    const last = out.length - 1;
    const join = language === 'zh' && last >= 0 && !/[a-z0-9.!?]$/i.test(out[last]) ? '' : ' ';
    used += part.length + (last >= 0 ? join.length : 0);
    if (used > maxChars) break;
    if (last >= 0 && out[last].length + join.length + part.length <= width)
      out[last] += join + part;
    else out.push(part);
  }
  return out;
}

/** @param {string} text @param {(tag:string)=>boolean} isTag @param {string} language */
export function directScript(text, isTag, language) {
  // Parse dialogue with the same tag/link rules as scriptRequests. Strip
  // scopes only afterwards so [event]<slow>(words)</slow> never becomes a link.
  const prose = stripMarkup(text, {
    keepNumbers: true,
    keepScopes: true,
    direct: true,
    isTag,
  });
  return directRequests(prose, Infinity, language);
}

/**
 * The requests to speak for one reply, untagged; empty when nothing should be spoken.
 *
 * @param {unknown} text the agent's reply
 * @param {{ maxChars: number, chunkChars: number, language?: import('./config.js').VoiceLanguage }} config
 * @param {{ clean?: boolean }} [options] `clean`: `redactSecrets(text)` already returned `text`
 * @returns {string[]}
 */
export function toSpeech(text, config, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const language = config.language ?? 'ja';
  const direct = language !== 'ja';
  const prose = stripMarkup(text, { ...options, direct });
  const shareText = text.includes('`')
    ? stripMarkup(text, { ...options, direct, dropInlineCode: true })
    : prose;
  if (direct) {
    return /\p{L}/u.test(shareText) ? directRequests(prose, config.maxChars, language) : [];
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
