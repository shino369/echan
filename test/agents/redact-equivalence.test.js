import { describe, expect, test } from 'vitest';
import { REDACTED, redactSecrets } from '../../src/agents/redact.js';

// Fake secrets are assembled at runtime so secret scanners don't flag this file.
const FAKE = {
  pem: '-----BEGIN RSA PRIVATE' + ' KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE' + ' KEY-----',
  bearer: 'Bearer abc.def-123',
  basic: 'Authorization: Basic dXNlcjpwYXNz',
  url: 'https://user:s3cr3t@api.example.invalid/x',
  assignment: 'API_KEY=opaque123',
  aws: 'AKIA' + 'ABCDEFGHIJKLMNOP',
  awsSts: 'ASIA' + 'ABCDEFGHIJKLMNOP',
  ghp: 'gh' + 'p_' + 'a'.repeat(36),
  ghPat: 'github' + '_pat_' + 'b'.repeat(30),
  sk: 'sk' + '-ant-' + 'c'.repeat(30),
  stripe: 'sk' + '_live_' + 'd'.repeat(24),
  google: 'AI' + 'za' + 'e'.repeat(35),
  gitlab: 'gl' + 'pat-' + 'f'.repeat(24),
  npm: 'np' + 'm_' + 'g'.repeat(30),
  hf: 'h' + 'f_' + 'h'.repeat(30),
  slack: 'xo' + 'xb-' + '1234567890-abc',
  slackWebhook: 'https://hooks.slack.com/services/' + 'T00000000/B00000000/' + 'x'.repeat(24),
  jwt: 'ey' + 'JhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig_nature-1',
};

// Reference copy of the original rule list (the quadratic secret-assignment pattern).
// The optimized implementation must keep identical output for every input, including
// the original rule order and its second-pass behavior on overlapping matches.
const LEGACY_TOKEN_COUNT_KEY =
  /(?:^|_)(?:max|min|total|input|output|prompt|completion|cached|cache|context|thinking|reasoning)_tokens$|^tokens?_(?:count|limit|budget|used|usage)$/i;
