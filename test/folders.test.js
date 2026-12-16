import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { openModelsFolder } from '../src/main/folders.js';
import { fresh } from './support.js';

describe('openModelsFolder', () => {
  it('creates the models folder and opens it in the OS file manager', async () => {
    const dir = fresh();
    const shell = { openPath: vi.fn(async () => '') };
    await expect(openModelsFolder(shell, { env: { ECHAN_HOME: dir } })).resolves.toBeUndefined();
    const models = path.join(path.resolve(dir), 'models');
    expect(shell.openPath).toHaveBeenCalledWith(models);
    expect(statSync(models).isDirectory()).toBe(true);
  });

  it('rejects when the folder cannot be created or opened', async () => {
    const dir = fresh();
    const home = path.join(dir, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, 'models'), 'not a folder');
    const shell = { openPath: vi.fn(async () => '') };
    await expect(openModelsFolder(shell, { env: { ECHAN_HOME: home } })).rejects.toThrow();
    expect(shell.openPath).not.toHaveBeenCalled();

    const bad = { openPath: vi.fn(async () => 'no file manager') };
    await expect(openModelsFolder(bad, { env: { ECHAN_HOME: fresh() } })).rejects.toThrow(
      /no file manager/
    );
  });
});
