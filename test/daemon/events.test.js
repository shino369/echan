import { describe, expect, it } from 'vitest';
import { toHookInput } from '../../src/daemon/events.js';
import { hookCommand } from '../../install/hooks.js';
import { envelope } from '../../hooks/echan/hook.js';
import { progressOf } from '../../src/voice/hook.js';

describe('toHookInput', () => {
  it('recognizes DSH replies and progress through the installed Claude bridge', () => {
    for (const event of ['stop', 'post_tool']) {
      const argv = hookCommand('/clone', 'claude', event).split(' ');
      for (const fields of [
        { dsh_model: { profile: 'web', provider: 'local', model: 'qwen' } },
        { transcript_path: '' },
      ]) {
        const input = toHookInput(
          envelope({ ...fields, last_assistant_message: 'テストだよ。', session_id: 'local' }, argv)
        );
        expect(input).toMatchObject({ harness: 'dsh', event });
        if (input && event === 'post_tool') expect(progressOf(input)?.text).toBe('テストだよ。');
      }
    }
  });
  it('passes kyoten dispatcher payloads through', () => {
    const payload = { event: 'stop', harness: 'codex', session: 's1', raw: { a: 1 }, cwd: '/x' };
    expect(toHookInput({ payload })).toEqual({
      event: 'stop',
      harness: 'codex',
      session: 's1',
      raw: { a: 1 },
    });
    expect(toHookInput({ payload: { ...payload, session: 3 } })?.session).toBeNull();
    expect(
      toHookInput({
        payload: {
          event: 'approval',
          harness: 'claude',
          session: 's1',
          raw: { hook_event_name: 'PermissionRequest', tool_name: 'Bash' },
        },
      })
    ).toMatchObject({ event: 'approval', harness: 'claude', session: 's1' });
  });

  it('maps each CLI hook name to an event', () => {
    const cases = [
      ['Stop', 'stop'],
      ['PostToolUse', 'post_tool'],
      ['PreToolUse', 'pre_tool'],
      ['PermissionRequest', 'approval'],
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
    expect(
      toHookInput({
        harness: 'codex',
        payload: { hook_event_name: 'PermissionRequest', session_id: 'x', tool_name: 'Bash' },
      })
    ).toMatchObject({ event: 'approval', harness: 'codex', session: 'x' });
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
