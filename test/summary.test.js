import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { readSummary, saveSummary } from '../src/main/summary.js';
import { loadConfig } from '../src/voice/config.js';
import { setFlag } from '../src/shared/config.js';
import { fresh } from './support.js';

const filePath = () => path.join(fresh(), 'config.json');

test('edits the same routes playback reads without replacing a simultaneous voice change', () => {
  const file = filePath();
  const initial = readSummary(file);
  expect(initial.writer).toBe('agent');
  const draft = structuredClone(initial);
  draft.routes.dsh.model = 'luna';
  draft.routes.codex.harness = 'claude';
  draft.routes.codex.model = 'sonnet[1m]';
  draft.routes.claude.harness = 'dsh';
  draft.routes.claude.profile = 'local Qwen';
  setFlag(file, 'voice', true);
  saveSummary(file, initial, draft);
  expect(loadConfig(file).spoken.byHarness).toEqual({
    dsh: 'luna',
    codex: { harness: 'claude', model: 'sonnet[1m]' },
    claude: { harness: 'dsh', profile: 'local Qwen' },
  });
  expect(JSON.parse(readFileSync(file, 'utf8')).voice).toBe(true);
  expect(readSummary(file)).toEqual(draft);
});

test('preserves inactive, unfamiliar and unrelated settings and resets only the chosen row', () => {
  const file = filePath();
  const byHarness = { dsh: 'luna', future: 'custom', claude: { model: 'haiku', extra: true } };
  const tts = {
    spoken: { byHarness, timeoutMs: 500 },
    style: { command: ['private'] },
    tagger: { agy: { model: 'other' } },
  };
  writeFileSync(file, JSON.stringify({ tts }));
  const initial = readSummary(file);
  expect(initial).toMatchObject({ customCommand: true, agyModel: 'other' });
  expect(JSON.stringify(initial)).not.toContain('private');
  saveSummary(file, initial, { ...initial, writer: 'local' });
  expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken).toEqual({
    ...tts.spoken,
    writer: 'local',
  });
  const draft = structuredClone(initial);
  draft.routes.dsh.model = '';
  saveSummary(file, readSummary(file), draft);
  expect(JSON.parse(readFileSync(file, 'utf8')).tts.spoken).toEqual({
    byHarness: { future: 'custom', claude: byHarness.claude },
    timeoutMs: 500,
    writer: 'agent',
  });
});

test('refuses to overwrite a concurrent summary edit', () => {
  const file = filePath();
  const initial = readSummary(file);
  saveSummary(file, initial, { ...initial, writer: 'agy' });
  expect(() => saveSummary(file, initial, initial)).toThrow(/changed elsewhere/);
  expect(readSummary(file).writer).toBe('agy');
});

test.each([
  '{',
  '[]',
  '{"tts":null}',
  '{"tts":{"spoken":null}}',
  '{"tts":{"spoken":{"writer":"unknown"}}}',
  '{"tts":{"spoken":{"byHarness":[]}}}',
  ...[false, { model: 42 }, { harness: 'unknown' }].map((dsh) =>
    JSON.stringify({ tts: { spoken: { byHarness: { dsh } } } })
  ),
])('preserves invalid config %s', (raw) => {
  const file = filePath();
  const initial = readSummary(file);
  writeFileSync(file, raw);
  expect(() => saveSummary(file, initial, initial)).toThrow(/config.json/);
  expect(readFileSync(file, 'utf8')).toBe(raw);
});

test.each([
  null,
  { writer: 'shell', routes: {} },
  { writer: 'agent' },
  { writer: 'agent', routes: {} },
])('rejects malformed drafts %j', (draft) => {
  const file = filePath();
  expect(() => saveSummary(file, readSummary(file), draft)).toThrow();
});

test.each([
  { harness: 'dscc' },
  { harness: '__proto__' },
  { harness: 42 },
  { model: '--flag' },
  { model: 'luna[1m]' },
  { profile: 'bad' },
  { harness: 'dsh', profile: '../other' },
  { harness: 'dsh', model: 'a\nb' },
])('rejects unsafe Codex override %j before any changes are written', (bad) => {
  const file = filePath();
  const initial = readSummary(file);
  const draft = structuredClone(initial);
  draft.routes.claude.model = 'sonnet';
  Object.assign(draft.routes.codex, bad);
  expect(() => saveSummary(file, initial, draft)).toThrow(/codex/);
  expect(readSummary(file)).toEqual(initial);
});

test('allows a DSCC override in its own shell and provider-specific DSH model IDs', () => {
  const file = filePath();
  const initial = readSummary(file);
  const draft = structuredClone(initial);
  draft.routes.dscc.harness = 'dscc';
  draft.routes.dsh.model = 'org/custom Qwen';
  draft.routes.dsh.profile = 'ローカル';
  saveSummary(file, initial, draft);
  expect(readSummary(file)).toEqual(draft);
});

test('keeps extra fields on an edited row and removes obsolete destination fields', () => {
  const file = filePath();
  const dsh = { harness: 'dsh', profile: 'web', model: 'qwen', extra: true };
  writeFileSync(file, JSON.stringify({ tts: { spoken: { byHarness: { dsh } } } }));
  const initial = readSummary(file);
  const draft = structuredClone(initial);
  draft.routes.dsh = { harness: '', model: 'luna', profile: '' };
  saveSummary(file, initial, draft);
  expect(loadConfig(file).spoken.byHarness.dsh).toEqual({ model: 'luna', extra: true });
});

test('an explicit empty object bypasses the custom command until reset', () => {
  const file = filePath();
  writeFileSync(
    file,
    JSON.stringify({
      tts: { style: { command: ['custom'] }, spoken: { byHarness: { codex: {} } } },
    })
  );
  const initial = readSummary(file);
  expect(initial.routes.codex.harness).toBe('codex');
  const draft = structuredClone(initial);
  draft.routes.codex.harness = '';
  saveSummary(file, initial, draft);
  expect(loadConfig(file).spoken.byHarness).toEqual({});
});
