import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { voiceChoices } from '../../src/main/voices.js';
import { voicePresetLines } from '../../src/voice/voice.js';
import { workerCommand } from '../../src/voice/english.js';
import { loadConfig } from '../../src/voice/config.js';
import { redactReply, toSpeech } from '../../src/voice/speech.js';
import { handleStop, selectProgress } from '../../src/voice/hook.js';
import { bubbleLines } from '../../src/daemon/avatar.js';
import { sayLine } from '../../src/voice/say.js';
import { redactSecrets } from '../../src/agents/redact.js';

const voice = (model = 'irodori-tts-v5-pdd2', english = true) =>
  loadConfig('stub', {
    read: () => JSON.stringify({ progress: true, tts: { model, english, jev: false } }),
  });

test.each([
  '***API_KEY:***`sampleValue`',
  '***API_KEY:***<code>sampleValue secondPart</code>',
  '**password: ** sampleValue',
  '__"password"__: sampleValue',
  '<p><strong>password:</strong> sampleValue</p>',
  '<b><br>password:</b> sampleValue',
  '<div><b><i>token:</b> sampleValue</div>',
  'password: <span\nclass="x">sampleValue secondPart</span>',
  'password: <div><br>sampleValue secondPart</div>',
  'password: <br>sampleValue',
  '[API_KEY]: sampleValue',
  'password [soft inhale]: sampleValue',
  'password: [REDACTED]sampleValue',
])('masks %s before speech, writer and bubble routing', async (assignment) => {
  const text = 'Look. ' + assignment + ' Next.';
  const cfg = voice();
  const raw = { last_assistant_message: text };
  const begin = vi.fn();
  await handleStop({ harness: 'dsh', event: 'stop', raw }, cfg, {
    up: async () => true,
    start: begin,
  });
  const progress = selectProgress({ harness: 'dsh', event: 'post_tool', raw }, cfg, {
    isPlaying: () => false,
    readState: () => ({}),
  });
  expect(begin).toHaveBeenCalledOnce();
  expect(progress.ok).toBe(true);
  if (!progress.ok) return;
  const bubble = await bubbleLines(progress.redacted, cfg, {
    harness: 'dsh',
    clean: progress.clean,
    log: vi.fn(),
  });
  const manual = sayLine('[whisper] ' + text, cfg);
  expect(manual.ok).toBe(true);
  for (const output of [
    redactReply(text, true),
    begin.mock.calls[0][0],
    progress.requests,
    progress.redacted,
    bubble,
    manual,
  ]) {
    const serialized = JSON.stringify(output);
    expect(serialized).not.toMatch(/sampleValue|secondPart/);
    expect(serialized).toContain('Next.');
  }
});

test('a redaction marker is only a reference when complete', () => {
  expect(redactSecrets('token=[REDACTED]sampleValue Next.')).toBe('token=[REDACTED] Next.');
  expect(redactSecrets('token=[REDACTED]. Next.')).toBe('token=[REDACTED]. Next.');
});

test('keeps native dialogue while masking a decorated assignment in a scope', () => {
  const result = sayLine(
    '[soft inhale]<slow>日本語。<strong>password:</strong> sampleValue 次だよ。</slow>',
    voice('irodori-tts-v5-pdd2', false)
  );
  expect(result.ok).toBe(true);
  expect(JSON.stringify(result)).not.toContain('sampleValue');
  expect(JSON.stringify(result)).toContain('次だよ');
  expect(JSON.stringify(result)).toContain('<slow>');
});

test.each(['<your-password>', '<your token>', '`<your-password>`', '`$EXAMPLE`'])(
  'preserves what follows the reference %s',
  (ref) => {
    const text = 'Set password: ' + ref + ' and restart.';
    const cfg = voice();
    expect(toSpeech(text, cfg).join(' ')).toContain('and restart.');
    expect(JSON.stringify(sayLine(text, cfg))).toContain('and restart.');
  }
);

test.each(['irodori-tts-v5-pdd2', 'drama-3-ja'])(
  'ordinary key names remain words on %s',
  (model) => {
    for (const label of ['enter', 'ok', 'tab', 'esc', 'page down', 'space bar']) {
      const result = sayLine('[whisper] Press [' + label + '] to continue.', voice(model));
      expect(result).toMatchObject({
        ok: true,
        tag: '[囁き]',
        requests: ['Press ' + label + ' to continue.'],
      });
    }
  }
);

test('the bundled whisper stays out of both Japanese voice lists without reserving a user name', () => {
  const config = voice('drama-3-ja', false);
  const voiceDir = path.resolve('src/voice');
  const name = 'echan-en-whisper';
  const ref = workerCommand('speech', true)
    .find((word) => word.startsWith('echan='))
    ?.slice(6);
  expect(ref && existsSync(ref)).toBe(true);
  expect(voicePresetLines(config, { voiceDir }).join('\n')).not.toContain(name);
  const options = { config, catalog: null, voiceDir, exists: existsSync };
  expect(voiceChoices(options).voices.map((v) => v.name)).not.toContain(name);
  const voices = voiceChoices({
    ...options,
    userVoicesDir: 'user',
    userVoiceFiles: () => [name + '.voice.gguf'],
    codecOf: () => 'drama',
  }).voices;
  expect(voices.find((v) => v.name === name)?.summary).toContain('models/voices/');
});

