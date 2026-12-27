// Pure companion target selection and host-internal opaque session registry.
// No I/O or network calls: the daemon and companion bridge share these rules directly.
import { sessionKey, sessionLabel } from './events.js';

export const COMPANION_ROUTES = /** @type {const} */ (['pc', 'phone', 'both', 'hold']);
export const AVATAR_TARGETS = /** @type {const} */ (['pc', 'phone', 'both', 'none']);
export const SELECTION_MODES = /** @type {const} */ (['single', 'all-shared']);

/**
 * @typedef {(typeof COMPANION_ROUTES)[number]} CompanionRoute
 * @typedef {(typeof AVATAR_TARGETS)[number]} AvatarTarget
 * @typedef {(typeof SELECTION_MODES)[number]} SelectionMode
 * @typedef {'local' | 'remote-audio' | 'both-audio' | 'hold' | 'inbox' | 'state-only' | 'drop'} DeliveryAction
 * @typedef {{
 *   enabled: boolean,
 *   route: CompanionRoute,
 *   desiredRoute: CompanionRoute,
 *   routeGen: number,
 *   avatarTarget: AvatarTarget,
 *   selectionMode: SelectionMode,
 *   sharedSessions: string[],
 *   autoShareNew: boolean,
 *   excludedSessions: string[],
 *   selectedSession: string | null,
 *   captions: boolean,
 * }} CompanionPolicy
 * @typedef {{
 *   action: DeliveryAction,
 *   sessionKey: string | null,
 *   routeGen: number,
 *   shareState: boolean,
 *   playLocal: boolean,
 *   playRemote: boolean,
 *   showLocalAvatar: boolean,
 *   showRemoteAvatar: boolean,
 *   captions: boolean,
 * }} TargetDecision
 * @typedef {{
 *   id: string,
 *   harness: string,
 *   label: string,
 *   lastSeenAt: number,
 * }} PublicSession
 * @typedef {{key: string, label: string}} ShareCandidate
 */

/** @type {Readonly<CompanionPolicy>} */
export const DEFAULT_COMPANION_POLICY = Object.freeze({
  enabled: false,
  route: 'pc',
  desiredRoute: 'pc',
  routeGen: 0,
  avatarTarget: 'pc',
  selectionMode: 'single',
  sharedSessions: [],
  autoShareNew: false,
  excludedSessions: [],
  selectedSession: null,
  captions: true,
});

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} entries @returns {string[]} */
function sessionKeys(entries) {
  return Array.isArray(entries)
    ? [
        ...new Set(
          entries.flatMap((item) => (typeof item === 'string' && item.trim() ? [item.trim()] : []))
        ),
      ]
    : [];
}

/**
 * Preserve explicit exclusions across later events and bridge restarts, including
 * when the CLI replaces the list while the bridge is stopped.
 * @param {CompanionPolicy} previous
 * @param {string[]} sharedSessions
 * @param {Iterable<string>} [alreadySeen]
 */
export function changeShares(previous, sharedSessions, alreadySeen = []) {
  const shared = new Set(sessionKeys(sharedSessions));
  const excluded = new Set([
    ...previous.excludedSessions,
    ...previous.sharedSessions,
    ...alreadySeen,
  ]);
  for (const key of shared) excluded.delete(key);
  const selected = previous.selectedSession;
  return {
    sharedSessions: [...shared],
    excludedSessions: [...excluded],
    selectedSession: selected && shared.has(selected) ? selected : null,
  };
}

/**
 * Validates and normalizes an untrusted or partial companion policy object.
 * @param {unknown} raw
 * @returns {CompanionPolicy}
 */
export function normalizeCompanionPolicy(raw) {
  if (!isObject(raw)) {
    return { ...DEFAULT_COMPANION_POLICY, sharedSessions: [] };
  }
  const route = COMPANION_ROUTES.includes(raw.route) ? raw.route : DEFAULT_COMPANION_POLICY.route;
  const desiredRoute = COMPANION_ROUTES.includes(raw.desiredRoute) ? raw.desiredRoute : route;
  const avatarTarget = AVATAR_TARGETS.includes(raw.avatarTarget)
    ? raw.avatarTarget
    : DEFAULT_COMPANION_POLICY.avatarTarget;
  const selectionMode = SELECTION_MODES.includes(raw.selectionMode)
    ? raw.selectionMode
    : DEFAULT_COMPANION_POLICY.selectionMode;
  const routeGen =
    typeof raw.routeGen === 'number' && Number.isSafeInteger(raw.routeGen) && raw.routeGen >= 0
      ? raw.routeGen
      : DEFAULT_COMPANION_POLICY.routeGen;
  const sharedSessions = sessionKeys(raw.sharedSessions);
  const selectedSession =
    typeof raw.selectedSession === 'string' && raw.selectedSession.trim()
      ? raw.selectedSession.trim()
      : null;
  return {
    enabled: raw.enabled === true,
    route,
    desiredRoute,
    routeGen,
    avatarTarget,
    selectionMode,
    sharedSessions,
    autoShareNew: raw.autoShareNew === true,
    excludedSessions: sessionKeys(raw.excludedSessions),
    selectedSession,
    captions: typeof raw.captions === 'boolean' ? raw.captions : DEFAULT_COMPANION_POLICY.captions,
  };
}

