// Synthetic Cubism fixtures for converter tests: a moc3 builder that lays out the slot/count
// tables and field arrays from MOC_FIELDS, a rich multi-feature model, and package helpers.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { MOC_FIELDS } from '../src/tools/cubism/moc3.js';
import { crc32 } from '../src/tools/cubism/p2lrt.js';

const TYPE_SIZE = { name: 64, u8: 1, u16: 2, i32: 4, u32: 4, f32: 4 };

/**
 * Builds a moc3 buffer from counts and flat field arrays.
 * @param {{
 *   version?: number, big?: boolean,
 *   canvas?: { pixelsPerUnit: number, originX: number, originY: number, width: number, height: number, flags: number },
 *   counts?: Record<number, number>, fields?: Record<string, any>
 * }} [o]
 */
export function buildMoc({
  version = 5,
  big = false,
  canvas = { pixelsPerUnit: 100, originX: 0, originY: 0, width: 200, height: 300, flags: 0 },
  counts = {},
  fields = {},
} = {}) {
  const slotCount = version >= 6 ? 1440 : 480;
  const countLen = version >= 5 ? 64 : 32;
  const countArr = new Int32Array(countLen);
  for (const [i, n] of Object.entries(counts)) countArr[Number(i)] = n;
  const slots = new Uint32Array(slotCount);
  const countsOff = 64 + slotCount * 4;
  const canvasOff = countsOff + countLen * 4;
  slots[0] = countsOff;
  slots[1] = canvasOff;
  let offset = canvasOff + 24;
  /** @type {{ offset: number, buf: Buffer }[]} */
  const data = [];
  for (const [key, slot, type, countIdx, since = 1] of MOC_FIELDS) {
    if (since > version) continue;
    const n = countArr[countIdx];
    slots[slot] = offset;
    if (n === 0) continue;
    const size = TYPE_SIZE[type];
    const buf = Buffer.alloc(n * size);
    const raw = fields[key];
    for (let i = 0; i < n; i++) {
      const at = i * size;
      const v = raw ? raw[i] : undefined;
      if (type === 'name') {
        Buffer.from(String(v ?? ''), 'utf8').copy(buf, at, 0, 64);
      } else if (type === 'u8') {
        buf[at] = Number(v ?? 0) & 0xff;
      } else if (type === 'u16') {
        if (big) buf.writeUInt16BE(Number(v ?? 0) & 0xffff, at);
        else buf.writeUInt16LE(Number(v ?? 0) & 0xffff, at);
      } else if (type === 'f32') {
        if (big) buf.writeFloatBE(Number(v ?? 0), at);
        else buf.writeFloatLE(Number(v ?? 0), at);
      } else if (big) {
        buf.writeInt32BE(Number(v ?? 0) | 0, at);
      } else {
        buf.writeInt32LE(Number(v ?? 0) | 0, at);
      }
    }
    data.push({ offset, buf });
    offset += n * size;
  }
  const out = Buffer.alloc(offset);
  out.write('MOC3', 0, 'latin1');
  out[4] = version;
  out[5] = big ? 1 : 0;
  for (let i = 0; i < slotCount; i++) {
    if (big) out.writeUInt32BE(slots[i], 64 + i * 4);
    else out.writeUInt32LE(slots[i], 64 + i * 4);
  }
  for (let i = 0; i < countLen; i++) {
    if (big) out.writeInt32BE(countArr[i], countsOff + i * 4);
    else out.writeInt32LE(countArr[i], countsOff + i * 4);
  }
  /** @param {number} at @param {number} v */
  const f32 = (at, v) => (big ? out.writeFloatBE(v, at) : out.writeFloatLE(v, at));
  f32(canvasOff, canvas.pixelsPerUnit);
  f32(canvasOff + 4, canvas.originX);
  f32(canvasOff + 8, canvas.originY);
  f32(canvasOff + 12, canvas.width);
  f32(canvasOff + 16, canvas.height);
  out[canvasOff + 20] = canvas.flags;
  for (const d of data) d.buf.copy(out, d.offset);
  return out;
}

/**
 * A 24-byte PNG header with the given dimensions (enough for the converter's PNG check).
 * @param {number} width @param {number} height
 */
