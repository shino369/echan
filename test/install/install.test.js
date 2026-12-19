import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { install, rewriteSkill, SKILL_MARK, uninstall } from '../../install/index.js';
import { target } from '../../install/targets.js';
import { fresh } from '../support.js';

const CLONE = path.resolve('.');
const read = (/** @type {string} */ f) => JSON.parse(readFileSync(f, 'utf8'));
const now = () => new Date('2026-12-14T10:00:00.000Z');

function setup() {
  const home = fresh();
  const project = fresh();
  return { home, project, base: { clone: CLONE, home, project, env: {}, now } };
}

describe('targets', () => {
  it('name the P0-checked files per CLI and scope', () => {
    const ctx = { project: '/p', home: '/h', env: {} };
    expect(target('claude', 'global', ctx)).toMatchObject({
      hooksFile: path.join('/h', '.claude', 'settings.json'),
      skillsDir: path.join('/h', '.claude', 'skills'),
      events: { approval: 'PermissionRequest' },
    });
    expect(target('claude', 'project', ctx)).toMatchObject({
      hooksFile: path.join('/p', '.claude', 'settings.local.json'),
      skillsDir: path.join('/p', '.claude', 'skills'),
      events: { approval: 'PermissionRequest' },
    });
    expect(target('codex', 'global', ctx)).toMatchObject({
      hooksFile: path.join('/h', '.codex', 'hooks.json'),
      skillsDir: path.join('/h', '.codex', 'skills'),
      events: { approval: 'PermissionRequest' },
    });
    expect(target('codex', 'global', { ...ctx, env: { CODEX_HOME: '/c' } })).toMatchObject({
      hooksFile: path.join(path.resolve('/c'), 'hooks.json'),
    });
    expect(target('codex', 'project', ctx)).toMatchObject({
      hooksFile: path.join('/p', '.codex', 'hooks.json'),
      skillsDir: path.join('/p', '.agents', 'skills'),
    });
    expect(target('agy', 'project', ctx)).toMatchObject({
      format: 'agy',
      hooksFile: path.join('/p', '.agents', 'hooks.json'),
      skillsDir: path.join('/p', '.agents', 'skills'),
    });
    expect(target('agy', 'global', ctx)).toHaveProperty('refused');
    expect(target('dsh', 'global', ctx)).toEqual({
      format: 'dsh',
      hooksFile: path.join('/h', '.dsh', 'cordis.patch.yml'),
    });
  });
});