test.each([
  '***API_KEY:***`sampleValue`',
  '<slow><strong>password:</strong> sampleValue</slow>',
  'password: <br>sampleValue',
  'password: <br><br>sampleValue',
  'password: <span>sampleValue more</span>',
  '__「password」__：sampleValue',
])('also protects Japanese output for %s', (assignment) => {
  const cfg = voice('irodori-tts-v5-pdd2', false);
  const text = '確認するよ。' + assignment + ' この後も続けるよ。';
  for (const output of [
    redactReply(text, false),
    toSpeech(text, cfg),
    sayLine('[soft inhale]' + text, cfg),
  ]) {
    expect(JSON.stringify(output)).not.toContain('sampleValue');
    expect(JSON.stringify(output)).toContain('この後も続けるよ');
  }
});

test('keeps long literal markup and handles deep wrappers without growing the call stack', () => {
  const n = 10000;
  const value = '<span>'.repeat(n) + '<b>password:</b> sampleValue' + '</span>'.repeat(n);
  const reply = redactReply(value, true);
  expect(reply).not.toContain('sampleValue');
  expect(reply).toContain('[REDACTED]');
  const plain = 'item-'.repeat(15000) + 'end';
  expect(redactReply('`' + plain + '=`', true)).toContain(plain);
  const markdown = '~~a '.repeat(12000);
  expect(redactReply(markdown, true)).toBe(markdown);
});

test.each([
  '<span>[password](./docs)</span>: sampleValue',
  '<span>pass</span><span>word:</span> sampleValue',
  'password: **sampleValue secondPart**',
  'password: ~~sampleValue secondPart~~',
  'password: __sampleValue secondPart__',
  'password: _sampleValue secondPart_',
  '**password:** [soft inhale] sampleValue',
  'password: [吐息] sampleValue',
  '<code>Authorization:</code> Basic sampleValue',
  '<b>[password](./wiki)</b><b>:</b> sampleValue',
  '**password**: **sampleValue secondPart**',
  'password: [sampleValue secondPart](./doc)',
  'password: [playfully smug] sampleValue',
  'password: [ため息] sampleValue',
  '**password:** [pause] sampleValue',
  '**password:** **sampleValue secondPart**',
  '**Authorization:** Basic sampleValue',
  'password: [pause] sampleValue',
  'password: [soft inhale] sampleValue',
  'password: [soft inhale] <code>sampleValue secondPart</code>',
  '<div>password: <code>sampleValue secondPart</code></div>',
])('redacts combined decorations in %s', async (assignment) => {
  const text = 'Look. ' + assignment + ' Next.';
  const cfg = voice();
  const raw = { last_assistant_message: text };
  const progress = selectProgress({ harness: 'dsh', event: 'post_tool', raw }, cfg, {
    isPlaying: () => false,
    readState: () => ({}),
  });
  expect(progress.ok).toBe(true);
  if (!progress.ok) return;
  const manual = sayLine('[whisper] ' + text, cfg);
  expect(manual.ok).toBe(true);
  for (const r of [progress.redacted, progress.requests, toSpeech(text, cfg), manual]) {
    expect(JSON.stringify(r)).not.toMatch(/sampleValue|secondPart/);
    expect(JSON.stringify(r)).toContain('Next.');
  }
});
test('an OTP placeholder leaves the following words intact', () => {
  const text = 'Look. OTP: <code> and restart. Next.';
  expect(redactReply(text, true)).toContain('and restart.');
  expect(toSpeech(text, voice()).join(' ')).toContain('and restart.');
});
test('a quoted full-width assignment alone is silent', () => {
  expect(toSpeech('「password」：sampleValue', voice())).toEqual([]);
  expect(sayLine('[whisper] 「password」：sampleValue', voice()).ok).toBe(false);
});
test('a long ordinary identifier before a masked field does not stall speech shaping', () => {
  const cfg = voice();
  const started = performance.now();
  for (const word of ['item-'.repeat(8000), 'a'.repeat(40000)]) {
    const out = toSpeech('Look. ' + word + ' end. password: sampleValue', cfg);
    expect(out.join('')).not.toContain('sampleValue');
  }
  expect(performance.now() - started).toBeLessThan(300);
});

