import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { fresh } from '../support.js';
import { reloadEngine, stopSpeechEngine } from '../../src/voice/voice.js';
import { loadConfig } from '../../src/voice/config.js';
import {
  ownedStop,
  stopRecorded,
  speechPort,
  matchesSpeechServer,
  lsofHasPid,
  sameSpeechProcess,
} from '../../src/voice/proc.js';

test('macOS lsof identifies the exact PID even when it lists file descriptors', () => {
  expect(lsofHasPid('p321\nf4\nf12\n', 321)).toBe(true);
  expect(lsofHasPid('p321\r\nf8\r\n', 321)).toBe(true);
  expect(lsofHasPid('p321\n', 321)).toBe(true);
  expect(lsofHasPid('p3210\nf4\n', 321)).toBe(false);
  expect(lsofHasPid('p123\nf321\n', 321)).toBe(false);
  expect(lsofHasPid('', 321)).toBe(false);
});

test('POSIX script commands must use the configured file and its declared interpreter', () => {
  const speech = path.join(fresh(), 'speech import');
  const args = speech + ' serve demo --host 127.0.0.1 --port 8199';
  writeFileSync(speech, '#!/usr/bin/env node\n');
  expect(matchesSpeechServer('node ' + args, speech, 8199, 'linux')).toBe(true);
  expect(matchesSpeechServer('/usr/bin/node ' + args, speech, 8199, 'darwin')).toBe(true);
  expect(matchesSpeechServer('node ' + args, speech, 8199, 'win32')).toBe(false);
  expect(matchesSpeechServer('unrelated ' + args, speech, 8199, 'linux')).toBe(false);
  expect(matchesSpeechServer('node ' + args, speech, 819, 'linux')).toBe(false);
  expect(matchesSpeechServer('node other ' + args, speech, 8199, 'linux')).toBe(false);
  writeFileSync(speech, '#!/bin/sh\n');
  expect(matchesSpeechServer('/bin/sh ' + args, speech, 8199, 'darwin')).toBe(true);
  expect(matchesSpeechServer('node ' + args, speech, 8199, 'linux')).toBe(false);
  writeFileSync(speech, 'native executable');
  expect(matchesSpeechServer('node ' + args, speech, 8199, 'linux')).toBe(false);
  expect(matchesSpeechServer('node ' + args, speech + '-other', 8199, 'linux')).toBe(false);
});

