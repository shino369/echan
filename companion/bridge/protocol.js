// Single-WSS companion protocol contract (v1):
// - Text frames carry JSON control messages (<= 16 KiB)
// - Binary frames carry a 12-byte big-endian header (routeGen, streamId, seq) + PCM payload (<= 64 KiB)
import { COMPANION_ROUTES, SELECTION_MODES } from '../../src/daemon/companion.js';
import { validReplyText } from '../../src/shared/reply-text.js';

export const PROTOCOL_VERSION = 1;
export const MAX_CONTROL_BYTES = 16 * 1024;
export const MAX_AUDIO_PAYLOAD_BYTES = 64 * 1024;
export const AUDIO_HEADER_BYTES = 12;
export const PCM_CHUNK_BYTES = 8192;

const MAX_UINT32 = 0xffffffff;
const SESSION_ID_RE = /^s[0-9]{1,8}$/;
const ITEM_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REQ_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const REPLY_ID_RE = /^[a-f0-9]{32}$/;

export const CLIENT_TYPES = new Set([
  'hello',
  'speech.release',
  'speech.progress',
  'subscribe',
  'session.mute',
  'session.name',
  'route.request',
  'played',
  'replay',
  'stop',
  'inbox.list',
  'reply.prepare',
  'reply.send',
  'reply.status',
]);

/**
 * @typedef {{ routeGen: number, streamId: number, seq: number, payload: Buffer }} AudioFrame
 * @typedef {{ v: 1, type: 'hello', codecs: string[], modelId?: string | null, orderedPlayback?: boolean }} HelloMsg
 * @typedef {{v:1, type:'speech.release', routeGen:number, streamId:number}} ReleaseMsg
 * @typedef {{v:1, type:'speech.progress',routeGen:number,streamId:number,samples:number}} ProgressMsg
 * @typedef {{ v: 1, type: 'subscribe', selectionMode?: 'single' | 'all-shared', sessionId?: string | null, captions?: boolean, requestId?: string }} SubscribeMsg
 * @typedef {{ v: 1, type: 'session.name', sessionId:string, muteId:string, name:string, requestId?:string }} NameMsg
 * @typedef {{ v: 1, type: 'session.mute', sessionId:string, muteId:string, muted:boolean, requestId?:string }} MuteMsg
 * @typedef {{ v: 1, type: 'route.request', route: 'pc' | 'phone' | 'both' | 'hold', requestId?: string }} RouteRequestMsg
 * @typedef {{ v: 1, type: 'played', itemId: string, requestId?: string }} PlayedMsg
 * @typedef {{ v: 1, type: 'replay', itemId: string, requestId?: string }} ReplayMsg
 * @typedef {{ v: 1, type: 'stop', requestId?: string }} StopMsg
 * @typedef {{ v: 1, type: 'inbox.list', sessionId?: string | null }} InboxListMsg
 * @typedef {{sessionId:string,grantId:string}} ReplyBinding
 * @typedef {{type:'reply.prepare',v:1,acceptsQueue?:boolean,prepareId?:string} & ReplyBinding} PrepareMsg
 * @typedef {{type:'reply.send',v:1,requestId:string,mode:string,text:string} & ReplyBinding} ReplyMsg
 * @typedef {{type:'reply.status',v:1,requestId:string}} ReplyStatusMsg
 * @typedef {HelloMsg | ReleaseMsg | ProgressMsg | SubscribeMsg | NameMsg | MuteMsg | RouteRequestMsg | PlayedMsg | ReplayMsg | StopMsg | InboxListMsg | PrepareMsg | ReplyMsg | ReplyStatusMsg} ClientMessage
 */

/** @param {number} n @param {string} name */
function assertUint32(n, name) {
  if (!Number.isInteger(n) || n < 0 || n > MAX_UINT32) {
    throw new RangeError(`${name} must be a uint32`);
  }
}

/**
 * Encodes one binary audio frame: 12-byte big-endian header (`routeGen`, `streamId`, `seq`) + payload.
 * @param {AudioFrame} frame
 * @returns {Buffer}
 */
export function encodeAudioFrame({ routeGen, streamId, seq, payload }) {
  assertUint32(routeGen, 'routeGen');
  assertUint32(streamId, 'streamId');
  assertUint32(seq, 'seq');
  if (!Buffer.isBuffer(payload) || payload.length > MAX_AUDIO_PAYLOAD_BYTES) {
    throw new RangeError(`audio payload exceeds ${MAX_AUDIO_PAYLOAD_BYTES} bytes`);
  }
  const out = Buffer.allocUnsafe(AUDIO_HEADER_BYTES + payload.length);
  out.writeUInt32BE(routeGen, 0);
  out.writeUInt32BE(streamId, 4);
  out.writeUInt32BE(seq, 8);
  payload.copy(out, AUDIO_HEADER_BYTES);
  return out;
}

