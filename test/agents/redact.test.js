import { describe, expect, test } from 'vitest';
import { REDACTED, redactSecrets } from '../../src/agents/redact.js';

// Fake secrets are assembled at runtime so secret scanners don't flag this file.
const FAKE = {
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
  pem: '-----BEGIN RSA PRIVATE' + ' KEY-----\nMIIEow\nIBAAK\n-----END RSA PRIVATE' + ' KEY-----',
};

describe('redact', () => {
  describe('redactSecrets', () => {
    test.each([
      ['AWS access key', `key ${FAKE.aws} end`],
      ['AWS STS key', `key ${FAKE.awsSts} end`],
      ['GitHub token', `token ${FAKE.ghp}`],
      ['GitHub fine-grained PAT', `pat ${FAKE.ghPat}`],
      ['sk- API key', `curl -H x ${FAKE.sk}`],
      ['Stripe key', `stripe ${FAKE.stripe}`],
      ['Google API key', `gcp ${FAKE.google}`],
      ['GitLab PAT', `gitlab ${FAKE.gitlab}`],
      ['npm token', `npm ${FAKE.npm}`],
      ['Hugging Face token', `hf ${FAKE.hf}`],
      ['Slack token', `slack ${FAKE.slack}`],
      ['Slack webhook', `hook ${FAKE.slackWebhook}`],
      ['JWT', `jwt ${FAKE.jwt}`],
    ])('should redact %s', (_label, text) => {
      const result = redactSecrets(text);

      expect(result).toContain(REDACTED);
      for (const secret of Object.values(FAKE)) {
        expect(result).not.toContain(secret);
      }
    });

    test('should redact a Bearer token but keep the scheme', () => {
      expect(redactSecrets('Authorization: Bearer abc.def-123')).toBe(
        `Authorization: Bearer ${REDACTED}`
      );
    });

    test('should redact Basic auth headers without touching ordinary text', () => {
      expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz')).toBe(
        `Authorization: Basic ${REDACTED}`
      );
      expect(redactSecrets('basic settings and Basic auth docs')).toBe(
        'basic settings and Basic auth docs'
      );
    });

    test('should redact URL credentials without touching scp-style git URLs', () => {
      expect(redactSecrets('https://user:s3cr3t@api.deepseek.com/anthropic')).toBe(
        `https://${REDACTED}@api.deepseek.com/anthropic`
      );
      expect(redactSecrets('git@github.com:shino369/kyoten.git')).toBe(
        'git@github.com:shino369/kyoten.git'
      );
    });

    test.each([
      'https://calendar.example.invalid?invite=reader@example.invalid',
      'https://example.invalid#contact=user@example.invalid',
    ])('should keep %s, whose @ is after the authority', (url) => {
      expect(redactSecrets(url)).toBe(url);
    });

    test('should redact only the userinfo of a URL with a query', () => {
      expect(
        redactSecrets('https://user:pass@api.example.invalid/v1?invite=reader@example.invalid')
      ).toBe(`https://${REDACTED}@api.example.invalid/v1?invite=reader@example.invalid`);
    });

    test('should redact a whole PEM private key block', () => {
      expect(redactSecrets(`before\n${FAKE.pem}\nafter`)).toBe(
        'before\n[REDACTED PRIVATE KEY]\nafter'
      );
    });

    test('should redact a PEM block with escaped newlines, as in a JSON key file', () => {
      const json = `{"private_key": "${FAKE.pem.replace(/\n/g, '\\n')}\\n"}`;

      expect(redactSecrets(json)).toBe('{"private_key": "[REDACTED PRIVATE KEY]\\n"}');
    });

    test('should redact an unterminated PEM block to the end', () => {
      const truncated = FAKE.pem.slice(0, 40);

      expect(redactSecrets(`x ${truncated}`)).toBe('x [REDACTED PRIVATE KEY]');
    });

    test.each([
      ['GITHUB_TOKEN=abc123 pnpm x', `GITHUB_TOKEN=${REDACTED} pnpm x`],
      ['export DB_PASSWORD="hunter 2"', `export DB_PASSWORD=${REDACTED}`],
      ["api_key: 'secret value'", `api_key: ${REDACTED}`],
      ['AWS_SECRET_ACCESS_KEY = xyz', `AWS_SECRET_ACCESS_KEY = ${REDACTED}`],
      ['deepseek_apikey=foo', `deepseek_apikey=${REDACTED}`],
      ['PASSWORD=$ecret', `PASSWORD=${REDACTED}`],
      ['API_KEY=$Secret1', `API_KEY=${REDACTED}`],
      ['{"api_key": "short-token"}', `{"api_key": ${REDACTED}}`],
      ['{"password": "hunter2"}', `{"password": ${REDACTED}}`],
      ["{'client_secret': 'xyz'}", `{'client_secret': ${REDACTED}}`],
      ['otp: 123456', `otp: ${REDACTED}`],
      ['pin: 4321', `pin: ${REDACTED}`],
      ['x-api-key: 123456', `x-api-key: ${REDACTED}`],
      ['login_otp=987654', `login_otp=${REDACTED}`],
      ['password: `123456` だよ。', `password: ${REDACTED} だよ。`],
      ['x-api-key=`two words`', `x-api-key=${REDACTED}`],
      ['password=abcd,4321', `password=${REDACTED}`],
      ['password=abc,YWJjZA==', `password=${REDACTED}`],
      ['password=abc,YWI= だよ。', `password=${REDACTED} だよ。`],
      ['password=`$TOKEN password=synthetic`', `password=${REDACTED}`],
      ['x-api-key=`$TOKEN pin: 4321`', `x-api-key=${REDACTED}`],
      ['x-api-key=abcd,4321,pin: 9876', `x-api-key=${REDACTED},pin: ${REDACTED}`],
      ['password=abc,pin= 4321', `password=${REDACTED},pin= ${REDACTED}`],
      ['x-api-key=abc,"pin": 9876', `x-api-key=${REDACTED},"pin": ${REDACTED}`],
      ['pin: ``abc`def`` だよ。', `pin: ${REDACTED} だよ。`],
      ['pin: 1234,次に進む', `pin: ${REDACTED},次に進む`],
      ['TOKEN=`one two\n次の行', `TOKEN=${REDACTED}\n次の行`],
      ['otp: `123456`、password: `abc,def`。', `otp: ${REDACTED}、password: ${REDACTED}。`],
      [
        '値は `otp: 123456`、`pin: 4321` だよ。',
        `値は \`otp: ${REDACTED}\`、\`pin: ${REDACTED}\` だよ。`,
      ],
      [
        '値は `password: 123456`、`pin: 4321` だよ。',
        `値は \`password: ${REDACTED}\`、\`pin: ${REDACTED}\` だよ。`,
      ],
      ['値は otp: 123456、pin: 4321 だよ。', `値は otp: ${REDACTED}、pin: ${REDACTED} だよ。`],
    ])('should keep the name and redact the value in %s', (input, expected) => {
      expect(redactSecrets(input)).toBe(expected);
    });

    test('should not redact ordinary words containing pin or otp', () => {
      const text = 'spin: 10, pinned: true, pin-version: 2';
      expect(redactSecrets(text)).toBe(text);
    });

    test.each([
      ['an env reference', 'GH_TOKEN=$GITHUB_TOKEN gh pr list'],
      ['a quoted env reference', 'export API_KEY="$DEEPSEEK_API_KEY"'],
      ['a braced env reference', 'GH_TOKEN=${GITHUB_TOKEN} gh api'],
      ['a command substitution', 'GH_TOKEN=$(gh auth token --user someone) gh repo view'],
      ['a placeholder', 'GITHUB_TOKEN=<your token> pnpm x'],
      ['an already redacted value', `GITHUB_TOKEN=${REDACTED} pnpm x`],
      ['counts and references before punctuation', 'max_tokens: 4096, TOKEN=$GITHUB_TOKEN, OK'],
      ['a code-wrapped count', 'max_tokens: `4096`'],
      ['a count before Latin prose', 'max_tokens=123,ok'],
      ['a code-wrapped reference', 'x-api-key=`$TOKEN`'],
    ])('should keep %s, which is not a secret value', (_label, text) => {
      expect(redactSecrets(text)).toBe(text);
    });

    test('should leave ordinary text unchanged', () => {
      const text = 'git status && pnpm test -- --coverage';

      expect(redactSecrets(text)).toBe(text);
    });

    test('should be idempotent', () => {
      const text = `A=${FAKE.ghp} Bearer tok Authorization: Basic dXNlcjpwYXNz https://u:p@example.com {"api_key": "short"} ${FAKE.pem} TOKEN=x`;

      const once = redactSecrets(text);

      expect(redactSecrets(once)).toBe(once);
    });

    test('should redact every occurrence on repeated calls', () => {
      const text = `${FAKE.aws} and ${FAKE.aws}`;

      expect(redactSecrets(text)).toBe(`${REDACTED} and ${REDACTED}`);
      expect(redactSecrets(text)).toBe(`${REDACTED} and ${REDACTED}`);
    });

    test('should scan long keyword blobs in linear time', () => {
      const blob = 'TOKEN'.repeat(20_000);

      const started = performance.now();
      const result = redactSecrets(blob);
      const elapsed = performance.now() - started;

      expect(result).toBe(blob);
      expect(elapsed).toBeLessThan(100);
    });
  });

  describe('token counts', () => {
    test('should not redact LLM token-count fields like max_tokens: 4096', () => {
      const text = 'Use max_tokens: 4096 and input_tokens=1024 for summaries.';
      expect(redactSecrets(text)).toBe(text);
    });

    test('should still redact TOKEN_PERSONAL, INPUT_TOKEN, and non-numeric max_tokens', () => {
      expect(redactSecrets('TOKEN_PERSONAL=secretvalue123')).toBe(`TOKEN_PERSONAL=${REDACTED}`);
      expect(redactSecrets('INPUT_TOKEN=Zx9kOpaqueValue')).toBe(`INPUT_TOKEN=${REDACTED}`);
      expect(redactSecrets('max_tokens: opaqueSecretVal')).toBe(`max_tokens: ${REDACTED}`);
    });

    test('should redact hyphen-terminated Google and GitLab tokens whole', () => {
      const googleHyphen = 'AI' + 'za' + 'a'.repeat(34) + '-';
      const gitlabHyphen = 'gl' + 'pat-' + 'a'.repeat(19) + '-';
      expect(redactSecrets(`key ${googleHyphen} end`)).toBe(`key ${REDACTED} end`);
      expect(redactSecrets(`pat ${gitlabHyphen} end`)).toBe(`pat ${REDACTED} end`);
    });
  });
});
