// A DSCC shell owns its provider environment. Keep it in the originating
// process, even when a different shell already owns the playback daemon.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { request } from '../shared/client.js';
import { listenPrivate } from '../shared/listen.js';
import { daemonSocketPath, dataDir, readAuthToken, validAuthToken } from '../shared/paths.js';
import { agentCommand, runProcess } from './tag.js';

export const CLAUDE_MODEL_ID = /^\w[\w.:/@-]*(?:\[1m\])?$/;

/** @param {string} id @param {string} token */
function endpoint(id, token) {
  if (!/^[a-f0-9]{10}$/.test(id)) throw new Error('Invalid DSCC writer');
  return process.platform === 'win32'
    ? daemonSocketPath({ token }) + '-' + id
    : path.join(dataDir(), 'w' + id);
}

/** @param {string} token @param {NodeJS.ProcessEnv} env @param {number} timeoutMs */
export async function startWriter(token, env, timeoutMs, cold = false) {
  const id = randomBytes(5).toString('hex');
  // One event can contain several sequential chunks. Release the snapshot
  // after inactivity, including events cancelled before the first prompt.
  // A cold speech engine and optional local tagger each get three minutes
  // to start. Only the first prompt needs that allowance.
  const idleMs = Math.max(timeoutMs + 1000, 30000);
  const expire = () => server.close();
  let idle = setTimeout(expire, cold ? 360000 + idleMs : idleMs).unref();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !validAuthToken(req.headers.authorization, token)) {
      req.resume();
      res.writeHead(401).end();
      return;
    }
    clearTimeout(idle);
    idle = setTimeout(expire, idleMs).unref();
    try {
      let data = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        data += part;
        if (data.length > 2 * 1024 * 1024) throw new Error('Prompt too large');
      }
      const { prompt, model } = JSON.parse(data);
      if (typeof prompt !== 'string' || typeof model !== 'string' || !CLAUDE_MODEL_ID.test(model))
        throw new Error('Invalid DSCC request');
      const [cmd, args] = agentCommand('claude', { tags: {}, default: '' }, model);
      const result = await runProcess(cmd, args, {
        env: { ...env, KYOTEN_VOICE_TAGGER: '1', KYOTEN_MEMORY_EXTRACT: '1' },
        input: prompt,
        cwd: os.tmpdir(),
        timeoutMs,
      });
      res.writeHead(result.code === 0 ? 200 : 502).end(result.stdout);
    } catch {
      res.writeHead(400).end();
    }
  });
  server.on('close', () => clearTimeout(idle));
  await listenPrivate(server, endpoint(id, token), 'DSCC writer');
  return { id, server };
}

/** @param {string | undefined} id @param {string} prompt @param {string | undefined} model @param {number} timeoutMs */
export async function runDscc(id, prompt, model = 'deepseek-flash', timeoutMs) {
  const token = id && readAuthToken(dataDir());
  if (!id || !token) throw new Error('DSCC requires the originating DeepSeek shell');
  const response = await request({
    socketPath: endpoint(id, token),
    token,
    method: 'POST',
    path: '/',
    json: { prompt, model },
    timeoutMs,
  });
  if (response.status !== 200) throw new Error('DSCC summary failed');
  return response.body?.toString('utf8') ?? '';
}
