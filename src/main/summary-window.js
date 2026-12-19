import { BrowserWindow, dialog } from 'electron';
import { fileURLToPath } from 'node:url';
import { settingsPath } from '../shared/paths.js';
import { readSummary, saveSummary } from './summary.js';

/** @type {BrowserWindow | null} */
let editor = null;

/** @param {boolean} hidden */
export function openSummarySettings(hidden) {
  if (editor && !editor.isDestroyed()) {
    if (editor.isMinimized()) editor.restore();
    if (!editor.isVisible()) {
      if (hidden) editor.showInactive();
      else editor.show();
    }
    editor.focus();
    return;
  }
  const file = settingsPath();
  const win = new BrowserWindow({
    title: 'Summary settings',
    width: 740,
    height: 650,
    minWidth: 600,
    minHeight: 420,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#faf8fb',
    webPreferences: {
      preload: fileURLToPath(new URL('../preload/summary.cjs', import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  editor = win;
  win.once('closed', () => {
    if (editor === win) editor = null;
  });
  if (hidden) win.setOpacity(0);
  // On Windows a native menu is still closing when its click handler runs, and the
  // first show() of a window created there can be ignored. Retry until it is visible.
  let shown = false;
  let attempts = 0;
  const show = () => {
    if (win.isDestroyed() || shown) return;
    if (hidden) win.showInactive();
    else win.show();
    if (win.isVisible()) {
      shown = true;
      if (!hidden) win.focus();
    } else if (attempts++ < 40) setTimeout(show, 50);
  };
  win.once('ready-to-show', show);
  win.webContents.once('did-finish-load', () => setTimeout(show, 0));
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  // These handlers belong to this window alone. The avatar can load third-party rigs.
  /** @type {ReturnType<typeof readSummary> | undefined} */
  let initial;
  contents.ipc.handle('summary:read', () => {
    try {
      initial = readSummary(file);
      return { settings: initial };
    } catch (error) {
      return { error: /** @type {Error} */ (error).message };
    }
  });
  contents.ipc.handle('summary:save', (_event, draft) => {
    if (!initial) return 'Reopen summary settings and try again.';
    try {
      saveSummary(file, initial, draft);
      initial = undefined;
      return null;
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
  });
  win.loadURL('echan://app/renderer/summary.html').catch(() => {
    if (win.isDestroyed()) return;
    win.close();
    if (!hidden) dialog.showErrorBox('Summary settings', 'Could not load the settings window.');
  });
}
