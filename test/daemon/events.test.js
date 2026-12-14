import { describe, expect, it } from 'vitest';
import { toHookInput } from '../../src/daemon/events.js';

describe('toHookInput', () => {
  it('passes kyoten dispatcher payloads through', () => {
    const payload = { event: 'stop', harness: 'codex', session: 's1', raw: { a: 1 }, cwd: '/x' };
    expect(toHookInput({ payload })).toEqual({
      event: 'stop',
      harness: 'codex',
      session: 's1',
      raw: { a: 1 },
    });
    expect(toHookInput({ payload: { ...payload, session: 3 } })?.session).toBeNull();
  });

  it('maps each CLI hook name to an event', () => {
    const cases = [
      ['Stop', 'stop'],
      ['PostToolUse', 'post_tool'],
      ['PreToolUse', 'pre_tool'],
    ];
    for (const [name, event] of cases) {
      expect(
        toHookInput({ harness: 'claude', payload: { hook_event_name: name, session_id: 'x' } })
      ).toEqual({
        event,
        harness: 'claude',
        session: 'x',
        raw: { hook_event_name: name, session_id: 'x' },
      });
    }
    expect(
      toHookInput({
        harness: 'agy',
        payload: { hookEventName: 'PostInvocation', conversationId: 'c' },
      })
    ).toMatchObject({ event: 'post_tool', harness: 'agy', session: 'c' });
    expect(
      toHookInput({ harness: 'agy', payload: { hookEventName: 'PreInvocation' } })?.event
    ).toBe('pre_tool');
  });

  it('prefers the event the installer passed', () => {
    expect(
      toHookInput({ harness: 'codex', event: 'stop', payload: { hook_event_name: 'PostToolUse' } })
        ?.event
    ).toBe('stop');
  });

  it('treats an unnamed agy call as the end of the turn, as kyoten-voice did', () => {
    expect(toHookInput({ harness: 'agy', payload: {} })?.event).toBe('stop');
  });

  it('defaults the harness to claude', () => {
    expect(toHookInput({ harness: 'vim', payload: { hook_event_name: 'Stop' } })?.harness).toBe(
      'claude'
    );
  });

  it('refuses what is not a hook event', () => {
    expect(toHookInput(null)).toBeNull();
    expect(toHookInput({ payload: [] })).toBeNull();
    expect(
      toHookInput({ harness: 'claude', payload: { hook_event_name: 'Notification' } })
    ).toBeNull();
    expect(toHookInput({ harness: 'claude', payload: { hook_event_name: 'toString' } })).toBeNull();
    expect(toHookInput({ harness: 'claude', payload: {} })).toBeNull();
  });
});
