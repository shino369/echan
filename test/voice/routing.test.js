import { describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { dshRoute, runDsh } from '../../src/voice/dsh.js';
import { loadConfig } from '../../src/voice/config.js';
import { spokenParts } from '../../src/voice/spoken.js';
import { pickTags } from '../../src/voice/tag.js';
import { apply, complete } from '../../src/voice/dsh-provider.js';

const source = { profile: 'codex-web', provider: 'gateway', model: 'gpt-6.3-astra' };
/** @param {object} [byHarness] */
function config(byHarness = {}) {
  const c = loadConfig('unused', {
    read: () => JSON.stringify({ tts: { spoken: { byHarness } } }),
  });
  return {
    ...c,
    spoken: { ...c.spoken, dsh: source },
    style: { ...c.style, tags: {}, default: 'ok' },
  };
}

describe('summary routing', () => {
  test.each([
    ['dsh', {}, 'dsh', 'codex-web'],
    ['dsh', { dsh: 'luna' }, 'dsh', 'codex-web'],
    ['dsh', { dsh: 'vendor-model@20241022' }, 'dsh', 'codex-web'],
    ['codex', { dsh: 'luna' }, 'codex', 'gpt-6-luna'],
    ['claude', { claude: 'sonnet[1m]' }, 'claude', 'sonnet[1m]'],
    ['claude', { claude: 'sonnet' }, 'claude', 'sonnet'],
    ['dsh', { dsh: { harness: 'codex', model: 'gpt-6-sol' } }, 'codex', 'gpt-6-sol'],
    ['codex', { codex: { harness: 'claude' } }, 'claude', 'haiku'],
    ['claude', { claude: { harness: 'dsh', profile: 'splash-web' } }, 'dsh', 'splash-web'],
    ['codex', { codex: { harness: 'agy', model: 'gemini-test' } }, 'agy', 'gemini-test'],
  ])('routes %s via %j', async (harness, byHarness, target, expected) => {
    const run = vi.fn(async (cmd, args, options) => {
      if (cmd === 'dsh') {
        expect(fs.readFileSync(args.at(-1), 'utf8')).toContain('dsh-provider.js');
        const request = JSON.parse(options.input);
        expect(request.prompt).toContain('原文');
        expect(request.deadline).toBeGreaterThan(Date.now());
        expect(request.main).toEqual(
          harness === 'dsh' ? { provider: source.provider, model: source.model } : undefined
        );
        expect(request.model).toBe(/** @type {any} */ (byHarness).dsh);
      }
      return {
        code: 0,
        stdout: cmd === 'dsh' ? JSON.stringify({ output: '確認したよ。' }) : '確認したよ。',
      };
    });
    const [result] = await Promise.all(spokenParts('原文。', config(byHarness), { harness, run }));
    expect(run).toHaveBeenCalledWith(
      target,
      expect.arrayContaining([expected]),
      expect.any(Object)
    );
    expect(run.mock.calls[0][1].join(' ')).not.toContain('原文');
    expect(result.requests).toEqual(['確認したよ。']);
  });

  test('uses the text fallback without calling another provider on a missing DSH route', async () => {
    const c = config();
    const run = vi.fn();
    const [part] = await Promise.all(
      spokenParts(
        '原文。',
        { ...c, spoken: { ...c.spoken, dsh: undefined } },
        { harness: 'dsh', run }
      )
    );
    expect(run).not.toHaveBeenCalled();
    expect(part.requests).toEqual(['原文。']);
  });
});

test.each(['ローカル', 'local Qwen', '_qwen'])(
  'permits profile %s as one argument',
  async (profile) => {
    const run = vi.fn(async () => ({ code: 0, stdout: '{"output":"done"}' }));
    expect(
      await runDsh('prompt', source, undefined, profile, { run, env: {}, timeoutMs: 1000 })
    ).toBe('done');
    expect(run).toHaveBeenCalledWith(
      'dsh',
      ['--profile', profile, '--patch', expect.any(String)],
      expect.any(Object)
    );
  }
);

test.each(['dsh', 'dscc'])(
  'does not call a hosted %s writer for automatic or invalid short tags',
  async (harness) => {
    for (const tagger of ['jev', 'rule']) {
      const c = config();
      const run = vi.fn();
      const result = await pickTags(
        ['短いよ。', '次だよ。'],
        { ...c, style: { ...c.style, tagger } },
        { harness, run, readKey: () => null }
      );
      expect(run).not.toHaveBeenCalled();
      expect(result.tagger).toBe('rules');
    }
  }
);

describe('DSH provider', () => {
  test.each(['discovery', 'inference'])('reserves main model time on stalled %s', async (stage) => {
    vi.useFakeTimers();
    try {
      const stalled = new Promise(() => {});
      const llm = {
        listModels: async () => {
          if (stage === 'discovery') await stalled;
          return [{ id: 'luna' }];
        },
        stream: vi.fn(async function* (request) {
          if (request.model === 'luna') await stalled;
          yield { type: 'text-delta', text: 'main' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }),
      };
      const result = complete(llm, {
        main: source,
        model: 'luna',
        prompt: 'test',
        deadline: Date.now() + 1000,
      });
      await vi.advanceTimersByTimeAsync(501);
      expect(llm.stream.mock.calls.at(-1)?.[0].model).toBe(source.model);
      if (stage === 'inference') expect(llm.stream.mock.calls[0][0].signal.aborted).toBe(true);
      expect(await result).toBe('main');
    } finally {
      vi.useRealTimers();
    }
  });
  test('keeps only route fields from the hook and rejects malformed input', () => {
    expect(dshRoute({ ...source, extra: 'unused' })).toEqual(source);
    for (const bad of [
      null,
      {},
      { ...source, profile: 123 },
      { ...source, provider: '' },
      { ...source, model: null },
    ]) {
      expect(dshRoute(bad)).toBeUndefined();
    }
  });

  test('refuses a path supplied as a DSH profile and cleans the overlay on failure', async () => {
    const run = vi.fn(async (_cmd, args) => {
      expect(fs.existsSync(args.at(-1))).toBe(true);
      return { code: 1, stdout: '' };
    });
    const options = { run, env: {}, timeoutMs: 5000 };
    await expect(runDsh('prompt', source, undefined, '../other', options)).rejects.toThrow(
      'profile'
    );
    expect(run).not.toHaveBeenCalled();
    await expect(runDsh('prompt', source, undefined, undefined, options)).rejects.toThrow('failed');
    expect(fs.existsSync(run.mock.calls[0][1].at(-1))).toBe(false);
    await expect(
      runDsh('prompt', source, undefined, undefined, {
        ...options,
        run: async () => ({ code: 0, stdout: '{}' }),
      })
    ).rejects.toThrow('output');
  });

  test.each([true, false])(
    'runs a tool-free profile request after startup (success=%s)',
    async (success) => {
      const output = vi.fn();
      const { promise, resolve } = Promise.withResolvers();
      const stream = vi.fn(async function* (_input) {
        yield { type: 'text-delta', text: 'answer' };
        yield { type: 'finish', reason: { kind: success ? 'stop' : 'error' } };
      });
      const stdin = Readable.from([JSON.stringify({ prompt: 'text' })]);
      const runtime = {
        llm: { stream, listModels: async () => [] },
        agentDefaultModel: { currentSelection: () => source },
        get: vi.fn((key) =>
          key === 'appReady' ? { onReady: (/** @type {()=>void} */ cb) => cb() } : resolve
        ),
      };
      vi.stubGlobal('process', { stdin, stdout: { write: output } });
      try {
        apply(/** @type {any} */ (runtime));
        expect(await promise).toBe(success ? 0 : 1);
        expect(stream).toHaveBeenCalledWith(
          expect.objectContaining({ model: source.model, provider: source.provider })
        );
        if (success) expect(output).toHaveBeenCalledWith('{"output":"answer"}\n');
        else expect(output).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    }
  );
  test.each([
    [undefined, [], ['gpt-6.3-astra']],
    ['luna', ['gpt-6-luna'], ['gpt-6-luna']],
    ['luna', ['gpt-6-luna', 'gpt-5.6-luna'], ['gpt-6.3-astra']],
    ['luna', [], ['gpt-6.3-astra']],
    ['gpt-6-luna', ['gpt-6-luna'], ['gpt-6-luna']],
    ['denied', ['denied'], ['denied', 'gpt-6.3-astra']],
  ])('resolves %s within %j', async (model, ids, expected) => {
    const llm = {
      listModels: vi.fn(async () => ids.map((id) => ({ id }))),
      stream: vi.fn(async function* (options) {
        if (options.model === 'denied') throw new Error('not available');
        yield { type: 'text-delta', text: 'summary' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }),
    };
    expect(
      await complete(llm, { main: source, model, prompt: 'test', deadline: Date.now() + 10000 })
    ).toBe('summary');
    expect(llm.stream.mock.calls.map(([c]) => c.model)).toEqual(expected);
    for (const [c] of llm.stream.mock.calls) {
      expect(c.provider).toBe('gateway');
      expect(c.tools).toBeUndefined();
    }
  });
});
