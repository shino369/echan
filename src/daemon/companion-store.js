// Atomic persistence and fail-closed startup recovery for `<dataDir>/companion.json`.
// Users who have never enabled Companion have no companion.json file and zero startup impact.
import { lstatSync, readFileSync } from 'node:fs';
import { withConfigLock } from '../shared/config.js';
import { saveJson } from '../shared/store.js';
import {
  COMPANION_ROUTES,
  DEFAULT_COMPANION_POLICY,
  normalizeCompanionPolicy,
} from './companion.js';

/**
 * @typedef {import('./companion.js').CompanionPolicy} CompanionPolicy
 * @typedef {import('./companion.js').CompanionRoute} CompanionRoute
 * @typedef {{ ok: boolean, present: boolean, policy: CompanionPolicy, error?: string }} LoadResult
 * @typedef {{ ok: boolean, policy: CompanionPolicy, error?: string }} TransitionResult
 */

/** @returns {CompanionPolicy} */
function failClosedHold() {
  return {
    ...DEFAULT_COMPANION_POLICY,
    enabled: true,
    route: 'hold',
    desiredRoute: 'hold',
    sharedSessions: [],
  };
}

/** Check the entry itself, including a broken link. Only a missing entry is unused.
 * @param {string} file */
function hasPolicyEntry(file) {
  return Boolean(lstatSync(file, { throwIfNoEntry: false }));
}

/**
 * Loads `<dataDir>/companion.json`.
 * - Missing file: returns disabled default (`present: false`), leaving disk untouched.
 * - Corrupt or unreadable file: fails closed to `hold` (`ok: false`, never falls back to PC).
 * - Saved `route: 'phone'` when `!phoneConnected`: returns effective `route: 'hold'` while
 *   preserving `desiredRoute: 'phone'` and `routeGen`.
 * @param {string} file
 * @param {{
 *   phoneConnected?: boolean,
 *   exists?: typeof hasPolicyEntry,
 *   readFile?: typeof readFileSync,
 * }} [options]
 * @returns {LoadResult}
 */
export function loadCompanionPolicy(
  file,
  { phoneConnected = false, exists = hasPolicyEntry, readFile = readFileSync } = {}
) {
  /** @type {unknown} */
  let parsed;
  try {
    if (!exists(file)) {
      return {
        ok: true,
        present: false,
        policy: { ...DEFAULT_COMPANION_POLICY, sharedSessions: [] },
      };
    }
    parsed = JSON.parse(readFile(file, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      present: true,
      error: error instanceof Error ? error.message : String(error),
      policy: failClosedHold(),
    };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      present: true,
      error: 'companion policy must be a JSON object',
      policy: failClosedHold(),
    };
  }
  const record = /** @type {Record<string, unknown>} */ (parsed);
  const validEnabled = typeof record.enabled === 'boolean';
  const validRoute =
    typeof record.route === 'string' &&
    COMPANION_ROUTES.includes(/** @type {CompanionRoute} */ (record.route));
  const validDesired =
    record.desiredRoute === undefined ||
    (typeof record.desiredRoute === 'string' &&
      COMPANION_ROUTES.includes(/** @type {CompanionRoute} */ (record.desiredRoute)));
  const validGen =
    record.routeGen === undefined ||
    (typeof record.routeGen === 'number' &&
      Number.isSafeInteger(record.routeGen) &&
      record.routeGen >= 0);
  const validCaptions = record.captions === undefined || typeof record.captions === 'boolean';
  const validSharing =
    (record.autoShareNew === undefined || typeof record.autoShareNew === 'boolean') &&
    (record.excludedSessions === undefined ||
      (Array.isArray(record.excludedSessions) &&
        record.excludedSessions.every((key) => typeof key === 'string' && key.trim())));
  if (
    !validEnabled ||
    !validRoute ||
    !validDesired ||
    !validGen ||
    !validCaptions ||
    !validSharing
  ) {
    return {
      ok: false,
      present: true,
      error: 'corrupt companion policy fields',
      policy: failClosedHold(),
    };
  }
  const normalized = normalizeCompanionPolicy(record);
  if (normalized.enabled && normalized.route === 'phone' && !phoneConnected) {
    return {
      ok: true,
      present: true,
      policy: { ...normalized, route: 'hold', desiredRoute: 'phone' },
    };
  }
  return { ok: true, present: true, policy: normalized };
}

/**
 * Atomically saves a companion policy under the config lock.
 * @param {string} file
 * @param {CompanionPolicy} policy
 * @param {{
 *   lockOptions?: import('../shared/config.js').LockOptions,
 *   write?: typeof saveJson,
 * }} [options]
 * @returns {CompanionPolicy}
 */
export function saveCompanionPolicy(file, policy, { lockOptions, write = saveJson } = {}) {
  const normalized = normalizeCompanionPolicy(policy);
  withConfigLock(
    file,
    () => {
      write(file, normalized);
    },
    lockOptions
  );
  return normalized;
}

