import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, test, vi } from 'vitest';
import { openStdio } from '../../companion/bridge/codex-stdio.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
function server(init = true) {
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const closed = vi.fn();
  const seen = vi.fn();
  stdin.on('data', (raw) => {
    const msg = JSON.parse(raw.toString());
    seen(msg.method);
    const { id } = msg;
    if (msg.method === 'initialize' && init) {
      expect(msg.params.capabilities.experimentalApi).toBe(true);
      stdout.write(JSON.stringify({ id, result: {} }) + '\n');
    }
    if (msg.method === 'read') {
      stdout.write(
        JSON.stringify({ id, method: 'approval/request' }) +
          '\n' +
          JSON.stringify({ id: 999, result: 1 }) +
          '\n'
      );
      const buf = Buffer.from(JSON.stringify({ id, result: '正常' }) + '\n');
      stdout.write(buf.subarray(0, buf.length - 5));
      stdout.write(buf.subarray(buf.length - 5));
    }
    if (msg.method === 'refused')
      stdout.write(JSON.stringify({ id, error: { message: 'private test input' } }) + '\n');
  });
  return { child, closed, seen };
}
test('fixed local command, private stdio, bounded responses, no tool approvals or server text in errors', async () => {
  const { child, closed, seen } = server();
  const rpc = await openStdio(closed);
  expect(await rpc.call('read', {})).toBe('正常');
  expect(seen.mock.calls.flat()).toEqual(['initialize', 'initialized', 'read']);
  expect(spawn).toHaveBeenCalledWith(
    process.platform === 'win32' ? 'cmd.exe' : 'codex',
    process.platform === 'win32'
      ? ['/d', '/c', 'codex app-server --stdio']
      : ['app-server', '--stdio'],
    expect.objectContaining({ windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  );
  await expect(rpc.call('refused', {})).rejects.toThrow(/^Codex request rejected$/);
  rpc.close();
  rpc.close();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
  await expect(rpc.call('read', {})).rejects.toThrow();
});
test.each(['exit', 'error', 'abort', 'timeout', 'malformed', 'oversize', 'eof', 'pipe'])(
  'fails closed on %s and releases every pending request',
  async (kind) => {
    const { child, closed } = server();
    const ctl = new AbortController();
    const rpc = await openStdio(closed, ctl.signal, 80);
    const pending = rpc.call('waiting', {});
    if (kind === 'abort') ctl.abort();
    if (kind === 'malformed') child.stdout.write('not json\n');
    if (kind === 'oversize') child.stdout.write('x'.repeat(2100000));
    if (kind === 'exit' || kind === 'error') child.emit(kind);
    if (kind === 'pipe') child.stdin.emit('error', Error('closed'));
    if (kind === 'eof') child.stdout.end();
    await expect(pending).rejects.toThrow();
    expect(closed).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
  }
);
test('failed or pre-cancelled initialization cannot create a grant', async () => {
  const { closed } = server(false);
  await expect(openStdio(closed, AbortSignal.abort())).rejects.toThrow();
  const next = server(false);
  await expect(openStdio(next.closed, undefined, 15)).rejects.toThrow();
});
