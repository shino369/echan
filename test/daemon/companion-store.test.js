import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { companionPath } from '../../src/shared/paths.js';
import {
  createStartupCompanion,
  loadCompanionPolicy,
  saveCompanionPolicy,
  transitionCompanionRoute,
  updateOfflinePolicy,
} from '../../src/daemon/companion-store.js';
import { normalizeCompanionPolicy } from '../../src/daemon/companion.js';
import { fresh } from '../support.js';

describe('companion-store (1e)', () => {
  test('returns disabled default and leaves disk untouched when companion has never been used', () => {
    const dir = fresh('comp-unused-');
    const file = companionPath({ env: { ...process.env, ECHAN_HOME: dir } });
    const loaded = loadCompanionPolicy(file);
    expect(loaded).toMatchObject({
      ok: true,
      present: false,
      policy: { enabled: false, route: 'pc', routeGen: 0 },
    });
    expect(fs.existsSync(file)).toBe(false);
    expect(createStartupCompanion(file, { log: vi.fn() })).toBeUndefined();
  });

  test('loads saved Phone route as Hold on startup when phone is not yet connected', () => {
    const dir = fresh('comp-hold-');
    const file = path.join(dir, 'companion.json');
    saveCompanionPolicy(
      file,
      normalizeCompanionPolicy({
        enabled: true,
        route: 'phone',
        desiredRoute: 'phone',
        routeGen: 4,
        avatarTarget: 'phone',
        sharedSessions: ['agy:a'],
        selectedSession: 'agy:a',
      })
    );

    const startup = loadCompanionPolicy(file, { phoneConnected: false });
    expect(startup.ok).toBe(true);
    expect(startup.present).toBe(true);
    expect(startup.policy).toMatchObject({
      enabled: true,
      route: 'hold',
      desiredRoute: 'phone',
      routeGen: 4,
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });

    const connected = loadCompanionPolicy(file, { phoneConnected: true });
    expect(connected.policy.route).toBe('phone');
  });

  test('a dangling policy link is held and survives offline edits and route changes', () => {
    const dir = fresh('comp-link-');
    const file = path.join(dir, 'companion.json');
    // Windows junctions exercise the same missing target without symlink privileges.
    fs.symlinkSync(
      path.join(dir, 'missing'),
      file,
      process.platform === 'win32' ? 'junction' : 'file'
    );
    expect(loadCompanionPolicy(file)).toMatchObject({
      ok: false,
      present: true,
      policy: { route: 'hold' },
    });
    expect(updateOfflinePolicy(file, () => ({ captions: false }))).toBeNull();
    expect(transitionCompanionRoute(file, 'pc').ok).toBe(false);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
  });

  test('fails closed to Hold when companion.json is corrupt or unreadable (never falls back to PC)', () => {
    const dir = fresh('comp-corrupt-');
    const file = path.join(dir, 'companion.json');
    fs.writeFileSync(file, '{not valid json', 'utf8');

    const loaded = loadCompanionPolicy(file);
    expect(loaded.ok).toBe(false);
    expect(loaded.present).toBe(true);
    expect(loaded.policy).toMatchObject({
      enabled: true,
      route: 'hold',
      desiredRoute: 'hold',
    });

    const log = vi.fn();
    const bridge = createStartupCompanion(file, { log });
    expect(bridge).toBeDefined();
    expect(bridge?.getPolicy()).toMatchObject({ enabled: true, route: 'hold' });
    expect(bridge?.isConnected?.()).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/fail-closed hold/));
  });

  test('handles atomic route transitions: refuses Phone when disconnected, increments routeGen on success', () => {
    const dir = fresh('comp-trans-');
    const file = path.join(dir, 'companion.json');
    saveCompanionPolicy(
      file,
      normalizeCompanionPolicy({
        enabled: true,
        route: 'pc',
        desiredRoute: 'pc',
        routeGen: 1,
        sharedSessions: ['agy:a'],
        selectedSession: 'agy:a',
      })
    );

    // PC -> Phone refused when phone is disconnected; stays PC with same routeGen.
    const refused = transitionCompanionRoute(file, 'phone', { phoneConnected: false });
    expect(refused.ok).toBe(false);
    expect(refused.policy).toMatchObject({ route: 'pc', routeGen: 1 });

    // PC -> Phone succeeds when connected; routeGen increments.
    const moved = transitionCompanionRoute(file, 'phone', { phoneConnected: true });
    expect(moved.ok).toBe(true);
    expect(moved.policy).toMatchObject({ route: 'phone', desiredRoute: 'phone', routeGen: 2 });

    // Phone -> Hold succeeds even without phone connection.
    const held = transitionCompanionRoute(file, 'hold', { phoneConnected: false });
    expect(held.ok).toBe(true);
    expect(held.policy).toMatchObject({ route: 'hold', desiredRoute: 'phone', routeGen: 3 });

    // Explicit return to PC succeeds and increments routeGen again.
    const back = transitionCompanionRoute(file, 'pc', { phoneConnected: false });
    expect(back.ok).toBe(true);
    expect(back.policy).toMatchObject({ route: 'pc', desiredRoute: 'pc', routeGen: 4 });
  });

  test('fault injection: write failure keeps PC unchanged from PC, and fails closed to Hold when already off PC', () => {
    const dir = fresh('comp-fault-');
    const file = path.join(dir, 'companion.json');
    saveCompanionPolicy(
      file,
      normalizeCompanionPolicy({
        enabled: true,
        route: 'pc',
        routeGen: 2,
      })
    );
    const boom = () => {
      throw new Error('ENOSPC: disk full');
    };
    const fromPc = transitionCompanionRoute(file, 'phone', {
      phoneConnected: true,
      write: boom,
    });
    expect(fromPc.ok).toBe(false);
    expect(fromPc.error).toMatch(/ENOSPC/);
    expect(fromPc.policy).toMatchObject({ route: 'pc', routeGen: 2 });

    // Now persist Phone and inject a write failure when trying to transition away from Phone.
    transitionCompanionRoute(file, 'phone', { phoneConnected: true });
    const fromPhone = transitionCompanionRoute(file, 'pc', {
      phoneConnected: false,
      write: boom,
    });
    expect(fromPhone.ok).toBe(false);
    expect(fromPhone.policy.route).toBe('hold');
  });

  test('allows explicit forced return to PC even when companion.json is corrupt', () => {
    const dir = fresh('comp-recover-');
    const file = path.join(dir, 'companion.json');
    fs.writeFileSync(file, 'corrupt', 'utf8');
    const recovered = transitionCompanionRoute(file, 'pc', { force: true });
    expect(recovered.ok).toBe(true);
    expect(recovered.policy).toMatchObject({ enabled: true, route: 'pc', routeGen: 1 });
    expect(loadCompanionPolicy(file).policy).toMatchObject({ route: 'pc', routeGen: 1 });
  });

  test('fails closed on non-object JSON, rejects invalid routes and unforced corrupt transitions, and logs offline phone startup hold', () => {
    const dir = fresh('comp-extra-');
    const arrayFile = path.join(dir, 'array.json');
    fs.writeFileSync(arrayFile, '[1,2,3]', 'utf8');
    expect(loadCompanionPolicy(arrayFile)).toMatchObject({
      ok: false,
      present: true,
      policy: { enabled: true, route: 'hold' },
    });
    expect(transitionCompanionRoute(arrayFile, 'pc', { force: false })).toMatchObject({
      ok: false,
      policy: { route: 'hold' },
    });
    expect(transitionCompanionRoute(arrayFile, /** @type {any} */ ('invalid'))).toMatchObject({
      ok: false,
    });

    const phoneFile = path.join(dir, 'phone.json');
    saveCompanionPolicy(
      phoneFile,
      normalizeCompanionPolicy({ enabled: true, route: 'phone', routeGen: 3 })
    );
    const log = vi.fn();
    const bridge = createStartupCompanion(phoneFile, { log });
    expect(bridge).toBeDefined();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/phone offline at startup/));
    expect(() =>
      bridge?.makeRemoteSink({ sessionId: 's1', routeGen: 3, captions: true, onDrop: () => {} })
    ).toThrow(/not connected/);
    bridge?.onHold?.('lost', 4);
    expect(bridge?.getPolicy()).toMatchObject({ route: 'hold', routeGen: 4 });
  });

  test('r1-6 and r1-8: fails closed on corrupt JSON fields inside an object and catches lock errors', () => {
    const dir = fresh('comp-strict-');
    for (const [name, content] of [
      ['bad-route.json', JSON.stringify({ enabled: true, route: 'phon' })],
      ['empty-obj.json', JSON.stringify({})],
      ['bad-auto.json', JSON.stringify({ enabled: true, route: 'phone', autoShareNew: 'true' })],
      [
        'bad-excluded.json',
        JSON.stringify({
          enabled: true,
          route: 'phone',
          autoShareNew: true,
          excludedSessions: [null],
        }),
      ],
      ['bad-enabled.json', JSON.stringify({ enabled: 'true', route: 'phone' })],
      ['bad-captions.json', JSON.stringify({ enabled: true, route: 'phone', captions: 'false' })],
    ]) {
      const f = path.join(dir, name);
      fs.writeFileSync(f, content, 'utf8');
      expect(loadCompanionPolicy(f)).toMatchObject({
        ok: false,
        present: true,
        policy: { enabled: true, route: 'hold' },
      });
    }

    // Lock timeout returns a fail-closed result instead of throwing uncaught.
    const lockedFile = path.join(dir, 'locked.json');
    saveCompanionPolicy(
      lockedFile,
      normalizeCompanionPolicy({ enabled: true, route: 'phone', routeGen: 2 })
    );
    fs.writeFileSync(`${lockedFile}.lock`, 'other-owner');
    const timedOut = transitionCompanionRoute(lockedFile, 'pc', {
      lockOptions: { lockTimeoutMs: 30, staleMs: 60_000 },
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toMatch(/timed out/);
    expect(timedOut.policy.route).toBe('hold');
    fs.rmSync(`${lockedFile}.lock`, { force: true });

    // r2-6: refusing transition to phone while offline returns effective hold if saved route is phone.
    const offlinePhone = transitionCompanionRoute(lockedFile, 'phone', { phoneConnected: false });
    expect(offlinePhone.ok).toBe(false);
    expect(offlinePhone.policy).toMatchObject({ route: 'hold', desiredRoute: 'phone' });
  });
});
