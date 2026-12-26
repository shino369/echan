// Pure, testable Companion status loader, Electron tray submenu builder, and action runner.
// Zero IPC traffic when `companion.json` is absent so desktop-only users incur no overhead (T01).
import fs from 'node:fs';
import { runCompanion } from '../../cli/companion.js';
import { DEFAULT_COMPANION_POLICY, normalizeCompanionPolicy } from '../daemon/companion.js';
import { loadCompanionPolicy } from '../daemon/companion-store.js';
import { request as clientRequest } from '../shared/client.js';
import { companionPath, companionSocketPath, dataDir, readAuthToken } from '../shared/paths.js';

/**
 * @typedef {{
 *   running: boolean,
 *   present: boolean,
 *   url: string | null,
 *   connected: boolean,
 *   peers: Array<{ id: string, name: string }>,
 *   policy: import('../daemon/companion.js').CompanionPolicy,
 *   pairing: null | {
 *     confirmCode: string,
 *     expiresAt: number,
 *     claim: null | { claimId: string, deviceName: string },
 *   },
 *   devices: Array<{ id: string, name: string, createdAt: number, revokedAt: number | null }>,
 *   inboxCount: number,
 * }} CompanionTrayStatus
 *
 * @typedef {
 *   | { kind: 'start', serve: boolean }
 *   | { kind: 'stop' }
 *   | { kind: 'route', route: 'pc' | 'phone' | 'both' | 'hold' }
 *   | { kind: 'captions', enabled: boolean }
 *   | { kind: 'pair' }
 *   | { kind: 'approve', claimId?: string }
 *   | { kind: 'revoke', id: string, name?: string }
 *   | { kind: 'refresh' }
 * } CompanionTrayAction
 */

/** @returns {CompanionTrayStatus} */
export function emptyCompanionStatus() {
  return {
    running: false,
    present: false,
    url: null,
    connected: false,
    peers: [],
    policy: DEFAULT_COMPANION_POLICY,
    pairing: null,
    devices: [],
    inboxCount: 0,
  };
}

/**
 * Reads live Companion status over user-only IPC, or falls back cleanly to persisted policy.
 * Makes zero IPC requests when `companion.json` is absent.
 * @param {{ env?: NodeJS.ProcessEnv, request?: typeof clientRequest }} [opts]
 * @returns {Promise<CompanionTrayStatus>}
 */
export async function readCompanionStatus({ env = process.env, request = clientRequest } = {}) {
  const dir = dataDir({ env });
  const policyFile = companionPath({ env });
  if (!fs.existsSync(policyFile)) {
    return emptyCompanionStatus();
  }
  try {
    const token = readAuthToken(dir);
    const socketPath = companionSocketPath({ env, token });
    const res = await request({
      socketPath,
      method: 'POST',
      path: '/v1/admin/status',
      json: {},
      token,
      timeoutMs: 600,
    });
    if (res.status === 200 && res.json?.ok) {
      return {
        running: true,
        present: true,
        url: typeof res.json.url === 'string' ? res.json.url : null,
        connected: res.json.connected === true,
        peers: Array.isArray(res.json.peers) ? res.json.peers : [],
        policy: normalizeCompanionPolicy(res.json.policy),
        pairing: res.json.pairing ?? null,
        devices: Array.isArray(res.json.devices) ? res.json.devices : [],
        inboxCount: Number(res.json.inboxCount) || 0,
      };
    }
  } catch {
    // Bridge is stopped or unreachable; read persisted policy fail-closed.
  }
  const loaded = loadCompanionPolicy(policyFile, { phoneConnected: false });
  return {
    running: false,
    present: loaded.present,
    url: null,
    connected: false,
    peers: [],
    policy: loaded.ok
      ? loaded.policy
      : normalizeCompanionPolicy({
          enabled: true,
          route: 'hold',
          desiredRoute: 'phone',
          routeGen: 0,
        }),
    pairing: null,
    devices: [],
    inboxCount: 0,
  };
}

/** @param {CompanionTrayStatus} status */
function statusLabel(status) {
  const route = status.policy.route.toUpperCase();
  if (!status.running) return `Status: Stopped (${route})`;
  if (status.connected && status.peers.length > 0) {
    const names = status.peers.map((p) => p.name).join(', ');
    return `Status: Connected (${names}) · ${route}`;
  }
  return `Status: Running (waiting for phone) · ${route}`;
}

/**
 * Builds the `Companion` Electron tray submenu from the latest status snapshot.
 * @param {{
 *   status: CompanionTrayStatus,
 *   busy: boolean,
 *   onAction: (action: CompanionTrayAction) => void,
 * }} opts
 * @returns {Electron.MenuItemConstructorOptions[]}
 */
