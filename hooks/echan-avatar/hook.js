#!/usr/bin/env node
// kyoten hook: tells E-chan what the agent is doing (tool call, failed tool, end of turn). The app
// maps the event through motions.json `hooks`, honours the hooks switch, and rate-limits. This file
// is copied into kyoten's plugins/ folder, so it imports nothing from the echan-desktop repo.
// Silent and fail-open: it never prints, and gives up after 400 ms.
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_INPUT = 1_000_000;

/**
 * The protocol event for a kyoten hook input, or null.
 * @param {unknown} input
 * @returns {'pre_tool' | 'post_tool' | 'post_tool_error' | 'stop' | null}
 */
export function eventFor(input) {
  if (!input || typeof input !== 'object') return null;
  const { event, raw } = /** @type {{ event?: unknown, raw?: any }} */ (input);
  if (event === 'pre_tool' || event === 'stop') return event;
  if (event !== 'post_tool') return null;
  const r = raw?.tool_response;
  const code = r?.exit_code ?? r?.exitCode;
  const failed =
    r?.is_error === true ||
    r?.success === false ||
    (typeof code === 'number' && code !== 0) ||
    Boolean(raw?.error);
  return failed ? 'post_tool_error' : 'post_tool';
}

/**
 * The app's control endpoint; the same rule as echan-desktop src/shared/paths.js (a test keeps
 * them equal).
 * @param {{ env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string }} [ctx]
 */
export function controlSocket({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
} = {}) {
  if (platform === 'win32') {
    const user = (env.USERNAME ?? 'user').replace(/[^A-Za-z0-9_.-]/g, '_');
    let suffix = '';
    if (env.ECHAN_HOME) {
      let h = 2166136261;
      for (const c of path.resolve(env.ECHAN_HOME))
        h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
      suffix = '-' + h.toString(16);
    }
    return `\\\\.\\pipe\\echan-${user}${suffix}`;
  }
  const dir = env.ECHAN_HOME
    ? path.resolve(env.ECHAN_HOME)
    : platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'echan-desktop')
      : path.join(env.XDG_CONFIG_HOME ?? path.join(home, '.config'), 'echan-desktop');
  return path.join(dir, 'control.sock');
}

/**
 * One request to the app; null when it is closed, slow, or answers with an error.
 * @param {string} socketPath @param {'GET' | 'POST'} method @param {string} route
 * @param {unknown} json @param {number} timeoutMs
 * @returns {Promise<any>}
 */
export function call(socketPath, method, route, json, timeoutMs) {
  return new Promise((resolve) => {
    const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
    const headers = body
      ? { 'content-type': 'application/json', 'content-length': body.length }
      : {};
    const req = http.request({ socketPath, path: route, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve({});
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy());
    req.on('error', () => resolve(null));
    req.end(body ?? undefined);
  });
}

/**
 * Posts one command; true when the app took it.
 * @param {string} socketPath @param {unknown} json @param {number} timeoutMs
 */
export const send = async (socketPath, json, timeoutMs) =>
  (await call(socketPath, 'POST', '/v1/command', json, timeoutMs)) !== null;

/** The hook input JSON, or null when it is missing, too large, or not JSON. @param {AsyncIterable<Buffer | string>} stdin */
export async function readInput(stdin) {
  let text = '';
  for await (const part of stdin) {
    text += part;
    if (text.length > MAX_INPUT) return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** @param {{ stdin: AsyncIterable<Buffer | string>, socket?: string }} io */
export async function main({ stdin, socket = controlSocket() }) {
  const event = eventFor(await readInput(stdin));
  if (!event) return { sent: null, ok: false };
  const sent = { hook: event };
  return { sent, ok: await send(socket, sent, 400) };
}

/* c8 ignore next 3 -- process entry point */
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main({ stdin: process.stdin }).finally(() => process.exit(0));
}
