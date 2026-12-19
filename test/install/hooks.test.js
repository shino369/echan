import { describe, expect, it } from 'vitest';
import {
  addAgy,
  addClaude,
  AGY_TOOLS,
  hookCommand,
  withoutAgy,
  withoutClaude,
} from '../../install/hooks.js';

const ours = hookCommand('/clone', 'claude', 'stop');
const theirs = { type: 'command', command: 'node guard.js', timeout: 5 };

describe('hookCommand', () => {
  it('quotes the hook path and names the harness and event', () => {
    expect(hookCommand('/a b/echan', 'codex', 'pre_tool')).toBe(
      'node "/a b/echan/hooks/echan/hook.js" --harness codex --event pre_tool'
    );
    expect(hookCommand('/clone', 'claude', 'approval')).toBe(
      'node "/clone/hooks/echan/hook.js" --harness claude --event approval'
    );
    expect(hookCommand('/clone', 'codex', 'approval')).toBe(
      'node "/clone/hooks/echan/hook.js" --harness codex --event approval'
    );
  });
});

describe('Claude-format configs', () => {
  it('add one group per event and keep everything else', () => {
    const config = { model: 'x', hooks: { Stop: [{ hooks: [theirs] }] } };
    const next = addClaude(config, [
      { event: 'stop', name: 'Stop', command: ours },
      { event: 'pre_tool', name: 'PreToolUse', command: 'p' },
    ]);
    expect(next).toEqual({
      model: 'x',
      hooks: {
        Stop: [{ hooks: [theirs] }, { hooks: [{ type: 'command', command: ours, timeout: 5 }] }],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'p', timeout: 5 }] }],
      },
    });
    expect(addClaude({ hooks: [] }, [])).toEqual({ hooks: {} });
  });

  it('remove only echan commands, wherever the clone was, and drop what is left empty', () => {
    const config = {
      permissions: { allow: [] },
      hooks: {
        Stop: [
          {
            hooks: [
              theirs,
              {
                type: 'command',
                command: 'node "C:\\old\\hooks\\echan\\hook.js" --harness claude',
              },
            ],
          },
          { hooks: [{ type: 'command', command: ours }] },
        ],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: ours }] }],
        Odd: 'not a list',
        Mixed: ['text', { hooks: 'x' }],
      },
    };
    const { config: next, removed } = withoutClaude(config);
    expect(removed).toBe(3);
    expect(next).toEqual({
      permissions: { allow: [] },
      hooks: { Stop: [{ hooks: [theirs] }], Odd: 'not a list', Mixed: ['text', { hooks: 'x' }] },
    });
    expect(withoutClaude({ hooks: { Stop: [{ hooks: [{ command: ours }] }] } }).config).toEqual({});
    expect(withoutClaude(null)).toEqual({ config: {}, removed: 0 });
    expect(withoutClaude({ a: 1 })).toEqual({ config: { a: 1 }, removed: 0 });
  });
});

describe('agy configs', () => {
  it('write one echan group, with the tool matcher on PreToolUse', () => {
    const next = addAgy({ memory: { PreInvocation: [theirs] } }, [
      { event: 'stop', name: 'Stop', command: 's' },
      { event: 'post_tool', name: 'PostInvocation', command: 'p' },
      { event: 'pre_tool', name: 'PreToolUse', command: 't' },
    ]);
    expect(next).toEqual({
      memory: { PreInvocation: [theirs] },
      echan: {
        Stop: [{ type: 'command', command: 's', timeout: 5 }],
        PostInvocation: [{ type: 'command', command: 'p', timeout: 5 }],
        PreToolUse: [
          { matcher: AGY_TOOLS, hooks: [{ type: 'command', command: 't', timeout: 5 }] },
        ],
      },
    });
  });

  it('remove the echan group and stray echan commands in other groups', () => {
    const config = {
      echan: {
        Stop: [{ command: ours }],
        PreToolUse: [{ matcher: 'x', hooks: [{ command: ours }] }],
      },
      memory: { PreInvocation: [theirs, { command: ours }], Odd: 1 },
      guard: { PreToolUse: [{ matcher: 'x', hooks: [{ command: ours }] }] },
      flag: true,
    };
    const { config: next, removed } = withoutAgy(config);
    expect(removed).toBe(4);
    expect(next).toEqual({ memory: { PreInvocation: [theirs], Odd: 1 }, flag: true });
    expect(withoutAgy(null)).toEqual({ config: {}, removed: 0 });
  });

  it('keeps sibling user hooks sharing a matcher object in agy configs', () => {
    const config = {
      custom: { PreToolUse: [{ matcher: 'x', hooks: [theirs, { command: ours }] }] },
    };
    const { config: next, removed } = withoutAgy(config);
    expect(removed).toBe(1);
    expect(next).toEqual({ custom: { PreToolUse: [{ matcher: 'x', hooks: [theirs] }] } });
  });

  it('refuses shell metacharacters and invalid harness/event in hookCommand', () => {
    expect(() => hookCommand('/bad/$(id)', 'claude', 'stop')).toThrow(/unsafe shell/);
    expect(() => hookCommand('/clone', 'unknown', 'stop')).toThrow(/unknown harness/);
    expect(() => hookCommand('/clone', 'claude', 'bad')).toThrow(/unknown hook event/);
  });
});
