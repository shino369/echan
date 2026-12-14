// echan's entries in a CLI's hook config: built from the clone path, recognised by the hook path
// (`hooks/echan/hook.js`), so re-installing replaces them and uninstalling removes only them.
import path from 'node:path';

/** Matches echan's hook command, wherever the clone is. */
export const ECHAN_HOOK = /hooks[\\/]echan[\\/]hook\.js/;
export const TIMEOUT_SECONDS = 5;
/** agy tool names, as kyoten's live agy hooks match them. */
export const AGY_TOOLS =
  'run_command|read_file|view_file|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content';

/** @typedef {Record<string, any>} Json */
/** @typedef {{ event: 'stop' | 'post_tool' | 'pre_tool' | 'prompt', name: string, command: string }} Entry */

/** @param {unknown} v @returns {v is Json} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The hook command for one event. The path is quoted for sh, bash, and cmd alike.
 * @param {string} clone @param {string} harness @param {string} event
 */
export const hookCommand = (clone, harness, event) =>
  `node "${path.join(clone, 'hooks', 'echan', 'hook.js')}" --harness ${harness} --event ${event}`;

/** @param {unknown} hook */
const isEchan = (hook) =>
  isObject(hook) && typeof hook.command === 'string' && ECHAN_HOOK.test(hook.command);

/**
 * A Claude-format config (`hooks.<Event>[]` of `{ matcher?, hooks: [command…] }`) without echan's
 * commands; groups and events left empty are dropped. Everything else is kept as it was.
 * @param {unknown} config @returns {{ config: Json, removed: number }}
 */
export function withoutClaude(config) {
  const base = isObject(config) ? { ...config } : {};
  if (!isObject(base.hooks)) return { config: base, removed: 0 };
  let removed = 0;
  /** @type {Json} */
  const hooks = {};
  for (const [event, groups] of Object.entries(base.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups.flatMap((group) => {
      if (!isObject(group) || !Array.isArray(group.hooks)) return [group];
      const rest = group.hooks.filter((hook) => !isEchan(hook));
      removed += group.hooks.length - rest.length;
      if (rest.length === group.hooks.length) return [group];
      return rest.length ? [{ ...group, hooks: rest }] : [];
    });
    if (kept.length) hooks[event] = kept;
  }
  if (Object.keys(hooks).length) base.hooks = hooks;
  else delete base.hooks;
  return { config: base, removed };
}

/** @param {Json} config @param {Entry[]} entries @returns {Json} */
export function addClaude(config, entries) {
  const hooks = isObject(config.hooks) ? { ...config.hooks } : {};
  for (const { name, command } of entries) {
    const groups = Array.isArray(hooks[name]) ? [...hooks[name]] : [];
    groups.push({ hooks: [{ type: 'command', command, timeout: TIMEOUT_SECONDS }] });
    hooks[name] = groups;
  }
  return { ...config, hooks };
}

/**
 * An agy config (named groups of `<Event>: [command | { matcher, hooks }]`) without the `echan`
 * group and without echan commands in other groups.
 * @param {unknown} config @returns {{ config: Json, removed: number }}
 */
export function withoutAgy(config) {
  const base = isObject(config) ? { ...config } : {};
  let removed = 0;
  if (isObject(base.echan)) {
    removed += Object.values(base.echan).flat().length;
    delete base.echan;
  }
  for (const [name, group] of Object.entries(base)) {
    if (!isObject(group)) continue;
    /** @type {Json} */
    const next = {};
    for (const [event, list] of Object.entries(group)) {
      if (!Array.isArray(list)) {
        next[event] = list;
        continue;
      }
      const kept = list.filter(
        (item) =>
          !isEchan(item) &&
          !(isObject(item) && Array.isArray(item.hooks) && item.hooks.some(isEchan))
      );
      removed += list.length - kept.length;
      if (kept.length) next[event] = kept;
    }
    base[name] = next;
  }
  return { config: base, removed };
}

/** @param {Json} config @param {Entry[]} entries @returns {Json} */
export function addAgy(config, entries) {
  /** @type {Json} */
  const group = {};
  for (const { event, name, command } of entries) {
    const hook = { type: 'command', command, timeout: TIMEOUT_SECONDS };
    group[name] = event === 'pre_tool' ? [{ matcher: AGY_TOOLS, hooks: [hook] }] : [hook];
  }
  return { ...config, echan: group };
}
