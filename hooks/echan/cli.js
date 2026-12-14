#!/usr/bin/env node
// `pnpm plugin run echan <command…>` (kyoten): runs the echan CLI of the clone, found the same way
// the hook finds the daemon (this folder's clone, else <data>/install.json). `… echan help` lists
// the commands.
import { spawn as nodeSpawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloneFile, dataDir } from './hook.js';

/**
 * @param {string[]} args
 * @param {{ hookDir?: string, dir?: string, spawn?: typeof nodeSpawn, err?: (s: string) => void }} [deps]
 * @returns {Promise<number>}
 */
export async function forward(args, deps = {}) {
  const hookDir = deps.hookDir ?? path.dirname(fileURLToPath(import.meta.url));
  const cli = cloneFile(hookDir, deps.dir ?? dataDir(), 'cli', 'echan.js');
  if (!cli) {
    /* c8 ignore next -- the real stderr */
    (deps.err ?? console.error)(
      'Error: no echan clone found.\nFix: clone shino369/echan and run node cli/echan.js setup in it'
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