export function companionMenuItems({ status, busy, onAction }) {
  const activeDevices = status.devices.filter((d) => d.revokedAt === null);
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const sub = [{ label: statusLabel(status), enabled: false }, { type: 'separator' }];

  if (!status.running) {
    sub.push(
      {
        label: 'Start Companion',
        enabled: !busy,
        click: () => onAction({ kind: 'start', serve: false }),
      },
      {
        label: 'Start Companion (Tailscale :8444)',
        enabled: !busy,
        click: () => onAction({ kind: 'start', serve: true }),
      }
    );
  } else {
    sub.push({
      label: 'Stop Companion',
      enabled: !busy,
      click: () => onAction({ kind: 'stop' }),
    });
  }

  sub.push(
    { type: 'separator' },
    {
      label: 'Audio route',
      enabled: !busy,
      submenu: /** @type {const} */ ([
        { id: 'pc', label: 'PC', enabled: true },
        { id: 'phone', label: 'Phone', enabled: status.running && status.connected },
        { id: 'both', label: 'Both', enabled: status.running && status.connected },
        { id: 'hold', label: 'Hold', enabled: status.running || status.policy.enabled },
      ]).map((r) => ({
        label: r.label,
        type: 'radio',
        checked: status.policy.route === r.id,
        enabled: !busy && r.enabled,
        click: () => {
          if (status.policy.route !== r.id) onAction({ kind: 'route', route: r.id });
        },
      })),
    },
    {
      label: 'Send captions',
      type: 'checkbox',
      checked: status.policy.captions,
      enabled: !busy && (status.running || status.policy.enabled),
      click: () => onAction({ kind: 'captions', enabled: !status.policy.captions }),
    }
  );

  if (status.running) {
    sub.push({ type: 'separator' });
    if (status.pairing?.claim) {
      const claim = status.pairing.claim;
      sub.push({
        label: `Approve "${claim.deviceName}" (${status.pairing.confirmCode})`,
        enabled: !busy,
        click: () => onAction({ kind: 'approve', claimId: claim.claimId }),
      });
    }
    sub.push({
      label: 'Pair new device…',
      enabled: !busy,
      click: () => onAction({ kind: 'pair' }),
    });
    if (activeDevices.length > 0) {
      sub.push({
        label: 'Paired devices',
        enabled: !busy,
        submenu: activeDevices.map((d) => ({
          label: `Revoke "${d.name}"`,
          enabled: !busy,
          click: () => onAction({ kind: 'revoke', id: d.id, name: d.name }),
        })),
      });
    }
  }

  sub.push(
    { type: 'separator' },
    {
      label: 'Refresh status',
      enabled: !busy,
      click: () => onAction({ kind: 'refresh' }),
    }
  );

  return [{ label: 'Companion', submenu: sub }];
}

/**
 * Executes one tray Companion action via the shared CLI handler and returns structured output.
 * @param {CompanionTrayAction} action
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   runCli?: typeof runCompanion,
 * }} [deps]
 * @returns {Promise<
 *   | { ok: true, message: string, pairing?: { url: string | null, code: string, confirmCode: string } }
 *   | { ok: false, error: string }
 * >}
 */
export async function runCompanionTrayAction(
  action,
  { env = process.env, runCli = runCompanion } = {}
) {
  if (action.kind === 'refresh') {
    return { ok: true, message: 'refreshed' };
  }
  /** @type {string[]} */
  let argv = [];
  switch (action.kind) {
    case 'start':
      argv = action.serve ? ['start', '--serve', '--https-port', '8444'] : ['start'];
      break;
    case 'stop':
      argv = ['stop'];
      break;
    case 'route':
      argv = action.route === 'pc' ? ['route', 'pc', '--force'] : ['route', action.route];
      break;
    case 'captions':
      argv = ['captions', action.enabled ? 'on' : 'off'];
      break;
    case 'pair':
      argv = ['pair'];
      break;
    case 'approve':
      argv = action.claimId ? ['approve', action.claimId] : ['approve'];
      break;
    case 'revoke':
      argv = ['revoke', action.id];
      break;
  }

  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await runCli(argv, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  });
  if (code !== 0) {
    return { ok: false, error: err.join('\n') || `companion ${action.kind} failed (${code})` };
  }
  const message = out.join('\n');
  if (action.kind === 'pair') {
    const url = message.match(/Pairing URL:\s*(\S+)/)?.[1] ?? null;
    const pairCode = message.match(/Pairing code:\s*([0-9a-f]+)/i)?.[1] ?? '';
    const confirmCode = message.match(/Confirm code:\s*([0-9-]+)/)?.[1] ?? '';
    return { ok: true, message, pairing: { url, code: pairCode, confirmCode } };
  }
  return { ok: true, message };
}
