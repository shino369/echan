// Listen on a private endpoint: a Unix socket (folder 0700, socket 0600 from the first moment) or
// a Windows named pipe. Shared by the app's control server and the daemon.
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

/** Someone already answers on the endpoint. */
export class AlreadyRunningError extends Error {}

/** @param {string} socketPath */
export function isLive(socketPath) {
  return new Promise((resolve) => {
    const socket = net.connect(socketPath);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

/**
 * @param {import('node:net').Server} server
 * @param {string} socketPath
 * @param {string} who named in the error when the endpoint is taken
 */
export async function listenPrivate(server, socketPath, who) {
  const pipe = socketPath.startsWith('\\\\.\\pipe\\');
  /* c8 ignore next 8 -- named pipes are Windows only */
  if (!pipe) {
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(socketPath), 0o700);
    if (existsSync(socketPath)) {
      if (await isLive(socketPath)) {
        throw new AlreadyRunningError(`${who} is already running on ${socketPath}`);
      }
      unlinkSync(socketPath);
    }
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    // The socket is created inside listen(): a tight umask keeps it private from the first moment.
    const umask = pipe ? null : process.umask(0o177);
    try {
      server.listen(socketPath, () => resolve(undefined));
    } finally {
      if (umask !== null) process.umask(umask);
    }
  });
  /* c8 ignore next */
  if (!pipe) chmodSync(socketPath, 0o600);
}
