// `echan install` / `echan uninstall`: writes or removes echan's hook entries and skill copy for
// each chosen CLI at one scope. Every file it changes is backed up first (`<file>.echan-backup-
// <time>`); a file that is not valid JSON is left alone and reported.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { addAgy, addClaude, hookCommand, withoutAgy, withoutClaude } from './hooks.js';
import { patchDsh } from './dsh.js';
import { target } from './targets.js';

/** The file inside a skill folder that says echan put it there. */
export const SKILL_MARK = '.echan-install';

/**
 * @typedef {import('./targets.js').Harness} Harness
 * @typedef {import('./targets.js').Scope} Scope
 * @typedef {{
 *   harness: Harness, refused?: string, hooksFile?: string, changed?: boolean, backup?: string,
 *   skill?: string, note?: string,
 * }} Result
 * @typedef {{
 *   clone: string, harnesses: Harness[], scope: Scope, project: string,
 *   home?: string, env?: NodeJS.ProcessEnv, now?: () => Date,
 * }} Options
 */

/** @param {string} file @returns {{ ok: true, json: unknown } | { ok: false, error: string }} */
function readConfig(file) {
  if (!existsSync(file)) return { ok: true, json: {} };
  try {
    return { ok: true, json: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (error) {
    return {
      ok: false,
      error: `${file} is not valid JSON (${/** @type {Error} */ (error).message})`,
    };
  }
}

/** @param {Date} date */
const stamp = (date) => date.toISOString().replace(/[:.]/g, '-');

/**
 * Writes [next] when it differs from what is there, after a backup.
 * @param {string} file @param {unknown} before @param {unknown} next @param {Date} now
 */
function save(file, before, next, now) {
  const text = JSON.stringify(next, null, 2) + '\n';
  if (existsSync(file) && JSON.stringify(before) === JSON.stringify(next))
    return { changed: false };
  return writeConfig(file, text, now);
}

/** @param {string} file @param {string} text @param {Date} now */
function writeConfig(file, text, now) {
  /** @type {string | undefined} */
  let backup;
  if (existsSync(file)) {
    backup = `${file}.echan-backup-${stamp(now)}`;
    // Settings can hold keys, so the backup is no more readable than the file.
    writeFileSync(backup, readFileSync(file), { mode: statSync(file).mode & 0o777 });
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return { changed: true, ...(backup && { backup }) };
}

/** @param {string} hooksFile @param {Date} now @param {string} [clone] @returns {Result} */
function updateDsh(hooksFile, now, clone) {
  const before = existsSync(hooksFile) ? readFileSync(hooksFile, 'utf8') : '';
  const next = patchDsh(before, clone);
  if ('refused' in next) return { harness: 'dsh', refused: hooksFile + ' — ' + next.refused };
  const result = next.text === before ? { changed: false } : writeConfig(hooksFile, next.text, now);
  return {
    harness: 'dsh',
    hooksFile,
    ...result,
    note: 'Restart DSH to pick up the plugin change.',
  };
}

/**
 * SKILL.md as installed outside kyoten: every example runs the clone's CLI, quoted and with forward
 * slashes so it works in sh, Git Bash, cmd, and PowerShell. The repo copy stays in kyoten form.
 * @param {string} text @param {string} clone @returns {string}
 */
export function rewriteSkill(text, clone) {
  const cli = `node "${path.join(clone, 'cli', 'echan.js').replaceAll('\\', '/')}"`;
  return text
    .replace(
      /Run every command as `pnpm plugin run echan <command>` in kyoten, or `node <clone>\/cli\/echan\.js\s*<command>` elsewhere\./,
      `Run every command as \`${cli} <command>\`.`
    )
    .replaceAll('pnpm plugin run echan', cli);
}

/**
 * Copies skills/echan into [dir], unless a folder that echan did not make is already there.
 * @param {string} clone @param {string} dir @returns {string} what happened
 */
function copySkill(clone, dir) {
  if (existsSync(dir) && !existsSync(path.join(dir, SKILL_MARK))) {
    return `kept ${dir} (not made by echan)`;
  }
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(clone, 'skills', 'echan'), dir, { recursive: true });
  const skillFile = path.join(dir, 'SKILL.md');
  writeFileSync(skillFile, rewriteSkill(readFileSync(skillFile, 'utf8'), clone));
  writeFileSync(path.join(dir, SKILL_MARK), JSON.stringify({ clone }) + '\n');
  return `copied to ${dir}`;
}

/** @param {Options} options @returns {Result[]} */
export function install({ clone, harnesses, scope, project, home, env, now = () => new Date() }) {
  return harnesses.map((harness) => {
    const t = target(harness, scope, { project, home, env });
    if ('refused' in t) return { harness, refused: t.refused };
    if (t.format === 'dsh') return updateDsh(t.hooksFile, now(), clone);
    const current = readConfig(t.hooksFile);
    if (!current.ok) return { harness, refused: current.error };
    const events = /** @type {const} */ (['stop', 'post_tool', 'pre_tool', 'prompt', 'approval']);
    const entries = events.flatMap((event) => {
      const name = t.events[event];
      return name ? [{ event, name, command: hookCommand(clone, harness, event) }] : [];
    });
    const next =
      t.format === 'agy'
        ? addAgy(withoutAgy(current.json).config, entries)
        : addClaude(withoutClaude(current.json).config, entries);
    return {
      harness,
      hooksFile: t.hooksFile,
      ...save(t.hooksFile, current.json, next, now()),
      skill: copySkill(clone, t.skillDir),
      ...(t.note && { note: t.note }),
    };
  });
}

/**
 * Harnesses whose hooks still run echan and share this skill folder (Codex and agy share
 * `<project>/.agents/skills`).
 * @param {string} skillDir @param {Options['scope']} scope
 * @param {Parameters<typeof target>[2]} where
 */
function skillUsers(skillDir, scope, where) {
  return /** @type {const} */ (['claude', 'codex', 'agy']).filter((harness) => {
    const t = target(harness, scope, where);
    if ('refused' in t || t.format === 'dsh' || t.skillDir !== skillDir || !existsSync(t.hooksFile))
      return false;
    const current = readConfig(t.hooksFile);
    return (
      current.ok && (t.format === 'agy' ? withoutAgy : withoutClaude)(current.json).removed > 0
    );
  });
}

/** @param {Omit<Options, 'clone'>} options @returns {Result[]} */
export function uninstall({ harnesses, scope, project, home, env, now = () => new Date() }) {
  return harnesses.map((harness) => {
    const t = target(harness, scope, { project, home, env });
    if ('refused' in t) return { harness, refused: t.refused };
    if (t.format === 'dsh') return updateDsh(t.hooksFile, now());
    /** @type {Result} */
    const result = { harness, hooksFile: t.hooksFile, changed: false };
    if (existsSync(t.hooksFile)) {
      const current = readConfig(t.hooksFile);
      if (!current.ok) return { harness, refused: current.error };
      const { config, removed } = (t.format === 'agy' ? withoutAgy : withoutClaude)(current.json);
      if (removed > 0) Object.assign(result, save(t.hooksFile, current.json, config, now()));
    }
    if (existsSync(path.join(t.skillDir, SKILL_MARK))) {
      const users = skillUsers(t.skillDir, scope, { project, home, env });
      if (users.length > 0) {
        result.skill = `kept ${t.skillDir} (still used by ${users.join(', ')})`;
      } else {
        rmSync(t.skillDir, { recursive: true, force: true });
        result.skill = `removed ${t.skillDir}`;
      }
    }
    return result;
  });
}
