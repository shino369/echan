// The real hook process on a prompt event: what a CLI reads from its stdout.
import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const HOOK = path.resolve('hooks/echan/hook.js');

/** @param {string} home @param {string} harness @param {unknown} payload */
function runHook(home, harness, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK, '--harness', harness, '--event', 'prompt'], {
      env: { ...process.env, ECHAN_HOME: home, ECHAN_MODEL: '', KYOTEN_VOICE_TAGGER: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, output }));
    child.stdin.end(JSON.stringify(payload));
  });
}

describe('hook process on a prompt', () => {
  it('prints the reminder while the avatar is on, and answers agy with JSON every time', async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'echan-prompt-')));
    expect(await runHook(home, 'claude', { prompt: 'hi' })).toEqual({ code: 0, output: '' });
    writeFileSync(path.join(home, 'config.json'), '{"avatar":true}');
    const claude = /** @type {any} */ (await runHook(home, 'claude', { prompt: 'hi' }));
    expect(claude.code).toBe(0);
    expect(JSON.parse(claude.output).hookSpecificOutput.additionalContext).toMatch(
      /^\[E-chan\] .* wink /
    );
    const agy = /** @type {any} */ (await runHook(home, 'agy', { invocationNum: 0 }));
    expect(JSON.parse(agy.output).injectSteps).toHaveLength(1);
    expect(await runHook(home, 'agy', { invocationNum: 1 })).toEqual({ code: 0, output: '{}' });
  }, 20_000);
});
