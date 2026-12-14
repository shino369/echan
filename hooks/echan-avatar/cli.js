#!/usr/bin/env node
// `kyoten plugin run echan-avatar <command…>`: runs the echan CLI of the app that is running, so
// agents need no path to the echan-desktop checkout. `kyoten plugin run echan-avatar help` lists
// the commands.
import { spawn as nodeSpawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, controlSocket } from './hook.js';

/**
 * The CLI path the app reported, only when it is an absolute `cli/echan.js` file owned by this
 * user and writable by no one else; otherwise null. Whoever answers on the socket must not choose
 * what runs.
 * @param {unknown} reported
 */
export function trustedCli(reported) {
  if (typeof reported !== 'string' || !path.isAbsolute(reported)) return null;
  if (path.basename(reported) !== 'echan.js' || path.basename(path.dirname(reported)) !== 'cli')
    return null;
  try {
    const file = realpathSync(reported);
    const stat = statSync(file);
    if (!stat.isFile()) return null;
    /* c8 ignore next 2 -- Windows has no uid or mode bits */
    if (process.platform !== 'win32' && (stat.uid !== process.getuid?.() || stat.mode & 0o022))
      return null;
    return file;
  } catch {
    return null;
  }
}

/**
 * @param {string[]} args
 * @param {{ socket?: string, spawn?: typeof nodeSpawn, err?: (s: string) => void }} [deps]
 * @returns {Promise<number>}
 */
export async function forward(args, deps = {}) {
  const health = await call(deps.socket ?? controlSocket(), 'GET', '/v1/health', undefined, 1500);
  if (typeof health?.cli !== 'string') {
    /* c8 ignore next -- the real stderr */
    (deps.err ?? console.error)(
      'E-chan is not running.\nFix: start echan-desktop (pnpm start in its folder), then retry'
    );
    return 3;
  }
  const cli = trustedCli(health.cli);
  if (!cli) {
    /* c8 ignore next -- the real stderr */
    (deps.err ?? console.error)(
      `Error: the app reported an untrusted CLI path (${String(health.cli).slice(0, 200)}).\nFix: start echan-desktop from your own checkout`
    );
    return 1;
  }
  /* c8 ignore next -- the real spawn */
  const spawn = deps.spawn ?? nodeSpawn;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: 'inherit' });
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/* c8 ignore next 3 -- process entry point */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  forward(process.argv.slice(2)).then((code) => process.exit(code));
}
