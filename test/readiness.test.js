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
    const second = r.beginLoad();
    expect(second).not.toBe(first);
    const p = r.waited();
    expect(r.report({ ok: true, load: second })).toEqual({ ok: true, error: '' });
    await expect(p).resolves.toEqual({ ok: true, error: '' });
  });
});
