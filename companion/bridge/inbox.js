// Bounded PC in-memory ring buffer for short-term Companion speech history.
// Enforces count (20), age (30 min), and memory (32 MiB) caps — whichever is reached first.

export const DEFAULT_INBOX_LIMITS = Object.freeze({
  enabled: true,
  maxItems: 20,
  maxAgeMs: 30 * 60 * 1000,
  maxBytes: 32 * 1024 * 1024,
});

/**
 * @typedef {{ offset: number, text: string | null, tag?: string | null, cue?: string | null }} InboxLine
 * @typedef {'complete' | 'partial' | 'caption-only' | 'state-only'} InboxStatus
 * @typedef {{
 *   id: string,
 *   sessionId: string,
 *   createdAt: number,
 *   status: InboxStatus,
 *   rate: number,
 *   lines: InboxLine[],
 *   pcm: Buffer | null,
 *   totalSamples: number,
 *   bytes: number,
 *   played: boolean,
 * }} InboxEntry
 * @typedef {{
 *   id: string,
 *   sessionId: string,
 *   createdAt: number,
 *   status: InboxStatus,
 *   rate: number,
 *   totalSamples: number,
 *   playable: boolean,
 *   lines: InboxLine[],
 *   played: boolean,
 * }} PublicInboxItem
 */

/**
 * @param {{
 *   enabled?: boolean,
 *   maxItems?: number,
 *   maxAgeMs?: number,
 *   maxBytes?: number,
 *   now?: () => number,
 * }} [options]
 */
export function createInbox(options = {}) {
  const enabled = options.enabled ?? DEFAULT_INBOX_LIMITS.enabled;
  const maxItems = options.maxItems ?? DEFAULT_INBOX_LIMITS.maxItems;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_INBOX_LIMITS.maxAgeMs;
  const maxBytes = options.maxBytes ?? DEFAULT_INBOX_LIMITS.maxBytes;
  const now = options.now ?? Date.now;

  let seq = 0;
  /** @type {InboxEntry[]} oldest first */
  const items = [];
  let totalBytes = 0;

  function dropOldest() {
    const removed = items.shift();
    if (removed) totalBytes = Math.max(0, totalBytes - removed.bytes);
  }

  function prune() {
    const cutoff = now() - maxAgeMs;
    while (items.length > 0 && items[0].createdAt < cutoff) dropOldest();
    while (items.length > maxItems) dropOldest();
    while (items.length > 0 && totalBytes > maxBytes) dropOldest();
  }

  /** @param {InboxEntry} e @param {{ includeText?: boolean }} [opts] @returns {PublicInboxItem} */
  function toPublic(e, { includeText = true } = {}) {
    return {
      id: e.id,
      sessionId: e.sessionId,
      createdAt: e.createdAt,
      status: e.status,
      rate: e.rate,
      totalSamples: e.totalSamples,
      playable: e.status === 'complete' && e.pcm !== null,
      lines: includeText ? e.lines : e.lines.map((l) => ({ ...l, text: null })),
      played: e.played,
    };
  }

  return {
    get enabled() {
      return enabled;
    },
    /**
     * Adds one completed, partial, or caption-only entry; returns null when retention is disabled.
     * Non-playable entries (such as `partial` or oversize entries) never retain PCM buffers or
     * consume the byte budget.
     * @param {{
     *   sessionId: string,
     *   status: InboxStatus,
     *   rate: number,
     *   lines: InboxLine[],
     *   pcm: Buffer | null,
     *   totalSamples: number,
     * }} input
     * @returns {PublicInboxItem | null}
     */
    add(input) {
      if (!enabled) return null;
      prune();
      const rawBytes = input.pcm ? input.pcm.length : 0;
      const keepPcm = input.status === 'complete' && input.pcm !== null && rawBytes <= maxBytes;
      const status =
        input.status === 'complete' && input.pcm !== null && rawBytes > maxBytes
          ? 'partial'
          : input.status;
      /** @type {InboxEntry} */
      const entry = {
        id: `item-${++seq}`,
        sessionId: input.sessionId,
        createdAt: now(),
        status,
        rate: input.rate,
        lines: input.lines,
        pcm: keepPcm ? input.pcm : null,
        totalSamples: keepPcm ? input.totalSamples : 0,
        bytes: keepPcm ? rawBytes : 0,
        played: false,
      };
      items.push(entry);
      totalBytes += entry.bytes;
      prune();
      return toPublic(entry);
    },
    /**
     * Returns newest-first sanitized inbox items (no raw PCM buffers).
     * @param {{ sessionId?: string | null, allowedSessions?: string[] | null, includeText?: boolean }} [filter]
     * @returns {PublicInboxItem[]}
     */
    list(filter = {}) {
      prune();
      let filtered = items;
      if (filter.allowedSessions) {
        const allow = new Set(filter.allowedSessions);
        filtered = filtered.filter((e) => allow.has(e.sessionId));
      }
      if (filter.sessionId) {
        filtered = filtered.filter((e) => e.sessionId === filter.sessionId);
      }
      const includeText = filter.includeText !== false;
      return filtered.map((e) => toPublic(e, { includeText })).reverse();
    },
    /**
     * Fetches one entry for manual replay, checking expiry, session scope, and completeness.
     * @param {string} itemId
     * @param {{ allowedSessions?: string[] | null }} [opts]
     * @returns {{ ok: true, entry: InboxEntry } | { ok: false, reason: 'expired' | 'forbidden' | 'incomplete' }}
     */
    getForReplay(itemId, { allowedSessions = null } = {}) {
      prune();
      const entry = items.find((e) => e.id === itemId);
      if (!entry) return { ok: false, reason: 'expired' };
      if (allowedSessions && !allowedSessions.includes(entry.sessionId)) {
        return { ok: false, reason: 'forbidden' };
      }
      if (entry.status !== 'complete' || !entry.pcm) {
        return { ok: false, reason: 'incomplete' };
      }
      return { ok: true, entry };
    },
    /** @param {string} itemId */
    markPlayed(itemId) {
      prune();
      const entry = items.find((e) => e.id === itemId);
      if (!entry) return false;
      entry.played = true;
      return true;
    },
    /** Same host session, new opaque ID after daemon registry eviction.
     * @param {string} from @param {string} to */
    remapSession(from, to) {
      for (const item of items) if (item.sessionId === from) item.sessionId = to;
    },
    /** @param {string} sessionId */
    purgeSession(sessionId) {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].sessionId === sessionId) {
          totalBytes = Math.max(0, totalBytes - items[i].bytes);
          items.splice(i, 1);
        }
      }
    },
    clear() {
      items.length = 0;
      totalBytes = 0;
    },
  };
}
