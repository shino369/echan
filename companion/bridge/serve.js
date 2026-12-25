// Dedicated-port Tailscale Serve helper: mounts and unmounts only Companion's HTTPS port
// without overwriting or resetting other Tailscale Serve handlers (such as ts-preview).
import { execFileSync } from 'node:child_process';

/**
 * @typedef {(bin: string, args: string[], opts: { encoding: 'utf8' }) => string | Buffer} ExecSync
 */

/**
 * Parses `tailscale serve status --json` and returns all currently active TCP ports
 * (both persistent top-level `TCP` and `Foreground.*.TCP`).
 * @param {string} rawJson
 * @returns {Set<number>}
 */
export function inspectServePorts(rawJson) {
  /** @type {Set<number>} */
  const ports = new Set();
  /** @type {any} */
  let data;
  try {
    data = JSON.parse(rawJson || '{}');
  } catch {
    return ports;
  }
  if (!data || typeof data !== 'object') return ports;
  /** @param {unknown} tcp */
  const collect = (tcp) => {
    if (!tcp || typeof tcp !== 'object') return;
    for (const k of Object.keys(tcp)) {
      const n = Number(k);
      if (Number.isInteger(n) && n > 0 && n <= 65535) ports.add(n);
    }
  };
  collect(data.TCP);
  if (data.Foreground && typeof data.Foreground === 'object') {
    for (const entry of Object.values(data.Foreground)) {
      collect(/** @type {any} */ (entry)?.TCP);
    }
  }
  return ports;
}

/**
 * Mounts `httpsPort` -> `http://127.0.0.1:<localPort>` in Tailscale Serve if `httpsPort` is free.
 * Never overwrites an already-mounted port.
 * @param {{ httpsPort: number, localPort: number, bin?: string, exec?: ExecSync }} opts
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function mountServePort({
  httpsPort,
  localPort,
  bin = 'tailscale',
  exec = /** @type {ExecSync} */ (execFileSync),
}) {
  try {
    const raw = String(exec(bin, ['serve', 'status', '--json'], { encoding: 'utf8' }) ?? '{}');
    if (inspectServePorts(raw).has(httpsPort)) {
      return { ok: false, error: `Tailscale Serve port ${httpsPort} is already in use` };
    }
    exec(bin, ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${localPort}`], {
      encoding: 'utf8',
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Unmounts ONLY `httpsPort` from Tailscale Serve, preserving all other ports and handlers.
 * @param {{ httpsPort: number, bin?: string, exec?: ExecSync }} opts
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function unmountServePort({
  httpsPort,
  bin = 'tailscale',
  exec = /** @type {ExecSync} */ (execFileSync),
}) {
  try {
    exec(bin, ['serve', `--https=${httpsPort}`, 'off'], { encoding: 'utf8' });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
