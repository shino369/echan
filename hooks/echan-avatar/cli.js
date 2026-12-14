#!/usr/bin/env node
// `kyoten plugin run echan-avatar <command…>`: runs the echan CLI of the app that is running, so
// agents need no path to the echan-desktop checkout. `kyoten plugin run echan-avatar help` lists
// the commands.
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, controlSocket } from './hook.js';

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
  /* c8 ignore next -- the real spawn */
  const spawn = deps.spawn ?? nodeSpawn;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [health.cli, ...args], { stdio: 'inherit' });
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/* c8 ignore next 3 -- process entry point */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  forward(process.argv.slice(2)).then((code) => process.exit(code));
}
