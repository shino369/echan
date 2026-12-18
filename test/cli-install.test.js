import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main } from '../cli/echan.js';
import { setup } from '../cli/setup.js';
import { captureIo, fresh } from './support.js';

/** @param {Record<string, unknown>} [over] */
function io(over = {}) {
  const home = fresh();
  const cwd = fresh();
  const t = captureIo({
    home,
    cwd,
    env: {},
    root: path.resolve('.'),
    installFile: path.join(home, 'install.json'),
    ...over,
  });
  return { ...t, home, cwd };
}

/**
 * A fake Electron package in [root]; with [installed], it has the downloaded binary marker.
 * @param {string} root @param {boolean} [installed]
 */
function fakeElectron(root, installed = true) {
  const pkg = path.join(root, 'node_modules', 'electron');
  const entry = path.join(pkg, 'index.js');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(entry, '');
  if (installed) writeFileSync(path.join(pkg, 'path.txt'), 'electron.exe');
  return entry;
}

describe('echan install', () => {
  it('installs for the CLIs it finds, at the scope given', async () => {
    const t = io();
    mkdirSync(path.join(t.home, '.claude'));
    mkdirSync(path.join(t.home, '.codex'));
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/^claude: .*\.claude[\\/]settings\.json updated; skill copied to /);
    expect(t.out[1]).toMatch(/^codex: .*hooks\.json updated/);
    expect(t.out[2]).toMatch(/\/hooks/);
    expect(JSON.parse(readFileSync(t.deps.installFile, 'utf8')).clone).toBe(path.resolve('.'));
    t.out.length = 0;
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/settings\.json unchanged/);
  });

  it('asks for the scope when it is not given, and names the project', async () => {
    const t = io();
    const ask = vi.fn(async () => 'Project');
    expect(await main(['install', '--harness', 'claude,agy'], { ...t.deps, ask })).toBe(0);
    expect(/** @type {any} */ (ask).mock.calls[0][0]).toContain(`only ${t.cwd} (project)`);
    expect(readFileSync(path.join(t.cwd, '.claude', 'settings.local.json'), 'utf8')).toContain(
      '--event stop'
    );
    const g = io();
    mkdirSync(path.join(g.home, '.gemini'));
    expect(await main(['install'], { ...g.deps, ask: async () => 'g' })).toBe(1);
    expect(g.out[0]).toMatch(/^agy: skipped: .*project scope/);
    expect(
      await main(['install', '--harness', 'claude'], { ...g.deps, ask: async () => 'maybe' })
    ).toBe(2);
  });

  it('backs up a changed file and reports it', async () => {
    const t = io();
    const settings = path.join(t.cwd, '.claude', 'settings.local.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, '{"permissions":{}}');
    await main(['install', '--harness', 'claude', '--scope', 'project'], t.deps);
    expect(t.out[0]).toMatch(/updated \(backup: .*settings\.local\.json\.echan-backup-/);
  });

  it('refuses usage errors and the kyoten path', async () => {
    const t = io();
    expect(await main(['install', '--harness', 'vim', '--scope', 'global'], t.deps)).toBe(2);
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(2);
    expect(t.err.at(-1)).toMatch(/no agent CLI found/);
    expect(await main(['install', '--harness', 'claude'], t.deps)).toBe(2);
    expect(t.err.at(-1)).toMatch(/pass --scope/);
    expect(await main(['install', '--harness', 'claude', '--scope', 'everywhere'], t.deps)).toBe(2);
    expect(await main(['install'], { ...t.deps, env: { ECHAN_VIA_KYOTEN: '1' } })).toBe(1);
    expect(t.err.at(-1)).toMatch(/kyoten already runs the echan hook/);
  });

  it('warns in a kyoten workspace and installs only when told to', async () => {
    const t = io();
    mkdirSync(path.join(t.cwd, '.kyoten'));
    const settings = path.join(t.cwd, '.claude', 'settings.local.json');
    const args = ['install', '--harness', 'claude', '--scope', 'project'];
    // No terminal to ask: stop with the fix.
    expect(await main(args, t.deps)).toBe(1);
    expect(t.err.join('\n')).toMatch(/is a kyoten workspace/);
    expect(t.err.join('\n')).toMatch(/pnpm plugin add --url shino369\/echan --hook echan/);
    expect(t.err.join('\n')).toMatch(/tracked \.codex\/hooks\.json/);
    expect(t.err.at(-1)).toMatch(/--yes/);
    expect(existsSync(settings)).toBe(false);
    // Asked, and declined.
    const no = vi.fn(async () => 'n');
    expect(await main(args, { ...t.deps, ask: no })).toBe(1);
    expect(/** @type {any} */ (no).mock.calls[0][0]).toMatch(/Install anyway\? \[y\/N\]/);
    expect(existsSync(settings)).toBe(false);
    // Asked, and agreed.
    expect(await main(args, { ...t.deps, ask: async () => 'y' })).toBe(0);
    expect(readFileSync(settings, 'utf8')).toContain('--event prompt');
    // Told up front; a global install is warned about too.
    t.err.length = 0;
    const global = ['install', '--harness', 'claude', '--scope', 'global', '--yes'];
    expect(await main(global, t.deps)).toBe(0);
    expect(t.err.join('\n')).toMatch(/runs the hooks twice/);
    expect(t.err.join('\n')).not.toMatch(/tracked/);
  });

  it('uninstalls in a kyoten workspace without a warning', async () => {
    const t = io();
    mkdirSync(path.join(t.cwd, '.kyoten'));
    const args = ['--harness', 'claude', '--scope', 'project'];
    expect(await main(['install', ...args, '--yes'], t.deps)).toBe(0);
    t.err.length = 0;
    expect(await main(['uninstall', ...args], t.deps)).toBe(0);
    expect(t.err).toEqual([]);
  });

  it('detects an existing DSH home for interactive global install and global uninstall', async () => {
    const t = io();
    const dir = path.join(t.home, '.dsh');
    const patch = path.join(dir, 'cordis.patch.yml');
    mkdirSync(dir);
    expect(await main(['install'], { ...t.deps, ask: async () => 'global' })).toBe(0);
    expect(readFileSync(patch, 'utf8')).toContain('echan-dsh');
    expect(await main(['uninstall', '--scope', 'global'], t.deps)).toBe(0);
    expect(readFileSync(patch, 'utf8')).not.toContain('echan-dsh');
  });

  it('respects DSH_HOME, explicit selections and project scope alongside other CLIs', async () => {
    const t = io({ env: { DSH_HOME: fresh() } });
    const patch = path.join(t.deps.env.DSH_HOME, 'cordis.patch.yml');
    mkdirSync(path.join(t.home, '.dsh'));
    mkdirSync(path.join(t.home, '.claude'));
    expect(await main(['install', '--scope', 'project'], t.deps)).toBe(0);
    expect(await main(['install', '--harness', 'claude', '--scope', 'global'], t.deps)).toBe(0);
    expect(existsSync(patch)).toBe(false);
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(0);
    expect(readFileSync(patch, 'utf8')).toContain('echan-dsh');
    expect(existsSync(path.join(t.home, '.dsh', 'cordis.patch.yml'))).toBe(false);
    expect(await main(['uninstall'], { ...t.deps, ask: async () => 'project' })).toBe(0);
    expect(readFileSync(patch, 'utf8')).toContain('echan-dsh');
  });

  it('only creates a missing DSH home on explicit request and ignores non-directories', async () => {
    const t = io();
    const dir = path.join(t.home, '.dsh');
    mkdirSync(path.join(t.home, '.claude'));
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(0);
    expect(existsSync(dir)).toBe(false);
    writeFileSync(dir, '');
    expect(await main(['install', '--scope', 'global'], t.deps)).toBe(0);
    const custom = path.join(t.home, 'custom');
    const deps = { ...t.deps, env: { DSH_HOME: custom } };
    expect(await main(['install', '--scope', 'global'], deps)).toBe(0);
    expect(existsSync(custom)).toBe(false);
    expect(await main(['install', '--harness', 'dsh', '--scope', 'global'], deps)).toBe(0);
    expect(readFileSync(path.join(custom, 'cordis.patch.yml'), 'utf8')).toContain('echan-dsh');
  });

  it('requires confirmation for auto-detected DSH alone in a kyoten workspace', async () => {
    const t = io();
    mkdirSync(path.join(t.cwd, '.kyoten'));
    mkdirSync(path.join(t.home, '.dsh'));
    const patch = path.join(t.home, '.dsh', 'cordis.patch.yml');
    const args = ['install', '--scope', 'global'];
    expect(await main(args, t.deps)).toBe(1);
    expect(t.err.at(-1)).toContain('--harness dsh --scope global');
    expect(await main(args, { ...t.deps, ask: async () => 'no' })).toBe(1);
    expect(t.err[0]).toMatch(/kyoten workspace.*DSH/);
    expect(existsSync(patch)).toBe(false);
    expect(await main([...args, '--yes'], t.deps)).toBe(0);
    expect(readFileSync(patch, 'utf8')).toContain('echan-dsh');
  });

  it('installs the native DSH plugin explicitly, including through kyoten', async () => {
    const t = io({ env: { ECHAN_VIA_KYOTEN: '1', DSH_HOME: fresh() } });
    mkdirSync(path.join(t.cwd, '.kyoten'));
    const args = ['--harness', 'dsh', '--scope', 'global'];
    expect(await main(['install', ...args], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/^dsh: .*cordis.patch.yml updated/);
    const patch = path.join(t.deps.env.DSH_HOME, 'cordis.patch.yml');
    expect(readFileSync(patch, 'utf8')).toContain('echan-dsh');
    expect(await main(['uninstall', ...args], t.deps)).toBe(0);
    expect(readFileSync(patch, 'utf8')).not.toContain('echan-dsh');
    expect(await main(['install', '--harness', 'dsh', '--scope', 'project'], t.deps)).toBe(1);
  });
});

describe('echan uninstall', () => {
  it('removes what install added', async () => {
    const t = io();
    await main(['install', '--harness', 'codex', '--scope', 'project'], t.deps);
    t.out.length = 0;
    expect(await main(['uninstall', '--harness', 'codex', '--scope', 'project'], t.deps)).toBe(0);
    expect(t.out[0]).toMatch(/^codex: .*hooks\.json updated .*; skill removed /);
    expect(JSON.parse(readFileSync(path.join(t.cwd, '.codex', 'hooks.json'), 'utf8'))).toEqual({});
    const ask = vi.fn(async () => 'global');
    expect(await main(['uninstall', '--harness', 'claude'], { ...t.deps, ask })).toBe(0);
    expect(/** @type {any} */ (ask).mock.calls[0][0]).toMatch(/^Uninstall from/);
    expect(t.out.at(-1)).toMatch(/unchanged$/);
  });
});

describe('echan setup', () => {
  it('records the clone, imports a voice config into config.json, and lists checks with fixes', async () => {
    const root = fresh();
    const configFile = path.join(root, 'data', 'config.json');
    mkdirSync(path.join(root, 'src', 'voice'), { recursive: true });
    const voice = path.join(root, 'kyoten-voice.json');
    writeFileSync(voice, JSON.stringify({ voice: 'echan-calm', progress: true }));
    const electron = fakeElectron(root);
    const t = io({
      root,
      settingsFile: configFile,
      setupOptions: {
        has: () => false,
        resolve: () => electron,
        nodeVersion: '24.1.0',
        speech: () => '/nowhere/speech',
      },
    });
    expect(await main(['setup', '--voice-config', voice], t.deps)).toBe(0);
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({
      progress: true,
      tts: { voice: 'echan-calm' },
    });
    expect(t.out).toContain('✓ Node.js 24 or later: found 24.1.0');
    expect(t.out.find((l) => l.startsWith('✗ ffplay'))).toMatch(/Fix: brew install ffmpeg/);
    expect(t.out.find((l) => l.startsWith('✗ voice engine'))).toMatch(
      /echan voice install.*docs\/voice\.md/
    );
    expect(t.out.at(-1)).toMatch(/^Next:/);
    t.out.length = 0;
    await main(['setup', '--voice-config', voice], t.deps);
    expect(t.out[1]).toMatch(/^kept .*config\.json/);
  });

  it('migrates a legacy src/voice/config.json during setup', async () => {
    const root = fresh();
    const configFile = path.join(root, 'data', 'config.json');
    const legacy = path.join(root, 'src', 'voice', 'config.json');
    mkdirSync(path.join(root, 'src', 'voice'), { recursive: true });
    writeFileSync(
      legacy,
      JSON.stringify({ model: 'irodori-tts-v5', voice: 'echan', progress: true })
    );
    let legacyAtStop = false;
    const stopDaemon = vi.fn(async () => {
      legacyAtStop = existsSync(legacy);
      return true;
    });
    const { notes, migratedVoice } = await setup({
      root,
      installFile: path.join(root, 'i.json'),
      configFile,
      stateFile: path.join(root, 'data', 'state.json'),
      modelDir: root,
      has: () => true,
      resolve: () => fakeElectron(root),
      stopDaemon,
    });
    expect(migratedVoice).toBe(true);
    expect(stopDaemon).toHaveBeenCalledOnce();
    expect(legacyAtStop).toBe(true);
    expect(existsSync(legacy)).toBe(false);
    expect(notes.some((n) => n.startsWith('migrated '))).toBe(true);
    expect(JSON.parse(readFileSync(configFile, 'utf8'))).toEqual({
      progress: true,
      tts: { model: 'irodori-tts-v5', voice: 'echan' },
    });
  });

  it('refuses missing, malformed, or non-object --voice-config without writing config.json', async () => {
    const root = fresh();
    const configFile = path.join(root, 'data', 'config.json');
    const base = {
      root,
      installFile: path.join(root, 'i.json'),
      configFile,
      stateFile: path.join(root, 'data', 'state.json'),
      modelDir: root,
      has: () => true,
      resolve: () => fakeElectron(root),
    };

    const missing = path.join(root, 'typo.json');
    await expect(setup({ ...base, voiceConfig: missing })).rejects.toThrow(/typo\.json/);
    expect(existsSync(configFile)).toBe(false);

    const badJson = path.join(root, 'bad.json');
    writeFileSync(badJson, '{not-json');
    await expect(setup({ ...base, voiceConfig: badJson })).rejects.toThrow(/bad\.json/);
    expect(existsSync(configFile)).toBe(false);

    const nonObj = path.join(root, 'arr.json');
    writeFileSync(nonObj, '[1,2]');
    await expect(setup({ ...base, voiceConfig: nonObj })).rejects.toThrow(/arr\.json/);
    expect(existsSync(configFile)).toBe(false);
  });

  it('fails when Node or the dependencies are missing', async () => {
    const root = fresh();
    const { checks } = await setup({
      root,
      installFile: path.join(root, 'install.json'),
      modelDir: root,
      nodeVersion: '20.0.0',
      has: (cmd) => cmd === 'speech',
      resolve: () => {
        throw new Error('not found');
      },
    });
    expect(checks.filter((c) => !c.ok).map((c) => c.name)).toEqual([
      'Node.js 24 or later',
      'dependencies',
      'avatar model',
      'ffplay (voice without the avatar)',
    ]);
  });

  it('exits 1 when a required check fails', async () => {
    const t = io({
      root: fresh(),
      setupOptions: { nodeVersion: '18.0.0', has: () => true, resolve: () => 'x' },
    });
    expect(await main(['setup'], t.deps)).toBe(1);
  });

  it('checks the active library model folder for the avatar model', async () => {
    const root = fresh();
    const configFile = path.join(root, 'data', 'config.json');
    const modelPath = path.join(root, 'data', 'models', 'avatars', 'mine');
    mkdirSync(modelPath, { recursive: true });
    writeFileSync(path.join(modelPath, 'rig.p2lrt'), '');
    writeFileSync(configFile, JSON.stringify({ model: 'mine' }));
    const electron = fakeElectron(root);
    const t = io({
      root,
      settingsFile: configFile,
      env: { ECHAN_HOME: path.join(root, 'data') },
      setupOptions: { has: () => true, resolve: () => electron, nodeVersion: '24.1.0' },
    });
    expect(await main(['setup'], t.deps)).toBe(0);
    expect(t.out).toContain(`✓ avatar model: ${modelPath}`);
  });

  it('flags an invalid model name in config.json even when the built-in model exists', async () => {
    const root = fresh();
    const data = path.join(root, 'data');
    const configFile = path.join(data, 'config.json');
    mkdirSync(path.join(data, 'model'), { recursive: true });
    mkdirSync(path.join(data, 'models'), { recursive: true });
    writeFileSync(path.join(data, 'model', 'rig.p2lrt'), '');
    writeFileSync(configFile, JSON.stringify({ model: '../x' }));
    const electron = fakeElectron(root);
    const t = io({
      root,
      settingsFile: configFile,
      env: { ECHAN_HOME: data },
      setupOptions: { has: () => true, resolve: () => electron, nodeVersion: '24.1.0' },
    });
    expect(await main(['setup'], t.deps)).toBe(0);
    const line = t.out.find((l) => l.startsWith('✗ avatar model:'));
    expect(line).toContain('invalid model name in config.json: "../x"');
    expect(line).toContain('  Fix: echan model (lists installed models), then echan model <name>');
  });

  it('checks the ECHAN_MODEL folder when set', async () => {
    const root = fresh();
    const data = path.join(root, 'data');
    const dir = path.join(root, 'override-model');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'rig.p2lrt'), '');
    const electron = fakeElectron(root);
    const base = {
      root,
      env: { ECHAN_HOME: data, ECHAN_MODEL: dir },
      settingsFile: path.join(data, 'config.json'),
      setupOptions: { has: () => true, resolve: () => electron, nodeVersion: '24.1.0' },
    };
    const ok = io(base);
    expect(await main(['setup'], ok.deps)).toBe(0);
    expect(ok.out).toContain(`✓ avatar model: ${path.resolve(dir)}`);

    const missing = io({
      ...base,
      env: { ECHAN_HOME: data, ECHAN_MODEL: path.join(root, 'nope') },
    });
    expect(await main(['setup'], missing.deps)).toBe(0);
    expect(missing.out.find((l) => l.startsWith('✗ avatar model:'))).toContain(
      `  Fix: unset ECHAN_MODEL, or import into that folder (echan import <model> --out ${path.resolve(path.join(root, 'nope'))})`
    );
  });

  it('prints a Fix for the missing built-in or library model', async () => {
    const root = fresh();
    const data = path.join(root, 'data');
    const electron = fakeElectron(root);
    const base = {
      root,
      env: { ECHAN_HOME: data },
      setupOptions: { has: () => true, resolve: () => electron, nodeVersion: '24.1.0' },
    };
    const configFile = path.join(data, 'config.json');
    const builtin = io({ ...base, settingsFile: configFile });
    expect(await main(['setup'], builtin.deps)).toBe(0);
    expect(builtin.out.find((l) => l.startsWith('✗ avatar model:'))).toContain(
      '  Fix: echan fetch (downloads the built-in E-chan model)'
    );
    mkdirSync(data, { recursive: true });
    writeFileSync(configFile, JSON.stringify({ model: 'mine' }));
    const library = io({ ...base, settingsFile: configFile });
    expect(await main(['setup'], library.deps)).toBe(0);
    expect(library.out.find((l) => l.startsWith('✗ avatar model:'))).toContain(
      '  Fix: echan model echan, or re-import "mine" (echan import <model> --name mine)'
    );
  });

  it.skipIf(process.platform === 'win32')(
    'drops group and other write bits from the files hooks run (umask 0002)',
    async () => {
      const root = fresh();
      const files = [
        ['src', 'daemon', 'main.js'],
        ['cli', 'echan.js'],
      ].map((parts) => path.join(root, ...parts));
      for (const file of files) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, '');
        chmodSync(file, 0o664);
      }
      const options = { root, installFile: path.join(root, 'i.json'), modelDir: root };
      const { notes } = await setup(options);
      for (const file of files) expect(statSync(file).mode & 0o777).toBe(0o644);
      expect(notes.filter((n) => n.startsWith('made '))).toHaveLength(2);
      expect((await setup(options)).notes.filter((n) => n.startsWith('made '))).toHaveLength(0);
    }
  );

  it('uses the real Node runtime by default', async () => {
    const root = fresh();
    const { checks } = await setup({
      root,
      installFile: path.join(root, 'i.json'),
      modelDir: root,
    });
    expect(checks[0].ok).toBe(true);
    expect(checks[0].detail).toBe(`found ${process.versions.node}`);
  });

  it('checks the resolved Electron package for its downloaded binary', async () => {
    const root = fresh();
    const entry = fakeElectron(root, false);
    const options = {
      root,
      installFile: path.join(root, 'i.json'),
      modelDir: root,
      has: () => true,
      resolve: () => entry,
    };
    const missing = await setup(options);
    expect(missing.checks[1]).toMatchObject({
      name: 'dependencies',
      ok: false,
      detail: 'Electron binary not downloaded',
      fix: 'pnpm exec install-electron (in the clone)',
    });
    writeFileSync(path.join(path.dirname(entry), 'path.txt'), 'electron.exe');
    expect((await setup(options)).checks[1]).toMatchObject({ ok: true, detail: 'installed' });
  });
});
