// P2LRT v2 writer primitives: string table, little-endian out buffer, grid/channel/binding
// encoders, and the chunk container (16-byte aligned, CRC-flagged, uncompressed). Layout follows
// the PSD2Live P2LRT_V2 spec (MIT runtime documentation).

/** @typedef {{ param: number, keys: number[] }} GridAxis */
/** @typedef {{ coord: number[], form: any }} GridCell */
/** @typedef {{ axes: GridAxis[], cells: GridCell[] }} Grid */
/** @typedef {{ channel: number, kind: number, grid: Grid }} Channel */
/** @typedef {{ param: number, points: [number, number][] }} Limit */
/** @typedef {{ param: number, keys: number[], neutral: number, shapes: (any | null)[], limits: Limit[] }} ShapeBinding */
/** @typedef {{ tag: string, version?: number, required?: boolean, data: Buffer }} Chunk */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** @param {Uint8Array} buf */
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class StrTable {
  constructor() {
    /** @type {Map<string, number>} */
    this.map = new Map();
  }

  /** @param {string | null | undefined} s @returns {number} */
  ref(s) {
    if (typeof s !== 'string' || !s) return 0xffffffff;
    let i = this.map.get(s);
    if (i === undefined) {
      i = this.map.size;
      this.map.set(s, i);
    }
    return i;
  }

  /** @returns {Buffer} */
  serialize() {
    const enc = [...this.map.keys()].map((s) => Buffer.from(s, 'utf8'));
    const out = new Out();
    out.u32(enc.length);
    let at = 0;
    out.u32(0);
    for (const e of enc) {
      at += e.length;
      out.u32(at);
    }
    for (const e of enc) out.raw(e);
    return out.bytes();
  }
}

export class Out {
  constructor() {
    /** @type {Buffer[]} */
    this.parts = [];
    this.len = 0;
  }

  /** @param {Uint8Array | Buffer} buf */
  raw(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
    if (b.length) {
      this.parts.push(b);
      this.len += b.length;
    }
    return this;
  }

  /** @param {number} v */
  u8(v) {
    const b = Buffer.allocUnsafe(1);
    b[0] = v & 0xff;
    return this.raw(b);
  }

  /** @param {unknown} v */
  bool(v) {
    return this.u8(v ? 1 : 0);
  }

  /** @param {number} v */
  u16(v) {
    const b = Buffer.allocUnsafe(2);
    b.writeUInt16LE(v & 0xffff);
    return this.raw(b);
  }

  /** @param {number} v */
  u32(v) {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(v >>> 0);
    return this.raw(b);
  }

  /** @param {number} v */
  i32(v) {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(v | 0);
    return this.raw(b);
  }

  /** @param {number} v */
  u64(v) {
    const b = Buffer.allocUnsafe(8);
    b.writeBigUInt64LE(BigInt(v));
    return this.raw(b);
  }

  /** @param {number} v */
  f32(v) {
    if (!Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
      throw new Error(`non-finite f32: ${v}`);
    }
    const b = Buffer.allocUnsafe(4);
    b.writeFloatLE(v);
    return this.raw(b);
  }

  /** @param {[number, number, number] | number[]} c */
  rgb(c) {
    return this.f32(c[0]).f32(c[1]).f32(c[2]);
  }

  /** @param {string | null | undefined} s @param {StrTable} strs */
  sref(s, strs) {
    return this.u32(strs.ref(s));
  }

  /** @param {number} n */
  align(n) {
    while (this.len % n !== 0) this.u8(0);
    return this;
  }

  /** @param {ArrayLike<number>} arr */
  floats(arr) {
    this.align(4).u8(0).u8(0).u8(0).u8(0).u32(arr.length);
    const b = Buffer.allocUnsafe(arr.length * 4);
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (!Number.isFinite(v) || !Number.isFinite(Math.fround(v))) {
        throw new Error(`non-finite f32: ${v}`);
      }
      b.writeFloatLE(v, i * 4);
    }
    return this.raw(b);
  }

  /** @param {ArrayLike<number>} arr */
  indices(arr) {
    let short = true;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] < 0 || arr[i] > 0xffff) {
        short = false;
        break;
      }
    }
    this.align(4)
      .u8(short ? 16 : 17)
      .u8(0)
      .u8(0)
      .u8(0)
      .u32(arr.length);
    const b = Buffer.allocUnsafe(arr.length * (short ? 2 : 4));
    for (let i = 0; i < arr.length; i++) {
      if (short) b.writeUInt16LE(arr[i] & 0xffff, i * 2);
      else b.writeUInt32LE(arr[i] >>> 0, i * 4);
    }
    return this.raw(b);
  }

  /** @param {Uint8Array} buf */
  byteArray(buf) {
    this.align(4).u8(32).u8(0).u8(0).u8(0).u32(buf.length);
    return this.raw(buf);
  }

  /** @param {number[]} arr */
  plainU32s(arr) {
    this.u32(arr.length);
    const b = Buffer.allocUnsafe(arr.length * 4);
    for (let i = 0; i < arr.length; i++) b.writeUInt32LE(arr[i] >>> 0, i * 4);
    return this.raw(b);
  }

  /** @returns {Buffer} */
  bytes() {
    return Buffer.concat(this.parts, this.len);
  }
}

