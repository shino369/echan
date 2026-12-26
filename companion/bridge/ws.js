// Zero-dependency RFC 6455 WebSocket server upgrade & framing for single-WSS companion bridge.
// Enforces client masking, strict text/binary payload caps, and write-buffer backpressure.
import { createHash } from 'node:crypto';
import { AUDIO_HEADER_BYTES, MAX_AUDIO_PAYLOAD_BYTES, MAX_CONTROL_BYTES } from './protocol.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const KEY_RE = /^[A-Za-z0-9+/]{22}==$/;

/**
 * @typedef {{
 *   readyState: number,
 *   bufferedAmount: number,
 *   sendText: (text: string, opts?: { bypassBackpressure?: boolean }) => boolean,
 *   sendJson: (obj: unknown, opts?: { bypassBackpressure?: boolean }) => boolean,
 *   sendBinary: (buf: Buffer) => boolean,
 *   ping: (payload?: Buffer) => boolean,
 *   close: (code?: number, reason?: string) => void,
 *   terminate: (reason?: string) => void,
 *   onMessage: (fn: (data: string | Buffer, isBinary: boolean) => void) => void,
 *   onPong: (fn: (payload: Buffer) => void) => void,
 *   onClose: (fn: (code: number, reason: string) => void) => void,
 *   onError: (fn: (err: Error) => void) => void,
 * }} WebSocketPeer
 */

