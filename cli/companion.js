// PC management CLI for E-chan Companion (`echan companion <subcommand>`).
// Works without Electron; `route pc --force` also works even when the bridge is stopped.
import { spawn as nodeSpawn } from 'node:child_process';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NotRunningError, request as clientRequest } from '../src/shared/client.js';
import {
  authTokenPath,
  companionPath,
  companionSocketPath,
  dataDir,
  ensureCompanionAuthToken,
  readAuthToken,
} from '../src/shared/paths.js';
import { changeShares, COMPANION_ROUTES } from '../src/daemon/companion.js';
import {
  loadCompanionPolicy,
  updateOfflinePolicy,
  transitionCompanionRoute,
} from '../src/daemon/companion-store.js';

const BRIDGE_ENTRY = fileURLToPath(new URL('../companion/bridge/main.js', import.meta.url));
const POLICY_RECOVERY =
  'Unreadable Companion policy. Recover with echan companion route pc --force.';

export const COMPANION_USAGE = `Usage: echan companion <subcommand> [options]

  status                       Show bridge status, route, devices, and pending pairing
  start [--port <n>] [--https-port <n>] [--serve] [--public-origin <url>]
                               Start the companion bridge in the background
  stop                         Stop the running companion bridge
  pair                         Start a 90s one-time pairing session and print code + confirm code
  approve [<claimId>]          Approve the pending device pairing claim
  devices                      List paired and revoked devices
  replies allow <deviceId> codex:<threadId>
                               Allow text input to one shared live Codex CLI thread for 15 minutes
  replies allow-desktop <deviceId> codex:<threadId>
                               Allow queued Desktop input for 15 minutes. It may arrive later.
  replies off                  Withdraw input permission without changing playback
  revoke <deviceId>            Immediately revoke a paired device
  route <pc|phone|both|hold> [--force]
                               Switch audio output route (pc works even offline)
  auto-share <on|off>          Automatically share newly seen sessions while enabled
  session <on|off> <key>       Share or unshare one known session on the running bridge
  share <sessionKey...>        Set shared session keys (e.g. agy:conv1 codex:s2)
  select <sessionKey|all>      Select one session or all shared sessions for audio
  captions <on|off>            Enable or disable sending caption text to the companion`;

/**
 * @typedef {{
 *   out: (line: string) => void,
 *   err: (line: string) => void,
 *   env?: NodeJS.ProcessEnv,
 *   request?: typeof clientRequest,
 *   spawn?: typeof nodeSpawn,
 * }} CompanionCliDeps
 */

/**
 * @param {string[]} args
 * @param {CompanionCliDeps} deps
 * @returns {Promise<number>}
 */
