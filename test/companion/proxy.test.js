import http from 'node:http';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { openCodex } from '../../companion/bridge/codex.js';
import { duplexPair } from 'node:stream';
import { test, expect, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { connectProxy } from '../../companion/bridge/codex-proxy.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

test.each(['error', 'exit'])('the local proxy fails closed on an early %s', async (kind) => {
  const [local, remote] = duplexPair();
  const child = Object.assign(new EventEmitter(), { stdin: local, stdout: local, kill: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(/** @type {any} */ (child));
  const closed = vi.fn();
  const target = openCodex('thread-not-a-command', closed);
  child.emit(kind, Error('missing'));
  await expect(target).rejects.toThrow();
  expect(closed).toHaveBeenCalledOnce();
  expect(child.kill).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenLastCalledWith(
    process.platform === 'win32' ? 'cmd.exe' : 'codex',
    process.platform === 'win32' ? ['/d', '/c', 'codex app-server proxy'] : ['app-server', 'proxy'],
    expect.objectContaining({ windowsHide: true })
  );
  remote.destroy();
});

/** @param {{blocked?:boolean,timeoutMs?:number}} [options] */
async function open({ blocked = false, timeoutMs = 500 } = {}) {
  const [local, remote] = duplexPair();
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const received = vi.fn();
  const closed = vi.fn();
  const dispose = vi.fn(() => remote.destroy());
  server.emit('connection', remote);
  wss.on('connection', (sock) => {
    sock.on('error', () => {});
    sock.on('message', (raw) => {
      const data = JSON.parse(raw.toString());
      received(data);
      if (data.method === 'initialize') {
        sock.send(
          JSON.stringify(
            blocked ? { id: data.id, error: { code: 500 } } : { id: data.id, result: {} }
          )
        );
      }
      if (data.method === 'test') {
        sock.send(JSON.stringify({ id: data.id, method: 'permission', params: {} }));
        sock.send(JSON.stringify({ method: 'ignored' }));
        sock.send(JSON.stringify({ id: 'unknown', result: true }));
        sock.send(JSON.stringify({ id: data.id, result: { answer: true } }));
      }
      if (data.method === 'malformed') sock.send('{');
      if (data.method === 'drop') sock.terminate();
      if (data.method === 'refuse')
        sock.send(JSON.stringify({ id: data.id, error: { message: 'private prompt' } }));
    });
  });
  const client = await connectProxy(local, dispose, closed, timeoutMs);
  return { client, received, closed, dispose };
}
test('connects over an existing private transport, never handles tools or logs server errors', async () => {
  const { client, received, closed, dispose } = await open();
  try {
    expect(await client.call('test', {})).toEqual({ answer: true });
    expect(received.mock.calls.map(([v]) => v.method)).toEqual([
      'initialize',
      'initialized',
      'test',
    ]);
    await expect(client.call('refuse', {})).rejects.toThrow('Codex request rejected');
  } finally {
    client.close();
    client.close();
  }
  expect(closed).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  await expect(client.call('test', {})).rejects.toThrow('closed');
});
test.each(['malformed', 'drop', 'no-answer'])(
  'closes, rejects pending input and never resends on %s',
  async (method) => {
    const { client, closed, dispose, received } = await open({ timeoutMs: 150 });
    await expect(client.call(method, {})).rejects.toThrow();
    expect(received.mock.calls.filter(([v]) => v.method === method)).toHaveLength(1);
    expect(closed).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  }
);
test('denied initialization closes the transport', async () => {
  await expect(open({ blocked: true })).rejects.toThrow();
});
test('broken transport before handshake is handled', async () => {
  const [socket, other] = duplexPair();
  const dispose = vi.fn(() => other.destroy());
  const result = connectProxy(socket, dispose, () => {}, 500);
  socket.destroy(Error('missing CLI'));
  await expect(result).rejects.toThrow();
  expect(dispose).toHaveBeenCalledOnce();
});

test('a silent private duplex has a finite upgrade deadline', async () => {
  const [local, remote] = duplexPair();
  remote.resume();
  const dispose = vi.fn(() => remote.destroy());
  const closed = vi.fn();
  const result = connectProxy(local, dispose, closed, 50);
  const rejected = expect(result).rejects.toThrow();
  const rescue = setTimeout(() => local.destroy(Error('rescue')), 650);
  try {
    await new Promise((r) => setTimeout(r, 200));
    expect(dispose).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    clearTimeout(rescue);
    local.destroy(Error('end test'));
    await rejected;
  }
});