/**
 * Decodes and validates a binary audio frame.
 * @param {Buffer} buf
 * @returns {{ ok: true, frame: AudioFrame } | { ok: false, error: string }}
 */
export function decodeAudioFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < AUDIO_HEADER_BYTES) {
    return { ok: false, error: 'binary audio frame too short' };
  }
  const payloadLen = buf.length - AUDIO_HEADER_BYTES;
  if (payloadLen > MAX_AUDIO_PAYLOAD_BYTES) {
    return { ok: false, error: 'binary audio payload exceeds maximum size' };
  }
  return {
    ok: true,
    frame: {
      routeGen: buf.readUInt32BE(0),
      streamId: buf.readUInt32BE(4),
      seq: buf.readUInt32BE(8),
      payload: buf.subarray(AUDIO_HEADER_BYTES),
    },
  };
}

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Validates an untrusted client JSON control message.
 * @param {string | Buffer} raw
 * @returns {{ ok: true, message: ClientMessage } | { ok: false, error: string }}
 */
export function parseClientMessage(raw) {
  const bytes = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(raw, 'utf8');
  if (bytes > MAX_CONTROL_BYTES) {
    return { ok: false, error: `control message exceeds ${MAX_CONTROL_BYTES} bytes` };
  }
  /** @type {unknown} */
  let data;
  try {
    data = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw);
  } catch {
    return { ok: false, error: 'invalid JSON control message' };
  }
  if (!isObject(data)) return { ok: false, error: 'control message must be a JSON object' };
  if (data.v !== PROTOCOL_VERSION) {
    return { ok: false, error: `unsupported protocol version ${String(data.v)}` };
  }
  if (typeof data.type !== 'string' || !CLIENT_TYPES.has(data.type)) {
    return { ok: false, error: `unknown message type "${String(data.type)}"` };
  }
  if (data.requestId !== undefined) {
    if (typeof data.requestId !== 'string' || !REQ_ID_RE.test(data.requestId)) {
      return { ok: false, error: 'invalid requestId' };
    }
  }
  const reqId = data.requestId !== undefined ? { requestId: data.requestId } : {};

  switch (data.type) {
    case 'reply.status':
      return typeof data.requestId === 'string' && REPLY_ID_RE.test(data.requestId)
        ? { ok: true, message: { v: 1, type: data.type, requestId: data.requestId } }
        : { ok: false, error: 'invalid reply request' };
    case 'reply.prepare':
    case 'reply.send': {
      const { sessionId, grantId, requestId, mode, text } = data;
      if (
        typeof sessionId !== 'string' ||
        !SESSION_ID_RE.test(sessionId) ||
        typeof grantId !== 'string' ||
        !REPLY_ID_RE.test(grantId)
      ) {
        return { ok: false, error: 'invalid reply target' };
      }
      if (
        data.type === 'reply.prepare' &&
        data.prepareId !== undefined &&
        (typeof data.prepareId !== 'string' || !REPLY_ID_RE.test(data.prepareId))
      )
        return { ok: false, error: 'invalid preparation' };
      if (data.type === 'reply.prepare')
        return {
          ok: true,
          message: {
            v: 1,
            type: data.type,
            sessionId,
            grantId,
            acceptsQueue: data.acceptsQueue === true,
            prepareId: data.prepareId,
          },
        };
      if (
        typeof requestId !== 'string' ||
        !REPLY_ID_RE.test(requestId) ||
        (mode !== 'start' && mode !== 'steer' && mode !== 'queue') ||
        !validReplyText(text)
      ) {
        return { ok: false, error: 'invalid reply' };
      }
      return {
        ok: true,
        message: { v: 1, type: data.type, grantId, sessionId, requestId, mode, text },
      };
    }
    case 'speech.progress':
    case 'speech.release': {
      const { streamId, routeGen } = data;
      if (
        !Number.isInteger(streamId) ||
        streamId < 1 ||
        streamId > MAX_UINT32 ||
        !Number.isInteger(routeGen) ||
        routeGen < 0 ||
        routeGen > MAX_UINT32
      )
        return { ok: false, error: 'invalid playback release' };
      if (data.type === 'speech.progress') {
        const { samples } = data;
        if (!Number.isSafeInteger(samples) || samples < 0)
          return { ok: false, error: 'invalid playback progress' };
        return {
          ok: true,
          message: { v: 1, type: 'speech.progress', routeGen, streamId, samples },
        };
      }
      return { ok: true, message: { v: 1, type: 'speech.release', routeGen, streamId } };
    }
    case 'hello': {
      if (data.orderedPlayback !== undefined && typeof data.orderedPlayback !== 'boolean')
        return { ok: false, error: 'invalid orderedPlayback' };
      const codecs =
        Array.isArray(data.codecs) &&
        data.codecs.every((c) => typeof c === 'string' && c.length <= 32)
          ? data.codecs
          : ['pcm_s16le'];
      const modelId =
        typeof data.modelId === 'string' && data.modelId.length <= 64 ? data.modelId : undefined;
      return {
        ok: true,
        message: {
          v: 1,
          type: 'hello',
          codecs,
          ...(data.orderedPlayback === true && { orderedPlayback: true }),
          ...(modelId !== undefined && { modelId }),
        },
      };
    }
    case 'session.name':
    case 'session.mute': {
      const { sessionId, muteId, muted, name } = data;
      if (
        typeof sessionId !== 'string' ||
        !SESSION_ID_RE.test(sessionId) ||
        typeof muteId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(muteId)
      )
        return { ok: false, error: 'invalid session binding' };
      if (data.type === 'session.name') {
        if (
          typeof name !== 'string' ||
          name.length > 32 ||
          /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
        )
          return { ok: false, error: 'invalid session name' };
        return {
          ok: true,
          message: { v: 1, type: data.type, sessionId, muteId, name: name.trim(), ...reqId },
        };
      }
      if (typeof muted !== 'boolean') return { ok: false, error: 'invalid session mute' };
      return { ok: true, message: { v: 1, type: data.type, sessionId, muteId, muted, ...reqId } };
    }
    case 'subscribe': {
      if (data.selectionMode !== undefined && !SELECTION_MODES.includes(data.selectionMode)) {
        return { ok: false, error: 'invalid selectionMode' };
      }
      if (
        data.sessionId !== undefined &&
        data.sessionId !== null &&
        (typeof data.sessionId !== 'string' || !SESSION_ID_RE.test(data.sessionId))
      ) {
        return { ok: false, error: 'invalid sessionId' };
      }
      if (data.captions !== undefined && typeof data.captions !== 'boolean') {
        return { ok: false, error: 'captions must be boolean' };
      }
      return {
        ok: true,
        message: {
          v: 1,
          type: 'subscribe',
          ...(data.selectionMode !== undefined && { selectionMode: data.selectionMode }),
          ...(data.sessionId !== undefined && { sessionId: data.sessionId }),
          ...(data.captions !== undefined && { captions: data.captions }),
          ...reqId,
        },
      };
    }
    case 'route.request': {
      if (
        typeof data.route !== 'string' ||
        !COMPANION_ROUTES.includes(/** @type {any} */ (data.route))
      ) {
        return { ok: false, error: 'invalid route' };
      }
      return {
        ok: true,
        message: { v: 1, type: 'route.request', route: /** @type {any} */ (data.route), ...reqId },
      };
    }
    case 'played':
    case 'replay': {
      if (typeof data.itemId !== 'string' || !ITEM_ID_RE.test(data.itemId)) {
        return { ok: false, error: 'invalid itemId' };
      }
      return { ok: true, message: { v: 1, type: data.type, itemId: data.itemId, ...reqId } };
    }
    case 'stop':
      return { ok: true, message: { v: 1, type: 'stop', ...reqId } };
    case 'inbox.list': {
      if (
        data.sessionId !== undefined &&
        data.sessionId !== null &&
        (typeof data.sessionId !== 'string' || !SESSION_ID_RE.test(data.sessionId))
      ) {
        return { ok: false, error: 'invalid sessionId' };
      }
      return {
        ok: true,
        message: {
          v: 1,
          type: 'inbox.list',
          ...(data.sessionId !== undefined && { sessionId: data.sessionId }),
        },
      };
    }
    /* c8 ignore next 2 -- guarded by CLIENT_TYPES.has above */
    default:
      return { ok: false, error: 'unknown message type' };
  }
}

/**
 * Splits a mono s16le PCM buffer into even-byte-aligned chunks for paced delivery.
 * @param {Buffer} pcm
 * @param {number} [chunkBytes]
 * @returns {Buffer[]}
 */
export function chunkPcm(pcm, chunkBytes = PCM_CHUNK_BYTES) {
  const step = Math.max(2, Math.min(MAX_AUDIO_PAYLOAD_BYTES, chunkBytes & ~1));
  /** @type {Buffer[]} */
  const out = [];
  for (let offset = 0; offset < pcm.length; offset += step) {
    out.push(pcm.subarray(offset, Math.min(pcm.length, offset + step)));
  }
  return out;
}