export function png(width, height) {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A small valid RGBA PNG (transparent) that the P2L runtime can load. @param {number} [width] @param {number} [height] */
export function validPng(width = 1, height = 1) {
  /** @param {string} type @param {Buffer} data */
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Writes a Cubism package folder: model3.json, the moc3, and companion files.
 * @param {string} dir
 * @param {{
 *   model3?: any, moc?: Buffer, model3Name?: string, mocName?: string,
 *   files?: Record<string, string | Buffer>
 * }} [o]
 */
export function writePackage(
  dir,
  {
    model3 = {},
    moc = buildMoc(),
    model3Name = 'model.model3.json',
    mocName = 'model.moc3',
    files = {},
  } = {}
) {
  mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  writeFileSync(path.join(dir, mocName), moc);
  writeFileSync(path.join(dir, model3Name), JSON.stringify(model3, null, 2));
  return { dir, model3Name, model3Path: path.join(dir, model3Name) };
}

/**
 * A compact constant mesh model with parameters and the given mesh names; enough for fallback hit
 * areas, version differences, and companion-chunk tests.
 * @param {{
 *   version?: number, big?: boolean, meshNames?: string[], paramNames?: string[],
 *   partNames?: string[], colors?: boolean, blendMode?: number[],
 *   paramDefs?: { min?: number, max?: number, def?: number, repeat?: number, type?: number }[],
 *   mutate?: ((fields: Record<string, any>, counts: Record<number, number>) => void) | null
 * }} [o]
 */
export function buildTinyMoc({
  version = 5,
  big = false,
  meshNames = ['mesh'],
  paramNames = ['ParamAngleX', 'ParamEyeLOpen', 'ParamMouthOpenY'],
  partNames = ['Part0'],
  colors = version >= 4,
  blendMode = [],
  paramDefs = [],
  mutate = null,
} = {}) {
  const nP = paramNames.length;
  const nM = meshNames.length;
  const nPart = partNames.length;
  /** @type {Record<string, any>} */
  const fields = {};
  /** @type {Record<number, number>} */
  const counts = { 0: nPart, 1: 0, 2: 0, 3: 0, 4: nM, 5: nP, 6: nPart, 7: 0, 8: 0, 9: nM };
  // Positions: 3 vertices per mesh, one keyform each.
  const positions = [];
  const uvs = [];
  const indices = [];
  for (let m = 0; m < nM; m++) positions.push(0, 0, 1, 0, 0, 1);
  fields['mesh.id'] = meshNames;
  fields['meshKeyform.opacity'] = new Array(nM).fill(1);
  fields['meshKeyform.drawOrder'] = meshNames.map((_, i) => 100 + i);
  fields['meshKeyform.firstPosition'] = meshNames.map((_, i) => i * 6);
  fields['mesh.firstKeyform'] = meshNames.map((_, i) => i);
  fields['mesh.keyformCount'] = new Array(nM).fill(1);
  fields['mesh.band'] = new Array(nM).fill(0);
  fields['mesh.vertexCount'] = new Array(nM).fill(3);
  fields['mesh.firstUv'] = meshNames.map((_, i) => i * 6);
  fields['mesh.firstTriangleIndex'] = meshNames.map((_, i) => i * 3);
  fields['mesh.triangleIndexCount'] = new Array(nM).fill(3);
  fields['mesh.maskCount'] = new Array(nM).fill(0);
  fields['mesh.firstMask'] = new Array(nM).fill(0);
  fields['mesh.visible'] = new Array(nM).fill(1);
  fields['mesh.enabled'] = new Array(nM).fill(1);
  fields['mesh.part'] = meshNames.map((_, i) => i % nPart);
  fields['mesh.deformer'] = new Array(nM).fill(-1);
  fields['mesh.texture'] = new Array(nM).fill(0);
  fields['mesh.flags'] = new Array(nM).fill(0);
  fields['mesh.blendMode'] = meshNames.map((_, i) => blendMode[i] ?? 0);
  for (let m = 0; m < nM; m++) {
    uvs.push(0, 0, 0.5, 0, 0, 0.5);
    indices.push(0, 1, 2);
  }
  counts[10] = positions.length;
  counts[15] = uvs.length;
  counts[16] = indices.length;
  counts[12] = 1;
  counts[14] = 0;
  counts[17] = 0;
  counts[18] = 0;
  fields['positions'] = positions;
  fields['uvs'] = uvs;
  fields['triangleIndices'] = indices;
  fields['band.firstEntry'] = [0];
  fields['band.entryCount'] = [0];
  // Parts
  fields['part.id'] = partNames;
  fields['part.band'] = new Array(nPart).fill(0);
  fields['part.firstKeyform'] = partNames.map((_, i) => i);
  fields['part.keyformCount'] = new Array(nPart).fill(1);
  fields['part.initiallyVisible'] = new Array(nPart).fill(1);
  fields['part.enabled'] = new Array(nPart).fill(1);
  fields['part.parent'] = new Array(nPart).fill(-1);
  fields['partKeyform.drawOrder'] = partNames.map((_, i) => 10 + i);
  // Parameters
  fields['parameter.id'] = paramNames;
  fields['parameter.min'] = paramNames.map((_, i) => paramDefs[i]?.min ?? 0);
  fields['parameter.max'] = paramNames.map((_, i) => paramDefs[i]?.max ?? 1);
  fields['parameter.default'] = paramNames.map((_, i) => paramDefs[i]?.def ?? 0);
  fields['parameter.repeat'] = paramNames.map((_, i) => paramDefs[i]?.repeat ?? 0);
  fields['parameter.decimals'] = new Array(nP).fill(2);
  fields['parameter.firstBinding'] = new Array(nP).fill(0);
  fields['parameter.bindingCount'] = new Array(nP).fill(0);
  fields['parameter.type'] = paramNames.map((_, i) => paramDefs[i]?.type ?? 0);
  counts[13] = 0;
  counts[11] = 0;
  counts[6] = nPart;
  if (colors) {
    counts[23] = 1;
    counts[24] = 1;
    fields['multiplyColor.r'] = [1];
    fields['multiplyColor.g'] = [1];
    fields['multiplyColor.b'] = [1];
    fields['screenColor.r'] = [0];
    fields['screenColor.g'] = [0];
    fields['screenColor.b'] = [0];
    fields['warp.firstColor'] = [];
    fields['rotation.firstColor'] = [];
    fields['mesh.firstColor'] = new Array(nM).fill(0);
  }
  // Keep the v6 offscreen tables at zero entries while still exercising their field arrays.
  counts[35] = 0;
  if (mutate) mutate(fields, counts);
  return buildMoc({ version, big, counts, fields });
}

/**
 * A feature-rich synthetic model: warps/rotations with parameters and colors, blend shapes on
 * warp/rotation/mesh/part targets, a constraint, glue, nested draw groups, masks, v6 blend modes.
 * @param {{
 *   version?: number, big?: boolean, constantChannels?: boolean,
 *   mutate?: ((fields: Record<string, any>, counts: Record<number, number>) => void) | null
 * }} [o]
 */
export function buildRichMoc({
  version = 5,
  big = false,
  constantChannels = false,
  mutate = null,
} = {}) {
  /** @type {number[]} */
  const positions = [];
  /** @param {number[]} arr */
  const pushPos = (arr) => {
    const at = positions.length;
    positions.push(...arr);
    return at;
  };
  const fields = {};
  /** @type {Record<number, number>} */
  const counts = {
    0: 2, // parts
    1: 3, // deformers
    2: 1, // warps
    3: 2, // rotations
    4: 3, // meshes
    5: 6, // parameters
    6: 8, // part keyforms
    7: 15, // warp keyforms
    8: 8, // rotation keyforms
    9: 17, // mesh keyforms
    11: 2, // bindingIndex
    12: 3, // bands
    13: 2, // bindings
    14: 7, // keys
    15: 12, // uvs
    16: 9, // triangle indices
    17: 2, // mask entries
    18: 2, // groups
    19: 4, // group objects
    20: 1, // glues
    21: 2, // glue info
    22: 4, // glue keyforms
    23: 2, // multiply colors
    24: 2, // screen colors
    25: 2, // bs bindings
    26: 4, // bs keyform bindings
    27: 1, // warp targets
    28: 1, // mesh targets
    29: 1, // constraint indices
    30: 1, // constraints
    31: 2, // constraint values
    32: 1, // part targets
    33: 1, // rotation targets
  };

  // ---- parts ----
  fields['part.id'] = ['Body', 'Arm'];
  fields['part.band'] = [0, 2];
  fields['part.firstKeyform'] = [0, 1];
  fields['part.keyformCount'] = [1, 4];
  fields['part.initiallyVisible'] = [1, 0];
  fields['part.enabled'] = [1, 1];
  fields['part.parent'] = [-1, 0];
  fields['partKeyform.drawOrder'] = [5, 10, 20, 30, 40, 99, 7, 8];

  // ---- deformers ----
  fields['deformer.id'] = ['Warp0', 'Rot1', 'Rot2'];
  fields['deformer.band'] = [1, 2, 0];
  fields['deformer.visible'] = [1, 0, 1];
  fields['deformer.enabled'] = [1, 1, 0];
  fields['deformer.part'] = [1, 1, 0];
  fields['deformer.parent'] = [-1, 0, 1];
  fields['deformer.kind'] = [0, 1, 1];
  fields['deformer.kindIndex'] = [0, 0, 1];
  fields['warp.band'] = [1];
  fields['warp.firstKeyform'] = [0];
  fields['warp.keyformCount'] = [12];
  fields['warp.pointCount'] = [4];
  fields['warp.rows'] = [1];
  fields['warp.columns'] = [1];
  fields['warp.bilinear'] = [1];
  fields['warp.firstColor'] = [0];

  // ---- keys / bindings / bands ----
  fields['keys'] = [0, 0.3, 0.6, 1, 0, 0.5, 1];
  fields['binding.firstKey'] = [0, 4];
  fields['binding.keyCount'] = [4, 3];
  fields['bindingIndex'] = [0, 1];
  fields['band.firstEntry'] = [0, 0, 0];
  fields['band.entryCount'] = [0, 2, 1];

  // ---- parameters ----
  fields['parameter.id'] = ['ParamA', 'ParamB', 'ParamC', 'ParamD', 'ParamAngleX', 'ParamEyeLOpen'];
  fields['parameter.min'] = [0, 0, 0, 0, -30, 0];
  fields['parameter.max'] = [1, 1, 1, 1, 30, 1];
  fields['parameter.default'] = [0.5, 1.25, 0.25, 0, -5, 1];
  fields['parameter.repeat'] = [0, 1, 0, 0, 0, 0];
  fields['parameter.decimals'] = [2, 2, 2, 2, 2, 2];
  fields['parameter.firstBinding'] = [0, 0, 1, 0, 0, 0];
  fields['parameter.bindingCount'] = [1, 0, 1, 0, 0, 0];
  fields['parameter.firstKey'] = [0, 0, 0, 0, 0, 0];
  fields['parameter.keyCount'] = [0, 0, 0, 0, 0, 0];
  fields['parameter.type'] = [0, 0, 0, 1, 0, 0];
  fields['parameter.firstBlendShapeBinding'] = [0, 0, 0, 0, 0, 0];
  fields['parameter.blendShapeBindingCount'] = [0, 0, 0, 2, 0, 0];

  // ---- warp keyforms ----
  const warpPos = [];
  const warpOpacity = [];
  const warpMul = [];
  const warpScr = [];
  for (let kf = 0; kf < 15; kf++) {
    warpPos.push(pushPos([0.05 * kf, 0, 1, 0.01 * kf, 0, 1, 1 + 0.02 * kf, 1]));
    warpOpacity.push(constantChannels ? 1 : kf < 12 ? 1 - 0.05 * (kf % 3) : 0.5 + 0.1 * (kf - 12));
    const colorIdx = [0, 1, -1, 5][kf % 4];
    warpMul.push(colorIdx);
    warpScr.push([1, 0, 5, -1][kf % 4]);
  }
  fields['warpKeyform.opacity'] = warpOpacity;
  fields['warpKeyform.firstPosition'] = warpPos;
  fields['warpKeyform.multiplyColor'] = warpMul;
  fields['warpKeyform.screenColor'] = warpScr;

  // ---- rotation keyforms (rot1 base 0..3, bs 4..6, rot2 base 7) ----
  fields['rotation.band'] = [2, 0];
  fields['rotation.firstKeyform'] = [0, 7];
  fields['rotation.keyformCount'] = [4, 1];
  fields['rotation.baseAngle'] = [0.5, -0.25];
  fields['rotation.firstColor'] = [0, 1];
  fields['rotationKeyform.opacity'] = [1, 0.8, 0.6, 0.7, 0.1, 0.2, 0.3, 1];
  fields['rotationKeyform.angle'] = [0, 0.1, 0.2, 0.3, 0.4, 0.15, 0.25, 0.5];
  fields['rotationKeyform.originX'] = [0, 1, 2, 3, 4, 1, 2, 10];
  fields['rotationKeyform.originY'] = [0, -1, -2, -3, 4, 1, 2, -2];
  fields['rotationKeyform.scale'] = [1, 1, 1, 1, 1, 1.5, 1.2, 2];
  fields['rotationKeyform.mirrorX'] = [1, 1, 0, 0, 1, 1, 0, 0];
  fields['rotationKeyform.mirrorY'] = [0, 0, 1, 0, 0, 0, 1, 1];
  fields['rotationKeyform.multiplyColor'] = [-1, 0, 1, 5, 0, 0, 1, 1];
  fields['rotationKeyform.screenColor'] = [0, 5, -1, 1, 1, 0, 0, 0];

  // ---- meshes ----
  fields['mesh.id'] = ['face', 'neck', 'topwear'];
  fields['mesh.band'] = [1, 0, 0];
  fields['mesh.firstKeyform'] = [0, 12, 13];
  fields['mesh.keyformCount'] = [12, 1, 1];
  fields['mesh.visible'] = [1, 0, 1];
  fields['mesh.enabled'] = [1, 1, 0];
  fields['mesh.part'] = [1, 1, 0];
  fields['mesh.deformer'] = [0, 1, 2];
  fields['mesh.texture'] = [0, 0, 0];
  fields['mesh.flags'] = [9, 6, 0];
  fields['mesh.vertexCount'] = [3, 2, 1];
  fields['mesh.firstUv'] = [0, 6, 10];
  fields['mesh.firstTriangleIndex'] = [0, 3, 6];
  fields['mesh.triangleIndexCount'] = [3, 3, 3];
  fields['mesh.firstMask'] = [0, 0, 0];
  fields['mesh.maskCount'] = [2, 0, 0];
  fields['mesh.firstColor'] = [0, 1, 0];
  fields['mesh.blendMode'] = [1 | (2 << 8), 0, 3 | (1 << 8)];
  fields['maskEntries'] = [1, -1];
  fields['uvs'] = [0, 0, 0.5, 0, 0, 0.5, 0, 1, 1, 0, 1, 1];
  fields['triangleIndices'] = [0, 1, 2, 0, 1, 0, 0, 0, 0];

  const meshPos = new Array(17).fill(0);
  const meshDo = new Array(17).fill(100);
  const meshOp = new Array(17).fill(1);
  const meshMul = new Array(17).fill(0);
  const meshScr = new Array(17).fill(0);
  // mesh0: 12 base keyforms (ParamA x ParamC), deltas depend on both axes.
  for (let a = 0; a < 4; a++) {
    for (let c = 0; c < 3; c++) {
      const kf = a * 3 + c;
      const dx = 0.01 * a + 0.02 * c;
      const dy = 0.01 * a;
      meshPos[kf] = pushPos([dx, dy, 1 + dx, dy, dx, 1 + dy]);
      meshDo[kf] = 100 + 10 * a + c;
      meshOp[kf] = 1 - 0.05 * (a % 2) - 0.02 * c;
      meshMul[kf] = [0, 1, -1, 5][kf % 4];
      meshScr[kf] = [1, 0, 5, -1][kf % 4];
    }
  }
  meshPos[12] = pushPos([0, 0, 0.5, 0]); // mesh1
  meshDo[12] = 200;
  meshOp[12] = 0.5;
  meshPos[13] = pushPos([0, 0]); // mesh2
  meshDo[13] = 300;
  meshOp[13] = 1;
  // mesh0 blend shape keyforms 14..16 (neutral at 15)
  for (const kf of [14, 15, 16]) {
    meshPos[kf] = pushPos([0.05 * (kf - 13), 0, 0, 0, 0, 0.05 * (kf - 13)]);
    meshDo[kf] = 5 * (kf - 13);
    meshOp[kf] = 0.1 * (kf - 13);
    meshMul[kf] = 0;
    meshScr[kf] = 0;
  }
  fields['meshKeyform.firstPosition'] = meshPos;
  fields['meshKeyform.drawOrder'] = meshDo;
  fields['meshKeyform.opacity'] = meshOp;
  fields['meshKeyform.multiplyColor'] = meshMul;
  fields['meshKeyform.screenColor'] = meshScr;

  // ---- colors ----
  counts[23] = 2;
  counts[24] = 2;
  fields['multiplyColor.r'] = [1, 0.9];
  fields['multiplyColor.g'] = [0.8, 0.7];
  fields['multiplyColor.b'] = [0.5, 0.4];
  fields['screenColor.r'] = [0, 0.1];
  fields['screenColor.g'] = [0, 0.2];
  fields['screenColor.b'] = [0, 0.3];

  // ---- blend shapes / constraints / targets ----
  fields['bsBinding.firstKey'] = [0, 4];
  fields['bsBinding.keyCount'] = [3, 3];
  fields['bsBinding.baseKey'] = [1, 0];
  fields['bsKeyformBinding.binding'] = [0, 1, 0, 1];
  fields['bsKeyformBinding.firstKeyform'] = [12, 4, 14, 5];
  fields['bsKeyformBinding.keyformCount'] = [3, 3, 3, 3];
  fields['bsKeyformBinding.firstConstraintEntry'] = [0, 0, 0, 0];
  fields['bsKeyformBinding.constraintEntryCount'] = [1, 0, 0, 0];
  fields['constraint.parameter'] = [4];
  fields['constraint.firstValue'] = [0];
  fields['constraint.valueCount'] = [2];
  fields['constraintValue.key'] = [0, 1];
  fields['constraintValue.weight'] = [1, 0.5];
  fields['constraintIndex'] = [0];
  fields['warpTarget.warp'] = [0];
  fields['warpTarget.firstBinding'] = [0];
  fields['warpTarget.bindingCount'] = [1];
  fields['rotationTarget.rotation'] = [0];
  fields['rotationTarget.firstBinding'] = [1];
  fields['rotationTarget.bindingCount'] = [1];
  fields['meshTarget.mesh'] = [0];
  fields['meshTarget.firstBinding'] = [2];
  fields['meshTarget.bindingCount'] = [1];
  fields['partTarget.part'] = [1];
  fields['partTarget.firstBinding'] = [3];
  fields['partTarget.bindingCount'] = [1];

  // ---- glue ----
  fields['glue.id'] = ['Glue0'];
  fields['glue.band'] = [2];
  fields['glue.firstKeyform'] = [0];
  fields['glue.keyformCount'] = [4];
  fields['glue.meshA'] = [0];
  fields['glue.meshB'] = [1];
  fields['glue.firstInfo'] = [0];
  fields['glue.infoCount'] = [2];
  fields['glueKeyform.intensity'] = constantChannels ? [1, 1, 1, 1] : [1, 0.5, 0.8, 1];
  fields['glueInfo.weight'] = [0.5, 0.5];
  fields['glueInfo.vertex'] = [0, 1];

  // ---- draw groups ----
  fields['group.firstObject'] = [0, 3];
  fields['group.objectCount'] = [3, 1];
  fields['group.entryCount'] = [0, 0];
  fields['group.maxDrawOrder'] = [0, 0];
  fields['group.minDrawOrder'] = [0, 0];
  fields['groupObject.kind'] = [0, 1, 0, 0];
  fields['groupObject.index'] = [0, 1, 1, 2];
  fields['groupObject.nestedGroup'] = [0, 1, 0, 0];

  counts[10] = positions.length;
  fields['positions'] = positions;
  if (mutate) mutate(fields, counts);
  return buildMoc({ version, big, counts, fields });
}

/**
 * Writes a self-contained synthetic Cubism package that converts to a rig the real P2L runtime
 * loads: four parameters, one mesh with a valid PNG page, one motion, one expression, hit area.
 * @param {string} dir @param {string} [mouthId]
 */
export function writeMinimalPackage(dir, mouthId = 'ParamMouthOpenY') {
  return writePackage(dir, {
    moc: buildTinyMoc({
      version: 5,
      meshNames: ['mesh'],
      paramNames: ['ParamEyeLOpen', 'ParamEyeROpen', mouthId, 'ParamAngleX'],
    }),
    model3: {
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: ['tex.png'],
        Motions: { Idle: [{ File: 'idle.motion3.json' }] },
        Expressions: [{ File: 'model.smile.exp3.json' }],
        Physics: 'physics.json',
      },
      Groups: [
        { Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamEyeROpen'] },
        { Target: 'Parameter', Name: 'LipSync', Ids: [mouthId] },
      ],
      HitAreas: [{ Id: 'mesh', Name: 'Head' }],
    },
    files: {
      'tex.png': validPng(2, 2),
      'idle.motion3.json': JSON.stringify({
        Meta: { Duration: 1, Fps: 30, Loop: true },
        Curves: [{ Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 0, 1, 1] }],
      }),
      'model.smile.exp3.json': JSON.stringify({
        Parameters: [{ Id: mouthId, Value: 1 }],
      }),
      'physics.json': JSON.stringify({
        Meta: { Fps: 60, PhysicsDictionary: [] },
        PhysicsSettings: [],
      }),
    },
  });
}

/**
 * A constant model for visibility tests: parts P0(ok)-P1(ok), P2(disabled)-P3(ok child),
 * P4(ok); deformers D0(ok), D1(disabled), D2(ok but part P2), D3(ok, parent D1), D4(ok, parent D0,
 * part P4); meshes M0..M6 all visible+enabled. With cycle=true, two enabled parts parent each other.
 * @param {{ cycle?: boolean }} [o]
 */
export function buildVisibilityMoc({ cycle = false } = {}) {
  /** @type {Record<string, any>} */
  const fields = {};
  const nMesh = cycle ? 1 : 7;
  const positions = [];
  const uvs = [];
  for (let i = 0; i < nMesh; i++) {
    positions.push(0, 0);
    uvs.push(0, 0);
  }
  fields['positions'] = positions;
  fields['uvs'] = uvs;
  fields['triangleIndices'] = [];
  fields['band.firstEntry'] = [0];
  fields['band.entryCount'] = [0];
  fields['mesh.id'] = cycle ? ['M0'] : ['M0', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
  fields['mesh.band'] = new Array(nMesh).fill(0);
  fields['mesh.firstKeyform'] = Array.from({ length: nMesh }, (_, i) => i);
  fields['mesh.keyformCount'] = new Array(nMesh).fill(1);
  fields['mesh.visible'] = new Array(nMesh).fill(1);
  fields['mesh.enabled'] = new Array(nMesh).fill(1);
  fields['mesh.part'] = cycle ? [0] : [0, 2, 3, 0, 0, 4, 4];
  fields['mesh.deformer'] = cycle ? [-1] : [-1, -1, -1, 1, 2, 3, 4];
  fields['mesh.texture'] = new Array(nMesh).fill(0);
  fields['mesh.flags'] = new Array(nMesh).fill(0);
  fields['mesh.vertexCount'] = new Array(nMesh).fill(1);
  fields['mesh.firstUv'] = Array.from({ length: nMesh }, (_, i) => i * 2);
  fields['mesh.firstTriangleIndex'] = new Array(nMesh).fill(0);
  fields['mesh.triangleIndexCount'] = new Array(nMesh).fill(0);
  fields['mesh.firstMask'] = new Array(nMesh).fill(0);
  fields['mesh.maskCount'] = new Array(nMesh).fill(0);
  fields['meshKeyform.firstPosition'] = Array.from({ length: nMesh }, (_, i) => i * 2);
  fields['meshKeyform.opacity'] = new Array(nMesh).fill(1);
  fields['meshKeyform.drawOrder'] = Array.from({ length: nMesh }, (_, i) => 100 + i);
  if (cycle) {
    fields['part.id'] = ['P0', 'P1'];
    fields['part.band'] = [0, 0];
    fields['part.firstKeyform'] = [0, 1];
    fields['part.keyformCount'] = [1, 1];
    fields['part.initiallyVisible'] = [1, 1];
    fields['part.enabled'] = [1, 1];
    fields['part.parent'] = [1, 0];
    fields['partKeyform.drawOrder'] = [0, 1];
    return buildMoc({
      version: 5,
      counts: { 0: 2, 4: 1, 5: 0, 6: 2, 9: 1, 10: 2, 12: 1, 15: 2, 16: 0, 18: 0 },
      fields,
    });
  }
  fields['part.id'] = ['P0', 'P1', 'P2', 'P3', 'P4'];
  fields['part.band'] = [0, 0, 0, 0, 0];
  fields['part.firstKeyform'] = [0, 1, 2, 3, 4];
  fields['part.keyformCount'] = [1, 1, 1, 1, 1];
  fields['part.initiallyVisible'] = [1, 1, 1, 1, 1];
  fields['part.enabled'] = [1, 1, 0, 1, 1];
  fields['part.parent'] = [-1, 0, -1, 2, -1];
  fields['partKeyform.drawOrder'] = [0, 1, 2, 3, 4];
  fields['deformer.id'] = ['D0', 'D1', 'D2', 'D3', 'D4'];
  fields['deformer.band'] = [0, 0, 0, 0, 0];
  fields['deformer.visible'] = [1, 1, 1, 1, 1];
  fields['deformer.enabled'] = [1, 0, 1, 1, 1];
  fields['deformer.part'] = [-1, -1, 2, -1, 4];
  fields['deformer.parent'] = [-1, -1, -1, 1, 0];
  fields['deformer.kind'] = [1, 1, 1, 1, 1];
  fields['deformer.kindIndex'] = [0, 1, 2, 3, 4];
  fields['rotation.band'] = [0, 0, 0, 0, 0];
  fields['rotation.firstKeyform'] = [0, 1, 2, 3, 4];
  fields['rotation.keyformCount'] = [1, 1, 1, 1, 1];
  fields['rotation.baseAngle'] = [0, 0, 0, 0, 0];
  fields['rotationKeyform.opacity'] = [1, 1, 1, 1, 1];
  fields['rotationKeyform.angle'] = [0, 0, 0, 0, 0];
  fields['rotationKeyform.originX'] = [0, 0, 0, 0, 0];
  fields['rotationKeyform.originY'] = [0, 0, 0, 0, 0];
  fields['rotationKeyform.scale'] = [1, 1, 1, 1, 1];
  fields['rotationKeyform.mirrorX'] = [0, 0, 0, 0, 0];
  fields['rotationKeyform.mirrorY'] = [0, 0, 0, 0, 0];
  return buildMoc({
    version: 5,
    counts: {
      0: 5,
      1: 5,
      3: 5,
      4: 7,
      5: 0,
      6: 5,
      8: 5,
      9: 7,
      10: 14,
      12: 1,
      15: 14,
      16: 0,
      18: 0,
    },
    fields,
  });
}

/**
 * Out-of-range gating fixture: ParamX (min -1, max 1, decimals 3, keys [0.25,0.75], both guards) gates mesh
 * M_own and the glue G0 and part P1 (band ParamX+ParamEye+ParamNeg); ParamEye (min 0, max 2, keys
 * [0,0.1], upper guard only) and ParamLo (min -1, max 1, keys [0.25,1], lower guard only) plus
 * ParamNeg (decimals -1, tolerance 10, never partial) gate rotation deformer D0 (child M_def).
 */
export function buildOobMoc({ paramXDecimals = 3 } = {}) {
  /** @type {Record<string, any>} */
  const fields = {
    'parameter.id': ['ParamX', 'ParamEye', 'ParamNeg', 'ParamLo'],
    'parameter.min': [-1, 0, 0, -1],
    'parameter.max': [1, 2, 1, 1],
    'parameter.default': [0, 1, 0.5, 0],
    'parameter.repeat': [0, 0, 0, 0],
    'parameter.decimals': [paramXDecimals, 3, -1, 3],
    'parameter.firstBinding': [0, 1, 2, 3],
    'parameter.bindingCount': [1, 1, 1, 1],
    'parameter.type': [0, 0, 0, 0],
    'binding.firstKey': [0, 2, 4, 6],
    'binding.keyCount': [2, 2, 2, 2],
    keys: [0.25, 0.75, 0, 0.1, 0, 0.5, 0.25, 1],
    bindingIndex: [0, 1, 2, 3, 0, 1, 2],
    'band.firstEntry': [0, 0, 1, 4],
    'band.entryCount': [0, 1, 3, 3],
    'part.id': ['P0', 'P1'],
    'part.band': [0, 3],
    'part.firstKeyform': [0, 1],
    'part.keyformCount': [1, 8],
    'part.initiallyVisible': [1, 1],
    'part.enabled': [1, 1],
    'part.parent': [-1, -1],
    'partKeyform.drawOrder': [5, 10, 11, 12, 13, 14, 15, 16, 17],
    'deformer.id': ['D0'],
    'deformer.band': [2],
    'deformer.visible': [1],
    'deformer.enabled': [1],
    'deformer.part': [-1],
    'deformer.parent': [-1],
    'deformer.kind': [1],
    'deformer.kindIndex': [0],
    'rotation.band': [2],
    'rotation.firstKeyform': [0],
    'rotation.keyformCount': [8],
    'rotation.baseAngle': [0],
    'rotation.firstColor': [0],
    'rotationKeyform.opacity': [1, 1, 1, 1, 1, 1, 1, 1],
    'rotationKeyform.angle': [0, 0, 0, 0, 0, 0, 0, 0],
    'rotationKeyform.originX': [0, 0, 0, 0, 0, 0, 0, 0],
    'rotationKeyform.originY': [0, 0, 0, 0, 0, 0, 0, 0],
    'rotationKeyform.scale': [1, 1, 1, 1, 1, 1, 1, 1],
    'rotationKeyform.mirrorX': [0, 0, 0, 0, 0, 0, 0, 0],
    'rotationKeyform.mirrorY': [0, 0, 0, 0, 0, 0, 0, 0],
    'mesh.id': ['M_own', 'M_def', 'M_part'],
    'mesh.band': [1, 0, 0],
    'mesh.firstKeyform': [0, 2, 3],
    'mesh.keyformCount': [2, 1, 1],
    'mesh.visible': [1, 1, 1],
    'mesh.enabled': [1, 1, 1],
    'mesh.part': [0, 0, 1],
    'mesh.deformer': [-1, 0, -1],
    'mesh.texture': [0, 0, 0],
    'mesh.flags': [0, 0, 0],
    'mesh.vertexCount': [1, 1, 1],
    'mesh.firstUv': [0, 2, 4],
    'mesh.firstTriangleIndex': [0, 0, 0],
    'mesh.triangleIndexCount': [0, 0, 0],
    'mesh.firstMask': [0, 0, 0],
    'mesh.maskCount': [0, 0, 0],
    'meshKeyform.firstPosition': [0, 2, 4, 6],
    'meshKeyform.opacity': [1, 1, 1, 1],
    'meshKeyform.drawOrder': [100, 101, 102, 103],
    positions: [0, 0, 0.1, 0, 0, 0, 0, 0],
    uvs: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    triangleIndices: [],
    'glue.id': ['G0'],
    'glue.band': [1],
    'glue.firstKeyform': [0],
    'glue.keyformCount': [2],
    'glue.meshA': [0],
    'glue.meshB': [1],
    'glue.firstInfo': [0],
    'glue.infoCount': [2],
    'glueKeyform.intensity': [1, 0.5],
    'glueInfo.weight': [0.5, 0.5],
    'glueInfo.vertex': [0, 0],
  };
  return buildMoc({
    version: 5,
    counts: {
      0: 2,
      1: 1,
      3: 1,
      4: 3,
      5: 4,
      6: 9,
      8: 8,
      9: 4,
      10: 8,
      11: 7,
      12: 4,
      13: 4,
      14: 8,
      15: 12,
      16: 0,
      18: 0,
      20: 1,
      21: 2,
      22: 2,
      23: 0,
      24: 0,
    },
    fields,
  });
}

/** A mesh whose band axis references a binding owned by no parameter (owner -1). */
export function buildUnownedBandMoc() {
  return buildMoc({
    version: 5,
    counts: {
      0: 1,
      4: 1,
      5: 1,
      6: 1,
      9: 1,
      10: 2,
      11: 1,
      12: 1,
      13: 1,
      14: 1,
      15: 2,
      16: 0,
      18: 0,
    },
    fields: {
      'parameter.id': ['ParamX'],
      'parameter.min': [0],
      'parameter.max': [1],
      'parameter.default': [0],
      'parameter.repeat': [0],
      'parameter.decimals': [3],
      'parameter.firstBinding': [0],
      'parameter.bindingCount': [0],
      'parameter.type': [0],
      'binding.firstKey': [0],
      'binding.keyCount': [1],
      keys: [0],
      bindingIndex: [0],
      'band.firstEntry': [0],
      'band.entryCount': [1],
      'part.id': ['P'],
      'part.band': [0],
      'part.firstKeyform': [0],
      'part.keyformCount': [1],
      'part.initiallyVisible': [1],
      'part.enabled': [1],
      'part.parent': [-1],
      'partKeyform.drawOrder': [0],
      'mesh.id': ['M'],
      'mesh.band': [0],
      'mesh.firstKeyform': [0],
      'mesh.keyformCount': [1],
      'mesh.visible': [1],
      'mesh.enabled': [1],
      'mesh.part': [0],
      'mesh.deformer': [-1],
      'mesh.texture': [0],
      'mesh.flags': [0],
      'mesh.vertexCount': [1],
      'mesh.firstUv': [0],
      'mesh.firstTriangleIndex': [0],
      'mesh.triangleIndexCount': [0],
      'mesh.firstMask': [0],
      'mesh.maskCount': [0],
      'meshKeyform.firstPosition': [0],
      'meshKeyform.opacity': [1],
      'meshKeyform.drawOrder': [100],
      positions: [0, 0],
      uvs: [0, 0],
      triangleIndices: [],
    },
  });
}

/**
 * A one-mesh model whose opacity channel is gated by one parameter with the given keys, decimals
 * and parameter range; used to probe guard keys at exact Cubism thresholds.
 * @param {{ keys: number[], decimals?: number, min?: number, max?: number, def?: number }} options
 */
export function buildAxisMoc({ keys, decimals = 3, min = -1, max = 1, def = 0 }) {
  const nKf = keys.length;
  return buildTinyMoc({
    paramNames: ['ParamX'],
    paramDefs: [{ min, max, def }],
    meshNames: ['M'],
    mutate(fields, counts) {
      counts[13] = 1;
      counts[11] = 1;
      counts[14] = keys.length;
      counts[12] = 2;
      counts[9] = nKf;
      fields['parameter.firstBinding'] = [0];
      fields['parameter.bindingCount'] = [1];
      fields['parameter.decimals'] = [decimals];
      fields['binding.firstKey'] = [0];
      fields['binding.keyCount'] = [keys.length];
      fields['keys'] = keys;
      fields['bindingIndex'] = [0];
      fields['band.firstEntry'] = [0, 0];
      fields['band.entryCount'] = [1, 0];
      fields['part.band'] = [1];
      fields['mesh.band'] = [0];
      fields['mesh.keyformCount'] = [nKf];
      fields['meshKeyform.opacity'] = new Array(nKf).fill(1);
      fields['meshKeyform.drawOrder'] = new Array(nKf).fill(100);
      fields['meshKeyform.firstPosition'] = Array.from({ length: nKf }, (_, i) => i * 6);
      const pos = [];
      for (let i = 0; i < nKf; i++) pos.push(0, 0, 1, 0, 0, 1);
      fields['positions'] = pos;
      counts[10] = pos.length;
    },
  });
}

/**
 * A mesh whose own ParamX keys equal the guard-extended keys of its ancestor part's band
 * (decimals 3, range chosen so the mesh's own axis needs no guards).
 */
export function buildDedupeMoc() {
  const own = [0.248, 0.249, 0.25, 0.7499999403953552, 0.751];
  const n = own.length;
  return buildTinyMoc({
    paramNames: ['ParamX'],
    paramDefs: [{ min: 0.2471, max: 0.7515, def: 0.5 }],
    meshNames: ['M'],
    mutate(fields, counts) {
      counts[9] = n;
      counts[10] = n * 6;
      counts[11] = 2;
      counts[12] = 2;
      counts[13] = 2;
      counts[14] = 2 + n;
      counts[6] = 2;
      fields['part.keyformCount'] = [2];
      fields['partKeyform.drawOrder'] = [10, 11];
      fields['parameter.firstBinding'] = [0];
      fields['parameter.bindingCount'] = [2];
      fields['parameter.decimals'] = [3];
      fields['binding.firstKey'] = [0, 2];
      fields['binding.keyCount'] = [2, n];
      fields['keys'] = [0.25, 0.75, ...own];
      fields['bindingIndex'] = [1, 0];
      fields['band.firstEntry'] = [0, 1];
      fields['band.entryCount'] = [1, 1];
      fields['part.band'] = [1];
      fields['mesh.band'] = [0];
      fields['mesh.keyformCount'] = [n];
      fields['meshKeyform.opacity'] = new Array(n).fill(1);
      fields['meshKeyform.drawOrder'] = new Array(n).fill(100);
      fields['meshKeyform.firstPosition'] = Array.from({ length: n }, (_, i) => i * 6);
      const pos = [];
      for (let i = 0; i < n; i++) pos.push(0, 0, 1, 0, 0, 1);
      fields['positions'] = pos;
    },
  });
}
