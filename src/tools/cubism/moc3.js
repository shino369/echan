// Live2D Cubism .moc3 reader: header, slot table, count table, and the flat field arrays the
// converter maps into P2LRT. The section layout follows the public Mochi2D schema documentation
// (MIT, waifucave/mochi2d); no Mochi2D code is imported or executed.

/**
 * @typedef {'name' | 'i32' | 'f32' | 'u16' | 'u8'} FieldType
 * @typedef {readonly [key: string, slot: number, type: FieldType, countIndex: number, since?: number]} FieldSpec
 * @typedef {{
 *   version: number, big: boolean, counts: Int32Array,
 *   canvas: { pixelsPerUnit: number, originX: number, originY: number, width: number, height: number, flags: number },
 *   fields: Record<string, any>
 * }} ParsedMoc
 */

/** @type {readonly FieldSpec[]} */
export const MOC_FIELDS = [
  ['part.id', 3, 'name', 0],
  ['part.band', 4, 'i32', 0],
  ['part.firstKeyform', 5, 'i32', 0],
  ['part.keyformCount', 6, 'i32', 0],
  ['part.initiallyVisible', 7, 'i32', 0],
  ['part.enabled', 8, 'i32', 0],
  ['part.parent', 9, 'i32', 0],
  ['part.offscreen', 152, 'i32', 0, 6],
  ['deformer.id', 11, 'name', 1],
  ['deformer.band', 12, 'i32', 1],
  ['deformer.visible', 13, 'i32', 1],
  ['deformer.enabled', 14, 'i32', 1],
  ['deformer.part', 15, 'i32', 1],
  ['deformer.parent', 16, 'i32', 1],
  ['deformer.kind', 17, 'i32', 1],
  ['deformer.kindIndex', 18, 'i32', 1],
  ['warp.band', 19, 'i32', 2],
  ['warp.firstKeyform', 20, 'i32', 2],
  ['warp.keyformCount', 21, 'i32', 2],
  ['warp.pointCount', 22, 'i32', 2],
  ['warp.rows', 23, 'i32', 2],
  ['warp.columns', 24, 'i32', 2],
  ['warp.bilinear', 101, 'i32', 2, 2],
  ['warp.firstColor', 105, 'i32', 2, 4],
  ['rotation.band', 25, 'i32', 3],
  ['rotation.firstKeyform', 26, 'i32', 3],
  ['rotation.keyformCount', 27, 'i32', 3],
  ['rotation.baseAngle', 28, 'f32', 3],
  ['rotation.firstColor', 106, 'i32', 3, 4],
  ['mesh.id', 33, 'name', 4],
  ['mesh.band', 34, 'i32', 4],
  ['mesh.firstKeyform', 35, 'i32', 4],
  ['mesh.keyformCount', 36, 'i32', 4],
  ['mesh.visible', 37, 'i32', 4],
  ['mesh.enabled', 38, 'i32', 4],
  ['mesh.part', 39, 'i32', 4],
  ['mesh.deformer', 40, 'i32', 4],
  ['mesh.texture', 41, 'i32', 4],
  ['mesh.flags', 42, 'u8', 4],
  ['mesh.vertexCount', 43, 'i32', 4],
  ['mesh.firstUv', 44, 'i32', 4],
  ['mesh.firstTriangleIndex', 45, 'i32', 4],
  ['mesh.triangleIndexCount', 46, 'i32', 4],
  ['mesh.firstMask', 47, 'i32', 4],
  ['mesh.maskCount', 48, 'i32', 4],
  ['mesh.firstColor', 107, 'i32', 4, 4],
  ['mesh.blendMode', 153, 'i32', 4, 6],
  ['parameter.id', 50, 'name', 5],
  ['parameter.max', 51, 'f32', 5],
  ['parameter.min', 52, 'f32', 5],
  ['parameter.default', 53, 'f32', 5],
  ['parameter.repeat', 54, 'i32', 5],
  ['parameter.decimals', 55, 'i32', 5],
  ['parameter.firstBinding', 56, 'i32', 5],
  ['parameter.bindingCount', 57, 'i32', 5],
  ['parameter.firstKey', 103, 'i32', 5, 4],
  ['parameter.keyCount', 104, 'i32', 5, 4],
  ['parameter.type', 114, 'i32', 5, 4],
  ['parameter.firstBlendShapeBinding', 115, 'i32', 5, 4],
  ['parameter.blendShapeBindingCount', 116, 'i32', 5, 4],
  ['partKeyform.drawOrder', 58, 'f32', 6],
  ['partKeyform.offscreenKeyform', 160, 'i32', 6, 6],
  ['warpKeyform.opacity', 59, 'f32', 7],
  ['warpKeyform.firstPosition', 60, 'i32', 7],
  ['warpKeyform.multiplyColor', 137, 'i32', 7, 5],
  ['warpKeyform.screenColor', 138, 'i32', 7, 5],
  ['rotationKeyform.opacity', 61, 'f32', 8],
  ['rotationKeyform.angle', 62, 'f32', 8],
  ['rotationKeyform.originX', 63, 'f32', 8],
  ['rotationKeyform.originY', 64, 'f32', 8],
  ['rotationKeyform.scale', 65, 'f32', 8],
  ['rotationKeyform.mirrorX', 66, 'i32', 8],
  ['rotationKeyform.mirrorY', 67, 'i32', 8],
  ['rotationKeyform.multiplyColor', 139, 'i32', 8, 5],
  ['rotationKeyform.screenColor', 140, 'i32', 8, 5],
  ['meshKeyform.opacity', 68, 'f32', 9],
  ['meshKeyform.drawOrder', 69, 'f32', 9],
  ['meshKeyform.firstPosition', 70, 'i32', 9],
  ['meshKeyform.multiplyColor', 141, 'i32', 9, 5],
  ['meshKeyform.screenColor', 142, 'i32', 9, 5],
  ['glueKeyform.intensity', 100, 'f32', 22],
  ['glue.id', 90, 'name', 20],
  ['glue.band', 91, 'i32', 20],
  ['glue.firstKeyform', 92, 'i32', 20],
  ['glue.keyformCount', 93, 'i32', 20],
  ['glue.meshA', 94, 'i32', 20],
  ['glue.meshB', 95, 'i32', 20],
  ['glue.firstInfo', 96, 'i32', 20],
  ['glue.infoCount', 97, 'i32', 20],
  ['glueInfo.weight', 98, 'f32', 21],
  ['glueInfo.vertex', 99, 'u16', 21],
  ['offscreen.part', 155, 'i32', 35, 6],
  ['offscreen.flags', 156, 'u8', 35, 6],
  ['offscreen.blendMode', 157, 'i32', 35, 6],
  ['offscreen.firstMask', 158, 'i32', 35, 6],
  ['offscreen.maskCount', 159, 'i32', 35, 6],
  ['bsBinding.firstKey', 117, 'i32', 25, 4],
  ['bsBinding.keyCount', 118, 'i32', 25, 4],
  ['bsBinding.baseKey', 119, 'i32', 25, 4],
  ['bsKeyformBinding.binding', 120, 'i32', 26, 4],
  ['bsKeyformBinding.firstKeyform', 121, 'i32', 26, 4],
  ['bsKeyformBinding.keyformCount', 122, 'i32', 26, 4],
  ['bsKeyformBinding.firstConstraintEntry', 123, 'i32', 26, 4],
  ['bsKeyformBinding.constraintEntryCount', 124, 'i32', 26, 4],
  ['warpTarget.warp', 125, 'i32', 27, 4],
  ['warpTarget.firstBinding', 126, 'i32', 27, 4],
  ['warpTarget.bindingCount', 127, 'i32', 27, 4],
  ['meshTarget.mesh', 128, 'i32', 28, 4],
  ['meshTarget.firstBinding', 129, 'i32', 28, 4],
  ['meshTarget.bindingCount', 130, 'i32', 28, 4],
  ['constraintIndex', 131, 'i32', 29, 4],
  ['constraint.parameter', 132, 'i32', 30, 4],
  ['constraint.firstValue', 133, 'i32', 30, 4],
  ['constraint.valueCount', 134, 'i32', 30, 4],
  ['constraintValue.key', 135, 'f32', 31, 4],
  ['constraintValue.weight', 136, 'f32', 31, 4],
  ['partTarget.part', 143, 'i32', 32, 5],
  ['partTarget.firstBinding', 144, 'i32', 32, 5],
  ['partTarget.bindingCount', 145, 'i32', 32, 5],
  ['rotationTarget.rotation', 146, 'i32', 33, 5],
  ['rotationTarget.firstBinding', 147, 'i32', 33, 5],
  ['rotationTarget.bindingCount', 148, 'i32', 33, 5],
  ['glueTarget.glue', 149, 'i32', 34, 5],
  ['glueTarget.firstBinding', 150, 'i32', 34, 5],
  ['glueTarget.bindingCount', 151, 'i32', 34, 5],
  // Pools
  ['positions', 71, 'f32', 10],
  ['bindingIndex', 72, 'i32', 11],
  ['band.firstEntry', 73, 'i32', 12],
  ['band.entryCount', 74, 'i32', 12],
  ['binding.firstKey', 75, 'i32', 13],
  ['binding.keyCount', 76, 'i32', 13],
  ['keys', 77, 'f32', 14],
  ['uvs', 78, 'f32', 15],
  ['triangleIndices', 79, 'u16', 16],
  ['maskEntries', 80, 'i32', 17],
  ['group.firstObject', 81, 'i32', 18],
  ['group.objectCount', 82, 'i32', 18],
  ['group.entryCount', 83, 'i32', 18],
  ['group.maxDrawOrder', 84, 'i32', 18],
  ['group.minDrawOrder', 85, 'i32', 18],
  ['groupObject.kind', 86, 'i32', 19],
  ['groupObject.index', 87, 'i32', 19],
  ['groupObject.nestedGroup', 88, 'i32', 19],
  ['multiplyColor.r', 108, 'f32', 23, 4],
  ['multiplyColor.g', 109, 'f32', 23, 4],
  ['multiplyColor.b', 110, 'f32', 23, 4],
  ['screenColor.r', 111, 'f32', 24, 4],
  ['screenColor.g', 112, 'f32', 24, 4],
  ['screenColor.b', 113, 'f32', 24, 4],
];

