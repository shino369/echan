// `echan voice install`: downloads speech.cpp's official installer script (install.ps1 on
// Windows, install.sh on macOS and Linux) and runs it, leaving release lookup, SHA256SUMS
// checking, unpacking, and the install layout to speech.cpp's own installer.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SPEECH_INSTALLER = {
  win32: 'https://raw.githubusercontent.com/nyosegawa/speech.cpp/main/install.ps1',
  posix: 'https://raw.githubusercontent.com/nyosegawa/speech.cpp/main/install.sh',
};
export const MIN_SPEECH_VERSION = '0.11.4';

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const MAX_SCRIPT_BYTES = 256 * 1024;
const MANUAL_FIX =
  'Fix: install speech.cpp with its installer by hand (docs/voice.md), or check the network';

/** @typedef {(cmd: string, args: string[]) => { status?: number | null, error?: Error }} Run */

/* c8 ignore next 2 -- the real spawn */
/** @type {Run} */
const defaultRun = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true });

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] - y[i];
  }
  return 0;
}

/** @param {string} version */
function checkVersion(version) {
  if (!VERSION_RE.test(version)) {
    throw new Error(
      `"${version}" is not a speech.cpp release version, such as 0.19.0\nFix: pass --version X.Y.Z, or omit it for the latest release`
    );
  }
  if (compareVersions(version, MIN_SPEECH_VERSION) < 0) {
    throw new Error(
      `speech.cpp ${version} is older than echan's minimum ${MIN_SPEECH_VERSION}\nFix: omit --version for the latest release, or pass a newer one`
    );
  }
  return version;
}

/**
 * Downloads the official installer script from speech.cpp's repository.
 * @param {string} url @param {typeof fetch} fetchImpl
 */
async function downloadScript(url, fetchImpl) {
  /** @type {Response} */
  let res;
  try {
    res = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(
      `could not download the speech.cpp installer (${error instanceof Error ? error.message : String(error)})\n${MANUAL_FIX}`,
      { cause: error }
    );
  }
  if (!res.ok) {
    throw new Error(
      `could not download the speech.cpp installer (HTTP ${res.status})\n${MANUAL_FIX}`
    );
  }
  const script = await res.text();
  if (!script.trim() || script.length > MAX_SCRIPT_BYTES) {
    throw new Error(
      `the speech.cpp installer download was empty or larger than ${MAX_SCRIPT_BYTES} bytes\n${MANUAL_FIX}`
    );
  }
  return script;
}

/**
 * Downloads speech.cpp's official installer and runs it, with stdio inherited so its own
 * progress, verification, and PATH notes reach the user.
 * @param {{
 *   version?: string,
 *   noModifyPath?: boolean,
 *   fetchImpl?: typeof fetch,
 *   platform?: NodeJS.Platform,
 *   run?: Run,
 * }} [options]
 */
export async function installSpeech(options = {}) {
  const { fetchImpl = fetch, platform = process.platform, run = defaultRun } = options;
  const version = options.version === undefined ? undefined : checkVersion(options.version);
  const win = platform === 'win32';
  const url = win ? SPEECH_INSTALLER.win32 : SPEECH_INSTALLER.posix;
  const script = await downloadScript(url, fetchImpl);
  const work = mkdtempSync(path.join(os.tmpdir(), 'echan-speech-install-'));
  try {
    const file = path.join(work, win ? 'install.ps1' : 'install.sh');
    writeFileSync(file, script, { mode: 0o600 });
    const args = [
      ...(win ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file] : [file]),
      ...(version !== undefined ? [win ? '-Version' : '--version', version] : []),
      ...(options.noModifyPath ? [win ? '-NoModifyPath' : '--no-modify-path'] : []),
    ];
    const result = run(win ? 'powershell.exe' : 'sh', args);
    if (result.error) {
      throw new Error(
        `could not run the speech.cpp installer (${result.error.message})\n${MANUAL_FIX}`,
        { cause: result.error }
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `the speech.cpp installer failed (exit code ${result.status ?? 1})\n${MANUAL_FIX}`
      );
    }
    return { url, version: version ?? null };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