/**
 * Bounded LRU map between host-internal session keys (`<harness>:<session>`) and opaque remote IDs
 * (`s1`, `s2`, ...) so raw UUIDs and workspace paths never leave the host.
 * @param {{ max?: number }} [options]
 */
export function createSessionRegistry({ max = 64 } = {}) {
  let seq = 0;
  /** @type {Map<string, PublicSession & { key: string }>} */
  const byKey = new Map();
  /** @type {Map<string, string>} */
  const byId = new Map();

  return {
    /**
     * Records or refreshes a seen session and returns its entry, or null if it has no session ID.
     * @param {{ harness?: string | null, session?: string | null, raw?: unknown }} input
     * @param {number} [at]
     * @returns {(PublicSession & { key: string }) | null}
     */
    observe(input, at = Date.now()) {
      const key = sessionKey(input);
      if (!key) return null;
      const harness = typeof input.harness === 'string' && input.harness ? input.harness : 'claude';
      const nextLabel = sessionLabel(input);
      const existing = byKey.get(key);
      if (existing) {
        byKey.delete(key);
        const label = nextLabel !== harness ? nextLabel : existing.label;
        const updated = { ...existing, harness, label, lastSeenAt: at };
        byKey.set(key, updated);
        return updated;
      }
      const id = `s${++seq}`;
      const entry = { key, id, harness, label: nextLabel, lastSeenAt: at };
      byKey.set(key, entry);
      byId.set(id, key);
      while (byKey.size > max) {
        const oldestKey = byKey.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = byKey.get(oldestKey);
        byKey.delete(oldestKey);
        if (oldest) byId.delete(oldest.id);
      }
      return entry;
    },
    /** @param {string} key @returns {string | null} */
    idOf(key) {
      return byKey.get(key)?.id ?? null;
    },
    /** @param {string} id @returns {string | null} */
    keyOf(id) {
      return byId.get(id) ?? null;
    },
    /** @returns {PublicSession[]} */
    list() {
      return [...byKey.values()].map(({ id, harness, label, lastSeenAt }) => ({
        id,
        harness,
        label,
        lastSeenAt,
      }));
    },
  };
}

/**
 * Pure routing decision for one daemon event.
 * - Companion disabled: preserves conventional local behavior completely.
 * - `route = pc`: preserves conventional local audio, while sharing state for shared sessions.
 * - `route = hold | phone | both`: never shares events without a session ID; never falls back to
 *   local audio when `route` is `phone` or `hold`.
 * @param {{ harness?: string | null, session?: string | null, event?: string }} input
 * @param {CompanionPolicy | null | undefined} policy
 * @param {{ phoneConnected?: boolean, bufferOffline?: boolean }} [opts]
 * @returns {TargetDecision}
 */
export function decideTarget(input, policy, opts = {}) {
  const key = sessionKey(input);
  if (!policy?.enabled) {
    return {
      action: 'local',
      sessionKey: key,
      routeGen: policy?.routeGen ?? 0,
      shareState: false,
      playLocal: true,
      playRemote: false,
      showLocalAvatar: true,
      showRemoteAvatar: false,
      captions: true,
    };
  }
  const isShared = key !== null && policy.sharedSessions.includes(key);
  const showLocalAvatar = policy.avatarTarget === 'pc' || policy.avatarTarget === 'both';
  const showRemoteAvatar = policy.avatarTarget === 'phone' || policy.avatarTarget === 'both';
  if (policy.route === 'pc') {
    return {
      action: 'local',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: isShared,
      playLocal: true,
      playRemote: false,
      showLocalAvatar,
      showRemoteAvatar: showRemoteAvatar && isShared,
      captions: policy.captions,
    };
  }
  if (!isShared) {
    return {
      action: 'drop',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: false,
      playLocal: false,
      playRemote: false,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      captions: false,
    };
  }
  const audioSelected = policy.selectionMode === 'all-shared' || policy.selectedSession === key;
  if (!audioSelected) {
    return {
      action: 'state-only',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: true,
      playLocal: false,
      playRemote: false,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      captions: false,
    };
  }
  // Only the live bridge can authorize retention after a paired phone
  // disconnects. A persisted Hold on its own never starts synthesis.
  if (
    policy.route === 'hold' &&
    policy.desiredRoute === 'phone' &&
    input.event === 'stop' &&
    opts.phoneConnected === false &&
    opts.bufferOffline
  ) {
    return {
      action: 'inbox',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: true,
      playLocal: false,
      playRemote: true,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      captions: policy.captions,
    };
  }
  if (policy.route === 'hold' || (policy.route === 'phone' && opts.phoneConnected === false)) {
    return {
      action: 'hold',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: true,
      playLocal: false,
      playRemote: false,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      captions: policy.captions,
    };
  }
  if (policy.route === 'phone') {
    return {
      action: 'remote-audio',
      sessionKey: key,
      routeGen: policy.routeGen,
      shareState: true,
      playLocal: false,
      playRemote: true,
      showLocalAvatar,
      showRemoteAvatar,
      captions: policy.captions,
    };
  }
  const remoteUp = opts.phoneConnected !== false;
  return {
    action: 'both-audio',
    sessionKey: key,
    routeGen: policy.routeGen,
    shareState: true,
    playLocal: true,
    playRemote: remoteUp,
    showLocalAvatar,
    showRemoteAvatar: showRemoteAvatar && remoteUp,
    captions: policy.captions,
  };
}