const TYPE_SIZE = { name: 64, u8: 1, u16: 2, i32: 4, f32: 4 };
/** Default cap on the bytes allocated across all parsed field arrays. */
export const MAX_MOC_ALLOC = 512 * 1024 * 1024;

/**
 * Parses a .moc3 buffer. Throws with a clear message when the file is not a valid moc3 of a
 * supported version, has a negative count, allocates too much across its field arrays, or is
 * truncated.
 * @param {Uint8Array} buf
 * @param {{ maxAlloc?: number }} [options]
 * @returns {ParsedMoc}
 */
export function parseMoc(buf, options = {}) {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 64 || b.toString('latin1', 0, 4) !== 'MOC3') {
    throw new Error('not a .moc3 file (bad magic bytes)');
  }
  const version = b[4];
  if (version < 1 || version > 6) {
    throw new Error(
      `unsupported .moc3 version ${version}\nFix: re-export the model in Cubism Editor 4.0 or later`
    );
  }
  const big = b[5] !== 0;
  /** @type {{ i32: (o: number) => number, u16: (o: number) => number, u32: (o: number) => number, f32: (o: number) => number }} */
  const rd = {
    i32: (o) => (big ? b.readInt32BE(o) : b.readInt32LE(o)),
    u16: (o) => (big ? b.readUInt16BE(o) : b.readUInt16LE(o)),
    u32: (o) => (big ? b.readUInt32BE(o) : b.readUInt32LE(o)),
    f32: (o) => (big ? b.readFloatBE(o) : b.readFloatLE(o)),
  };
  const slotCount = version >= 6 ? 1440 : 480;
  if (b.length < 64 + slotCount * 4) throw new Error('truncated .moc3 file (slot table)');
  const slots = new Uint32Array(slotCount);
  for (let i = 0; i < slotCount; i++) slots[i] = rd.u32(64 + i * 4);
  const countLen = version >= 5 ? 64 : 32;
  if (slots[0] + countLen * 4 > b.length) throw new Error('truncated .moc3 file (count table)');
  const counts = new Int32Array(countLen);
  for (let i = 0; i < countLen; i++) {
    counts[i] = rd.i32(slots[0] + i * 4);
    if (counts[i] < 0) {
      throw new Error(
        `invalid .moc3 count ${counts[i]} at ${i}\nFix: re-export the model in Cubism Editor`
      );
    }
  }
  const canvasOff = slots[1];
  if (canvasOff + 21 > b.length) throw new Error('truncated .moc3 file (canvas)');
  const canvas = {
    pixelsPerUnit: rd.f32(canvasOff),
    originX: rd.f32(canvasOff + 4),
    originY: rd.f32(canvasOff + 8),
    width: rd.f32(canvasOff + 12),
    height: rd.f32(canvasOff + 16),
    flags: b[canvasOff + 20],
  };
  /** @type {Record<string, any>} */
  const fields = {};
  const maxAlloc = options.maxAlloc ?? MAX_MOC_ALLOC;
  let allocBytes = 0;
  for (const [key, slot, type, count, since = 1] of MOC_FIELDS) {
    if (since > version) continue;
    const n = counts[count];
    const off = slots[slot];
    const size = TYPE_SIZE[type];
    if (n > 0) {
      if (off + n * size > b.length) {
        throw new Error(`truncated .moc3 file (${key}: ${n} entries at ${off})`);
      }
      allocBytes += n * size;
      if (allocBytes > maxAlloc) {
        throw new Error(
          `.moc3 fields are too large (${allocBytes} bytes; limit ${maxAlloc})\nFix: use a smaller model`
        );
      }
    }
    /** @type {any} */
    let v;
    if (type === 'name') {
      v = [];
      for (let i = 0; i < n; i++) {
        const raw = b.subarray(off + i * 64, off + i * 64 + 64);
        const end = raw.indexOf(0);
        v.push(raw.toString('utf8', 0, end < 0 ? 64 : end));
      }
    } else if (type === 'u8') {
      v = new Uint8Array(n);
      for (let i = 0; i < n; i++) v[i] = b[off + i];
    } else if (type === 'u16') {
      v = new Uint16Array(n);
      for (let i = 0; i < n; i++) v[i] = rd.u16(off + i * 2);
    } else if (type === 'f32') {
      v = new Float32Array(n);
      for (let i = 0; i < n; i++) v[i] = rd.f32(off + i * 4);
    } else {
      v = new Int32Array(n);
      for (let i = 0; i < n; i++) v[i] = rd.i32(off + i * 4);
    }
    fields[key] = v;
  }
  return { version, big, counts, canvas, fields };
}
