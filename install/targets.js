// Where each agent CLI reads hooks and skills, per scope. Checked in P0 (2026-12-14) against
// Claude Code 2.1.346, Codex 0.173.0, and agy through kyoten's live tests (docs/design.md §7.1).
import os from 'node:os';
import path from 'node:path';

export const HARNESSES = /** @type {const} */ (['claude', 'codex', 'agy', 'dsh']);
/** @typedef {(typeof HARNESSES)[number]} Harness */
/** @typedef {'global' | 'project'} Scope */

/** @param {string} home @param {NodeJS.ProcessEnv} env */
export function dshHome(home, env) {
  return env.DSH_HOME?.trim() ? path.resolve(env.DSH_HOME) : path.join(home, '.dsh');
}

/**
 * @typedef {{
 *   format: 'claude' | 'agy',
 *   hooksFile: string,
 *   skillsDir: string,
 *   events: { stop: string, post_tool: string, pre_tool: string, prompt: string, approval?: string },
 *   note?: string,
 * }} Target
 */

/**
 * The files one CLI reads at one scope, or a reason it cannot be installed there.
 * @param {Harness} harness @param {Scope} scope
 * @param {{ project: string, home?: string, env?: NodeJS.ProcessEnv }} ctx
 * @returns {Target | {format:'dsh',hooksFile:string} | { refused: string }}
 */
export function target(harness, scope, { project, home = os.homedir(), env = process.env }) {
  // Claude Code and Codex: PermissionRequest asks for the user's approval of a tool call.
  const claudeEvents = {
    stop: 'Stop',
    post_tool: 'PostToolUse',
    pre_tool: 'PreToolUse',
    prompt: 'UserPromptSubmit',
    approval: 'PermissionRequest',
  };
  const codexEvents = {
    stop: 'Stop',
    post_tool: 'PostToolUse',
    pre_tool: 'PreToolUse',
    prompt: 'UserPromptSubmit',
    approval: 'PermissionRequest',
  };
  if (harness === 'claude') {
    return scope === 'global'
      ? {
          format: 'claude',
          hooksFile: path.join(home, '.claude', 'settings.json'),
          skillsDir: path.join(home, '.claude', 'skills'),
          events: claudeEvents,
        }
      : {
          // The clone path is machine-specific, so the shared settings.json stays untouched.
          format: 'claude',
          hooksFile: path.join(project, '.claude', 'settings.local.json'),
          skillsDir: path.join(project, '.claude', 'skills'),
          events: claudeEvents,
        };
  }
  if (harness === 'codex') {
    const codexHome = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex');
    const note = 'Codex: run /hooks once in Codex to trust the new entries.';
    return scope === 'global'
      ? {
          format: 'claude',
          hooksFile: path.join(codexHome, 'hooks.json'),
          skillsDir: path.join(codexHome, 'skills'),
          events: codexEvents,
          note,
        }
      : {
          format: 'claude',
          hooksFile: path.join(project, '.codex', 'hooks.json'),
          skillsDir: path.join(project, '.agents', 'skills'),
          events: codexEvents,
          note: `${note} The project must be trusted too.`,
        };
  }
  if (harness === 'agy') {
    if (scope === 'global') {
      return {
        refused:
          'agy: its user-level hook file is not verified yet, so only project scope is offered (--scope project).',
      };
    }
    return {
      format: 'agy',
      hooksFile: path.join(project, '.agents', 'hooks.json'),
      skillsDir: path.join(project, '.agents', 'skills'),
      events: {
        stop: 'Stop',
        post_tool: 'PostInvocation',
        pre_tool: 'PreToolUse',
        prompt: 'PreInvocation',
      },
    };
  }
  if (scope !== 'global')
    return { refused: 'DSH reads a home overlay. Use --scope global or launch with --patch.' };
  return { format: 'dsh', hooksFile: path.join(dshHome(home, env), 'cordis.patch.yml') };
}
