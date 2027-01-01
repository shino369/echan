#!/usr/bin/env node
// Standalone companion bridge process: `node companion/bridge/main.js [--port <n>] [--https-port <n>] [--serve]`
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fileLog } from '../../src/daemon/main.js';
import {
  companionDevicesPath,
  companionPath,
  companionSocketPath,
  dataDir,
  ensureCompanionAuthToken,
  modelDir,
} from '../../src/shared/paths.js';
import { startCompanionBridge } from './bridge.js';
import { mountServePort, unmountServePort } from './serve.js';

/* c8 ignore start -- standalone process entry point */
async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      port: { type: 'string', default: '0' },
      'https-port': { type: 'string', default: '8444' },
      'public-origin': { type: 'string' },
      serve: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const dir = dataDir();
  const token = ensureCompanionAuthToken();
  const log = fileLog(path.join(dir, 'companion.log'));
  const port = Number(values.port) || 0;
  const httpsPort = Number(values['https-port']) || 8444;
  let mountedServe = false;
  /** @type {Awaited<ReturnType<typeof startCompanionBridge>> | null} */
  let bridge = null;

  const shutdown = async () => {
    if (mountedServe) {
      unmountServePort({ httpsPort });
      mountedServe = false;
    }
    await bridge?.close();
    process.exit(0);
  };

  bridge = await startCompanionBridge({
    policyFile: companionPath(),
    devicesFile: companionDevicesPath(),
    ipcSocketPath: companionSocketPath({ token }),
    ipcToken: token,
    modelDir: modelDir(),
    port,
    publicOrigin: values['public-origin'] ?? null,
    secureCookie: Boolean(values.serve || values['public-origin']?.startsWith('https://')),
    log,
    onExit: () => void shutdown(),
  });

  if (values.serve) {
    const mounted = mountServePort({ httpsPort, localPort: bridge.port });
    if (!mounted.ok) {
      log(`companion serve mount failed: ${mounted.error}`);
      await bridge.close();
      process.exit(1);
    }
    mountedServe = true;
    const derivedOrigin = values['public-origin'] ?? mounted.origin;
    if (!derivedOrigin) {
      log(
        'companion serve mount succeeded, but public HTTPS origin could not be detected; pass --public-origin'
      );
      unmountServePort({ httpsPort });
      mountedServe = false;
      await bridge.close();
      process.exit(1);
    }
    bridge.setPublicOrigin(derivedOrigin);
    log(`companion serve mounted on :${httpsPort} -> 127.0.0.1:${bridge.port} (${derivedOrigin})`);
  }

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  log(`companion bridge started (pid ${process.pid}, port ${bridge.port})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
/* c8 ignore stop */