const LEGACY_NUMERIC_VALUE = /^\d+(?:[._]\d+)*$/;
const LEGACY_REFERENCE_VALUE = /^(?:\$\{|\$\(|\$[A-Z_][A-Z0-9_]*\b|<[^>]*>$|\[REDACTED)/;

/** @param {string} name @param {string} value */
function legacyIsNumericTokenCount(name, value) {
  if (!LEGACY_TOKEN_COUNT_KEY.test(name)) return false;
  const unquoted = /^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value;
  return LEGACY_NUMERIC_VALUE.test(unquoted);
}

/** @param {string} value */
function legacyIsReference(value) {
  const unquoted = /^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value;
  // Intentional difference from the old prefix check: text glued to a
  // marker is part of the value. Keep comparing every generated sample.
  if (unquoted.startsWith('[REDACTED')) {
    return (
      unquoted.startsWith(REDACTED) &&
      [...unquoted.slice(REDACTED.length)].every((c) => '.!?;:，。：；！？,}])）】'.includes(c))
    );
  }
  return LEGACY_REFERENCE_VALUE.test(unquoted);
}

/**
 * @typedef {object} LegacyRule
 * @property {RegExp} pattern
 * @property {(match: string, ...groups: string[]) => string} replace
 */

/** @type {readonly LegacyRule[]} */
const LEGACY_RULES = [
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
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#@]+)@/gi,
    replace: (match, scheme, creds) => (creds.includes(REDACTED) ? match : `${scheme}${REDACTED}@`),
  },
  {
    // Whitespace-separated nested fields now protect the inner value.
    pattern:
      /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|ACCESS_KEY)[A-Za-z0-9_]*)(["']?\s*[=:]\s*)(?!["']?\w*(?:TOKEN|SECRET|PASSWORD|API_KEY|APIKEY|ACCESS_KEY)\w*["']?(?:\s+[:=]|[:=]\s)\s*\S)("[^"]*"|'[^']*'|<[^>\n]*>|[^\s`、。，,]+)/gi,
    replace: (match, name, separator, value) =>
      legacyIsNumericTokenCount(name, value) || legacyIsReference(value)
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

/** @param {string} text */
function legacyRedactSecrets(text) {
  return LEGACY_RULES.reduce((result, rule) => result.replace(rule.pattern, rule.replace), text);
}

describe('redactSecrets equivalence', () => {
  test.each([
    ['private key', FAKE.pem],
    ['Bearer token', FAKE.bearer],
    ['Basic auth', FAKE.basic],
    ['URL credentials', FAKE.url],
    ['secret assignment', FAKE.assignment],
    ['AWS access key', FAKE.aws],
    ['AWS STS key', FAKE.awsSts],
    ['GitHub token', FAKE.ghp],
    ['GitHub fine-grained PAT', FAKE.ghPat],
    ['sk- API key', FAKE.sk],
    ['Stripe key', FAKE.stripe],
    ['Google API key', FAKE.google],
    ['GitLab PAT', FAKE.gitlab],
    ['npm token', FAKE.npm],
    ['Hugging Face token', FAKE.hf],
    ['Slack token', FAKE.slack],
    ['Slack webhook', FAKE.slackWebhook],
    ['JWT', FAKE.jwt],
  ])('covers the %s rule anchor', (_name, sample) => {
    expect(redactSecrets(sample)).toBe(legacyRedactSecrets(sample));
    expect(redactSecrets(sample)).not.toBe(sample);
    const wrapped = `前 ${sample} 後`;
    expect(redactSecrets(wrapped)).toBe(legacyRedactSecrets(wrapped));
  });

  test.each([
    'foo=TOKEN=bar',
    `foo=${FAKE.sk}`,
    'TOKEN=value next TOKEN=other',
    `${FAKE.aws} ${FAKE.slackWebhook}`,
    `${FAKE.google}${FAKE.slackWebhook}`,
    `${'TOKEN'.repeat(500)}=value`,
    `${'x'.repeat(500)}TOKEN`,
    'max_tokens: 4096 input_tokens=1024',
    'GITHUB_TOKEN=$GITHUB_TOKEN',
    'export API_KEY="$DEEPSEEK_API_KEY"',
    '{"api_key": "short"}',
    "api_key: 'secret value'",
    'TOKEN\r\n=abc',
    'TOKEN\n=abc',
    '`API_KEY=foo`',
    'TOKEN_PERSONAL=secretvalue123',
    'GITHUB_TOKEN=[REDACTED]',
    'token=[REDACTED]. Next.',
    'token=[REDACTED]sampleValue Next.',
    'https://user:pass@api.example.invalid/v1?invite=reader@example.invalid',
    'Authorization: Bearer abc.def Basic dXNlcjpwYXNz',
    'no secret patterns at all, just prose.',
  ])('matches the legacy rules on tricky input %#', (text) => {
    expect(redactSecrets(text)).toBe(legacyRedactSecrets(text));
  });

  test('matches the marker-hardened reference over a deterministic fuzz corpus', () => {
    const samples = fuzzSamples(500);
    for (const text of samples) {
      const expected = legacyRedactSecrets(text);
      expect(redactSecrets(text)).toBe(expected);
      expect(redactSecrets(expected)).toBe(legacyRedactSecrets(expected));
    }
  });
});

const ATOMS = [
  'TOKEN',
  'SECRET',
  'PASSWORD',
  'API_KEY',
  'APIKEY',
  'ACCESS_KEY',
  'token',
  'max_tokens',
  'tokens',
  'TOKEN_PERSONAL',
  'foo',
  'x',
  '_',
  'sk-',
  'sk-ant-',
  'ghp_',
  FAKE.ghp,
  FAKE.ghPat,
  FAKE.aws,
  FAKE.jwt,
  FAKE.google,
  FAKE.gitlab,
  FAKE.npm,
  FAKE.hf,
  FAKE.slack,
  FAKE.slackWebhook,
  FAKE.url,
  'https://u:[REDACTED]@example.com',
  'Bearer abc.def',
  'Authorization: Basic dXNlcjpwYXNz',
  '-----BEGIN RSA PRIVATE KEY-----',
  '-----END RSA PRIVATE KEY-----',
  '=',
  ':',
  ' = ',
  ' : ',
  '= ',
  '\n=',
  ' ',
  '\n',
  '\r\n',
  '"',
  "'",
  '<',
  '>',
  '$',
  '${',
  '$GITHUB_TOKEN',
  '[REDACTED]',
  '4096',
  '1.5',
  '`',
  'あ',
  '漢字',
];

/** @param {number} count @returns {string[]} */
function fuzzSamples(count) {
  let state = 0x12345678;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const length = 1 + Math.floor(next() * 12);
    let text = '';
    for (let j = 0; j < length; j += 1) {
      text += ATOMS[Math.floor(next() * ATOMS.length)];
    }
    samples.push(text);
  }
  return samples;
}
