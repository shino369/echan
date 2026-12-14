// Listen on a private endpoint: a Unix socket (folder 0700, socket 0600 from the first moment) or
// a Windows named pipe. Shared by the app's control server and the daemon.
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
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
  /* c8 ignore next 11 -- Unix socket preparation; Windows uses named pipes */
  if (!pipe) {
    mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
    chmodSync(path.dirname(socketPath), 0o700);
    const stat = lstatSync(socketPath, { throwIfNoEntry: false });
    if (stat) {
      if (await isLive(socketPath)) {
        throw new AlreadyRunningError(`${who} is already running on ${socketPath}`);
      }
      unlinkSync(socketPath);
    }
  }
  await new Promise((resolve, reject) => {
    /** @param {NodeJS.ErrnoException} error */
    const onError = (error) => {
      reject(
        error.code === 'EADDRINUSE'
          ? new AlreadyRunningError(`${who} is already running on ${socketPath}`)
          : error
      );
    };
    server.once('error', onError);
    // The socket is created inside listen(): a tight umask keeps it private from the first moment.
    /* c8 ignore next -- umask applies to Unix domain sockets, not Windows named pipes */
    const umask = pipe ? null : process.umask(0o177);
    try {
      server.listen(socketPath, () => {
        server.off('error', onError);
        resolve(undefined);
      });
    } finally {
      /* c8 ignore next */
      if (umask !== null) process.umask(umask);
    }
  });
  /* c8 ignore next */
  if (!pipe) chmodSync(socketPath, 0o600);
}