/** @param {number} opcode @param {Buffer} payload */
function encodeFrame(opcode, payload) {
  const len = payload.length;
  /** @type {Buffer} */
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** @param {number} code @param {string} [reason] */
function encodeClose(code, reason = '') {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
  const body = Buffer.allocUnsafe(2 + reasonBuf.length);
  body.writeUInt16BE(code, 0);
  reasonBuf.copy(body, 2);
  return encodeFrame(0x8, body);
}

/**
 * Upgrades an HTTP request to a WebSocket peer, or writes HTTP 400 and returns null.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:stream').Duplex} socket
 * @param {Buffer} head
 * @param {{
 *   maxTextBytes?: number,
 *   maxBinaryBytes?: number,
 *   maxBufferedBytes?: number,
 * }} [options]
 * @returns {WebSocketPeer | null}
 */
export function acceptWebSocket(
  req,
  socket,
  head,
  {
    maxTextBytes = MAX_CONTROL_BYTES,
    maxBinaryBytes = AUDIO_HEADER_BYTES + MAX_AUDIO_PAYLOAD_BYTES,
    maxBufferedBytes = 256 * 1024,
  } = {}
) {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const version = String(req.headers['sec-websocket-version'] ?? '');
  const key = String(req.headers['sec-websocket-key'] ?? '');
  if (upgrade !== 'websocket' || version !== '13' || !KEY_RE.test(key)) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );

  let closed = false;
  let closeCode = 1006;
  let closeReason = '';
  /** @type {Buffer} */
  let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  /** @type {number | null} */
  let fragOp = null;
  /** @type {Buffer[]} */
  let fragParts = [];
  let fragBytes = 0;

  /** @type {Array<(data: string | Buffer, isBinary: boolean) => void>} */
  const msgHandlers = [];
  /** @type {Array<(payload: Buffer) => void>} */
  const pongHandlers = [];
  /** @type {Array<(code: number, reason: string) => void>} */
  const closeHandlers = [];
  /** @type {Array<(err: Error) => void>} */
  const errHandlers = [];

  /** @param {number} code @param {string} reason */
  function finishClose(code, reason) {
    if (closed) return;
    closed = true;
    closeCode = code;
    closeReason = reason;
    for (const fn of closeHandlers) fn(closeCode, closeReason);
  }

  /** @param {number} [code] @param {string} [reason] */
  function close(code = 1000, reason = '') {
    if (closed) return;
    try {
      socket.write(encodeClose(code, reason));
    } catch {
      // socket already gone
    }
    socket.end();
    setTimeout(() => socket.destroy(), 200).unref?.();
    finishClose(code, reason);
  }

  /** Immediately destroys a dead/half-open socket without waiting for TCP FIN. @param {string} [reason] */
  function terminate(reason = 'timeout') {
    if (closed) return;
    socket.destroy();
    finishClose(1006, reason);
  }

  /** @param {number} opcode @param {Buffer} payload @param {{ bypassBackpressure?: boolean }} [opts] */
  function sendRaw(opcode, payload, { bypassBackpressure = false } = {}) {
    if (closed || socket.destroyed || !socket.writable) return false;
    if (!bypassBackpressure && socket.writableLength > maxBufferedBytes) return false;
    try {
      socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  function drain() {
    while (!closed && buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0 || !masked) return close(1002, 'protocol error');
      const isControl = opcode >= 0x8;
      if (isControl && !fin) return close(1002, 'fragmented control');

      let len = b1 & 0x7f;
      let pos = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        pos = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        if (hi > 0) return close(1009, 'message too big');
        len = lo;
        pos = 10;
      }
      if (isControl && len > 125) return close(1002, 'control too big');

      const effectiveOp = opcode === 0x0 ? fragOp : opcode;
      const limit = effectiveOp === 0x2 ? maxBinaryBytes : maxTextBytes;
      if (!isControl && (len > limit || fragBytes + len > limit)) {
        return close(1009, 'message too big');
      }
      if (buf.length < pos + 4 + len) return;

      const mask = buf.subarray(pos, pos + 4);
      const data = Buffer.allocUnsafe(len);
      const start = pos + 4;
      for (let i = 0; i < len; i++) data[i] = buf[start + i] ^ mask[i & 3];
      buf = buf.subarray(start + len);

      if (opcode === 0x8) {
        const code = data.length >= 2 ? data.readUInt16BE(0) : 1000;
        const reason = data.length > 2 ? data.subarray(2).toString('utf8') : '';
        return close(code, reason);
      }
      if (opcode === 0x9) {
        sendRaw(0xa, data);
        continue;
      }
      if (opcode === 0xa) {
        for (const fn of pongHandlers) fn(data);
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOp !== null) return close(1002, 'unexpected frame');
        if (fin) {
          const isBin = opcode === 0x2;
          const payload = isBin ? data : data.toString('utf8');
          for (const fn of msgHandlers) fn(payload, isBin);
        } else {
          fragOp = opcode;
          fragParts = [data];
          fragBytes = data.length;
        }
      } else if (opcode === 0x0) {
        if (fragOp === null) return close(1002, 'unexpected continuation');
        fragParts.push(data);
        fragBytes += data.length;
        if (fin) {
          const full = Buffer.concat(fragParts);
          const isBin = fragOp === 0x2;
          fragOp = null;
          fragParts = [];
          fragBytes = 0;
          const payload = isBin ? full : full.toString('utf8');
          for (const fn of msgHandlers) fn(payload, isBin);
        }
      } else {
        return close(1002, 'unknown opcode');
      }
    }
  }

  socket.on('data', (chunk) => {
    if (closed) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    drain();
  });
  socket.on('error', (err) => {
    for (const fn of errHandlers) fn(err);
    finishClose(1006, err.message);
  });
  socket.on('close', () => finishClose(closeCode, closeReason));
  if (buf.length) {
    queueMicrotask(() => {
      if (!closed && buf.length) drain();
    });
  }

  return {
    get readyState() {
      return closed ? 3 : 1;
    },
    get bufferedAmount() {
      return socket.writableLength;
    },
    sendText: (text, opts) => sendRaw(0x1, Buffer.from(text, 'utf8'), opts),
    sendJson: (obj, opts) => sendRaw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'), opts),
    sendBinary: (payload) => sendRaw(0x2, payload),
    ping: (payload = Buffer.alloc(0)) => sendRaw(0x9, payload, { bypassBackpressure: true }),
    close,
    terminate,
    onMessage: (fn) => msgHandlers.push(fn),
    onPong: (fn) => pongHandlers.push(fn),
    onClose: (fn) => closeHandlers.push(fn),
    onError: (fn) => errHandlers.push(fn),
  };
}
