/**
 * Secret redaction for agent reply text before it is spoken, shown in the
 * dialogue box, or sent to a writer model. Pattern-based and best-effort: it
 * catches the common token shapes, not every secret.
 */

export const REDACTED = '[REDACTED]';

/** LLM token-count/limit field names that contain "token" but are not secrets when numeric. */
const TOKEN_COUNT_KEY =
  /(?:^|_)(?:max|min|total|input|output|prompt|completion|cached|cache|context|thinking|reasoning)_tokens$|^tokens?_(?:count|limit|budget|used|usage)$/i;
// Closing punctuation and common attached Japanese endings are outside the count.
const NUMERIC_VALUE = /^\d+(?:[._]\d+)*(?:です|でした)?[\p{Pe}\p{Pf}.!?;:。！？]*$/u;

/**
 * @param {string} name
 * @param {string} value
 * @returns {boolean}
 */
export function isNumericTokenCount(name, value) {
  if (!TOKEN_COUNT_KEY.test(name)) return false;
  const unquoted = /^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value;
  return NUMERIC_VALUE.test(unquoted);
}

/**
 * A value in `NAME=value` that refers to a secret without containing one: an
 * env reference (`$GITHUB_TOKEN`, `${X}`), a command substitution
 * (`$(gh auth token)`), a `<placeholder>`, or an already redacted value.
 * Case-sensitive, so `$ecret` and `$Secret1` still count as values.
 */
const REFERENCE_VALUE =
  /^(?:\$\{|\$\(|\$[A-Z_][A-Z0-9_]*\b|<[^>]*>$|\[REDACTED\][.!?;:，。：；！？,}\])）】]*$)/;
// A code span can hold multiple words, so only exempt a complete reference.
const CODE_REFERENCE = /^(?:\$\{\w+\}|\$\([\w ./-]+\)|\$[A-Z_][A-Z0-9_]*|<[^>]*>|\[REDACTED\])$/;

/**
 * @param {string} value
 * @param {string} [code]
 * @returns {boolean}
 */
function isReference(value, code) {
  if (code !== undefined) return CODE_REFERENCE.test(code);
  const unquoted = /^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value;
  return REFERENCE_VALUE.test(unquoted);
}

// The keyword lookahead keeps long identifiers without a separator linear.
const BASE_NAME =
  /\b(?=[A-Za-z0-9_]*?(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|ACCESS_KEY))[A-Za-z0-9_]+/;