describe('install and uninstall', () => {
  it('install Claude Code globally: hooks, skill copies, and a backup of the old settings', () => {
    const { home, base } = setup();
    const settings = path.join(home, '.claude', 'settings.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({
        model: 'opus',
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node mine.js' }] }] },
      })
    );
    const [result] = install({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(result).toMatchObject({ harness: 'claude', changed: true, hooksFile: settings });
    expect(result.backup).toBe(`${settings}.echan-backup-2026-12-14T10-00-00-000Z`);
    expect(read(/** @type {string} */ (result.backup)).model).toBe('opus');
    const next = read(settings);
    expect(next.model).toBe('opus');
    expect(next.hooks.Stop).toHaveLength(2);
    expect(next.hooks.Stop[1].hooks[0].command).toBe(
      `node "${path.join(CLONE, 'hooks', 'echan', 'hook.js').replaceAll('\\', '/')}" --harness claude --event stop`
    );
    expect(Object.keys(next.hooks)).toEqual([
      'Stop',
      'PostToolUse',
      'PreToolUse',
      'UserPromptSubmit',
      'PermissionRequest',
    ]);
    expect(next.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(
      /--harness claude --event prompt$/
    );
    expect(next.hooks.PermissionRequest).toEqual([
      {
        hooks: [
          {
            type: 'command',
            command: expect.stringMatching(/--harness claude --event approval$/),
            timeout: 5,
          },
        ],
      },
    ]);
    for (const name of ['echan', 'asmr']) {
      const skill = path.join(home, '.claude', 'skills', name);
      expect(readFileSync(path.join(skill, 'SKILL.md'), 'utf8')).toMatch(
        new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`)
      );
      expect(read(path.join(skill, SKILL_MARK))).toEqual({ clone: CLONE });
    }
  });

  it('writes the installed skills with the local CLI command, not kyoten', () => {
    const { home, base } = setup();
    install({ ...base, harnesses: ['claude'], scope: 'global' });
    const cli = `node "${path.join(CLONE, 'cli', 'echan.js').replaceAll('\\', '/')}"`;
    const skill = path.join(home, '.claude', 'skills', 'echan', 'SKILL.md');
    const text = readFileSync(skill, 'utf8');
    expect(text).toContain(`Run every command as \`${cli} <command>\`.`);
    expect(text).toContain(`\`${cli} snapshot <out.png> --scale 0.5\``);
    expect(text).not.toContain('pnpm plugin run echan');
    expect(text).not.toContain('<clone>');
    const asmr = readFileSync(path.join(home, '.claude', 'skills', 'asmr', 'SKILL.md'), 'utf8');
    expect(asmr).toContain(`Run every command as \`${cli} <command>\`.`);
    expect(asmr).toContain(`${cli} say --wait "[囁き]しーっ……お耳元でお話ししてあげるね。"`);
    expect(asmr).not.toContain('pnpm plugin run echan');
    expect(asmr).not.toContain('<clone>');
    // The repo copies stay in kyoten form for the kyoten plugin.
    expect(readFileSync(path.join(CLONE, 'skills', 'echan', 'SKILL.md'), 'utf8')).toContain(
      'pnpm plugin run echan <command>'
    );
    expect(readFileSync(path.join(CLONE, 'skills', 'asmr', 'SKILL.md'), 'utf8')).toContain(
      'pnpm plugin run echan <command>'
    );
  });

  it('rewrites every example and quotes a clone path with spaces', () => {
    const raw = readFileSync(path.join(CLONE, 'skills', 'echan', 'SKILL.md'), 'utf8');
    const cli = 'node "/Users/me/my clone/cli/echan.js"';
    const text = rewriteSkill(raw, '/Users/me/my clone');
    expect(text).toContain(`Run every command as \`${cli} <command>\`.`);
    expect(text).toContain(`${cli} params ParamAngleX=15 ParamEyeLOpen=0.3 --fade 0.3 --hold 3`);
    expect(text).not.toContain('pnpm plugin run echan');
    expect(text).not.toContain('<clone>');
    const asmrRaw = readFileSync(path.join(CLONE, 'skills', 'asmr', 'SKILL.md'), 'utf8');
    const asmr = rewriteSkill(asmrRaw, '/Users/me/my clone');
    expect(asmr).toContain(`Run every command as \`${cli} <command>\`.`);
    expect(asmr).toContain(`${cli} control on`);
    expect(asmr).toContain(`${cli} control off`);
    expect(asmr).toContain(`${cli} voice stop`);
    expect(asmr).toContain('say done');
    const examples = asmr.split('\n').filter((line) => line.startsWith(cli + ' say '));
    expect(examples.length).toBeGreaterThanOrEqual(3);
    for (const line of examples) expect(line).toContain('say --wait ');
    expect(parseDocument(asmr.split('---')[1]).errors).toEqual([]);
    expect(asmr).not.toContain('pnpm plugin run echan');
    expect(asmr).not.toContain('<clone>');
  });

  it.skipIf(process.platform === 'win32')('keeps a private file private in its backup', () => {
    const { home, base } = setup();
    const settings = path.join(home, '.claude', 'settings.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(settings, '{"env":{"TOKEN":"x"}}', { mode: 0o600 });
    const [result] = install({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(statSync(/** @type {string} */ (result.backup)).mode & 0o777).toBe(0o600);
  });

  it('is idempotent: a second install changes nothing and makes no backup', () => {
    const { home, base } = setup();
    install({ ...base, harnesses: ['claude'], scope: 'global' });
    const [again] = install({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(again.changed).toBe(false);
    expect(readdirSync(path.join(home, '.claude')).filter((f) => f.includes('backup'))).toEqual([]);
  });

  it('install Codex and agy in a project with the trust note', () => {
    const { project, base } = setup();
    const results = install({ ...base, harnesses: ['codex', 'agy', 'dsh'], scope: 'project' });
    expect(results[0]).toMatchObject({
      harness: 'codex',
      changed: true,
      note: expect.stringMatching(/\/hooks/),
    });
    expect(read(path.join(project, '.codex', 'hooks.json')).hooks.PostToolUse).toHaveLength(1);
    expect(
      read(path.join(project, '.agents', 'hooks.json')).echan.PostInvocation[0].command
    ).toMatch(/--harness agy --event post_tool$/);
    expect(
      read(path.join(project, '.codex', 'hooks.json')).hooks.UserPromptSubmit[0].hooks[0].command
    ).toMatch(/--harness codex --event prompt$/);
    expect(
      read(path.join(project, '.codex', 'hooks.json')).hooks.PermissionRequest[0].hooks[0].command
    ).toMatch(/--harness codex --event approval$/);
    expect(
      read(path.join(project, '.agents', 'hooks.json')).echan.PreInvocation[0].command
    ).toMatch(/--harness agy --event prompt$/);
    expect(existsSync(path.join(project, '.agents', 'skills', 'echan', 'SKILL.md'))).toBe(true);
    expect(results[2]).toMatchObject({ harness: 'dsh', refused: expect.any(String) });
  });

  it('leaves invalid JSON and foreign skill folders alone', () => {
    const { home, base } = setup();
    const settings = path.join(home, '.claude', 'settings.json');
    mkdirSync(path.join(home, '.claude', 'skills', 'echan'), { recursive: true });
    writeFileSync(settings, '{ broken');
    const [broken] = install({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(broken.refused).toMatch(/not valid JSON/);
    writeFileSync(settings, '{}');
    const [ok] = install({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(ok.skill).toMatch(/^kept .*echan \(not made by echan\); copied to .*asmr$/);
    writeFileSync(settings, '{ broken');
    expect(uninstall({ ...base, harnesses: ['claude'], scope: 'global' })[0].refused).toMatch(
      /JSON/
    );
  });

  it('uninstall removes only echan entries and its own skill copy', () => {
    const { home, project, base } = setup();
    const settings = path.join(home, '.claude', 'settings.json');
    mkdirSync(path.dirname(settings), { recursive: true });
    writeFileSync(
      settings,
      JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node mine.js' }] }] },
      })
    );
    install({ ...base, harnesses: ['claude'], scope: 'global' });
    install({ ...base, harnesses: ['agy'], scope: 'project' });
    const [claude] = uninstall({ ...base, harnesses: ['claude'], scope: 'global' });
    expect(claude).toMatchObject({ changed: true, skill: expect.stringMatching(/^removed /) });
    expect(read(settings)).toEqual({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node mine.js' }] }] },
    });
    for (const name of ['echan', 'asmr']) {
      expect(existsSync(path.join(home, '.claude', 'skills', name))).toBe(false);
    }
    const [agy] = uninstall({ ...base, harnesses: ['agy'], scope: 'project' });
    expect(agy.changed).toBe(true);
    expect(read(path.join(project, '.agents', 'hooks.json'))).toEqual({});
    const [again] = uninstall({ ...base, harnesses: ['codex', 'dsh'], scope: 'global' });
    expect(again).toMatchObject({ changed: false });
    expect(uninstall({ ...base, harnesses: ['dsh'], scope: 'global' })[0].changed).toBe(false);
  });

  it('keeps project skill copies that another harness still uses', () => {
    const { project, base } = setup();
    const skills = path.join(project, '.agents', 'skills');
    install({ ...base, harnesses: ['codex', 'agy'], scope: 'project' });
    const [agy] = uninstall({ ...base, harnesses: ['agy'], scope: 'project' });
    expect(agy).toMatchObject({ changed: true, skill: expect.stringMatching(/^kept .*codex/) });
    for (const name of ['echan', 'asmr']) {
      expect(existsSync(path.join(skills, name, SKILL_MARK))).toBe(true);
    }
    install({ ...base, harnesses: ['agy'], scope: 'project' });
    const [codex, last] = uninstall({ ...base, harnesses: ['codex', 'agy'], scope: 'project' });
    expect(codex.skill).toMatch(/^kept .*agy/);
    expect(last.skill).toMatch(/^removed /);
    for (const name of ['echan', 'asmr']) {
      expect(existsSync(path.join(skills, name))).toBe(false);
    }
    expect(existsSync(skills)).toBe(true);
  });

  it('works with the default clock', () => {
    const { home, project } = setup();
    const rest = { clone: CLONE, home, project, env: {} };
    expect(install({ ...rest, harnesses: ['codex'], scope: 'global' })[0].changed).toBe(true);
    expect(uninstall({ ...rest, harnesses: ['codex'], scope: 'global' })[0].changed).toBe(true);
  });
});

describe('native DSH home overlay', () => {
  it('backs up and preserves tags and unrelated patches across install, relocation and removal', () => {
    const { base, home } = setup();
    const file = path.join(home, 'cordis.patch.yml');
    const options = {
      ...base,
      env: { DSH_HOME: home },
      harnesses: [/** @type {const} */ ('dsh')],
      scope: /** @type {const} */ ('global'),
    };
    const original =
      '# keep\n- id: hmr\n  disabled: !!js "true"\n  config:\n    channel: 1234567890123456789\n    ratio: 0.1234567890123456789\n';
    writeFileSync(file, original);
    const [installed] = install(options);
    expect(readFileSync(installed.backup ?? '', 'utf8')).toBe(original);
    expect(readFileSync(file, 'utf8')).toContain('/hooks/echan/dsh.js');
    expect(install(options)[0].changed).toBe(false);
    const moved = path.join(home, 'Parent\\Folder', 'New Clone');
    install({ ...options, clone: moved, now: () => new Date(1) });
    expect(readFileSync(file, 'utf8')).toContain('New Clone/hooks/echan/dsh.js');
    const overlay = parseDocument(readFileSync(file, 'utf8'));
    expect(path.normalize(String(overlay.getIn([1, 'insert', 0, 'name'])))).toBe(
      path.join(moved, 'hooks', 'echan', 'dsh.js')
    );
    expect(uninstall({ ...options, now: () => new Date(2) })[0].changed).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(uninstall(options)[0].changed).toBe(false);
  });

  it.each(['- [', 'other: mapping', '- insert: [{id: echan-dsh, name: other}]'])(
    'refuses an unsafe overlay %s',
    (text) => {
      const { base, home } = setup();
      const file = path.join(home, 'cordis.patch.yml');
      writeFileSync(file, text);
      const options = {
        ...base,
        env: { DSH_HOME: home },
        harnesses: [/** @type {const} */ ('dsh')],
        scope: /** @type {const} */ ('global'),
      };
      expect(install(options)[0].refused).toBeTruthy();
      expect(uninstall(options)[0].refused).toBeTruthy();
      expect(readFileSync(file, 'utf8')).toBe(text);
    }
  );

  it('keeps siblings when removing an entry from a shared insert list', () => {
    const { base, home } = setup();
    const file = path.join(home, 'cordis.patch.yml');
    writeFileSync(
      file,
      '- insert: [{id: echan-dsh, name: /tmp/hooks/echan/dsh.js}, {id: other, name: keep}]'
    );
    uninstall({ ...base, env: { DSH_HOME: home }, harnesses: ['dsh'], scope: 'global' });
    const next = readFileSync(file, 'utf8');
    expect(next).toContain('keep');
    expect(next).not.toContain('echan-dsh');
  });
});
