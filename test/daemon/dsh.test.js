import { describe, expect, it, vi } from 'vitest';
import { observe } from '../../hooks/echan/dsh.js';
import { toHookInput } from '../../src/daemon/events.js';

const route = { profile: 'web', provider: 'local', model: 'qwen' };
function setup() {
  const send = vi.fn();
  const on = vi.fn();
  observe({ get: () => ({ name: 'web' }), on }, send);
  const listener = on.mock.calls.find(([name]) => name === 'session/event')?.[1];
  const session = { header: { id: 'primary' } };
  /** @param {string} type @param {object} data @param {typeof session} [target] */
  function emit(type, data, target = session) {
    listener(target, { type, data: { turn: 1, step: 1, ...data } });
  }
  return { send, emit };
}

describe('native DSH observer', () => {
  it('forwards only visible text and the actual route at turn completion', () => {
    const { emit, send } = setup();
    emit('assistant/message', {
      message: {
        source: { ...route, private: 'hidden' },
        content: [
          { type: 'reasoning', text: 'internal' },
          { type: 'text', text: 'できた' },
          { type: 'text', text: 'よ。' },
        ],
      },
    });
    expect(send).not.toHaveBeenCalled();
    emit('turn/end', { reason: { kind: 'completed' } });
    expect(send).toHaveBeenCalledOnce();
    expect(toHookInput(send.mock.calls[0][0])).toEqual({
      harness: 'dsh',
      event: 'stop',
      session: 'primary',
      raw: {
        session_id: 'primary',
        dsh_native: true,
        last_assistant_message: 'できたよ。',
        dsh_model: route,
      },
    });
  });
});

it('forwards DSH approval requests with the tool name and delegates to the prompt', async () => {
  const send = vi.fn();
  const on = vi.fn();
  observe({ get: () => ({ name: 'web' }), on }, send);
  const call = on.mock.calls.find(([name]) => name === 'approval/request');
  expect(call?.[2]).toEqual({ prepend: true });
  const listener = call?.[1];
  const next = vi.fn(async () => 'unavailable');
  await expect(
    listener({ toolName: 'bash', agent: { session: { id: 'primary' } } }, next)
  ).resolves.toBe('unavailable');
  expect(next).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toEqual({
    harness: 'dsh',
    event: 'approval',
    payload: { session_id: 'primary', tool_name: 'bash' },
  });
  expect(toHookInput(send.mock.calls[0][0])).toMatchObject({
    harness: 'dsh',
    event: 'approval',
    session: 'primary',
    raw: { session_id: 'primary', tool_name: 'bash' },
  });
});

it('still delegates an approval when the request is bare or the notify fails', async () => {
  const send = vi.fn(
    /** @param {unknown} _body */ (_body) => {
      throw new Error('daemon down');
    }
  );
  const on = vi.fn();
  observe({ get: () => ({ name: 'web' }), on }, send);
  const listener = on.mock.calls.find(([name]) => name === 'approval/request')?.[1];
  const next = vi.fn(async () => 'allowed-once');
  await expect(listener({}, next)).resolves.toBe('allowed-once');
  expect(next).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toEqual({
    harness: 'dsh',
    event: 'approval',
    payload: {},
  });
});

it('keeps progress with the requesting step, without sending arguments or tool output', () => {
  const { emit, send } = setup();
  emit('assistant/message', {
    message: {
      source: route,
      content: [
        { type: 'text', text: '確認するね。' },
        { type: 'tool-call', id: 'a' },
      ],
    },
  });
  emit('tool/call', { callId: 'a', arguments: 'private' });
  emit('tool/result', { message: { toolCallId: 'a', isError: true, content: ['private'] } });
  emit('tool/result', { step: 2, message: { toolCallId: 'b' } });
  emit('turn/end', { reason: { kind: 'completed' } });
  expect(send.mock.calls.map(([body]) => body)).toEqual([
    { harness: 'dsh', event: 'pre_tool', payload: { session_id: 'primary', dsh_native: true } },
    {
      harness: 'dsh',
      event: 'post_tool',
      payload: {
        session_id: 'primary',
        dsh_native: true,
        tool_response: { is_error: true },
        last_assistant_message: '確認するね。',
        dsh_model: route,
      },
    },
    {
      harness: 'dsh',
      event: 'post_tool',
      payload: { session_id: 'primary', dsh_native: true, tool_response: { is_error: false } },
    },
  ]);
});

it('isolates turns and sessions and skips interrupted, child and aborted replies', () => {
  const { emit, send } = setup();
  const message = { source: route, content: [{ type: 'text', text: 'reply' }] };
  const completed = { reason: { kind: 'completed' } };
  for (const origin of ['subagent', 'side']) {
    const session = { header: { id: 'child', origin } };
    emit('assistant/message', { message }, session);
    emit('turn/end', completed, session);
  }
  emit('assistant/message', { message });
  emit('turn/end', { reason: { kind: 'aborted' } });
  emit('turn/end', completed);
  emit('assistant/message', { message, interrupted: true });
  emit('turn/end', completed);
  emit('assistant/message', { message });
  emit('turn/end', { ...completed, turn: 2 });
  emit('assistant/message', { message });
  emit('turn/end', completed, { header: { id: 'another' } });
  expect(send).not.toHaveBeenCalled();
  emit('turn/end', completed);
  expect(send).toHaveBeenCalledOnce();
});
