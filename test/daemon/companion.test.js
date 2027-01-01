import { describe, expect, test } from 'vitest';
import { sessionKey, sessionLabel } from '../../src/daemon/events.js';
import {
  createSessionRegistry,
  decideTarget,
  DEFAULT_COMPANION_POLICY,
  normalizeCompanionPolicy,
} from '../../src/daemon/companion.js';

describe('sessionKey and sessionLabel', () => {
  test('builds a host key from harness and trimmed session id, or null when absent', () => {
    expect(sessionKey({ harness: 'agy', session: 'conv-123' })).toBe('agy:conv-123');
    expect(sessionKey({ harness: 'codex', session: '  s1  ' })).toBe('codex:s1');
    expect(sessionKey({ harness: 'claude', session: null })).toBeNull();
    expect(sessionKey({ harness: 'claude', session: '   ' })).toBeNull();
  });

  test('extracts only the safe directory basename without leaking absolute paths', () => {
    expect(
      sessionLabel({
        harness: 'agy',
        raw: { cwd: 'C:\\Users\\fixture\\Documents\\Github\\kyoten' },
      })
    ).toBe('kyoten · agy');
    expect(
      sessionLabel({
        harness: 'codex',
        raw: { workspace: '/home/user/work/echan/' },
      })
    ).toBe('echan · codex');
    expect(
      sessionLabel({
        harness: 'dsh',
        raw: { workspace_roots: ['/tmp/my\u0000repo'] },
      })
    ).toBe('myrepo · dsh');
    expect(sessionLabel({ harness: 'claude', raw: { cwd: 'C:\\' } })).toBe('claude');
    expect(sessionLabel({ harness: 'claude', raw: { cwd: '/..' } })).toBe('claude');
    expect(sessionLabel({ harness: 'claude', raw: { project_dir: '/srv/app' } })).toBe(
      'app · claude'
    );
    expect(sessionLabel({ raw: null })).toBe('claude');
    expect(sessionLabel({ harness: 'claude', raw: {} })).toBe('claude');
    expect(sessionKey({ session: 'only-id' })).toBe('claude:only-id');
    expect(decideTarget({ harness: 'agy', session: 'a' }, null).action).toBe('local');
  });
});

describe('createSessionRegistry', () => {
  test('assigns opaque ids without exposing raw session ids or paths and enforces LRU cap', () => {
    const reg = createSessionRegistry({ max: 2 });
    const a = reg.observe(
      { harness: 'agy', session: 'secret-uuid-a', raw: { cwd: 'C:\\secret\\kyoten' } },
      100
    );
    const b = reg.observe(
      { harness: 'codex', session: 'secret-uuid-b', raw: { cwd: 'C:\\secret\\echan' } },
      200
    );
    expect(a).toMatchObject({
      key: 'agy:secret-uuid-a',
      id: 's1',
      harness: 'agy',
      label: 'kyoten · agy',
      lastSeenAt: 100,
    });
    expect(b?.id).toBe('s2');
    expect(reg.idOf('agy:secret-uuid-a')).toBe('s1');
    expect(reg.keyOf('s2')).toBe('codex:secret-uuid-b');
    expect(reg.observe({ harness: 'claude', session: null, raw: {} }, 250)).toBeNull();

    // Refresh a without cwd so its existing workspace label is preserved (r1-9), then observe c to evict b.
    reg.observe({ harness: 'agy', session: 'secret-uuid-a', raw: {} }, 300);
    const c = reg.observe({ harness: 'dsh', session: 'secret-uuid-c', raw: {} }, 400);
    expect(c?.id).toBe('s3');
    expect(reg.idOf('codex:secret-uuid-b')).toBeNull();
    expect(reg.keyOf('s2')).toBeNull();
    expect(reg.list()).toEqual([
      { id: 's1', harness: 'agy', label: 'kyoten · agy', lastSeenAt: 300 },
      { id: 's3', harness: 'dsh', label: 'dsh', lastSeenAt: 400 },
    ]);
  });
});

