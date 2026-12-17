import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import { installSpeech, MIN_SPEECH_VERSION, SPEECH_INSTALLER } from '../cli/speech.js';

/** @param {string} body @param {number} [status] */
const fetchText = (body, status = 200) => vi.fn(async () => new Response(body, { status }));

/** @param {string} [body] */
const scriptFetch = (body = 'installer script\n') => fetchText(body);

describe('installSpeech', () => {
  test('downloads install.ps1 and runs it with PowerShell on Windows', async () => {
    const fetchImpl = scriptFetch('Write-Host "installing"\n');
    /** @type {{ cmd: string, args: string[], content: string } | undefined} */
    let seen;
    const run = vi.fn((/** @type {string} */ cmd, /** @type {string[]} */ args) => {
      const file = args[args.indexOf('-File') + 1];
      seen = { cmd, args, content: readFileSync(file, 'utf8') };
      return { status: 0 };
    });
    const result = await installSpeech({ fetchImpl, platform: 'win32', run });
    expect(fetchImpl).toHaveBeenCalledWith(SPEECH_INSTALLER.win32, expect.any(Object));
    expect(seen?.cmd).toBe('powershell.exe');
    expect(seen?.args.slice(0, 4)).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']);
    expect(seen?.args[4]).toMatch(/install\.ps1$/);
    expect(seen?.args).toHaveLength(5);
    expect(seen?.content).toBe('Write-Host "installing"\n');
    expect(result).toEqual({ url: SPEECH_INSTALLER.win32, version: null });
    expect(existsSync(/** @type {string} */ (seen?.args[4]))).toBe(false);
  });

  test('passes --version and --no-modify-path to the official installers', async () => {
    /** @type {{ cmd: string, args: string[] } | undefined} */
    let win;
    await installSpeech({
      version: '0.19.0',
      noModifyPath: true,
      fetchImpl: scriptFetch(),
      platform: 'win32',
      run: (cmd, args) => {
        win = { cmd, args };
        return { status: 0 };
      },
    });
    expect(win?.args.slice(-3)).toEqual(['-Version', '0.19.0', '-NoModifyPath']);

    /** @type {{ cmd: string, args: string[] } | undefined} */
    let posix;
    const result = await installSpeech({
      version: '0.19.0',
      noModifyPath: true,
      fetchImpl: scriptFetch('#!/bin/sh\necho install\n'),
      platform: 'darwin',
      run: (cmd, args) => {
        posix = { cmd, args };
        return { status: 0 };
      },
    });
    expect(posix?.cmd).toBe('sh');
    expect(posix?.args[0]).toMatch(/install\.sh$/);
    expect(posix?.args.slice(1)).toEqual(['--version', '0.19.0', '--no-modify-path']);
    expect(result).toEqual({ url: SPEECH_INSTALLER.posix, version: '0.19.0' });
    expect(existsSync(/** @type {string} */ (posix?.args[0]))).toBe(false);
  });

  test('runs install.sh with no flags when none are given, on Linux too', async () => {
    const run = vi.fn(() => ({ status: 0 }));
    const result = await installSpeech({
      fetchImpl: scriptFetch(),
      platform: 'linux',
      run,
    });
    expect(run).toHaveBeenCalledWith('sh', [expect.stringMatching(/install\.sh$/)]);
    expect(result).toEqual({ url: SPEECH_INSTALLER.posix, version: null });
  });

  test('checks --version against the format and the minimum before downloading', async () => {
    const fetchImpl = vi.fn();
    for (const version of ['0.19', 'v0.19.0', 'latest', '0.19.0/../x', '']) {
      await expect(
        installSpeech({ version, fetchImpl, platform: 'win32', run: vi.fn() })
      ).rejects.toThrow(/--version X\.Y\.Z|not a speech\.cpp release version/i);
    }
    await expect(
      installSpeech({ version: '0.11.3', fetchImpl, platform: 'win32', run: vi.fn() })
    ).rejects.toThrow(new RegExp(`older than echan's minimum ${MIN_SPEECH_VERSION}`));
    expect(fetchImpl).not.toHaveBeenCalled();
    const accepted = await installSpeech({
      version: MIN_SPEECH_VERSION,
      fetchImpl: scriptFetch(),
      platform: 'win32',
      run: vi.fn(() => ({ status: 0 })),
    });
    expect(accepted.version).toBe(MIN_SPEECH_VERSION);
  });

  test('fails with a Fix line when the installer cannot be downloaded or looks wrong', async () => {
    const cases = [
      [fetchText('nope', 500), /HTTP 500[\s\S]*Fix:/],
      [
        vi.fn(async () => {
          throw new Error('fetch failed');
        }),
        /could not download the speech\.cpp installer \(fetch failed\)[\s\S]*Fix:/,
      ],
      [
        vi.fn(async () => {
          throw 'offline';
        }),
        /could not download the speech\.cpp installer \(offline\)[\s\S]*Fix:/,
      ],
      [fetchText('   \n'), /empty or larger[\s\S]*Fix:/],
      [fetchText('x'.repeat(256 * 1024 + 1)), /empty or larger[\s\S]*Fix:/],
    ];
    for (const [fetchImpl, re] of /** @type {[any, RegExp][]} */ (cases)) {
      await expect(installSpeech({ fetchImpl, platform: 'win32', run: vi.fn() })).rejects.toThrow(
        re
      );
    }
  });

  test('reports a spawn error or non-zero exit and removes the temporary script', async () => {
    /** @type {string | undefined} */
    let scriptPath;
    const spawnError = (/** @type {string} */ _cmd, /** @type {string[]} */ args) => {
      scriptPath = args[4];
      return { error: new Error('ENOENT') };
    };
    await expect(
      installSpeech({ fetchImpl: scriptFetch(), platform: 'win32', run: spawnError })
    ).rejects.toThrow(/could not run the speech\.cpp installer \(ENOENT\)[\s\S]*Fix:/);
    expect(existsSync(/** @type {string} */ (scriptPath))).toBe(false);

    await expect(
      installSpeech({ fetchImpl: scriptFetch(), platform: 'win32', run: () => ({ status: 1 }) })
    ).rejects.toThrow(/installer failed \(exit code 1\)[\s\S]*Fix:/);
    await expect(
      installSpeech({ fetchImpl: scriptFetch(), platform: 'linux', run: () => ({ status: null }) })
    ).rejects.toThrow(/installer failed \(exit code 1\)/);
  });
});