/**
 * @param {Out} out
 * @param {Grid | null} grid
 * @param {(form: any) => void} writeForm
 */
export function writeGrid(out, grid, writeForm) {
  if (!grid) {
    out.u16(0xffff);
    return;
  }
  if (grid.axes.length >= 0xffff) {
    throw new Error(
      `keyform grid has too many axes (${grid.axes.length}; limit ${0xffff - 1})\nFix: use a smaller model`
    );
  }
  out.u16(grid.axes.length);
  for (const axis of grid.axes) {
    if (axis.keys.length > 0xffff) {
      throw new Error(
        `keyform grid axis has too many keys (${axis.keys.length}; limit ${0xffff})\nFix: use a smaller model`
      );
    }
    out.u32(axis.param);
    out.floats(axis.keys);
  }
  out.u32(grid.cells.length);
  for (const cell of grid.cells) {
    for (let i = 0; i < grid.axes.length; i++) {
      const coord = cell.coord[i];
      if (!Number.isInteger(coord) || coord < 0 || coord > 0xffff) {
        throw new Error(
          `keyform grid coordinate ${coord} is out of range (limit ${0xffff})\nFix: use a smaller model`
        );
      }
      out.u16(coord);
    }
    writeForm(cell.form);
  }
}

/**
 * @param {Out} out
 * @param {Channel[]} channels
 */
export function writeChannels(out, channels) {
  out.u8(channels.length);
  for (const ch of channels) {
    out.u8(ch.channel);
    out.u8(ch.kind);
    writeGrid(out, ch.grid, (v) => {
      if (ch.kind === 0) out.f32(v);
      else if (ch.kind === 1) out.rgb(v);
      else out.bool(v);
    });
  }
}

/**
 * @param {Out} out
 * @param {ShapeBinding[]} list
 * @param {(shape: any) => void} writeShape
 */
export function writeBindings(out, list, writeShape) {
  if (list.length > 0xffff) {
    throw new Error(
      `too many blend shapes (${list.length}; limit ${0xffff})\nFix: use a smaller model`
    );
  }
  out.u16(list.length);
  for (const b of list) {
    out.u32(b.param);
    out.floats(b.keys);
    out.u32(b.neutral);
    for (const s of b.shapes) {
      if (s == null) out.u8(0);
      else {
        out.u8(1);
        writeShape(s);
      }
    }
    if (b.limits.length > 0xffff) {
      throw new Error(
        `blend shape has too many limits (${b.limits.length}; limit ${0xffff})\nFix: use a smaller model`
      );
    }
    out.u16(b.limits.length);
    for (const l of b.limits) {
      if (l.points.length > 0xffff) {
        throw new Error(
          `blend shape limit has too many points (${l.points.length}; limit ${0xffff})\nFix: use a smaller model`
        );
      }
      out.u32(l.param);
      out.u16(l.points.length);
      for (const [v, w] of l.points) out.f32(v).f32(w);
    }
  }
}

/**
 * Writes the P2LRT v2 container: fixed 32-byte header, one 40-byte TOC entry per chunk, each
 * chunk 16-byte aligned. STRS is prepended automatically.
 * @param {Chunk[]} chunks
 * @param {StrTable} strs
 * @returns {Buffer}
 */
export function buildContainer(chunks, strs) {
  const all = [{ tag: 'STRS', version: 1, required: true, data: strs.serialize() }, ...chunks];
  const out = new Out();
  out
    .raw(Buffer.from('P2LRT\0\0\0', 'latin1'))
    .u16(2)
    .u16(0)
    .u32(0)
    .u32(all.length)
    .u32(32)
    .u32(0)
    .u32(0);
  let offset = 32 + all.length * 40;
  const entries = [];
  for (const c of all) {
    offset = Math.ceil(offset / 16) * 16;
    entries.push({ ...c, offset, crc: crc32(c.data) });
    offset += c.data.length;
  }
  for (const e of entries) {
    out
      .raw(Buffer.from(e.tag, 'latin1'))
      .u16(e.version ?? 1)
      .u16((e.required === false ? 0 : 1) | 2)
      .u64(e.offset)
      .u64(e.data.length)
      .u64(e.data.length)
      .u32(e.crc)
      .u32(0);
  }
  for (const e of entries) {
    out.align(16);
    out.raw(e.data);
  }
  return out.bytes();
}