describe('normalizeCompanionPolicy', () => {
  test('returns safe defaults for invalid values and preserves valid fields', () => {
    expect(normalizeCompanionPolicy(null)).toEqual(DEFAULT_COMPANION_POLICY);
    expect(
      normalizeCompanionPolicy({
        enabled: true,
        route: 'phone',
        desiredRoute: 'phone',
        routeGen: 7,
        avatarTarget: 'phone',
        selectionMode: 'all-shared',
        sharedSessions: ['agy:a', 'agy:a', '', 123],
        selectedSession: 'agy:a',
        captions: false,
      })
    ).toEqual({
      enabled: true,
      route: 'phone',
      desiredRoute: 'phone',
      routeGen: 7,
      avatarTarget: 'phone',
      selectionMode: 'all-shared',
      sharedSessions: ['agy:a'],
      autoShareNew: false,
      excludedSessions: [],
      selectedSession: 'agy:a',
      captions: false,
    });
    expect(
      normalizeCompanionPolicy({
        enabled: true,
        route: 'invalid',
        routeGen: -3,
        avatarTarget: 'weird',
        selectionMode: 'unknown',
      })
    ).toMatchObject({
      enabled: true,
      route: 'pc',
      routeGen: 0,
      avatarTarget: 'pc',
      selectionMode: 'single',
    });
  });
});