test('the Japanese writer receives only the masked text after removing an event', () => {
  const text = '確認するよ。password: [soft inhale] **sampleValue secondPart** この後も続けるよ。';
  const cfg = voice('irodori-tts-v5-pdd2', false);
  const picked = selectProgress(
    { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
    cfg,
    { isPlaying: () => false, readState: () => ({}) }
  );
  expect(picked.ok).toBe(true);
  if (picked.ok) {
    expect(picked.redacted).not.toMatch(/sampleValue|secondPart/);
    expect(picked.redacted).toContain('この後も続けるよ');
  }
});
test('masking a scoped value never extends its delivery into later prose', () => {
  const cfg = voice('irodori-tts-v5-pdd2', false);
  for (const value of ['[REDACTED]', 'sampleValue']) {
    const result = sayLine('[囁き]<slow>確認。password: ' + value + '</slow> 普通に話すよ。', cfg);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const joined = result.requests.join(' ');
      expect(joined).not.toContain('sampleValue');
      expect(joined).toMatch(/<\/slow>\s*普通に話すよ。/);
    }
  }
});
test('long marker runs remain bounded when shaping speech', () => {
  const start = performance.now();
  const lines = toSpeech('Look. ' + '*'.repeat(60000) + ' Next.', voice());
  expect(lines.join(' ')).toContain('Next.');
  expect(performance.now() - start).toBeLessThan(300);
});

test('retains emphasized numeric token counts while protecting numeric secrets', () => {
  const text = 'Report total_tokens: **1200** remaining. password: **564823** Next.';
  const cfg = voice();
  for (const result of [redactReply(text, true), toSpeech(text, cfg), sayLine(text, cfg)]) {
    expect(JSON.stringify(result)).toContain('1200');
    expect(JSON.stringify(result)).not.toContain('564823');
  }
});

test.each([
  'Your secret: PIN = **564823**.',
  '<strong>password:</strong> [sampleValue secondPart](./doc)',
  'password: [pause] [sampleValue secondPart](./doc)',
  'Authorization: Basic _sampleValue_',
  'Authorization: Basic `sampleValue`',
  'Authorization: Basic <code>sampleValue</code>',
  'password: <br>[pause] sampleValue',
  'password: <br>**sampleValue secondPart**',
  'password: _sample_value secondPart_',
])('masks compound formatting around %s', (assignment) => {
  const text = 'Look. ' + assignment + ' Next.';
  const cfg = voice();
  const picked = selectProgress(
    { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
    cfg,
    { isPlaying: () => false, readState: () => ({}) }
  );
  expect(picked.ok).toBe(true);
  if (!picked.ok) return;
  for (const result of [
    picked.redacted,
    picked.requests,
    sayLine(text, cfg),
    toSpeech(text, cfg),
  ]) {
    expect(JSON.stringify(result)).not.toMatch(/564823|sampleValue|sample_value|secondPart/);
    expect(JSON.stringify(result)).toContain('Next.');
  }
});
test.each([true, false])(
  'keeps formatted usage counters in display and speech when English is %s',
  (english) => {
    const text = '確認したよ。合計 total_tokens: **1200**. Done.';
    const cfg = voice('irodori-tts-v5-pdd2', english);
    expect(redactReply(text, english)).toContain('1200');
    expect(toSpeech('合計 total_tokens: **1200** でした。', cfg).join('')).toContain('1200');
    expect(redactReply('Report total_tokens: **1200** remaining.', english)).toContain('1200');
  }
);

test.each([
  'password: ``sample`value secondPart``',
  'password: _sampleValue secondPart_です。',
  'Your secret: **PIN** = 564823.',
  '**Authorization:** Basic `sampleValue`',
  'Authorization: Basic [pause] sampleValue',
  'Bearer `sampleValue`',
  'password: <br>[soft inhale] ``sample`value secondPart``',
])('keeps nested and quoted credentials out of both delivery modes for %s', (item) => {
  for (const english of [true, false]) {
    const text = '確認したよ。' + item + ' 次も確認します。';
    const cfg = voice('irodori-tts-v5-pdd2', english);
    const progress = selectProgress(
      { harness: 'dsh', event: 'post_tool', raw: { last_assistant_message: text } },
      cfg,
      { isPlaying: () => false, readState: () => ({}) }
    );
    expect(progress.ok).toBe(true);
    if (!progress.ok) continue;
    for (const value of [
      progress.redacted,
      progress.requests,
      sayLine(text, cfg),
      toSpeech(text, cfg),
    ]) {
      const output = JSON.stringify(value);
      expect(output).not.toMatch(/sampleValue|secondPart|564823/);
      expect(output).toContain('次も確認します');
    }
  }
});
test.each(['Report (total_tokens: **1200**). Done.', '合計 total_tokens: **1200**でした。'])(
  'preserves the boundary of a formatted count in %s',
  (text) => {
    const cfg = voice();
    for (const value of [redactReply(text, true), toSpeech(text, cfg), sayLine(text, cfg)]) {
      expect(JSON.stringify(value)).toContain('1200');
      expect(JSON.stringify(value)).toContain(text.includes('Report') ? '). Done' : 'でした。');
    }
  }
);

test('nested assignment labels protect their own values without disclosing opaque assignments', () => {
  expect(redactSecrets('Your secret: PIN = 564823. Next.')).toBe(
    'Your secret: PIN = [REDACTED] Next.'
  );
  expect(redactSecrets('secret: TOKEN = sampleValue Next.')).toBe(
    'secret: TOKEN = [REDACTED] Next.'
  );
  expect(redactSecrets('secret: TOKEN=sampleValue Next.')).toBe('secret: [REDACTED] Next.');
});
