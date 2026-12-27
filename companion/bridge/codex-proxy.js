// Codex's local proxy carries WebSocket bytes over stdio. Do not open a network
// listener, start a daemon, or pass any phone-supplied values to the executable.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { Duplex } from 'node:stream';
import { WebSocket } from 'ws';

/**
 * @typedef {{call:(method:string, params:object)=>Promise<any>,close:()=>void}} CodexRpc
 * @param {Duplex} pipe
 * @param {()=>void} dispose
 * @param {()=>void} disconnected
 * @param {number} [timeoutMs]
 * @param {AbortSignal} [signal]
 * @returns {Promise<CodexRpc>}
 */
export async function connectProxy(pipe, dispose, disconnected, timeoutMs = 3000, signal) {
  // The URL supplies the Upgrade header only. createConnection always returns
  // the private stdio stream, including on Windows with a .cmd launcher.
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => /** @type {import('node:net').Socket} */ (pipe),
    handshakeTimeout: timeoutMs,
    maxPayload: 2 * 1024 * 1024,
    perMessageDeflate: false,
  });
  let id = 0;
  let stopped = false;
  // Child stdio does not implement net.Socket.setTimeout.
  const handshake = setTimeout(close, timeoutMs);
  /** @type {Map<number,{resolve:(data:any)=>void,reject:(reason:Error)=>void,timer:ReturnType<typeof setTimeout>}>} */
  const pending = new Map();
  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(handshake);
    signal?.removeEventListener('abort', close);
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error('Codex connection closed'));
    }
    pending.clear();
    ws.terminate();
    pipe.destroy();
    dispose();
    disconnected();
  }
  ws.on('error', close);
  ws.on('close', close);
  pipe.on('error', close);
  ws.on('message', (data) => {
    let reply;
    try {
      reply = JSON.parse(data.toString());
    } catch {
      close();
      return;
    }
    // This connection accepts RPC replies only, never server requests or approvals.
    if (!reply || reply.method !== undefined) return;
    const p = pending.get(reply.id);
    if (!p) return;
    pending.delete(reply.id);
    clearTimeout(p.timer);
    if (reply.error) p.reject(Error('Codex request rejected'));
    else p.resolve(reply.result);
  });
  /** @type {CodexRpc['call']} */
  function call(method, params) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN || stopped)
        return reject(Error('Codex connection closed'));
      const key = ++id;
      pending.set(key, { resolve, reject, timer: setTimeout(close, timeoutMs) });
      ws.send(JSON.stringify({ method, id: key, params }));
    });
  }
  try {
    const opened = once(ws, 'open');
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) close();
    await opened;
    clearTimeout(handshake);
    await call('initialize', {
      clientInfo: { name: 'echan_companion', title: 'E-chan Companion', version: '1' },
    });
    ws.send(JSON.stringify({ method: 'initialized' }));
    return { call, close };
  } catch (error) {
    close();
    throw error;
  }
}

/** @param {()=>void} disconnected @param {AbortSignal} [signal] */
export function openProxy(disconnected, signal) {
  const win = process.platform === 'win32';
  const child = spawn(
    win ? 'cmd.exe' : 'codex',
    win ? ['/d', '/c', 'codex app-server proxy'] : ['app-server', 'proxy'],
    {
      cwd: path.dirname(process.execPath),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  );
  // Node accepts a Node stream pair here, while @types/node declares a Web stream pair.
  /** @type {unknown} */
  const pair = { readable: child.stdout, writable: child.stdin };
  const pipe = Duplex.from(/** @type {Parameters<typeof Duplex.from>[0]} */ (pair));
  child.on('error', (error) => pipe.destroy(error));
  child.once('exit', () => pipe.destroy());
  return connectProxy(
    pipe,
    () => {
      child.stdin.end();
      child.kill();
    },
    disconnected,
    undefined,
    signal
  );
}