const EXTRA_NAME =
  /(?<![\w-])(?=[A-Za-z0-9_-]*?(?:api-key|access-key)|(?:[A-Za-z0-9_-]*[_-])?(?:otp|pin)(?=["'「」『』“”‘’]?\s*[:=：＝]))[A-Za-z0-9_-]+/;

/** @param {string} text */
function labelShape(text) {
  return /^["'「」『』“”‘’]?([\w-]+)["'「」『』“”‘’]?\s*[:=：＝]$/.exec(text)?.[1];
}

/** Test the identifier once, without backtracking over every hyphen.
 * @param {string} text */
export function isSecretLabel(text) {
  const name = labelShape(text);
  if (!name) return false;
  if (/api-key|access-key|(?:^|[_-])(?:otp|pin)$/i.test(name)) return true;
  return /token|secret|password|api_key|apikey|access_key/i.test(
    name.slice(name.lastIndexOf('-') + 1)
  );
}

/**
 * A backtick before the value opens a code span. Inside a bare value it closes
 * the surrounding assignment. Keep embedded commas unless a new field follows.
 * @param {RegExp} name Pattern matching the assignment name.
 */
function assignmentPattern(name) {
  const separator = /(["'「」『』“”‘’]?\s*[:=：＝]\s*)/;
  const quoted = /"[^"]*"|'[^']*'|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|<[^>\n]*>/;
  // Match the entire opening run, then the same delimiter or the end of the line.
  const span = /(?<ticks>`+)(?!`)([^\r\n]*?)(?:(?<!`)\k<ticks>(?!`)|(?=[\r\n]|$))/;
  // A trailing '=' or '==' can be padding on part of a comma-containing value.
  const field = `["'「」『』“”‘’]?(?:${BASE_NAME.source}|${EXTRA_NAME.source})["'「」『』“”‘’]?`;
  const nextField = `${field}\\s*[:=：＝]`;
  // A joined value such as token=abc== remains a single value. With
  // whitespace around the inner separator, match the nested field itself.
  const nested = `${field}(?:\\s+[:=：＝]|[:=：＝]\\s)\\s*\\S`;
  const prose = /[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|$/u;
  // A native closing scope belongs to the dialogue, not the value.
  const atom = /(?!<\/(?:soft|whisper|slow|fast|forceful|emphasis|stress)>)[^\s`、。，,]/;
  const bare = `(?:${atom.source}|,(?!${prose.source}|${nextField}))+`;
  return new RegExp(
    // Leave nested labels (e.g. "secret: PIN = ...") for their own value rule.
    `(${name.source})${separator.source}(?!${nested})(${quoted.source}|${span.source}|${bare})`,
    'giu'
  );
}

/**
 * @typedef {object} SecretRule
 * @property {RegExp} pattern global
 * @property {(match: string, ...groups: string[]) => string} replace
 * @property {RegExp} hint case-insensitive; every `pattern` match must contain one of its matches,
 *   so a failed hint lets `redactSecrets` skip the rule without changing its result
 */

/**
 * Ordered rules. PEM blocks and Bearer tokens run before the generic
 * `NAME=value` rule so multi-part secrets are removed whole.
 *
 * @type {readonly SecretRule[]}
 */
const SECRET_RULES = [
  {
    hint: /-----begin /i,
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: () => '[REDACTED PRIVATE KEY]',
  },
  {
    hint: /bearer/i,
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    replace: () => `Bearer ${REDACTED}`,
  },
  {
    hint: /basic/i,
    pattern: /\b(Authorization\s*[:：]\s*Basic\s+)[A-Za-z0-9+/=]+/gi,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
  {
    hint: /:\/\//i,
    // The authority ends at `/`, `?`, or `#`: an `@` after a query or fragment
    // (an email in `?invite=reader@example.com`) is not a credential.
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@]+)@/gi,
    replace: (match, scheme, creds) => (creds.includes(REDACTED) ? match : `${scheme}${REDACTED}@`),
  },
  {
    hint: /token|secret|password|api_key|apikey|access_key/i,
    pattern: assignmentPattern(BASE_NAME),
    replace: (match, name, separator, value, _ticks, code) =>
      isNumericTokenCount(name, code ?? value.split(',', 1)[0]) || isReference(value, code)
        ? match
        : `${name}${separator}${REDACTED}`,
  },
  {
    hint: /api-key|access-key|(?:^|[^a-z0-9])(?:otp|pin)\b/i,
    pattern: assignmentPattern(EXTRA_NAME),
    replace: (match, name, separator, value, _ticks, code) =>
      isReference(value, code) ? match : `${name}${separator}${REDACTED}`,
  },
  {
    hint: /akia|asia/i,
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => REDACTED,
  },
  {
    hint: /gh[pousr]_/i,
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    replace: () => REDACTED,
  },
  {
    hint: /github_pat_/i,
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    replace: () => REDACTED,
  },
  {
    hint: /sk-/i,
    pattern: /\bsk-[A-Za-z0-9_-]{20,}/g,
    replace: () => REDACTED,
  },
  {
    hint: /[sr]k_(?:live|test)_/i,
    pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
    replace: () => REDACTED,
  },
  {
    hint: /aiza/i,
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replace: () => REDACTED,
  },
  {
    hint: /glpat-/i,
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replace: () => REDACTED,
  },
  {
    hint: /npm_/i,
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    hint: /hf_/i,
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    hint: /xox[baprs]-/i,
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    replace: () => REDACTED,
  },
  {
    hint: /hooks\.slack\.com/i,
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/g,
    replace: () => REDACTED,
  },
  {
    hint: /eyj/i,
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: () => REDACTED,
  },
];

/** One case-insensitive gate for all rules: clean text is rejected in a single scan. */
const SECRET_HINT = new RegExp(
  SECRET_RULES.map((rule) => `(?:${rule.hint.source})`).join('|'),
  'i'
);

/**
 * Replace known secret patterns in a string.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  if (!SECRET_HINT.test(text)) return text;
  return SECRET_RULES.reduce(
    (result, rule) =>
      rule.hint.test(result) ? result.replace(rule.pattern, rule.replace) : result,
    text
  );
}
