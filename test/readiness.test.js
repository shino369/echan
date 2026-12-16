import { describe, expect, it } from 'vitest';
import { createReadiness } from '../src/main/readiness.js';

describe('createReadiness', () => {
  it('settles only on the current load id', async () => {
    const r = createReadiness();
    const first = r.beginLoad();
    expect(first).toBe('1');
    const p1 = r.waited();
    expect(r.report({ ok: true, load: '0' })).toBeNull();
    expect(r.report(null)).toBeNull();
    expect(r.report('x')).toBeNull();
    expect(r.report({ ok: true, error: 7, load: '1' })).toEqual({ ok: true, error: '7' });
    await expect(p1).resolves.toEqual({ ok: true, error: '7' });
    // A second report for an already settled load is ignored.
    expect(r.report({ ok: false, load: '1' })).toBeNull();

    const second = r.beginLoad();
    expect(second).toBe('2');
    const p2 = r.waited();
    // A late ready from the abandoned first page is ignored.
    expect(r.report({ ok: false, error: 'stale', load: first })).toBeNull();
    // The second load is settled by its own report.
    expect(r.report({ ok: false, error: 'bad', load: second })).toEqual({
      ok: false,
      error: 'bad',
    });
    await expect(p2).resolves.toEqual({ ok: false, error: 'bad' });
  });

  it('settles a load on fail and resets for the next one', async () => {
    const r = createReadiness();
    const first = r.beginLoad();
    r.fail('ERR_FAILED (-2)');
    await expect(r.waited()).resolves.toEqual({ ok: false, error: 'ERR_FAILED (-2)' });
    // A late ready after the failure is ignored.
    expect(r.report({ ok: true, load: first })).toBeNull();
    const second = r.beginLoad();
    expect(second).not.toBe(first);
    const p = r.waited();
    expect(r.report({ ok: true, load: second })).toEqual({ ok: true, error: '' });
    await expect(p).resolves.toEqual({ ok: true, error: '' });
  });

  it('settles superseded waiters and ignores failures for stale loads', async () => {
    const r = createReadiness();
    const first = r.beginLoad();
    const p1 = r.waited();
    const second = r.beginLoad();
    await expect(p1).resolves.toEqual({ ok: false, error: 'superseded by a newer load' });
    const p2 = r.waited();
    // did-fail-load for the abandoned page is ignored; the current load keeps waiting.
    r.fail('ERR_FAILED (-2)', first);
    let settled = false;
    void p2.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    r.fail('ERR_FAILED (-2)', second);
    await expect(p2).resolves.toEqual({ ok: false, error: 'ERR_FAILED (-2)' });
  });
});
