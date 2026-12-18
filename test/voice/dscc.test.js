import { describe, expect, test, vi } from 'vitest';
import { deepSeekShell } from '../../hooks/echan/hook.js';
import { toHookInput } from '../../src/daemon/events.js';
import { ensureAuthToken } from '../../src/shared/paths.js';
import { request } from '../../src/shared/client.js';
import { loadConfig } from '../../src/voice/config.js';
import { runDscc, startWriter } from '../../src/voice/dscc.js';
import { spokenParts } from '../../src/voice/spoken.js';
import { fresh } from '../support.js';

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
  test('allows cold speech and local tagger startup before the first prompt', async () => {
    const home = fresh('ec-');
    vi.stubEnv('ECHAN_HOME', home);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const token = ensureAuthToken(home);
    const { server } = await startWriter(token, { PATH: home }, 20000, true);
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
  test('authenticates the private writer, validates model selection and reports CLI failure', async () => {
    const home = fresh('ec-');
    vi.stubEnv('ECHAN_HOME', home);
    const token = ensureAuthToken(home);
    const { id, server } = await startWriter(token, { PATH: home }, 1000);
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
      await expect(runDscc('../bad', 'text', undefined, 1000)).rejects.toThrow(
        'Invalid DSCC writer'
      );
      await expect(runDscc(id, 'text', 'deepseek-flash', 1000)).rejects.toThrow(
        'DSCC summary failed'
      );
    } finally {
      server.closeAllConnections();
      server.close();
      vi.unstubAllEnvs();
    }
  });
});
