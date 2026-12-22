import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { redactSecrets } from '../agents/redact.js';
import { request } from '../shared/client.js';
import { listenPrivate } from '../shared/listen.js';
import { daemonSocketPath, dataDir, readAuthToken, validAuthToken } from '../shared/paths.js';

/** @param {string} id @param {string} token */
function endpoint(id, token) {
  if (!/^[a-f0-9]{10}$/.test(id)) throw new Error('Invalid event writer');
  return process.platform === 'win32'
    ? daemonSocketPath({ token }) + '-' + id
    : path.join(dataDir(), 'w' + id);
}

/** @param {string} token @param {(kind:"summary"|"tags", prompt:string)=>Promise<string>} write @param {number} timeoutMs */
export async function startWriter(token, write, timeoutMs) {
  const id = randomBytes(5).toString('hex');
  // One event can contain several sequential chunks. Release the snapshot
  // after inactivity, including events cancelled before the first prompt.
  // A previous event may still be starting the engine and local tagger
  // (three minutes each) even after the engine begins answering probes.
  const idleMs = Math.max(timeoutMs + 1000, 30000);
  const expire = () => server.close();
  let idle = setTimeout(expire, 360000 + idleMs).unref();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.method !== 'POST' || !validAuthToken(req.headers.authorization, token)) {
      req.resume();
      res.writeHead(401).end();
      return;
    }
    if (req.url === '/release') {
      req.resume();
      res.end();
      server.close();
      return;
    }
    clearTimeout(idle);
    idle = setTimeout(expire, idleMs).unref();
    let parsed;
    try {
      let data = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        data += part;
        if (data.length > 2 * 1024 * 1024) throw new Error('Prompt too large');
      }
      parsed = JSON.parse(data);
      if (
        !parsed ||
        typeof parsed.prompt !== 'string' ||
        (parsed.kind !== 'summary' && parsed.kind !== 'tags')
      )
        throw new Error('Invalid writer request');
    } catch {
      res.writeHead(400).end();
      return;
    }
    try {
      const result = await write(parsed.kind, parsed.prompt);
      res.writeHead(200).end(result);
    } catch (error) {
      const detail = redactSecrets(error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
      res.writeHead(500).end(detail);
    }
  });
  server.on('close', () => clearTimeout(idle));
  await listenPrivate(server, endpoint(id, token), 'event writer');
  return { id, server };
}

/** @param {string|null} id @param {'summary'|'tags'} kind @param {string} prompt @param {number} timeoutMs */
export async function runWriter(id, kind, prompt, timeoutMs) {
  if (!id) throw new Error('Missing originating writer');
  const token = readAuthToken(dataDir());
  if (!token) throw new Error('Missing event writer token');
  const response = await request({
    socketPath: endpoint(id, token),
    token,
    method: 'POST',
    path: '/',
    json: { prompt, kind },
    timeoutMs,
  });
  if (response.status !== 200) {
    const detail = response.body?.toString('utf8').trim();
    throw new Error(detail ? `Event writer failed: ${detail}` : 'Event writer failed');
  }
  return response.body?.toString('utf8') ?? '';
}

/** Stop an event's helper promptly, even if the daemon skipped or cancelled speech.
 * @param {string|undefined} id */
export async function releaseWriter(id) {
  if (!id) return;
  try {
    const token = readAuthToken(dataDir());
    if (token)
      await request({
        socketPath: endpoint(id, token),
        token,
        path: '/release',
        method: 'POST',
        timeoutMs: 800,
      });
  } catch {
    // It may already have expired.
  }
}
