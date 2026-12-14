/**
 * Secret redaction for agent reply text before it is spoken, shown in the
 * dialogue box, or sent to a writer model. Pattern-based and best-effort: it
 * catches the common token shapes, not every secret.
 */

export const REDACTED = '[REDACTED]';

/** LLM token-count/limit field names that contain "token" but are not secrets when numeric. */
const TOKEN_COUNT_KEY =
  /(?:^|_)(?:max|min|total|input|output|prompt|completion|cached|cache|context|thinking|reasoning)_tokens$|^tokens?_(?:count|limit|budget|used|usage)$/i;
const NUMERIC_VALUE = /^\d+(?:[._]\d+)*$/;

/**
 * @param {string} name
 * @param {string} value
 * @returns {boolean}
 */
function isNumericTokenCount(name, value) {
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
const REFERENCE_VALUE = /^(?:\$\{|\$\(|\$[A-Z_][A-Z0-9_]*\b|<[^>]*>$|\[REDACTED)/;

/**
 * @param {string} value
 * @returns {boolean}
 */
function isReference(value) {
  const unquoted = /^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value;
  return REFERENCE_VALUE.test(unquoted);
}

/**
 * @typedef {object} SecretRule
 * @property {RegExp} pattern global
 * @property {(match: string, ...groups: string[]) => string} replace
 */

/**
 * Ordered rules. PEM blocks and Bearer tokens run before the generic
 * `NAME=value` rule so multi-part secrets are removed whole.
 *
 * @type {readonly SecretRule[]}
 */
const SECRET_RULES = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replace: () => '[REDACTED PRIVATE KEY]',
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
    replace: () => `Bearer ${REDACTED}`,
  },
  {
    pattern: /\b(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=]+/gi,
    replace: (_match, prefix) => `${prefix}${REDACTED}`,
  },
  {
    // The authority ends at `/`, `?`, or `#`: an `@` after a query or fragment
    // (an email in `?invite=reader@example.com`) is not a credential.
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@]+)@/gi,
    replace: (match, scheme, creds) => (creds.includes(REDACTED) ? match : `${scheme}${REDACTED}@`),
  },
  {
    pattern:
      /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|ACCESS_KEY)[A-Za-z0-9_]*)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|<[^>\n]*>|\S+)/gi,
    replace: (match, name, separator, value) =>
      isNumericTokenCount(name, value) || isReference(value)
        ? match
        : `${name}${separator}${REDACTED}`,
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{20,}/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    replace: () => REDACTED,
  },
  {
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/g,
    replace: () => REDACTED,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replace: () => REDACTED,
  },
];

/**
 * Replace known secret patterns in a string.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactSecrets(text) {
  return SECRET_RULES.reduce((result, rule) => result.replace(rule.pattern, rule.replace), text);
}
