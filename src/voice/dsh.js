import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {{profile:string, provider:string, model:string}} DshRoute */

/** @param {unknown} raw @returns {DshRoute | undefined} */
export function dshRoute(raw) {
  if (!raw || typeof raw !== 'object') return;
  const { profile, provider, model } = /** @type {Partial<DshRoute>} */ (raw);
  if (
    typeof profile === 'string' &&
    typeof provider === 'string' &&
    provider &&
    typeof model === 'string' &&
    model
  )
    return { profile, provider, model };
}

// Keep the profile's provider plugins and credential store. Disable interactive
// entry points and background work for this single tool-free request.
const disabled = [
  'web-startup',
  'webserver',
  'web-runtime',
  'connection',
  'headless-startup',
  'headless-runner',
  'tui-startup',
  'hmr',
  'schedule',
  'mcp-manager',
  'hooks-claude-code',
];
const overlay = [
  ...disabled.map((id) => ({ id, disabled: true })),
  {
    insert: [
      { id: 'echan-summary', name: fileURLToPath(new URL('./dsh-provider.js', import.meta.url)) },
    ],
  },
];

/**
 * @param {string} prompt
 * @param {DshRoute|undefined} route
 * @param {string|undefined} model
 * @param {string|undefined} profile
 * @param {{env:NodeJS.ProcessEnv,timeoutMs:number,run:import('./tag.js').Run}} options
 */
export async function runDsh(prompt, route, model, profile, { env, timeoutMs, run }) {
  const selected = profile ?? route?.profile;
  if (
    typeof selected !== 'string' ||
    selected === 'node_modules' ||
    !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(selected) ||
    /[. ]$/.test(selected)
  )
    throw new Error('Missing or invalid DSH profile');
  const main =
    route && selected === route.profile
      ? { provider: route.provider, model: route.model }
      : undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'echan-dsh-'));
  try {
    const patch = path.join(dir, 'summary.yml');
    fs.writeFileSync(patch, JSON.stringify(overlay), { mode: 0o600 });
    const result = await run('dsh', ['--profile', selected, '--patch', patch], {
      input: JSON.stringify({ main, model, prompt, deadline: Date.now() + timeoutMs }),
      env: { ...env, KYOTEN_VOICE_TAGGER: '1', KYOTEN_MEMORY_EXTRACT: '1' },
      cwd: dir,
      timeoutMs,
    });
    if (result.code !== 0) throw new Error('DSH summary failed');
    const answer = JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
    if (typeof answer.output !== 'string') throw new Error('Missing DSH output');
    return answer.output;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