describe('decideTarget', () => {
  const inputA = { harness: 'agy', session: 'a', event: 'stop' };
  const inputB = { harness: 'codex', session: 'b', event: 'approval' };
  const inputNoId = { harness: 'claude', session: null, event: 'stop' };

  test('keeps conventional local playback when companion is disabled', () => {
    expect(decideTarget(inputA, DEFAULT_COMPANION_POLICY)).toEqual({
      action: 'local',
      sessionKey: 'agy:a',
      routeGen: 0,
      shareState: false,
      playLocal: true,
      playRemote: false,
      showLocalAvatar: true,
      showRemoteAvatar: false,
      captions: true,
    });
  });

  test('preserves local playback on route=pc while sharing status only for shared sessions', () => {
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'pc',
      routeGen: 2,
      avatarTarget: 'both',
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });
    expect(decideTarget(inputA, policy)).toMatchObject({
      action: 'local',
      shareState: true,
      playLocal: true,
      playRemote: false,
      showLocalAvatar: true,
      showRemoteAvatar: true,
    });
    expect(decideTarget(inputB, policy)).toMatchObject({
      action: 'local',
      shareState: false,
      playLocal: true,
      playRemote: false,
      showRemoteAvatar: false,
    });
  });

  test('routes only the selected session audio to phone in single mode and keeps others state-only or dropped', () => {
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 5,
      avatarTarget: 'phone',
      selectionMode: 'single',
      sharedSessions: ['agy:a', 'codex:b'],
      selectedSession: 'agy:a',
      captions: false,
    });
    expect(decideTarget(inputA, policy, { phoneConnected: true })).toEqual({
      action: 'remote-audio',
      sessionKey: 'agy:a',
      routeGen: 5,
      shareState: true,
      playLocal: false,
      playRemote: true,
      showLocalAvatar: false,
      showRemoteAvatar: true,
      captions: false,
    });
    expect(decideTarget(inputB, policy, { phoneConnected: true })).toEqual({
      action: 'state-only',
      sessionKey: 'codex:b',
      routeGen: 5,
      shareState: true,
      playLocal: false,
      playRemote: false,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      captions: false,
    });
    expect(
      decideTarget({ harness: 'claude', session: 'unshared', event: 'stop' }, policy)
    ).toMatchObject({
      action: 'drop',
      shareState: false,
      playLocal: false,
      playRemote: false,
    });
    expect(decideTarget(inputNoId, policy)).toMatchObject({
      action: 'drop',
      sessionKey: null,
      shareState: false,
      playLocal: false,
      playRemote: false,
    });
  });

  test('supports all-shared selection mode for concurrent agents', () => {
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 6,
      avatarTarget: 'phone',
      selectionMode: 'all-shared',
      sharedSessions: ['agy:a', 'codex:b'],
    });
    expect(decideTarget(inputA, policy, { phoneConnected: true }).action).toBe('remote-audio');
    expect(decideTarget(inputB, policy, { phoneConnected: true }).action).toBe('remote-audio');
    expect(decideTarget(inputNoId, policy, { phoneConnected: true }).action).toBe('drop');
  });

  test('T09: only stop events after an authenticated phone drop can enter the offline inbox', () => {
    const p = normalizeCompanionPolicy({
      enabled: true,
      route: 'hold',
      desiredRoute: 'phone',
      sharedSessions: ['codex:a', 'agy:b'],
      selectedSession: 'codex:a',
      routeGen: 9,
    });
    const off = { phoneConnected: false, bufferOffline: true };
    const event = { harness: 'codex', session: 'a', event: 'stop' };
    expect(decideTarget(event, p, off)).toMatchObject({
      action: 'inbox',
      playLocal: false,
      playRemote: true,
      showLocalAvatar: false,
      showRemoteAvatar: false,
      routeGen: 9,
    });
    expect(decideTarget({ ...event, event: 'approval' }, p, off).action).toBe('hold');
    expect(decideTarget({ ...event, event: 'post_tool' }, p, off).action).toBe('hold');
    expect(decideTarget({ ...event, harness: 'agy', session: 'b' }, p, off).action).toBe(
      'state-only'
    );
    expect(decideTarget({ ...event, session: 'unknown' }, p, off).action).toBe('drop');
    expect(decideTarget(event, p, { ...off, phoneConnected: true }).action).toBe('hold');
    expect(decideTarget(event, p, { phoneConnected: false }).action).toBe('hold');
    expect(decideTarget(event, { ...p, desiredRoute: 'pc' }, off).action).toBe('hold');
    expect(decideTarget(event, { ...p, route: 'phone' }, off).action).toBe('hold');
  });

  test('holds silently without local leakage when route=hold or phone is disconnected', () => {
    const phonePolicy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 8,
      avatarTarget: 'pc',
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });
    expect(decideTarget(inputA, phonePolicy, { phoneConnected: false })).toMatchObject({
      action: 'hold',
      shareState: true,
      playLocal: false,
      playRemote: false,
    });
    const holdPolicy = normalizeCompanionPolicy({ ...phonePolicy, route: 'hold' });
    expect(decideTarget(inputA, holdPolicy, { phoneConnected: true })).toMatchObject({
      action: 'hold',
      shareState: true,
      playLocal: false,
      playRemote: false,
    });
  });

  test('allows display-only local avatar with silent local audio when route=phone and avatarTarget=pc', () => {
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'phone',
      routeGen: 9,
      avatarTarget: 'pc',
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });
    expect(decideTarget(inputA, policy, { phoneConnected: true })).toMatchObject({
      action: 'remote-audio',
      playLocal: false,
      playRemote: true,
      showLocalAvatar: true,
      showRemoteAvatar: false,
    });
  });

  test('routes both-audio to local and remote, degrading remote cleanly when disconnected', () => {
    const policy = normalizeCompanionPolicy({
      enabled: true,
      route: 'both',
      routeGen: 10,
      avatarTarget: 'both',
      sharedSessions: ['agy:a'],
      selectedSession: 'agy:a',
    });
    expect(decideTarget(inputA, policy, { phoneConnected: true })).toMatchObject({
      action: 'both-audio',
      playLocal: true,
      playRemote: true,
      showLocalAvatar: true,
      showRemoteAvatar: true,
    });
    expect(decideTarget(inputA, policy, { phoneConnected: false })).toMatchObject({
      action: 'both-audio',
      playLocal: true,
      playRemote: false,
      showLocalAvatar: true,
      showRemoteAvatar: false,
    });
  });
});
