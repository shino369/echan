// `echan install` / `echan uninstall`: writes or removes echan's hook entries and skill copies
// for each chosen CLI at one scope. Every file it changes is backed up first (`<file>.echan-
// backup-<time>`); a file that is not valid JSON is left alone and reported.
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

/** The skills a clone ships (skills/<name>/SKILL.md), installed together by `echan install`. */
export const SKILLS = /** @type {const} */ (['echan', 'asmr']);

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
 * Copies every shipped skill into [root]/<name>, unless a folder that echan did not make is
 * already there.
 * @param {string} clone @param {string} root @returns {string} what happened
 */
function copySkills(clone, root) {
  const copied = [];
  const kept = [];
  for (const name of SKILLS) {
    const dir = path.join(root, name);
    if (existsSync(dir) && !existsSync(path.join(dir, SKILL_MARK))) {
      kept.push(`kept ${dir} (not made by echan)`);
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    cpSync(path.join(clone, 'skills', name), dir, { recursive: true });
    const skillFile = path.join(dir, 'SKILL.md');
    writeFileSync(skillFile, rewriteSkill(readFileSync(skillFile, 'utf8'), clone));
    writeFileSync(path.join(dir, SKILL_MARK), JSON.stringify({ clone }) + '\n');
    copied.push(dir);
  }
  if (kept.length === 0) return `copied to ${copied.join(', ')}`;
  return [...kept, ...(copied.length > 0 ? [`copied to ${copied.join(', ')}`] : [])].join('; ');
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
      skill: copySkills(clone, t.skillsDir),
      ...(t.note && { note: t.note }),
    };
  });
}

/**
 * Harnesses whose hooks still run echan and share this skills folder (Codex and agy share
 * `<project>/.agents/skills`).
 * @param {string} skillsDir @param {Options['scope']} scope
 * @param {Parameters<typeof target>[2]} where
 */
function skillUsers(skillsDir, scope, where) {
  return /** @type {const} */ (['claude', 'codex', 'agy']).filter((harness) => {
    const t = target(harness, scope, where);
    if (
      'refused' in t ||
      t.format === 'dsh' ||
      t.skillsDir !== skillsDir ||
      !existsSync(t.hooksFile)
    )
      return false;
    const current = readConfig(t.hooksFile);
    return (
      current.ok && (t.format === 'agy' ? withoutAgy : withoutClaude)(current.json).removed > 0
    );
  });
}

/**
 * Removes echan's own skill copies under [skillDir], unless another harness still uses them.
 * @param {string} skillDir @param {Options['scope']} scope
 * @param {Parameters<typeof target>[2]} where
 * @returns {string | undefined} what happened, or undefined when echan has no copy there
 */
function removeSkills(skillDir, scope, where) {
  const dirs = SKILLS.map((name) => path.join(skillDir, name)).filter((dir) =>
    existsSync(path.join(dir, SKILL_MARK))
  );
  if (dirs.length === 0) return undefined;
  const users = skillUsers(skillDir, scope, where);
  if (users.length > 0) {
    return dirs.map((dir) => `kept ${dir} (still used by ${users.join(', ')})`).join('; ');
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  return `removed ${dirs.join(', ')}`;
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
    const skill = removeSkills(t.skillsDir, scope, { project, home, env });
    if (skill !== undefined) result.skill = skill;
    return result;
  });
}
