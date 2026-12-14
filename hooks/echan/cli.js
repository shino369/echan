#!/usr/bin/env node
// `pnpm plugin run echan <command…>` (kyoten): runs the echan CLI of the clone, found the same way
// the hook finds the daemon (this folder's clone, else <data>/install.json). Without a clone yet,
// `setup --clone <dir>` adopts the clone in <dir> or clones it there, then runs its setup.
// `… echan help` lists the commands.
import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloneFile, dataDir } from './hook.js';

export const REPO_URL = 'https://github.com/shino369/echan';

/**
 * @typedef {{
 *   hookDir?: string, dir?: string, spawn?: typeof nodeSpawn, err?: (s: string) => void,
 *   out?: (s: string) => void, platform?: NodeJS.Platform,
 * }} Deps
 */

/** @param {typeof nodeSpawn} spawn @param {string} cmd @param {string[]} args @param {object} [options] */
const run = (spawn, cmd, args, options = {}) =>
  /** @type {Promise<number>} */ (
    new Promise((resolve) => {
      const child = spawn(cmd, args, { stdio: 'inherit', ...options });
      child.once('error', () => resolve(1));
      child.once('close', (code) => resolve(code ?? 1));
    })
  );

/**
 * `setup --clone <dir>` with no clone recorded: adopt or clone, install, then the clone's setup.
 * @param {string[]} args @param {Required<Pick<Deps, 'spawn' | 'err' | 'out' | 'platform'>>} deps
 */
async function bootstrap(args, { spawn, err, out, platform }) {
  const at = args.indexOf('--clone');
  if (at < 0 || !args[at + 1]) {
    err(
      'Error: no echan clone found.\nFix: pnpm plugin run echan setup --clone <dir> (an existing clone, or where to clone it)'
    );
    return 2;
  }
  const dir = path.resolve(args[at + 1]);
  const rest = [...args.slice(0, at), ...args.slice(at + 2)];
  if (!existsSync(path.join(dir, 'cli', 'echan.js'))) {
    out(`Cloning ${REPO_URL} into ${dir}`);
    if ((await run(spawn, 'git', ['clone', REPO_URL, dir])) !== 0) return 1;
  }
  out(`Installing dependencies in ${dir}`);
  if ((await run(spawn, 'pnpm', ['install'], { cwd: dir, shell: platform === 'win32' })) !== 0)
    return 1;
  return run(spawn, process.execPath, [path.join(dir, 'cli', 'echan.js'), 'setup', ...rest], {
    env: { ...process.env, ECHAN_VIA_KYOTEN: '1' },
  });
}

/**
 * @param {string[]} args
 * @param {Deps} [deps]
 * @returns {Promise<number>}
 */
export async function forward(args, deps = {}) {
  const hookDir = deps.hookDir ?? path.dirname(fileURLToPath(import.meta.url));
  /* c8 ignore next 4 -- the real spawn and output */
  const spawn = deps.spawn ?? nodeSpawn;
  const err = deps.err ?? console.error;
  const out = deps.out ?? console.log;
  const platform = deps.platform ?? process.platform;
  const cli = cloneFile(hookDir, deps.dir ?? dataDir(), 'cli', 'echan.js');
  if (!cli) {
    if (args[0] === 'setup') return bootstrap(args.slice(1), { spawn, err, out, platform });
    err(
      'Error: no echan clone found.\nFix: pnpm plugin run echan setup --clone <dir> (an existing clone, or where to clone it)'
    );
    return 1;
  }
  const rest = args[0] === 'setup' ? stripClone(args) : args;
  // install refuses on this path: kyoten already wires the hook into every CLI it manages.
  return run(spawn, process.execPath, [cli, ...rest], {
    env: { ...process.env, ECHAN_VIA_KYOTEN: '1' },
  });
}

/** `setup` with a clone already recorded ignores `--clone <dir>`. @param {string[]} args */
function stripClone(args) {
  const at = args.indexOf('--clone');
  return at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
}

/* c8 ignore next 3 -- process entry point */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  forward(process.argv.slice(2)).then((code) => process.exit(code));
}
