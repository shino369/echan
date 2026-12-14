// Electron main process: one transparent, always-on-top window that shows the avatar.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, protocol, screen, session } from 'electron';
import { resolveAsset } from '../shared/assets.js';
import { dataDir, modelDir } from '../shared/paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RENDERER_DIR = path.join(HERE, '..', 'renderer');
const PRELOAD = path.join(HERE, '..', 'preload', 'preload.cjs');
const E2E = process.env.ECHAN_E2E === '1';

/** Window size in logical pixels: a 9:16 avatar area plus room above for the dialogue box. */
export const WINDOW = { width: 480, height: 760, margin: 16 };

protocol.registerSchemesAsPrivileged([
  { scheme: 'echan', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
app.setPath('userData', dataDir());

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(start);
}

function start() {
  const roots = { appDir: RENDERER_DIR, modelDir: process.env.ECHAN_MODEL || modelDir() };
  protocol.handle('echan', async (request) => {
    const asset = resolveAsset(request.url, roots);
    if (!asset) return new Response('Not found', { status: 404 });
    try {
      return new Response(await readFile(asset.file), { headers: { 'content-type': asset.type } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  // The avatar needs no camera, microphone, notifications, or other permissions.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false)
  );

  const { workArea } = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    width: WINDOW.width,
    height: WINDOW.height,
    x: workArea.x + workArea.width - WINDOW.width - WINDOW.margin,
    y: workArea.y + workArea.height - WINDOW.height,
    transparent: true,
    backgroundColor: '#00000000',
    frame: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: PRELOAD,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true);
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('ready-to-show', () => (E2E ? win.showInactive() : win.show()));
  win.loadURL('echan://app/index.html' + (E2E ? '?e2e=1' : ''));
  app.on('second-instance', () => win.show());
}

app.on('window-all-closed', () => app.quit());