export async function runCompanion(args, deps) {
  const [sub, ...rest] = args;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    deps.out(COMPANION_USAGE);
    return 0;
  }
  const env = deps.env ?? process.env;
  const req = deps.request ?? clientRequest;
  const dir = dataDir({ env });
  const policyFile = companionPath({ env });

  /** @param {string} action @param {Record<string, unknown>} [json] */
  async function admin(action, json = {}) {
    const token = readAuthToken(dir);
    // Never construct the uncredentialed Windows pipe. A damaged profile
    // cannot safely be treated as evidence that the bridge is stopped.
    if (!token) {
      if (lstatSync(authTokenPath({ env }), { throwIfNoEntry: false }))
        throw new Error('Cannot read Companion credentials. Check the local profile.');
      const saved = loadCompanionPolicy(policyFile);
      const editing =
        action === 'policy' ||
        (action === 'route' && (json.route === 'pc' || json.route === 'hold'));
      // A failed read of an existing profile cannot authorize an offline edit.
      const recovery =
        action === 'route' && json.route === 'pc' && json.force === true && !saved.ok;
      if (saved.present && !recovery) {
        if (editing && !saved.ok) deps.err(POLICY_RECOVERY);
        throw new Error('Missing Companion credentials. Check the local profile.');
      }
      // The first offline configuration also establishes credentials.
      if (!saved.present && editing) ensureCompanionAuthToken(env);
      throw new NotRunningError('Companion bridge is not running.');
    }
    const socketPath = companionSocketPath({ env, token });
    const res = await req({
      socketPath,
      method: 'POST',
      path: `/v1/admin/${action}`,
      json,
      token,
      timeoutMs: action.startsWith('replies-allow') ? 16000 : 2000,
    });
    return res;
  }

  if (sub === 'start') {
    let token;
    try {
      token = ensureCompanionAuthToken(env);
    } catch {
      deps.err('Cannot verify Companion credentials. Check the existing profile before starting.');
      return 1;
    }
    /* c8 ignore start -- spawns detached background bridge process */
    const spawn = deps.spawn ?? nodeSpawn;
    const child = spawn(process.execPath, [BRIDGE_ENTRY, ...rest], {
      cwd: path.resolve(path.dirname(BRIDGE_ENTRY), '../..'),
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    const socketPath = companionSocketPath({ env, token });
    for (let i = 0; i < 30; i++) {
      try {
        const res = await req({
          socketPath,
          method: 'POST',
          path: '/v1/admin/status',
          json: {},
          token,
          timeoutMs: 500,
        });
        if (res.status === 200) {
          deps.out(
            `Companion bridge running at ${res.json.url} (route=${res.json.policy.route}, port=${res.json.localPort})`
          );
          return 0;
        }
      } catch {
        // wait for startup
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    deps.err('Companion bridge did not start in time.');
    return 1;
    /* c8 ignore stop */
  }

  if (sub === 'status') {
    try {
      const res = await admin('status');
      if (res.status === 200) {
        deps.out(JSON.stringify(res.json, null, 2));
        return 0;
      }
      deps.err('Could not confirm Companion status.');
      return 1;
    } catch (error) {
      if (!(error instanceof NotRunningError)) {
        deps.err('Could not confirm Companion status.');
        return 1;
      }
    }
    const loaded = loadCompanionPolicy(policyFile, { phoneConnected: false });
    deps.out(
      JSON.stringify(
        { ok: true, running: false, present: loaded.present, policy: loaded.policy },
        null,
        2
      )
    );
    return 0;
  }

  if (sub === 'stop') {
    try {
      const res = await admin('exit');
      if (res.status === 200 && res.json?.ok === true) {
        deps.out('Companion bridge stop requested.');
        return 0;
      }
    } catch (error) {
      if (error instanceof NotRunningError) {
        deps.out('Companion bridge is not running.');
        return 0;
      }
    }
    deps.err('Could not confirm Companion shutdown. Check companion status before retrying.');
    return 1;
  }

  if (sub === 'pair') {
    const res = await admin('pair');
    if (res.status !== 200 || !res.json?.ok) {
      deps.err(`Pair failed: ${res.json?.error ?? res.status}`);
      return 1;
    }
    if (res.json.url) deps.out(`Pairing URL: ${res.json.url}/#pair=${res.json.code}`);
    deps.out(`Pairing code: ${res.json.code}`);
    deps.out(`Confirm code: ${res.json.confirmCode} (expires in 90s)`);
    return 0;
  }

  if (sub === 'approve') {
    const res = await admin('approve', rest[0] ? { claimId: rest[0] } : {});
    if (res.status !== 200 || !res.json?.ok) {
      deps.err(`Approve failed: ${res.json?.error ?? res.status}`);
      return 1;
    }
    deps.out(`Approved device ${res.json.device.name} (${res.json.device.id}).`);
    return 0;
  }

  if (sub === 'devices') {
    const res = await admin('devices');
    if (res.status !== 200 || !res.json?.ok) {
      deps.err(`Devices failed: ${res.json?.error ?? res.status}`);
      return 1;
    }
    deps.out(JSON.stringify(res.json.devices, null, 2));
    return 0;
  }

  if (sub === 'replies') {
    const [action, deviceId, sessionKey] = rest;
    const off = action === 'off' && rest.length === 1;
    const desktop = action === 'allow-desktop';
    if (
      !off &&
      ((action !== 'allow' && !desktop) ||
        rest.length !== 3 ||
        !deviceId ||
        !sessionKey.startsWith('codex:'))
    ) {
      deps.err(
        'Usage: echan companion replies allow|allow-desktop <deviceId> codex:<threadId> | replies off'
      );
      return 2;
    }
    try {
      const res = off
        ? await admin('replies-off')
        : await admin(desktop ? 'replies-allow-desktop' : 'replies-allow', {
            deviceId,
            sessionKey,
          });
      if (res.status !== 200 || !res.json?.ok) {
        deps.err(`Reply permission failed: ${res.json?.error ?? res.status}`);
        return 1;
      }
      deps.out(
        off
          ? 'Replies disabled.'
          : desktop
            ? `Codex Desktop queue enabled until ${new Date(res.json.expiresAt).toISOString()}. Messages can run tools and arrive later, even after revocation. Use echan companion replies off to end access.`
            : `Codex input enabled until ${new Date(res.json.expiresAt).toISOString()}. Closing the CLI window may leave the session running. Use echan companion replies off to end access.`
      );
      return 0;
    } catch {
      deps.err('Could not confirm reply permissions. Check echan companion status.');
      return 1;
    }
  }

  if (sub === 'revoke') {
    const id = rest[0];
    if (!id) {
      deps.err('Usage: echan companion revoke <deviceId>');
      return 2;
    }
    const res = await admin('revoke', { id });
    if (res.status !== 200 || !res.json?.ok) {
      deps.err(`Revoke failed: ${res.json?.error ?? res.status}`);
      return 1;
    }
    deps.out(`Revoked device ${id}.`);
    return 0;
  }

  if (sub === 'route') {
    const nextRoute = rest[0];
    const force = rest.includes('--force');
    if (!nextRoute || !COMPANION_ROUTES.includes(/** @type {any} */ (nextRoute))) {
      deps.err('Usage: echan companion route <pc|phone|both|hold> [--force]');
      return 2;
    }
    try {
      const res = await admin('route', { route: nextRoute, force });
      if (res.status === 200 && res.json?.ok) {
        deps.out(`Route set to ${res.json.policy.route} (routeGen ${res.json.policy.routeGen}).`);
        return 0;
      }
      deps.err(`Route change failed: ${res.json?.error ?? res.status}`);
      return 1;
    } catch (error) {
      if (!(error instanceof NotRunningError)) {
        deps.err('Could not confirm the route. Check companion status before retrying.');
        return 1;
      }
      // Allow explicit PC recovery or Hold only when the bridge is absent.
      if (nextRoute === 'pc' || nextRoute === 'hold') {
        const res = transitionCompanionRoute(policyFile, nextRoute, {
          phoneConnected: false,
          force,
        });
        if (res.ok) {
          deps.out(`Route set to ${res.policy.route} offline (routeGen ${res.policy.routeGen}).`);
          return 0;
        }
        deps.err(`Route change failed: ${res.error}`);
        return 1;
      }
      deps.err('Companion bridge is not running. Start it with: echan companion start');
      return 1;
    }
  }

  if (sub === 'auto-share' || sub === 'session') {
    const [flag, key] = rest;
    if (
      (flag !== 'on' && flag !== 'off') ||
      (sub === 'session' ? rest.length !== 2 || !key.trim() : rest.length !== 1)
    ) {
      deps.err('Usage: echan companion auto-share <on|off> | session <on|off> <key>');
      return 2;
    }
    try {
      const res = await admin('sharing', { enabled: flag === 'on', ...(key && { key }) });
      if (res.status === 200 && res.json?.ok) {
        deps.out('Sharing updated.');
        return 0;
      }
      deps.err(res.json?.error ?? 'Failed to update sharing.');
    } catch {
      deps.err('Could not confirm sharing. Check companion status before retrying.');
    }
    return 1;
  }

  /** @param {Parameters<typeof updateOfflinePolicy>[1]} patch */
  function offline(patch) {
    const saved = updateOfflinePolicy(policyFile, patch);
    if (!saved) deps.err(POLICY_RECOVERY);
    return saved;
  }

  if (sub === 'share') {
    const sharedSessions = rest.filter((s) => s.trim());
    try {
      const res = await admin('policy', { sharedSessions });
      if (res.status === 200 && res.json?.ok) {
        deps.out(`Shared sessions: ${res.json.policy.sharedSessions.join(', ') || '(none)'}`);
        return 0;
      }
    } catch (error) {
      if (!(error instanceof NotRunningError)) {
        deps.err('Could not confirm sharing. Check companion status before retrying.');
        return 1;
      }
      const saved = offline((cur) => changeShares(cur, sharedSessions));
      if (!saved) return 1;
      deps.out(`Shared sessions (offline): ${saved.sharedSessions.join(', ') || '(none)'}`);
      return 0;
    }
    deps.err('Failed to update shared sessions.');
    return 1;
  }

  if (sub === 'select') {
    const target = rest[0];
    if (!target) {
      deps.err('Usage: echan companion select <sessionKey|all>');
      return 2;
    }
    const patch =
      target === 'all'
        ? { selectionMode: /** @type {const} */ ('all-shared'), selectedSession: null }
        : { selectionMode: /** @type {const} */ ('single'), selectedSession: target };
    try {
      const res = await admin('policy', patch);
      if (res.status === 200 && res.json?.ok) {
        deps.out(`Selection updated: ${target}`);
        return 0;
      }
    } catch (error) {
      if (!(error instanceof NotRunningError)) {
        deps.err('Could not confirm selection. Check companion status before retrying.');
        return 1;
      }
      if (!offline(() => patch)) return 1;
      deps.out(`Selection updated (offline): ${target}`);
      return 0;
    }
    deps.err('Failed to update selection.');
    return 1;
  }

  if (sub === 'captions') {
    const mode = rest[0];
    if (mode !== 'on' && mode !== 'off') {
      deps.err('Usage: echan companion captions <on|off>');
      return 2;
    }
    const captions = mode === 'on';
    try {
      const res = await admin('policy', { captions });
      if (res.status === 200 && res.json?.ok) {
        deps.out(`Captions ${mode}.`);
        return 0;
      }
    } catch (error) {
      if (!(error instanceof NotRunningError)) {
        deps.err('Could not confirm captions. Check companion status before retrying.');
        return 1;
      }
      if (!offline(() => ({ captions }))) return 1;
      deps.out(`Captions ${mode} (offline).`);
      return 0;
    }
    deps.err('Failed to update captions.');
    return 1;
  }

  deps.err(`Unknown companion subcommand: ${sub}\nFix: echan companion help`);
  return 2;
}
