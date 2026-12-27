// A child app server is a client of Codex's persisted queue. Unlike the CLI
// proxy, it has no access to the Desktop's foreground turn or approvals.
import { spawn } from 'node:child_process';
import path from 'node:path';

const MAX_LINE = 2 * 1024 * 1024;

/**
 * @param {()=>void} disconnected
 * @param {AbortSignal} [signal]
 * @param {number} [timeout]
 * @returns {Promise<import('./codex-proxy.js').CodexRpc>}
 */
export async function openStdio(disconnected, signal, timeout = 4000) {
  const win = process.platform === 'win32';
  const child = spawn(
    win ? 'cmd.exe' : 'codex',
    win ? ['/d', '/c', 'codex app-server --stdio'] : ['app-server', '--stdio'],
    {
      cwd: path.dirname(process.execPath),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  );
  /** @type {Map<number,{resolve:(value:any)=>void,reject:(e:Error)=>void,timer:ReturnType<typeof setTimeout>}>} */
  const pending = new Map();
  let stopped = false,
    serial = 0,
    buffer = '';
  function close() {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener('abort', close);
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error('Codex connection closed'));
    }
    pending.clear();
    child.stdin.end();
    child.kill();
    disconnected();
  }
  child.on('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.on('end', close);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf('\n')) !== -1) {
      if (i > MAX_LINE) return close();
      let reply;
      try {
        reply = JSON.parse(buffer.slice(0, i));
      } catch {
        return close();
      }
      buffer = buffer.slice(i + 1);
      if (!reply || reply.method !== undefined) continue;
      const p = pending.get(reply.id);
      if (!p) continue;
      clearTimeout(p.timer);
      pending.delete(reply.id);
      if (reply.error) p.reject(Error('Codex request rejected'));
      else p.resolve(reply.result);
    }
    if (buffer.length > MAX_LINE) close();
  });
  /** @type {import('./codex-proxy.js').CodexRpc['call']} */
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      if (stopped) return reject(Error('Codex connection closed'));
      const id = ++serial;
      pending.set(id, { resolve, reject, timer: setTimeout(close, timeout) });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  try {
    await call('initialize', {
      clientInfo: { name: 'echan_companion', version: '1' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    return { call, close };
  } catch (error) {
    close();
    throw error;
  }
}
