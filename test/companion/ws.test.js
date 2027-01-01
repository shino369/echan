import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { acceptWebSocket } from '../../companion/bridge/ws.js';

describe('zero-dep RFC 6455 WebSocket server (2a)', () => {
  /** @type {http.Server[]} */
  const servers = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      await new Promise((r) => s.close(() => r(undefined)));
    }
  });

  /** @param {Parameters<typeof acceptWebSocket>[3]} [opts] */
  async function startWsServer(opts = {}) {
    /** @type {Array<ReturnType<typeof acceptWebSocket>>} */
    const peers = [];
    const server = http.createServer((_req, res) => res.writeHead(404).end());
    server.on('upgrade', (req, socket, head) => {
      const peer = acceptWebSocket(req, socket, head, opts);
      if (!peer) return;
      peers.push(peer);
      peer.onMessage((data, isBinary) => {
        if (isBinary) peer.sendBinary(/** @type {Buffer} */ (data));
        else peer.sendText(/** @type {string} */ (data));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
    servers.push(server);
    const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
    return { url: `ws://127.0.0.1:${addr.port}/ws`, port: addr.port, peers };
  }

  test('exchanges text and binary frames cleanly with Node built-in WebSocket', async () => {
    const { url } = await startWsServer({ maxBinaryBytes: 128 * 1024 });
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });

    const textEcho = new Promise((resolve) => {
      ws.onmessage = (e) => resolve(e.data);
    });
    ws.send(JSON.stringify({ v: 1, type: 'stop', note: 'こんにちは' }));
    expect(await textEcho).toBe(JSON.stringify({ v: 1, type: 'stop', note: 'こんにちは' }));

    const binPayload = Buffer.alloc(66_000);
    for (let i = 0; i < binPayload.length; i++) binPayload[i] = i & 0xff;
    const binEcho = new Promise((resolve) => {
      ws.onmessage = (e) => resolve(Buffer.from(/** @type {ArrayBuffer} */ (e.data)));
    });
    ws.send(binPayload);
    expect(/** @type {Buffer} */ (await binEcho).equals(binPayload)).toBe(true);

    const closed = new Promise((resolve) => {
      ws.onclose = (e) => resolve(e.code);
    });
    ws.close(1000, 'bye');
    expect(await closed).toBe(1000);
  });

  test('closes with 1009 on oversized text frames and 1002 on unmasked client frames', async () => {
    const { url, port } = await startWsServer({ maxTextBytes: 128 });
    const ws = new WebSocket(url);
    await new Promise((r) => (ws.onopen = r));
    const closeCode = new Promise((r) => (ws.onclose = (e) => r(e.code)));
    ws.send('x'.repeat(200));
    expect(await closeCode).toBe(1009);

    // Send a raw unmasked client frame over TCP -> server must close with 1002.
    const rawClose = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      let upgraded = false;
      /** @type {Buffer[]} */
      const chunks = [];
      sock.on('data', (d) => {
        if (!upgraded) {
          upgraded = true;
          // FIN=1, opcode=1 (text), MASK=0 (illegal from client), len=2, "hi"
          sock.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
        } else {
          chunks.push(Buffer.from(d));
        }
      });
      sock.on('close', () => {
        const all = Buffer.concat(chunks);
        resolve(all.length >= 4 ? all.readUInt16BE(2) : 0);
      });
    });
    expect(rawClose).toBe(1002);
  });

  test('rejects invalid WebSocket upgrade requests with 400', async () => {
    const { port } = await startWsServer();
    const response = await new Promise((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
        );
      });
      let text = '';
      sock.on('data', (d) => (text += d.toString()));
      sock.on('close', () => resolve(text));
    });
    expect(response).toMatch(/^HTTP\/1\.1 400/);
  });

  test('reassembles fragmented masked frames, replies to ping with pong, and rejects invalid opcodes/control frames', async () => {
    const { port, peers } = await startWsServer();
    /** @param {number} opcode @param {Buffer} payload @param {boolean} [fin] @param {number} [rsv] */
    function maskFrame(opcode, payload, fin = true, rsv = 0) {
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3];
      const b0 = (fin ? 0x80 : 0) | rsv | opcode;
      const header =
        payload.length < 126
          ? Buffer.from([b0, 0x80 | payload.length])
          : Buffer.from([b0, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
      return Buffer.concat([header, mask, masked]);
    }

    /** @param {Buffer[]} frames */
    async function rawSession(frames) {
      return new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
              'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
          );
        });
        let upgraded = false;
        /** @type {Buffer[]} */
        const received = [];
        sock.on('data', (d) => {
          if (!upgraded) {
            upgraded = true;
            for (const f of frames) sock.write(f);
          } else {
            received.push(Buffer.from(d));
          }
        });
        sock.on('close', () => resolve(Buffer.concat(received)));
      });
    }

    // Fragmented text ("hel" + "lo") + ping -> pong + pong + empty close
    const okBuf = await rawSession([
      maskFrame(0x1, Buffer.from('hel'), false),
      maskFrame(0x0, Buffer.from('lo'), true),
      maskFrame(0x9, Buffer.from('p'), true),
      maskFrame(0xa, Buffer.alloc(0), true),
      maskFrame(0x8, Buffer.alloc(0), true),
    ]);
    expect(okBuf.toString('utf8')).toContain('hello');
    expect(peers[0]?.readyState).toBe(3);
    expect(peers[0]?.sendText('after-close')).toBe(false);
    expect(peers[0]?.ping()).toBe(false);
    expect(peers[0]?.bufferedAmount).toBe(0);

    // 64-bit length frame (> 4 GiB header) must close with 1009
    const huge64 = Buffer.from([0x82, 0xff, 0x00, 0x00, 0x00, 0x01, 0, 0, 0, 0, 1, 2, 3, 4]);
    const hugeResp = await rawSession([huge64]);
    expect(hugeResp.readUInt16BE(2)).toBe(1009);

    // Protocol violations must close with 1002
    for (const bad of [
      maskFrame(0x1, Buffer.from('a'), true, 0x40), // non-zero RSV
      maskFrame(0x9, Buffer.from('a'), false), // fragmented control
      maskFrame(0x9, Buffer.alloc(126), true), // control > 125
      maskFrame(0x0, Buffer.from('a'), true), // unexpected continuation
      maskFrame(0x5, Buffer.from('a'), true), // unknown opcode
      Buffer.concat([
        maskFrame(0x1, Buffer.from('a'), false),
        maskFrame(0x1, Buffer.from('b'), true),
      ]), // unexpected new data frame during fragmentation
    ]) {
      const resp = await rawSession([bad]);
      expect(resp.length).toBeGreaterThanOrEqual(4);
      expect(resp.readUInt16BE(2)).toBe(1002);
    }
    // Fragmented binary (2 chunks) + socket error propagation
    const { EventEmitter } = await import('node:events');
    const fakeSock = /** @type {any} */ (new EventEmitter());
    fakeSock.write = () => {};
    fakeSock.end = () => {};
    fakeSock.destroy = () => {};
    fakeSock.destroyed = false;
    fakeSock.writable = true;
    fakeSock.writableLength = 0;
    const headFrame = Buffer.concat([
      maskFrame(0x2, Buffer.from([1, 2]), false),
      maskFrame(0x0, Buffer.from([3, 4]), true),
      maskFrame(0xa, Buffer.from('ok'), true),
    ]);
    const peer = acceptWebSocket(
      /** @type {any} */ ({
        headers: {
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      }),
      fakeSock,
      headFrame
    );
    expect(peer).not.toBeNull();
    /** @type {Array<{ data: string | Buffer, isBinary: boolean }>} */
    const pipelined = [];
    let pongPayload = '';
    peer?.onMessage((data, isBinary) => pipelined.push({ data, isBinary }));
    peer?.onPong((p) => (pongPayload = p.toString('utf8')));
    // Pipelined head frames drain in a microtask AFTER onMessage/onPong are attached (r1-11).
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    expect(pipelined).toHaveLength(1);
    expect(pipelined[0].isBinary).toBe(true);
    expect(/** @type {Buffer} */ (pipelined[0].data).equals(Buffer.from([1, 2, 3, 4]))).toBe(true);
    expect(pongPayload).toBe('ok');

    // Critical control messages with bypassBackpressure and heartbeat ping() succeed even when socket buffer is full (s7/s5).
    fakeSock.writableLength = 1024 * 1024;
    expect(peer?.sendJson({ type: 'normal' })).toBe(false);
    expect(peer?.sendJson({ type: 'speech.cancel' }, { bypassBackpressure: true })).toBe(true);
    expect(peer?.ping()).toBe(true);

    let seenErr = '';
    peer?.onError((e) => (seenErr = e.message));
    fakeSock.emit('error', new Error('ECONNRESET'));
    expect(seenErr).toBe('ECONNRESET');
    expect(peer?.readyState).toBe(3);

    // terminate() destroys a half-open socket immediately and triggers onClose with 1006.
    let destroyed = false;
    const sock2 = /** @type {any} */ (new EventEmitter());
    sock2.write = () => {};
    sock2.end = () => {};
    sock2.destroy = () => {
      destroyed = true;
    };
    sock2.destroyed = false;
    sock2.writable = true;
    sock2.writableLength = 0;
    const peer2 = acceptWebSocket(
      /** @type {any} */ ({
        headers: {
          upgrade: 'websocket',
          'sec-websocket-version': '13',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      }),
      sock2,
      Buffer.alloc(0)
    );
    let termCode = 0;
    peer2?.onClose((c) => (termCode = c));
    peer2?.terminate('heartbeat timeout');
    peer2?.terminate('idempotent');
    expect(destroyed).toBe(true);
    expect(termCode).toBe(1006);
  });
});
