import { describe, expect, it } from 'vitest';
import {
  Out,
  StrTable,
  buildContainer,
  crc32,
  writeBindings,
  writeChannels,
  writeGrid,
} from '../src/tools/cubism/p2lrt.js';

describe('p2lrt writer primitives', () => {
  it('computes CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });

  it('deduplicates strings and serializes the string table', () => {
    const t = new StrTable();
    expect(t.ref('a')).toBe(0);
    expect(t.ref('b')).toBe(1);
    expect(t.ref('a')).toBe(0);
    expect(t.ref('')).toBe(0xffffffff);
    expect(t.ref(null)).toBe(0xffffffff);
    expect(t.ref(undefined)).toBe(0xffffffff);
    expect(t.ref(/** @type {any} */ (5))).toBe(0xffffffff);
    const s = t.serialize();
    expect(s.readUInt32LE(0)).toBe(2);
    expect(s.readUInt32LE(4)).toBe(0);
    expect(s.readUInt32LE(8)).toBe(1);
    expect(s.readUInt32LE(12)).toBe(2);
    expect(s.toString('latin1', 16)).toBe('ab');
  });

  it('writes scalars, floats, indices and byte arrays', () => {
    const o = new Out();
    o.raw(Buffer.from([1]))
      .raw(new Uint8Array([]))
      .raw(new Uint8Array([2, 3]))
      .u8(0x1ff)
      .bool(false)
      .bool(true)
      .u16(0x12345)
      .u32(0xffffffff)
      .i32(-2)
      .u64(7)
      .f32(1.5)
      .rgb([1, 2, 3])
      .sref('x', new StrTable())
      .align(8)
      .floats([0.5])
      .indices([0, 65535])
      .indices([70000])
      .byteArray(Buffer.from([9, 8]))
      .plainU32s([4, 5]);
    const b = o.bytes();
    expect(b.length).toBe(o.len);
    expect(b.readUInt8(0)).toBe(1);
    expect(b.readUInt8(3)).toBe(0xff);
    expect(b.readUInt8(4)).toBe(0);
    expect(b.readUInt8(5)).toBe(1);
    expect(b.readUInt16LE(6)).toBe(0x2345);
    expect(b.readUInt32LE(8)).toBe(0xffffffff);
    expect(b.readInt32LE(12)).toBe(-2);
    expect(b.readBigUInt64LE(16)).toBe(7n);
    expect(b.readFloatLE(24)).toBe(1.5);
    expect([28, 32, 36].map((at) => b.readFloatLE(at))).toEqual([1, 2, 3]);
    expect(b.readUInt32LE(40)).toBe(0);
    // align(8) pads 4 zero bytes, then f32 array codec, short index codec (16), long index codec
    // (17), byte array codec (32) and plain u32s.
    expect([...b.subarray(44, 52)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(b.readUInt32LE(52)).toBe(1);
    expect(b.readFloatLE(56)).toBe(0.5);
    expect([...b.subarray(60, 64)]).toEqual([16, 0, 0, 0]);
    expect(b.readUInt16LE(68)).toBe(0);
    expect(b.readUInt16LE(70)).toBe(65535);
    expect([...b.subarray(72, 76)]).toEqual([17, 0, 0, 0]);
    expect(b.readUInt32LE(80)).toBe(70000);
    expect([...b.subarray(84, 88)]).toEqual([32, 0, 0, 0]);
    expect(b.readUInt32LE(88)).toBe(2);
    expect([...b.subarray(92, 94)]).toEqual([9, 8]);
    expect(b.readUInt32LE(94)).toBe(2);
    expect(b.readUInt32LE(98)).toBe(4);
    expect(b.readUInt32LE(102)).toBe(5);
    expect(b.length).toBe(106);
  });

  it('refuses non-finite floats and float32 overflow', () => {
    expect(() => new Out().f32(NaN)).toThrow(/non-finite f32/);
    expect(() => new Out().f32(Infinity)).toThrow(/non-finite f32/);
    expect(() => new Out().f32(1e40)).toThrow(/non-finite f32/);
    expect(() => new Out().floats([1e40])).toThrow(/non-finite f32/);
  });

  it('refuses grid and binding fields that would truncate in u16', () => {
    const grid = (/** @type {any} */ g) =>
      writeGrid(new Out(), g, () => {
        throw new Error('unused');
      });
    expect(() =>
      grid({ axes: new Array(0xffff).fill({ param: 0, keys: [0] }), cells: [] })
    ).toThrow(/too many axes/);
    expect(() =>
      grid({ axes: [{ param: 0, keys: new Array(0x10000).fill(0) }], cells: [] })
    ).toThrow(/too many keys/);
    expect(() =>
      grid({ axes: [{ param: 0, keys: [0] }], cells: [{ coord: [70000], form: 0 }] })
    ).toThrow(/coordinate 70000 is out of range/);
    const binding = (/** @type {any} */ b) => writeBindings(new Out(), b, () => {});
    const shape = { param: 0, keys: [0], neutral: 0, shapes: [], limits: [] };
    expect(() => binding(new Array(0x10000).fill(shape))).toThrow(/too many blend shapes/);
    expect(() =>
      binding([{ ...shape, limits: new Array(0x10000).fill({ param: 0, points: [] }) }])
    ).toThrow(/too many limits/);
    expect(() =>
      binding([{ ...shape, limits: [{ param: 0, points: new Array(0x10000) }] }])
    ).toThrow(/too many points/);
  });

  it('writes grid, channel and binding records', () => {
    const grid = {
      axes: [{ param: 1, keys: [0, 1] }],
      cells: [
        { coord: [0], form: 0.5 },
        { coord: [1], form: 1 },
      ],
    };
    const o = new Out();
    writeGrid(o, null, () => {
      throw new Error('unused');
    });
    writeChannels(o, [
      { channel: 1, kind: 0, grid },
      { channel: 2, kind: 1, grid: { ...grid, cells: [{ coord: [0], form: [1, 1, 1] }] } },
      { channel: 4, kind: 2, grid: { ...grid, cells: [{ coord: [0], form: true }] } },
    ]);
    writeGrid(o, grid, (v) => o.f32(v));
    writeBindings(
      o,
      [
        {
          param: 2,
          keys: [0, 1],
          neutral: 0,
          shapes: [null, { x: 1 }],
          limits: [{ param: 3, points: [[0, 1]] }],
        },
      ],
      (s) => o.f32(s.x)
    );
    const b = o.bytes();
    expect(b.readUInt16LE(0)).toBe(0xffff);
    expect(b.readUInt8(2)).toBe(3);
    expect(b.readUInt8(3)).toBe(1); // channel 1, kind 0
    expect(b.readUInt8(4)).toBe(0);
    expect(b.length).toBeGreaterThan(20);
  });

  it('builds a container with TOC entries, alignment and optional flags', () => {
    const strs = new StrTable();
    strs.ref('x');
    const chunks = [
      { tag: 'TEST', data: Buffer.from([1, 2, 3]) },
      { tag: 'OPTN', version: 2, required: false, data: Buffer.from([4]) },
    ];
    const b = buildContainer(chunks, strs);
    expect(b.toString('latin1', 0, 5)).toBe('P2LRT');
    expect(b.readUInt16LE(8)).toBe(2);
    expect(b.readUInt32LE(16)).toBe(3); // STRS + 2 chunks
    expect(b.readUInt32LE(20)).toBe(32);
    // TOC: STRS at index 0, TEST at 1, OPTN at 2.
    const toc = (/** @type {number} */ i) => 32 + i * 40;
    expect(b.toString('latin1', toc(0), toc(0) + 4)).toBe('STRS');
    expect(b.readUInt16LE(toc(1) + 4)).toBe(1);
    expect(b.readUInt16LE(toc(1) + 6)).toBe(3); // required | CRC
    expect(b.readUInt16LE(toc(2) + 4)).toBe(2);
    expect(b.readUInt16LE(toc(2) + 6)).toBe(2); // optional | CRC
    for (let i = 0; i < 3; i++) {
      const off = Number(b.readBigUInt64LE(toc(i) + 8));
      expect(off % 16).toBe(0);
      expect(Number(b.readBigUInt64LE(toc(i) + 16))).toBe(Number(b.readBigUInt64LE(toc(i) + 24)));
      expect(b.readUInt32LE(toc(i) + 32)).toBe(
        crc32(b.subarray(off, off + Number(b.readBigUInt64LE(toc(i) + 16))))
      );
    }
  });
});
