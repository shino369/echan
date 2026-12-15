/**
 * Process checks before any kill and playback generation fencing: a recorded
 * pid is killed only when it is still the process we started (docs/voice.md §1.2),
 * and a generation token prevents racing say.js instances from overlapping.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const GENERATION_FILE = 'generation';

/**
 * Claim a fresh playback generation token in `stateDir`. Any earlier say.js
 * process checking `isCurrentGeneration` will immediately see it is stale and
 * stop before spawning or feeding its player.
 *
 * @param {string} stateDir
 * @param {{ fs?: Pick<typeof fs, 'mkdirSync' | 'writeFileSync'>, token?: string }} [deps]
 * @returns {string}
 */
export function claimGeneration(stateDir, deps = {}) {
  const files = deps.fs ?? fs;
  const token = deps.token ?? `${Date.now()}-${process.pid}-${crypto.randomUUID()}`;
  files.mkdirSync(stateDir, { recursive: true });
  files.writeFileSync(path.join(stateDir, GENERATION_FILE), token);
  return token;
}

/**
 * Whether `token` is still the latest claimed playback generation.
 *
 * @param {string} stateDir
 * @param {string} token
 * @param {{ fs?: Pick<typeof fs, 'readFileSync'> }} [deps]
 * @returns {boolean}
 */
export function isCurrentGeneration(stateDir, token, deps = {}) {
  const files = deps.fs ?? fs;
  try {
    return (
      String(files.readFileSync(path.join(stateDir, GENERATION_FILE), 'utf8')).trim() === token
    );
  } catch {
    return false;
  }
}

/**
 * Batch-query command lines for one or more PIDs on Windows via a single
 * powershell.exe CIM call (halves startup overhead and narrows kill races).
 *
 * @param {number[]} pids
 * @param {typeof spawnSync} [spawn]
 * @returns {Map<number, string>}
 */
export function windowsCommandLines(pids, spawn = spawnSync) {
  const valid = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  /** @type {Map<number, string>} */
  const map = new Map();
  if (valid.length === 0) return map;
  const filter = valid.map((pid) => `ProcessId=${pid}`).join(' OR ');
  const cmd = `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }`;
  const result = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout: 5000,
  });
  if (result.status !== 0) return map;
  for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const pid = Number(line.slice(0, tab).trim());
    if (Number.isInteger(pid) && pid > 0) map.set(pid, line.slice(tab + 1));
  }
  return map;
}

/**
 * Whether `pid` is alive and its command line contains one of `names`. Windows reads it
 * through CIM, since the image name of say.js is only node.exe.
 *
 * @param {number} pid
 * @param {string[]} names
 * @param {NodeJS.Platform} [platform]
 * @param {typeof spawnSync} [spawn]
 */
export function isOurProcess(pid, names, platform = process.platform, spawn = spawnSync) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const [cmd, args] =
    platform === 'win32'
      ? [
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
          ],
        ]
      : ['ps', ['-o', 'command=', '-p', String(pid)]];
  // Windows PowerShell 5.1 can take over a second to start on slower machines.
  const timeout = platform === 'win32' ? 5000 : 2000;
  const result = spawn(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    timeout,
  });
  if (result.status !== 0) return false;
  const out = String(result.stdout ?? '');
  return platform === 'win32'
    ? names.some((name) => out.toLowerCase().includes(name.toLowerCase()))
    : names.some((name) => out.includes(name));
}

/**
 * Kill the processes recorded in a pid file ({ pid, player? }) that are still
 * ours, then remove the file. On Windows without a custom `ours` predicate,
 * checks both PIDs in a single CIM call to reduce latency and kill races.
 *
 * @param {string} file
 * @param {{ say: string[], player?: string[] }} names
 * @param {{
 *   fs?: Pick<typeof fs, 'readFileSync' | 'rmSync'>,
 *   kill?: (pid: number) => void,
 *   ours?: (pid: number, names: string[]) => boolean,
 *   platform?: NodeJS.Platform,
 *   spawn?: typeof spawnSync,
 * }} [deps]
 */
export function stopRecorded(file, names, deps = {}) {
  const files = deps.fs ?? fs;
  const kill = deps.kill ?? ((pid) => process.kill(pid));
  const platform = deps.platform ?? process.platform;
  let record;
  try {
    record = JSON.parse(String(files.readFileSync(file, 'utf8')));
  } catch {
    return;
  }
  const targets = /** @type {const} */ ([
    [record?.player, names.player],
    [record?.pid, names.say],
  ]).filter(
    (entry) =>
      typeof entry[0] === 'number' &&
      Number.isInteger(entry[0]) &&
      entry[0] > 0 &&
      Boolean(entry[1])
  );

  let ours = deps.ours;
  if (!ours && platform === 'win32' && targets.length > 1) {
    const cmdlines = windowsCommandLines(
      targets.map(([pid]) => /** @type {number} */ (pid)),
      deps.spawn
    );
    ours = (pid, list) => {
      const out = (cmdlines.get(pid) ?? '').toLowerCase();
      return list.some((name) => out.includes(name.toLowerCase()));
    };
  }
  const check = ours ?? ((pid, n) => isOurProcess(pid, n, platform, deps.spawn));

  for (const [pid, list] of targets) {
    if (check(/** @type {number} */ (pid), /** @type {string[]} */ (list))) {
      try {
        kill(/** @type {number} */ (pid));
      } catch {
        // already gone
      }
    }
  }
  files.rmSync(file, { force: true });
}