test.skipIf(process.platform === 'win32')(
  'voice off stops an owned POSIX script listening on loopback',
  async () => {
    const home = fresh();
    const speech = path.join(home, 'speech-import');
    const state = path.join(home, 'state');
    mkdirSync(state);
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = /** @type {import('node:net').AddressInfo} */ (probe.address()).port;
    probe.close();
    await once(probe, 'close');
    writeFileSync(
      speech,
      [
        '#!/usr/bin/env node',
        'process.on("disconnect", () => process.exit(0));',
        'require("node:net").createServer(c => c.destroy()).listen(Number(process.argv.at(-1)), "127.0.0.1", () => process.send("ready"));',
      ].join('\n'),
      { mode: 0o700 }
    );
    writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify({ tts: { speech, port, stopTimeoutMs: 1000 } })
    );
    const child = spawn(speech, ['serve', 'test', '--host', '127.0.0.1', '--port', String(port)], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
      const ready = await Promise.race([once(child, 'message'), exited]);
      expect(ready[0]).toBe('ready');
      writeFileSync(path.join(state, 'server.pid'), JSON.stringify({ pid: child.pid }));
      const result = spawnSync(process.execPath, ['src/voice/voice.js', 'off'], {
        env: { ...process.env, ECHAN_HOME: home, ECHAN_VOICE_DIR: home },
        encoding: 'utf8',
        timeout: 7000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect((await exited)[1]).toBe('SIGTERM');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  },
  10000
);

test('a failed owner probe leaves the PID available for a later stop', () => {
  const file = path.join(fresh(), 'server.pid');
  writeFileSync(file, JSON.stringify({ pid: 321 }));
  const kill = vi.fn();
  const lookup = vi.fn().mockReturnValueOnce(null).mockReturnValue(321);
  const stop = ownedStop(lookup, (file, names, deps) =>
    stopRecorded(file, names, { ...deps, kill })
  );
  stop(file, { say: ['speech'] });
  expect(kill).not.toHaveBeenCalled();
  expect(existsSync(file)).toBe(true);
  stop(file, { say: ['speech'] });
  expect(kill).toHaveBeenCalledExactlyOnceWith(321);
  expect(existsSync(file)).toBe(false);
});

test.each([
  ['model', 'irodori-tts-mf'],
  ['voice', 'echan-calm'],
])('invalid port does not save a failed %s switch', (command, choice) => {
  const home = fresh();
  const file = path.join(home, 'config.json');
  const tts = { port: 70000, voice: 'echan', model: 'irodori-tts-v5' };
  writeFileSync(file, JSON.stringify({ tts }));
  const result = spawnSync(process.execPath, ['src/voice/voice.js', command, choice], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, ECHAN_HOME: home, ECHAN_VOICE_DIR: path.join(home, 'voice') },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/port/i);
  expect(JSON.parse(readFileSync(file, 'utf8')).tts).toEqual(tts);
});

test('a slow health check cannot release an occupied speech port during a switch', async () => {
  const config = loadConfig('unused', { read: () => '{}' });
  const spawn = vi.fn(() => ({ pid: 42, unref() {} }));
  const writePid = vi.fn();
  const up = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const out = await reloadEngine(config, '/state', {
    stop: vi.fn(),
    claim: vi.fn(),
    exists: () => true,
    spawn,
    writePid,
    up,
    listening: async () => true,
    pollMs: 1,
    stopDeadlineMs: 20,
  });
  expect(out.ok).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
  expect(writePid).not.toHaveBeenCalled();
});

test('validate server ownership after stopping playback even if the PID is reused', () => {
  let valid = true;
  const signalled = vi.fn();
  const lookup = vi.fn(() => (valid ? 321 : null));
  const stop = ownedStop(lookup, (file, _names, deps) => {
    if (file.endsWith('say.pid')) valid = false;
    else if (deps?.ours?.(321, ['speech'])) signalled();
  });
  stopSpeechEngine('/state', { stop, claim: vi.fn() });
  expect(lookup).toHaveReturnedWith(null);
  expect(signalled).not.toHaveBeenCalled();
});

test('a verified engine can be stopped only with its matching PID', () => {
  const stop = vi.fn();
  ownedStop(() => 321, stop)('server.pid', { say: ['speech'] });
  const check = stop.mock.calls[0][2].ours;
  expect(check(321)).toBe(true);
  expect(check(42)).toBe(false);
});

test('accept the same decimal port in engine configuration and ownership checks', () => {
  expect(speechPort('8199')).toBe(8199);
  expect(speechPort(8199)).toBe(8199);
  for (const invalid of ['8199x', '1e3', '0', 70000, true]) expect(speechPort(invalid)).toBeNull();
});

test('a matching process name and port cannot substitute for a reused PID', () => {
  const cmd = '"C:/し/speech.exe" serve model --host 127.0.0.1 --port 8199';
  expect(matchesSpeechServer(cmd, 'C:/し/speech.exe', 8199)).toBe(true);
  expect(sameSpeechProcess('123', '123')).toBe(true);
  expect(sameSpeechProcess('123', '456')).toBe(false);
  expect(sameSpeechProcess('123', null)).toBe(false);
  expect(sameSpeechProcess(undefined, undefined)).toBe(false);
});
test('only accepts the configured speech executable serving the configured loopback port', () => {
  const exe = 'C:/Program Files/Speech/speech.exe';
  const args = ' serve irodori --host 127.0.0.1 --port 8199 --add-voice echan=voice';
  expect(matchesSpeechServer('"' + exe + '"' + args, exe, 8199)).toBe(true);
  expect(matchesSpeechServer(exe + args, exe, 8199)).toBe(true);
  expect(matchesSpeechServer('other-speech-server.exe' + args, exe, 8199)).toBe(false);
  expect(matchesSpeechServer(exe + args, exe, 819)).toBe(false);
  expect(matchesSpeechServer(exe + args.replace('serve', 'models'), exe, 8199)).toBe(false);
  expect(matchesSpeechServer(exe + args.replace('127.0.0.1', '0.0.0.0'), exe, 8199)).toBe(false);
});