/**
 * Apply offline edits under one lock. Recovery defaults must never replace a damaged file.
 * @param {string} file
 * @param {(current: CompanionPolicy) => Partial<CompanionPolicy>} patch
 */
export function updateOfflinePolicy(file, patch) {
  return withConfigLock(file, () => {
    const loaded = loadCompanionPolicy(file);
    if (!loaded.ok) return null;
    const policy = normalizeCompanionPolicy({
      ...loaded.policy,
      enabled: true,
      ...patch(loaded.policy),
    });
    saveJson(file, policy);
    return policy;
  });
}

/**
 * Atomically transitions `route` and increments `routeGen`.
 * - Switching to `'phone'` while `!phoneConnected` is refused without mutating state.
 * - A write failure while currently on `'pc'` leaves `'pc'` unchanged; while already off `'pc'`,
 *   returns in-memory `'hold'` so PC speakers never fire after a failed transition.
 * - Explicit `force: true` with `nextRoute === 'pc'` allows recovering from a corrupt policy file.
 * @param {string} file
 * @param {CompanionRoute} nextRoute
 * @param {{
 *   phoneConnected?: boolean,
 *   force?: boolean,
 *   lockOptions?: import('../shared/config.js').LockOptions,
 *   exists?: typeof hasPolicyEntry,
 *   readFile?: typeof readFileSync,
 *   write?: typeof saveJson,
 * }} [options]
 * @returns {TransitionResult}
 */
export function transitionCompanionRoute(
  file,
  nextRoute,
  {
    phoneConnected = false,
    force = false,
    lockOptions,
    exists = hasPolicyEntry,
    readFile = readFileSync,
    write = saveJson,
  } = {}
) {
  if (!COMPANION_ROUTES.includes(nextRoute)) {
    const loaded = loadCompanionPolicy(file, { phoneConnected, exists, readFile });
    return { ok: false, error: `unknown route "${nextRoute}"`, policy: loaded.policy };
  }
  try {
    return withConfigLock(
      file,
      () => {
        const loaded = loadCompanionPolicy(file, { phoneConnected: true, exists, readFile });
        if (!loaded.ok && !(force && nextRoute === 'pc')) {
          return {
            ok: false,
            error: loaded.error ?? 'corrupt companion policy',
            policy: loaded.policy,
          };
        }
        const current = loaded.policy;
        if (nextRoute === 'phone' && !phoneConnected) {
          /** @type {CompanionPolicy} */
          const effective =
            current.route === 'phone'
              ? { ...current, route: 'hold', desiredRoute: 'phone' }
              : current;
          return { ok: false, error: 'phone not connected', policy: effective };
        }
        /** @type {CompanionPolicy} */
        const next = normalizeCompanionPolicy({
          ...current,
          enabled: true,
          route: nextRoute,
          desiredRoute: nextRoute === 'hold' ? current.desiredRoute : nextRoute,
          routeGen: current.routeGen + 1,
        });
        try {
          write(file, next);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          /** @type {CompanionPolicy} */
          const safePolicy = current.route === 'pc' ? current : { ...current, route: 'hold' };
          return { ok: false, error: message, policy: safePolicy };
        }
        return { ok: true, policy: next };
      },
      lockOptions
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const loaded = loadCompanionPolicy(file, { phoneConnected: false, exists, readFile });
    /** @type {CompanionPolicy} */
    const safePolicy =
      loaded.ok && loaded.policy.route === 'pc'
        ? loaded.policy
        : { ...loaded.policy, route: 'hold' };
    return { ok: false, error: message, policy: safePolicy };
  }
}

/**
 * Startup policy loader for `src/daemon/main.js`.
 * Returns `undefined` when Companion has never been enabled (zero overhead, zero disk writes).
 * When a policy file exists and requires fail-closed holding (saved `phone` without bridge or
 * corrupt file), returns a passive `CompanionBridge` that holds silently until a bridge connects
 * or the user explicitly returns to PC.
 * @param {string} file
 * @param {{ log: (line: string) => void }} deps
 * @returns {import('./daemon.js').CompanionBridge | undefined}
 */
export function createStartupCompanion(file, { log }) {
  const loaded = loadCompanionPolicy(file, { phoneConnected: false });
  if (!loaded.present) return undefined;
  let policy = loaded.policy;
  if (!loaded.ok) {
    log(`companion: loaded fail-closed hold policy (${loaded.error})`);
  } else if (policy.enabled && policy.route === 'hold') {
    log(`companion: phone offline at startup; holding silently (routeGen ${policy.routeGen})`);
  }
  return {
    getPolicy: () => policy,
    isConnected: () => false,
    makeRemoteSink: () => {
      throw new Error('companion bridge not connected');
    },
    onHold: (reason, routeGen) => {
      policy = { ...policy, route: 'hold', routeGen };
      log(`companion: hold (${reason})`);
    },
  };
}
