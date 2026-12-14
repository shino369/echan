#!/usr/bin/env node
// echan: the one client for the E-chan desktop app. Hooks, kyoten-voice, and agents all use it.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { modelDir } from '../src/shared/paths.js';
import { importViewer } from '../src/tools/import-viewer.js';

export const USAGE = `Usage: echan <command> [options]

Commands
  import <viewer.html> [--model3 <model3.json>] [--out <dir>] [--force]
      Extract a live2d-from-image single-file viewer into the app's model folder
  help
      Show this help`;

/**
 * @typedef {{ out: (s: string) => void, err: (s: string) => void, importViewer?: typeof importViewer }} Deps
 */

/**
 * @param {string[]} args
 * @param {Deps} deps
 */
async function runImport(args, deps) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model3: { type: 'string' },
      out: { type: 'string' },
      force: { type: 'boolean', default: false },
    },
  });
  if (positionals.length !== 1) throw new UsageError('import takes one viewer HTML path');
  const result = await (deps.importViewer ?? importViewer)({
    htmlPath: positionals[0],
    outDir: values.out ?? modelDir(),
    model3Path: values.model3,
    force: values.force,
  });
  const { inventory } = result;
  deps.out(
    `Imported into ${result.outDir}: ${inventory.parameters.length} parameters, ` +
      `${inventory.expressions.length} expressions, ${inventory.clips.length} clips ` +
      `(${Object.keys(inventory.clipAliases).join(', ') || 'no clip names; pass --model3'})`
  );
  return 0;
}

class UsageError extends Error {}

/** @type {Record<string, (args: string[], deps: Deps) => Promise<number>>} */
const COMMANDS = {
  import: runImport,
  help: async (_args, deps) => {
    deps.out(USAGE);
    return 0;
  },
};

/**
 * Runs one CLI invocation and returns its exit code: 0 done, 1 failed, 2 usage error.
 * @param {string[]} argv
 * @param {Deps} [deps]
 */
export async function main(argv, deps = { out: console.log, err: console.error }) {
  const [name, ...rest] = argv;
  const command = name === undefined || name === '--help' || name === '-h' ? 'help' : name;
  const run = COMMANDS[command];
  if (!run) {
    deps.err(`Unknown command: ${command}\nFix: echan help`);
    return 2;
  }
  try {
    return await run(rest, deps);
  } catch (error) {
    const message = /** @type {Error} */ (error).message;
    const usage =
      error instanceof UsageError ||
      /** @type {any} */ (error).code?.startsWith?.('ERR_PARSE_ARGS');
    deps.err(usage ? `${message}\nFix: echan help` : `Error: ${message}`);
    return usage ? 2 : 1;
  }
}

/* c8 ignore start -- process entry point */
const invoked = process.argv[1] && realpathSync(process.argv[1]);
if (invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
/* c8 ignore stop */
