/**
 * Process checks before any kill and playback generation fencing: a recorded
 * pid is killed only when it is still the process we started (docs/voice.md §1.2),
 * and a generation token prevents racing say.js instances from overlapping.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** A POSIX script appears in ps with the shebang interpreter before the script path.
 * @param {string} file @param {string} interpreter
 */
function scriptInterpreterMatches(file, interpreter) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(256);
      const size = fs.readSync(fd, buf, 0, buf.length, 0);
      const first = buf.toString('utf8', 0, size).split(/\r?\n/, 1)[0];
      const match = /^#!\s*(?:\/usr\/bin\/env\s+)?([^\s-]\S*)\s*$/.exec(first);
      if (!match) return false;
      const name = match[1];
      return (
        name === interpreter || (!name.includes('/') && name === path.posix.basename(interpreter))
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** A pid file can outlive its process. Check the executable and serve arguments before a reload.
 * @param {string} command @param {string} speech @param {number} port @param {NodeJS.Platform} platform
 */
export function matchesSpeechServer(command, speech, port, platform = process.platform) {
  const line = command.replaceAll('"', '').trim();
  const prefix = speech + ' serve ';
  if (!(line + ' ').includes(' --host 127.0.0.1 --port ' + port + ' ')) return false;
  if (platform === 'win32') return line.toLowerCase().startsWith(prefix.toLowerCase());
  if (line.startsWith(prefix)) return true;
  const space = line.indexOf(' ');
  return (
    space > 0 &&
    line.slice(space + 1).startsWith(prefix) &&
    scriptInterpreterMatches(speech, line.slice(0, space))
  );
}

/** Apple lsof prints file descriptor fields even for -Fp. Match the whole process field.
 * @param {string} output @param {number} pid
 */
export function lsofHasPid(output, pid) {
  return output.split(/\r?\n/).includes('p' + pid);
}

/** @param {string | undefined} recorded @param {string | null | undefined} actual */
export function sameSpeechProcess(recorded, actual) {
  return Boolean(recorded) && recorded === actual;
}

/** Accept canonical decimal port strings used by older configuration files.
 * @param {unknown} value
 */
export function speechPort(value) {
  const n = typeof value === 'string' && /^[1-9]\d{0,4}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

/** Look up the current server as part of the final PID check. Stopping earlier
 * playback processes may take several seconds on Windows.
 * @param {() => number | null} lookup
 * @param {typeof stopRecorded} [stop]
 * @returns {typeof stopRecorded}
 */
export function ownedStop(lookup, stop = stopRecorded) {
  return (file, names) => {
    if (path.basename(file) !== 'server.pid') return stop(file, names);
    stop(file, names, { ours: (pid) => pid === lookup(), keepOnFailure: true });
  };
}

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
 *   keepOnFailure?: boolean,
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
        if (deps.keepOnFailure) return;
      }
    } else if (deps.keepOnFailure) {
      // A transient ownership lookup failure must not orphan a running engine.
      return;
    }
  }
  files.rmSync(file, { force: true });
}
