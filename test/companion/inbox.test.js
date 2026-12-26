import { describe, expect, test } from 'vitest';
import { createInbox, DEFAULT_INBOX_LIMITS } from '../../companion/bridge/inbox.js';

describe('companion in-memory inbox ring buffer (2c)', () => {
  test('enforces maxItems, maxAgeMs, and maxBytes caps and tracks played state (T09)', () => {
    let clock = 1_000_000;
    const inbox = createInbox({
      maxItems: 3,
      maxAgeMs: 10_000,
      maxBytes: 100,
      now: () => clock,
    });

    const a = inbox.add({
      sessionId: 's1',
      status: 'complete',
      rate: 24000,
      lines: [{ offset: 0, text: '1件目' }],
      pcm: Buffer.alloc(40),
      totalSamples: 20,
    });
    clock += 1000;
    const b = inbox.add({
      sessionId: 's1',
      status: 'complete',
      rate: 24000,
      lines: [{ offset: 0, text: '2件目' }],
      pcm: Buffer.alloc(40),
      totalSamples: 20,
    });
    clock += 1000;
    const c = inbox.add({
      sessionId: 's2',
      status: 'complete',
      rate: 24000,
      lines: [{ offset: 0, text: '3件目' }],
      pcm: Buffer.alloc(40),
      totalSamples: 20,
    });

    // Adding c pushes total bytes to 120 > 100 -> oldest (a) evicted!
    expect(a && b && c).toBeTruthy();
    expect(inbox.list().map((i) => i.id)).toEqual([c?.id, b?.id]);

    // Cross-session replay denied; allowed replay succeeds; markPlayed marks only target item.
    expect(inbox.getForReplay(/** @type {string} */ (b?.id), { allowedSessions: ['s2'] })).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    const okReplay = inbox.getForReplay(/** @type {string} */ (b?.id), { allowedSessions: ['s1'] });
    expect(okReplay.ok).toBe(true);
    inbox.markPlayed(/** @type {string} */ (b?.id));
    expect(inbox.list().find((i) => i.id === b?.id)?.played).toBe(true);
    expect(inbox.list().find((i) => i.id === c?.id)?.played).toBe(false);

    // Aging past maxAgeMs expires items without re-synthesis.
    clock += 20_000;
    expect(inbox.getForReplay(/** @type {string} */ (b?.id))).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(inbox.list()).toEqual([]);
  });

  test('retains nothing when disabled and purges per-session on scope narrowing', () => {
    const disabled = createInbox({ enabled: false });
    expect(
      disabled.add({
        sessionId: 's1',
        status: 'complete',
        rate: 24000,
        lines: [],
        pcm: Buffer.alloc(16),
        totalSamples: 8,
      })
    ).toBeNull();
    expect(disabled.list()).toEqual([]);

    const inbox = createInbox(DEFAULT_INBOX_LIMITS);
    inbox.add({
      sessionId: 's1',
      status: 'complete',
      rate: 24000,
      lines: [],
      pcm: Buffer.alloc(16),
      totalSamples: 8,
    });
    inbox.add({
      sessionId: 's2',
      status: 'partial',
      rate: 24000,
      lines: [],
      pcm: null,
      totalSamples: 0,
    });
    inbox.purgeSession('s1');
    expect(inbox.list().map((i) => i.sessionId)).toEqual(['s2']);
    expect(inbox.list({ sessionId: 's2' })).toHaveLength(1);
    expect(inbox.getForReplay(inbox.list()[0].id)).toEqual({ ok: false, reason: 'incomplete' });
    expect(inbox.markPlayed('missing')).toBe(false);

    // Single entry exceeding maxBytes is stored as partial without PCM.
    const tiny = createInbox({ maxBytes: 10 });
    const big = tiny.add({
      sessionId: 's1',
      status: 'complete',
      rate: 24000,
      lines: [{ offset: 0, text: '字幕テスト' }],
      pcm: Buffer.alloc(20),
      totalSamples: 10,
    });
    expect(big).toMatchObject({ status: 'partial', playable: false });
    // Non-playable partial entries never retain PCM or evict complete entries (r1-13).
    const cap = createInbox({ maxBytes: 50 });
    const good = cap.add({
      sessionId: 's1',
      status: 'complete',
      rate: 24000,
      lines: [{ offset: 0, text: '秘密の字幕' }],
      pcm: Buffer.alloc(40),
      totalSamples: 20,
    });
    const part = cap.add({
      sessionId: 's1',
      status: 'partial',
      rate: 24000,
      lines: [],
      pcm: Buffer.alloc(40),
      totalSamples: 20,
    });
    expect(part).toMatchObject({ status: 'partial', playable: false, totalSamples: 0 });
    expect(cap.getForReplay(/** @type {string} */ (good?.id)).ok).toBe(true);
    // includeText: false strips caption text; allowedSessions filters list (s11/s9).
    expect(
      cap.list({ includeText: false }).find((i) => i.id === good?.id)?.lines[0]?.text
    ).toBeNull();
    expect(cap.list({ allowedSessions: ['s2'] })).toEqual([]);

    tiny.clear();
    expect(tiny.list()).toEqual([]);
  });
});
