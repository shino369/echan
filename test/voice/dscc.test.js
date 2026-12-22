import { describe, expect, test, vi } from 'vitest';
import { deepSeekShell } from '../../hooks/echan/hook.js';
import { toHookInput } from '../../src/daemon/events.js';
import { ensureAuthToken } from '../../src/shared/paths.js';
import { request } from '../../src/shared/client.js';
import { loadConfig } from '../../src/voice/config.js';
import { runWriter, startWriter, releaseWriter } from '../../src/voice/writer.js';
import { spokenParts } from '../../src/voice/spoken.js';
import { fresh } from '../support.js';

test('concurrent writers never exchange prompts and release independently', async () => {
  const home = fresh('ec-');
  vi.stubEnv('ECHAN_HOME', home);
  const token = ensureAuthToken(home);
  const a = await startWriter(token, async (kind, prompt) => 'A ' + kind + ' ' + prompt, 1000);
  const b = await startWriter(token, async (kind, prompt) => 'B ' + kind + ' ' + prompt, 1000);
  try {
    expect(
      await Promise.all([
        runWriter(a.id, 'summary', 'first', 1000),
        runWriter(b.id, 'tags', 'second', 1000),
      ])
    ).toEqual(['A summary first', 'B tags second']);
    await releaseWriter(a.id);
    expect(a.server.listening).toBe(false);
    expect(await runWriter(b.id, 'summary', 'next', 1000)).toEqual('B summary next');
    await expect(runWriter(a.id, 'summary', 'again', 1000)).rejects.toThrow();
  } finally {
    a.server.close();
    b.server.close();
    vi.unstubAllEnvs();
  }
});
describe('DSCC', () => {
  test('identifies the launcher and standalone DeepSeek shells', () => {
    expect(deepSeekShell({ KYOTEN_AGENT: 'dscc' })).toBe(true);
    expect(deepSeekShell({ ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' })).toBe(true);
    expect(deepSeekShell({ ANTHROPIC_BASE_URL: 'https://api.deepseek.com.example/' })).toBe(false);
    expect(deepSeekShell({})).toBe(false);
    const payload = { event: 'stop', harness: 'claude', raw: {} };
    expect(toHookInput({ payload, dscc: true, writerId: 'abc' })).toMatchObject({
      harness: 'dscc',
      writerId: 'abc',
    });
    expect(toHookInput({ payload: { ...payload, harness: 'codex' }, dscc: true })).toMatchObject({
      harness: 'codex',
    });
    expect(
      toHookInput({ harness: 'claude', event: 'stop', payload: {}, dscc: true })
    ).toMatchObject({ harness: 'dscc' });
  });
  test('never falls back to the daemon account if the original environment is missing', async () => {
    const cfg = loadConfig('unused', { read: () => '{}' });
    const run = vi.fn();
    const part = await spokenParts(
      '原文だよ。',
      { ...cfg, style: cfg.style ?? { tags: {}, default: '' } },
      { harness: 'dscc', run }
    )[0];
    expect(part.requests).toEqual(['原文だよ。']);
    expect(run).not.toHaveBeenCalled();
  });
  test('allows queued speech and local tagger startup before every writer’s first prompt', async () => {
    const home = fresh('ec-');
    vi.stubEnv('ECHAN_HOME', home);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const token = ensureAuthToken(home);
    const { server } = await startWriter(
      token,
      async () => {
        throw new Error('unavailable');
      },
      20000
    );
    try {
      vi.advanceTimersByTime(360000);
      expect(server.listening).toBe(true);
      vi.advanceTimersByTime(60000);
      expect(server.listening).toBe(false);
    } finally {
      server.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });
  test('authenticates the private writer, validates operations and reports CLI failure', async () => {
    const home = fresh('ec-');
    vi.stubEnv('ECHAN_HOME', home);
    const token = ensureAuthToken(home);
    const { id, server } = await startWriter(
      token,
      async () => {
        throw new Error('unavailable');
      },
      1000
    );
    try {
      const socketPath = String(server.address());
      expect((await request({ socketPath, path: '/', method: 'POST', json: {} })).status).toBe(401);
      expect(
        (
          await request({
            socketPath,
            path: '/',
            method: 'POST',
            token,
            json: { model: '--not-a-model', prompt: 'text' },
          })
        ).status
      ).toBe(400);
      await expect(runWriter('../bad', 'summary', 'text', 1000)).rejects.toThrow(
        'Invalid event writer'
      );
      await expect(runWriter(id, 'summary', 'text', 1000)).rejects.toThrow(
        'Event writer failed: unavailable'
      );
    } finally {
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
    }
  });

  test('redacts secrets, collapses newlines, truncates, and handles empty writer failure details', async () => {
    const home = fresh('ec-');
    vi.stubEnv('ECHAN_HOME', home);
    const token = ensureAuthToken(home);
    let mode = 'secret';
    const { id, server } = await startWriter(
      token,
      async () => {
        if (mode === 'secret') {
          throw new Error(`line1\nwith sk-abcdefghijklmnopqrstuvwxyz123456\n${'x'.repeat(250)}`);
        }
        throw new Error('');
      },
      1000
    );
    try {
      let message = '';
      try {
        await runWriter(id, 'summary', 'text', 1000);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/^Event writer failed: line1 with /);
      expect(message).not.toContain('\n');
      expect(message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456');
      expect(message.length).toBeLessThanOrEqual('Event writer failed: '.length + 200);

      mode = 'empty';
      await expect(runWriter(id, 'summary', 'text', 1000)).rejects.toThrow(/^Event writer failed$/);
    } finally {
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
    }
  });
});
