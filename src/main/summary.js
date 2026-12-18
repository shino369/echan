// Only this projection of config.json crosses the settings window's IPC boundary.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { withConfigLock } from '../shared/config.js';
import { isObject } from '../shared/motions.js';
import { saveJson } from '../shared/store.js';
import { HARNESS_NAMES, validDshProfile, validSummaryModel } from '../shared/summary.js';
import { DEFAULTS } from '../voice/config.js';

const invalid = 'Check the summary settings in config.json, then reopen this window.';

/** @param {string} file @returns {Record<string, any>} */
function read(file) {
  try {
    const config = JSON.parse(readFileSync(file, 'utf8'));
    if (isObject(config)) return config;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return {};
  }
  throw new Error('Cannot read config.json. ' + invalid);
}

/** @typedef {{harness:string, model:string, profile:string}} Route */
/** @param {Record<string, any>} config */
function project(config) {
  const { tts = {} } = config;
  const { spoken = {} } = tts ?? {};
  const { writer = DEFAULTS.spoken.writer, byHarness = {} } = spoken ?? {};
  const agyModel = tts?.tagger?.agy?.model ?? DEFAULTS.tagger.agy.model;
  if (
    !isObject(tts) ||
    !isObject(spoken) ||
    !isObject(byHarness) ||
    !['agent', 'local', 'agy'].includes(writer) ||
    typeof agyModel !== 'string'
  )
    throw new Error(invalid);
  /** @type {Record<string,Route>} */
  const routes = {};
  for (const source of Object.keys(HARNESS_NAMES)) {
    const entry = byHarness[source];
    const raw = typeof entry === 'string' ? { model: entry } : entry;
    if (raw !== undefined && !isObject(raw)) throw new Error(invalid);
    const { harness = '', model = '', profile = '' } = raw ?? {};
    if (
      ![harness, model, profile].every((v) => typeof v === 'string') ||
      (harness && !allowed(source, harness))
    )
      throw new Error(invalid);
    // Even {} explicitly bypasses style.command. Show it as a same-CLI choice.
    routes[source] = {
      harness: raw && !harness && !profile && !model ? source : harness,
      model,
      profile,
    };
  }
  return {
    writer: /** @type {string} */ (writer),
    routes,
    agyModel,
    customCommand: Boolean(tts.style?.command?.length),
    disabled: tts.style === null,
  };
}

/** @param {string} source @param {string} target */
function allowed(source, target) {
  return Object.hasOwn(HARNESS_NAMES, target) && (target !== 'dscc' || source === 'dscc');
}

/** @param {string} file */
export function readSummary(file) {
  return project(read(file));
}

/** @param {string} file @param {ReturnType<typeof readSummary>} initial @param {unknown} draft */
export function saveSummary(file, initial, draft) {
  if (
    !isObject(draft) ||
    !['agent', 'agy', 'local'].includes(draft.writer) ||
    !isObject(draft.routes)
  )
    throw new Error('Invalid summary settings.');
  withConfigLock(file, () => {
    const config = read(file);
    if (!isDeepStrictEqual(initial, project(config)))
      throw new Error('Summary settings changed elsewhere. Reopen this window and try again.');
    const tts = (config.tts ??= {});
    const spoken = (tts.spoken ??= {});
    if (draft.writer !== initial.writer) spoken.writer = draft.writer;
    for (const [source, previous] of Object.entries(initial.routes)) {
      const row = draft.routes[source];
      if (isDeepStrictEqual(previous, row)) continue;
      if (!isObject(row)) throw new Error('Missing summary route.');
      const { harness, model, profile } = row;
      const target = harness || source;
      if (
        ![harness, model, profile].every((v) => typeof v === 'string') ||
        !allowed(source, target) ||
        (profile && (target !== 'dsh' || !validDshProfile(profile))) ||
        (model && !validSummaryModel(target, model))
      )
        throw new Error('Invalid summary route for ' + source + '.');
      const routes = (spoken.byHarness ??= {});
      if (!harness && !profile && !model) {
        delete routes[source];
        continue;
      }
      const previousEntry = routes[source];
      if (!harness && !profile && !isObject(previousEntry)) {
        routes[source] = model;
        continue;
      }
      const entry = isObject(previousEntry) ? previousEntry : {};
      for (const [key, value] of Object.entries({ harness, model, profile })) {
        if (value) entry[key] = value;
        else delete entry[key];
      }
      routes[source] = entry;
    }
    saveJson(file, config);
  });
}
