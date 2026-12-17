import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  MAX_COLOR_ENTRIES,
  channelGrid,
  companionJsonBudget,
  convertModel,
  evalGridAdd,
  formGrid,
  gridCellBudget,
  normalizeParam,
  parseCurveList,
  pointBudget,
  recordBudget,
  reduceGrid,
  textureByteBudget,
} from '../src/tools/cubism/convert.js';
import { fresh } from './support.js';
import {
  buildAxisMoc,
  buildDedupeMoc,
  buildMoc,
  buildOobMoc,
  buildRichMoc,
  buildTinyMoc,
  buildUnownedBandMoc,
  buildVisibilityMoc,
  png,
  writePackage,
} from './cubism-fixtures.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WASM = path.join(HERE, '..', 'src', 'tools', 'cubism', 'runtime', 'p2l_runtime.wasm');

/**
 * Evaluates mesh opacities of [rigBytes] in the bundled runtime at each parameter map.
 * @param {Uint8Array} rigBytes
 * @param {Record<string, number>[]} states
 * @returns {Promise<Record<string, number>[]>}
 */
async function evalMeshOpacities(rigBytes, states) {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM), {});
  const rt = /** @type {any} */ (instance.exports);
  const at = rt.p2l_alloc(rigBytes.length);
  new Uint8Array(rt.memory.buffer, at, rigBytes.length).set(rigBytes);
  const err = rt.p2l_alloc(512);
  const rig = rt.p2l_rig_load(at, rigBytes.length, err, 512);
  rt.p2l_dealloc(at, rigBytes.length);
  rt.p2l_dealloc(err, 512);
  expect(rig).toBeGreaterThan(0);
  rt.p2l_behaviors(rig, 0);
  /** @param {number} pointer */
  const str = (pointer) => {
    const view = new Uint8Array(rt.memory.buffer, pointer);
    return new TextDecoder().decode(view.subarray(0, view.indexOf(0)));
  };
  const params = Array.from({ length: rt.p2l_parameter_count(rig) }, (_, i) =>
    str(rt.p2l_parameter_id(rig, i))
  );
  const meshes = Array.from({ length: rt.p2l_mesh_count(rig) }, (_, i) =>
    str(rt.p2l_mesh_id(rig, i))
  );
  const out = states.map((values) => {
    params.forEach((id, i) => rt.p2l_set_parameter(rig, i, values[id]));
    rt.p2l_update(rig, 0);
    return Object.fromEntries(
      meshes.map((id, m) => [id, Math.round(rt.p2l_mesh_opacity(rig, m) * 1000) / 1000])
    );
  });
  rt.p2l_rig_free(rig);
  return out;
}

/**
 * Evaluates mesh multiply/screen colors of [rigBytes] in the bundled runtime at parameter [values].
 * @param {Uint8Array} rigBytes
 * @param {Record<string, number>} values
 * @returns {Promise<Record<string, { multiply: number[], screen: number[] }>>}
 */
async function evalMeshColors(rigBytes, values) {
  const { instance } = await WebAssembly.instantiate(readFileSync(WASM), {});
  const rt = /** @type {any} */ (instance.exports);
  const at = rt.p2l_alloc(rigBytes.length);
  new Uint8Array(rt.memory.buffer, at, rigBytes.length).set(rigBytes);
  const err = rt.p2l_alloc(512);
  const rig = rt.p2l_rig_load(at, rigBytes.length, err, 512);
  rt.p2l_dealloc(at, rigBytes.length);
  rt.p2l_dealloc(err, 512);
  expect(rig).toBeGreaterThan(0);
  rt.p2l_behaviors(rig, 0);
  /** @param {number} pointer */
  const str = (pointer) => {
    const view = new Uint8Array(rt.memory.buffer, pointer);
    return new TextDecoder().decode(view.subarray(0, view.indexOf(0)));
  };
  const params = Array.from({ length: rt.p2l_parameter_count(rig) }, (_, i) =>
    str(rt.p2l_parameter_id(rig, i))
  );
  const meshes = Array.from({ length: rt.p2l_mesh_count(rig) }, (_, i) =>
    str(rt.p2l_mesh_id(rig, i))
  );
  params.forEach((id, i) => rt.p2l_set_parameter(rig, i, values[id] ?? 0));
  rt.p2l_update(rig, 0);
  const out = rt.p2l_alloc(24);
  const result = Object.fromEntries(
    meshes.map((id, m) => {
      rt.p2l_mesh_colors(rig, m, out, out + 12);
      const f = Array.from(
        new Float32Array(rt.memory.buffer, out, 6),
        (x) => Math.round(x * 1000) / 1000
      );
      return [id, { multiply: f.slice(0, 3), screen: f.slice(3) }];
    })
  );
  rt.p2l_dealloc(out, 24);
  rt.p2l_rig_free(rig);
  return result;
}

/** @param {{ axes: { keys: number[] }[] }} grid */
const gridKeys = (grid) => grid.axes.map((a) => a.keys.map((k) => Math.round(k * 1000) / 1000));

/** @param {{ cells: { form: number }[] }} grid */
const gridForms = (grid) => grid.cells.map((c) => c.form);

/**
 * Scalar value of [grid] at [values] with the runtime's evaluation rules.
 * @param {any} grid @param {number[]} values
 */
function scalarAt(grid, values) {
  let acc = 0;
  evalGridAdd(grid, values, (f, w) => {
    acc += f * w;
  });
  return acc;
}

/** @param {Buffer} bytes */
function chunksOf(bytes) {
  const count = bytes.readUInt32LE(16);
  const toc = bytes.readUInt32LE(20);
  return Array.from({ length: count }, (_, i) => {
    const o = toc + i * 40;
    return {
      tag: bytes.toString('latin1', o, o + 4),
      version: bytes.readUInt16LE(o + 4),
      flags: bytes.readUInt16LE(o + 6),
    };
  });
}

/** Default companion files for the rich fixture. */
function richFiles() {
  return {
    'tex.png': png(4, 4),
    'cdi.json': JSON.stringify({
      Parameters: [
        { Id: 'ParamA', Name: 'A display' },
        { Id: 'ParamAngleX', Name: 'Angle X' },
        { Id: 'NoSuch', Name: 'x' },
      ],
    }),
    'phys.json': JSON.stringify({
      Meta: {
        Fps: 60,
        PhysicsDictionary: [{ Id: 'P1', Name: 'One' }],
      },
      PhysicsSettings: [
        {
          Id: 'P1',
          Input: [
            { Source: { Id: 'ParamAngleX' }, Weight: 0.5, Type: 'Angle', Reflect: true },
            { Source: { Id: 'Missing' }, Type: 'X' },
          ],
          Output: [
            { Destination: { Id: 'ParamA' }, VertexIndex: 0, Scale: 2, Weight: 1, Type: 'Y' },
            { Destination: { Id: 'Missing' }, Type: 'X' },
          ],
          Vertices: [
            { Position: { X: 0, Y: 0 } },
            { Position: { X: 3, Y: 4 }, Mobility: 0.5, Delay: 0.2, Acceleration: 0.1 },
          ],
          Normalization: {
            Position: { Minimum: -1, Default: 0, Maximum: 1 },
            Angle: { Minimum: -10, Default: 0, Maximum: 10 },
          },
        },
        { Id: 'P2' },
      ],
    }),
    'e.exp3.json': JSON.stringify({
      FadeInTime: 0.2,
      FadeOutTime: 0.3,
      Parameters: [
        { Id: 'ParamA', Value: 1, Blend: 'Multiply' },
        { Id: 'ParamC', Value: 0.5, Blend: 'Overwrite' },
        { Id: 'ParamEyeLOpen', Blend: 'Add' },
        { Id: 'Missing' },
      ],
    }),
    'layout.smile.exp3.json': JSON.stringify({
      Parameters: [{ Id: 'ParamA', Value: 0.4 }],
    }),
    'm.motion3.json': JSON.stringify({
      Meta: { Duration: 2, Fps: 30, Loop: true, FadeInTime: 0.5, FadeOutTime: -1 },
      Curves: [
        {
          Target: 'Parameter',
          Id: 'ParamA',
          Segments: [0, 0, 0, 1, 1],
          FadeInTime: 0.1,
          FadeOutTime: 0.2,
        },
        { Target: 'Parameter', Id: 'ParamAngleX', Segments: [0, 0, 1, 0, 0, 0.5, 0.5, 1, 1] },
        { Target: 'Parameter', Id: 'Missing', Segments: [0, 0] },
        { Target: 'PartOpacity', Id: 'Arm', Segments: [0, 1, 0, 1, 0.5] },
        { Target: 'PartOpacity', Id: 'MissingPart', Segments: [0, 0] },
        { Target: 'Model', Id: 'EyeBlink', Segments: [0, 1, 0, 1, 0] },
        { Target: 'Model', Id: 'LipSync', Segments: [0, 1, 0, 1, 0] },
        { Target: 'Model', Id: 'Opacity', Segments: [0, 1, 0, 1, 0] },
        { Target: 'Model', Id: 'Other', Segments: [0, 1, 0, 1, 0] },
        { Target: 'Other', Id: 'x', Segments: [0, 1] },
      ],
      UserData: [
        { Time: 1, Value: 'b' },
        { Time: 0, Value: 'a' },
      ],
    }),
    'm2.motion3.json': JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }),
    'm3.motion3.json': JSON.stringify({ Meta: { Fps: 24, FadeOutTime: 0.7 }, Curves: [] }),
    'pose.json': JSON.stringify({
      FadeInTime: 0.25,
      Groups: [['Body', { Id: 'Arm', Link: ['Body', 'Missing'] }], ['Body'], 'Bad', [123]],
    }),
    'ud.json': JSON.stringify({
      UserData: [
        { Target: 'ArtMesh', Id: 'face', Value: 'hello' },
        { Target: 'ArtMesh', Id: 'missing', Value: 'x' },
        { Target: 'Part', Id: 'Body', Value: 'x' },
      ],
    }),
  };
}

/** @param {Record<string, any>} [overrides] */
function richModel3(overrides = {}) {
  return {
    FileReferences: {
      Moc: 'model.moc3',
      Textures: ['tex.png'],
      DisplayInfo: 'cdi.json',
      Physics: 'phys.json',
      Expressions: [{ File: 'e.exp3.json' }, { File: 'layout.smile.exp3.json' }],
      Motions: {
        Idle: [{ File: 'm.motion3.json' }],
        Walk: [{ File: 'm2.motion3.json' }, { File: 'm3.motion3.json' }, { Name: 'no file' }],
      },
      Pose: 'pose.json',
      UserData: 'ud.json',
      ...(overrides.FileReferences ?? {}),
    },
    Groups: overrides.Groups ?? [
      { Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamEyeLOpen', 'ParamA', 'ParamA'] },
      { Target: 'Parameter', Name: 'LipSync', Ids: [] },
      { Target: 'Parameter', Name: 'Extra', Ids: ['ParamB', 'NoSuch'] },
      { Target: 'Part', Name: 'X', Ids: ['Body'] },
    ],
    HitAreas: overrides.HitAreas ?? [
      { Id: 'face', Name: 'Head' },
      { Id: 'topwear', Name: 'Head' },
      { Id: 'nope', Name: 'X' },
      { Id: 'neck' },
      5,
    ],
    ...(overrides.rest ?? {}),
  };
}

/** @param {{ version?: number, big?: boolean, model3?: any, files?: Record<string, any>, moc?: Buffer }} [o] */
function writeRich({ version = 5, big = false, model3 = richModel3(), files = {}, moc } = {}) {
  const dir = fresh();
  writePackage(dir, {
    moc: moc ?? buildRichMoc({ version, big }),
    model3,
    model3Name: 'model.model3.json',
    files: { ...richFiles(), ...files },
  });
  return dir;
}

describe('convert helpers', () => {
  it('normalizes parameters including repeat wrapping', () => {
    const p = { repeat: true, min: 0, max: 1 };
    expect(normalizeParam(p, 1.25)).toBe(0.25);
    expect(normalizeParam(p, -0.4)).toBe(0.6);
    expect(normalizeParam({ repeat: true, min: 1, max: 1 }, 5)).toBe(1);
    expect(normalizeParam({ repeat: false, min: 0, max: 10 }, 12)).toBe(10);
    expect(normalizeParam({ repeat: false, min: 0, max: 10 }, -2)).toBe(0);
    expect(normalizeParam({ repeat: false, min: 0, max: 10 }, 4)).toBe(4);
  });

  it('evaluates grids with snap, interpolation and corner weights', () => {
    const grid = {
      axes: [{ param: 0, keys: [0, 0.3, 0.6, 1] }],
      cells: [0, 1, 2, 3].map((i) => ({ coord: [i], form: i * 10 })),
    };
    const evalAt = (/** @type {number[]} */ values) => {
      /** @type {[any, number][]} */
      const got = [];
      evalGridAdd(grid, values, (f, w) => got.push([f, w]));
      return got;
    };
    const mid = evalAt([0.5]);
    expect(mid.map((x) => x[0])).toEqual([10, 20]);
    expect(mid[0][1]).toBeCloseTo(1 / 3, 10);
    expect(mid[1][1]).toBeCloseTo(2 / 3, 10);
    expect(evalAt([0.3004])).toEqual([[10, 1]]); // snaps to the lower key
    expect(evalAt([0.5995])).toEqual([[20, 1]]); // snaps to the upper key
    const upper = evalAt([0.8]);
    expect(upper.map((x) => x[0])).toEqual([20, 30]);
    expect(upper[0][1]).toBeCloseTo(0.5, 10);
    expect(upper[1][1]).toBeCloseTo(0.5, 10);
    expect(evalAt([0])).toEqual([[0, 1]]);
    expect(evalAt([-1])).toEqual([[0, 1]]);
    expect(evalAt([2])).toEqual([[30, 1]]);
    expect(evalAt([NaN])).toEqual([[0, 1]]);
    const single = { axes: [{ param: 0, keys: [0.5] }], cells: [{ coord: [0], form: 7 }] };
    /** @type {any[]} */
    const one = [];
    evalGridAdd(single, [0.5002], (f, w) => one.push([f, w]));
    expect(one).toEqual([[7, 1]]);
    /** @type {any[]} */
    const empty = [];
    evalGridAdd({ axes: [], cells: [{ coord: [], form: 3 }] }, [], (f, w) => empty.push([f, w]));
    expect(empty).toEqual([[3, 1]]);
    // Two active axes produce four corners.
    const two = {
      axes: [
        { param: 0, keys: [0, 1] },
        { param: 1, keys: [0, 1] },
      ],
      cells: [
        { coord: [0, 0], form: 0 },
        { coord: [1, 0], form: 1 },
        { coord: [0, 1], form: 2 },
        { coord: [1, 1], form: 3 },
      ],
    };
    /** @type {[any, number][]} */
    const got = [];
    evalGridAdd(two, [0.25, 0.5], (f, w) => got.push([f, w]));
    expect(got.map((x) => x[0]).sort()).toEqual([0, 1, 2, 3]);
    expect(got.reduce((a, x) => a + x[1], 0)).toBeCloseTo(1, 10);
    expect(got.reduce((a, x) => a + x[0] * x[1], 0)).toBeCloseTo(1.25, 10);
  });

  it('reduces grids over invariant axes', () => {
    const axes = [
      { param: 0, keys: [0, 1] },
      { param: 1, keys: [0, 1, 2] },
    ];
    const forms = [5, 5, 7, 7, 9, 9];
    const r = reduceGrid(axes, forms, (a, b) => a === b);
    expect(r.axes).toEqual([axes[1]]);
    expect(r.cells.map((c) => [c.coord, c.form])).toEqual([
      [[0], 5],
      [[1], 7],
      [[2], 9],
    ]);
    const constant = reduceGrid(axes, [1, 1, 1, 1, 1, 1], (a, b) => a === b);
    expect(constant).toEqual({ axes: [], cells: [{ coord: [], form: 1 }] });
    expect(channelGrid(axes, [], () => true)).toBeNull();
    expect(channelGrid(axes, [1, 1, 1, 1, 1, 1], (a, b) => a === b)).toBeNull();
    expect(channelGrid(axes, forms, (a, b) => a === b)?.axes.length).toBe(1);
    expect(formGrid([], [42], () => true)).toEqual({
      axes: [],
      cells: [{ coord: [], form: 42 }],
    });
    expect(formGrid(axes, forms, (a, b) => a === b).axes).toEqual([axes[1]]);
  });

  it('parses motion curve segment lists', () => {
    expect(parseCurveList([0, 1, 0, 1, 2, 1, 0, 0.5, 0.5, 0.8, 2, 1.5, 3, 2, 3])).toEqual({
      startTime: 0,
      startValue: 1,
      segments: [
        { type: 0, time: 1, value: 2 },
        { type: 1, c1t: 0, c1v: 0.5, c2t: 0.5, c2v: 0.8, time: 2, value: 1.5 },
        { type: 3, time: 2, value: 3 },
      ],
    });
    // A truncated final segment is dropped.
    expect(parseCurveList([0, 0, 0, 1])?.segments).toEqual([]);
    expect(parseCurveList([0, 0, 1, 0, 0])?.segments).toEqual([]);
    // Invalid start points, segment types and numbers are rejected.
    expect(parseCurveList([])).toBeNull();
    expect(parseCurveList([NaN, 0])).toBeNull();
    expect(parseCurveList([0, Infinity])).toBeNull();
    expect(parseCurveList([0, 0, 9, 1, 2])).toBeNull();
    expect(parseCurveList([0, 0, 0, NaN, 1])).toBeNull();
    expect(parseCurveList([0, 0, 1, 0, 0, 0.5, 'x', 1, 1])).toBeNull();
  });

  it('budgets keyform points per object and overall', () => {
    const budget = pointBudget(10, 15);
    budget(5, 'first');
    budget(5, 'second');
    expect(() => budget(6, 'third')).toThrow(/third is too large .* 15 total/);
    expect(() => pointBudget(10, 15)(11, 'big')).toThrow(/big is too large .* 10 per object/);
  });

  it('budgets gated grid cells, records and companion JSON reads', () => {
    const grids = gridCellBudget(10, 15);
    grids(5, 'first');
    grids(10, 'second');
    expect(() => grids(1, 'third')).toThrow(/third keyform grid is too large .* 15 total/);
    expect(() => gridCellBudget(10, 15)(11, 'big')).toThrow(/big keyform grid is too large/);
    const records = recordBudget(10);
    records(4, 'a');
    expect(() => records(7, 'b')).toThrow(/b is too large for the model \(11 entries/);
    const json = companionJsonBudget(2, 10);
    json(6);
    json(4);
    expect(() => json(0)).toThrow(/too many companion JSON files \(limit 2\)/);
    const bytes = companionJsonBudget(5, 10);
    bytes(6);
    expect(() => bytes(5)).toThrow(/companion JSON files are too large \(11 bytes; limit 10\)/);
  });
});

describe('convertModel', () => {
  it('converts the rich v5 model with all companion chunks', () => {
    const dir = writeRich();
    const { bytes, report, data } = convertModel(dir, 'model.model3.json');
    expect(report.version).toBe(5);
    expect(report.warnings).toEqual([]);
    expect(report.canvas).toEqual({
      width: 200,
      height: 300,
      originX: 100,
      originY: -150,
      pixelsPerUnit: -1,
    });
    expect(report.counts).toEqual({
      parameters: 6,
      deformers: 3,
      parts: 2,
      meshes: 3,
      glues: 1,
      textures: 1,
      physics: 2,
      clips: 3,
      expressions: 2,
      roles: 3,
      hitAreas: 2,
      cext: 1,
    });
    expect(data.params.map((/** @type {any} */ p) => p.name)).toEqual([
      'A display',
      'ParamB',
      'ParamC',
      'ParamD',
      'Angle X',
      'ParamEyeLOpen',
    ]);
    expect(data.params.map((/** @type {any} */ p) => p.blend)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(data.roles).toEqual([
      { role: 'EyeBlink', params: [5, 0] },
      { role: 'AngleX', params: [4] },
      { role: 'Extra', params: [1] },
    ]);
    expect(data.hitAreas).toEqual([
      { id: 'Head', name: 'Head', meshes: [0, 2] },
      { id: 'neck', name: 'neck', meshes: [1] },
    ]);
    expect(
      data.clips.map((/** @type {any} */ c) => [c.id, c.name, c.group, c.duration, c.fps, c.loop])
    ).toEqual([
      ['Idle', 'Idle', 'Idle', 2, 30, true],
      ['Walk#0', 'Walk', 'Walk', 1, 30, false],
      ['Walk#1', 'Walk', 'Walk', 0, 24, false],
    ]);
    expect(data.clips.map((/** @type {any} */ c) => [c.fadeIn, c.fadeOut])).toEqual([
      [0.5, -1],
      [1, 1],
      [1, 0.7],
    ]);
    expect(data.clips[0].curves).toHaveLength(2);
    expect(data.clips[0].curves[1].segments[0].c1t).toBe(0);
    expect(data.cext).toHaveLength(1);
    expect(data.cext[0].clip).toBe(0);
    expect(data.cext[0].targetCurves.map((/** @type {any} */ t) => [t.target, t.part])).toEqual([
      [1, 1],
      [3, -1],
      [4, -1],
      [2, -1],
      [2, -1],
    ]);
    expect(
      data.expressions.map((/** @type {any} */ e) => [e.id, e.name, e.fadeIn, e.fadeOut])
    ).toEqual([
      ['e', 'e', 0.2, 0.3],
      ['layout.smile', 'layout.smile', 0.5, 0.5],
    ]);
    expect(data.expressions[0].params.map((/** @type {any} */ p) => p.blend)).toEqual([1, 2, 0]);
    const chunks = chunksOf(bytes);
    expect(chunks.map((c) => c.tag)).toEqual([
      'STRS',
      'CANV',
      'PARM',
      'DEFM',
      'PART',
      'MESH',
      'GLUE',
      'DRAW',
      'TEXR',
      'PHYS',
      'CLIP',
      'CEXT',
      'ROLE',
      'EXPR',
      'HITA',
      'POSE',
      'UDAT',
      'META',
    ]);
    expect(chunks.find((c) => c.tag === 'PHYS')?.version).toBe(2); // uses a Y source
    expect(chunks.find((c) => c.tag === 'CEXT')?.flags).toBe(2); // optional + CRC
    expect(chunks.find((c) => c.tag === 'CANV')?.flags).toBe(3);
  });

  it('converts every moc3 version and byte order', () => {
    for (const version of [1, 2, 3, 4, 5, 6]) {
      for (const big of [false, true]) {
        const dir = writeRich({ version, big });
        const { bytes, report } = convertModel(dir, 'model.model3.json');
        expect(report.version).toBe(version);
        expect(report.counts.meshes).toBe(3);
        expect(chunksOf(bytes).some((c) => c.tag === 'MESH')).toBe(true);
      }
    }
  });

  it('omits constant warp and glue channels', () => {
    const dir = writeRich({ moc: buildRichMoc({ constantChannels: true }) });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.counts.deformers).toBe(3);
    expect(
      data.deformers
        .find((/** @type {any} */ d) => d.kind === 'warp')
        .channels.map((/** @type {any} */ c) => c.channel)
    ).toEqual([2, 3]);
    expect(report.counts.glues).toBe(1);
    expect(data.glues[0].channels).toEqual([]);
  });

  it('accepts a default model3 name and an empty model', () => {
    const dir = fresh();
    writePackage(dir, { model3Name: 'layout.model3.json', model3: {} });
    expect(() => convertModel(dir)).toThrow(/no FileReferences\.Moc[\s\S]*Fix:/);
    const okDir = fresh();
    writePackage(okDir, {
      model3Name: 'layout.model3.json',
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { bytes, report } = convertModel(okDir);
    expect(report.counts.meshes).toBe(0);
    expect(chunksOf(bytes).map((c) => c.tag)).toEqual([
      'STRS',
      'CANV',
      'PARM',
      'DEFM',
      'PART',
      'MESH',
      'DRAW',
      'META',
    ]);
  });

  it('reads texture pages and checks PNG headers', () => {
    const dir = fresh();
    writePackage(dir, {
      model3: { FileReferences: { Moc: 'model.moc3', Textures: ['tex.png'] } },
      files: { 'tex.png': png(6, 7) },
    });
    const { report, bytes } = convertModel(dir, 'model.model3.json');
    expect(report.counts.textures).toBe(1);
    expect(chunksOf(bytes).find((c) => c.tag === 'TEXR')).toBeTruthy();
    const smallDir = fresh();
    writePackage(smallDir, {
      model3: { FileReferences: { Moc: 'model.moc3', Textures: ['tex.png'] } },
      files: { 'tex.png': Buffer.from([0, 0, 0]) },
    });
    expect(() => convertModel(smallDir, 'model.model3.json')).toThrow(/is not a PNG/);
    const badDir = fresh();
    writePackage(badDir, {
      model3: { FileReferences: { Moc: 'model.moc3', Textures: ['tex.png'] } },
      files: { 'tex.png': Buffer.alloc(24) },
    });
    expect(() => convertModel(badDir, 'model.model3.json')).toThrow(/is not a PNG/);
  });

  it('rejects unsafe or missing referenced paths', () => {
    const make = (/** @type {any} */ FileReferences) => {
      const dir = fresh();
      writePackage(dir, {
        model3: { FileReferences: { Moc: 'model.moc3', ...FileReferences } },
      });
      return dir;
    };
    expect(() =>
      convertModel(make({ Moc: path.join(fresh(), 'model.moc3') }), 'model.model3.json')
    ).toThrow(/absolute path[\s\S]*Fix:/);
    expect(() => convertModel(make({ Moc: '../model.moc3' }), 'model.model3.json')).toThrow(
      /points outside the model folder/
    );
    expect(() => convertModel(make({ Moc: 'nope.moc3' }), 'model.model3.json')).toThrow(
      /missing moc3 "nope\.moc3"[\s\S]*Fix:/
    );
    const dir = fresh();
    mkdirSync(path.join(dir, 'sub'));
    writePackage(dir, { model3: { FileReferences: { Moc: 'sub' } } });
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(/is not a file/);
    const nullDir = make({});
    writeFileSync(
      path.join(nullDir, 'model.model3.json'),
      JSON.stringify({ FileReferences: { Moc: 'model.moc3', Textures: [null] } })
    );
    expect(() => convertModel(nullDir, 'model.model3.json')).toThrow(/texture path is missing/);
    const badJson = fresh();
    writeFileSync(path.join(badJson, 'model.model3.json'), '{oops');
    expect(() => convertModel(badJson, 'model.model3.json')).toThrow(
      /invalid JSON in model3\.json/
    );
  });

  it('rejects symlinks that escape the model folder', () => {
    const outside = fresh();
    writeFileSync(path.join(outside, 'model.moc3'), buildTinyMoc());
    const dir = fresh();
    const link = path.join(dir, 'link');
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(
      path.join(dir, 'model.model3.json'),
      JSON.stringify({ FileReferences: { Moc: 'link/model.moc3' } })
    );
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(/resolves outside/);
  });

  it('enforces size limits on moc3, textures and optional JSON', () => {
    const dir = fresh();
    writeFileSync(
      path.join(dir, 'model.model3.json'),
      JSON.stringify({
        FileReferences: { Moc: 'big.moc3', Textures: ['big.png'], Physics: 'big.json' },
      })
    );
    for (const [name, size] of /** @type {[string, number][]} */ ([
      ['big.moc3', LIMITS.moc + 1],
      ['big.png', LIMITS.texture + 1],
      ['big.json', LIMITS.json + 1],
    ])) {
      const fd = openSync(path.join(dir, name), 'w');
      truncateSync(path.join(dir, name), /** @type {number} */ (size));
      closeSync(fd);
    }
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(/moc3 is too large/);
    writeFileSync(path.join(dir, 'model.moc3'), buildTinyMoc());
    writeFileSync(
      path.join(dir, 'model.model3.json'),
      JSON.stringify({ FileReferences: { Moc: 'model.moc3', Textures: ['big.png'] } })
    );
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(/texture is too large/);
    writeFileSync(
      path.join(dir, 'model.model3.json'),
      JSON.stringify({ FileReferences: { Moc: 'model.moc3', Physics: 'big.json' } })
    );
    const { report } = convertModel(dir, 'model.model3.json');
    expect(report.warnings[0]).toMatch(/Physics is too large/);
  });

  it('skips or warns about malformed optional companions', () => {
    const dir = writeRich({
      files: {
        'cdi.json': '{bad',
        'phys.json': '{bad',
        'e.exp3.json': '{bad',
        'm.motion3.json': '{bad',
        'pose.json': '{bad',
        'ud.json': '{bad',
      },
    });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toHaveLength(6);
    expect(data.expressions.map((/** @type {any} */ e) => e.id)).toEqual(['layout.smile']);
    expect(data.clips.map((/** @type {any} */ c) => c.id)).toEqual(['Walk#0', 'Walk#1']);
    expect(report.counts.physics).toBe(0);
    // Missing optional files are skipped silently.
    const missing = writeRich({
      model3: richModel3({
        FileReferences: {
          DisplayInfo: 'missing.json',
          Physics: 'missing.json',
          Expressions: [{ File: 'missing.exp3.json' }],
          Motions: { Idle: [{ File: 'missing.motion3.json' }] },
          Pose: 'missing.json',
          UserData: 'missing.json',
        },
      }),
    });
    const res = convertModel(missing, 'model.model3.json');
    expect(res.report.warnings).toEqual([]);
    expect(res.report.counts.clips).toBe(0);
    expect(res.report.counts.expressions).toBe(0);
    // Optional refs are still checked for unsafe paths.
    const unsafe = writeRich({
      model3: richModel3({ FileReferences: { Pose: '../pose.json' } }),
    });
    expect(() => convertModel(unsafe, 'model.model3.json')).toThrow(/points outside/);
  });

  it('folds disabled ancestor parts and deformers into mesh visibility', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildVisibilityMoc(),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { data } = convertModel(dir, 'model.model3.json');
    expect(data.meshes.map((/** @type {any} */ m) => [m.id, m.visible])).toEqual([
      ['M0', true],
      ['M1', false],
      ['M2', false],
      ['M3', false],
      ['M4', false],
      ['M5', false],
      ['M6', true],
    ]);
    const cycle = fresh();
    writePackage(cycle, {
      moc: buildVisibilityMoc({ cycle: true }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(cycle, 'model.model3.json')).toThrow(/part parent cycle/);
  });

  it('gates out-of-range binding axes to zero opacity and glue intensity', async () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildOobMoc(),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { bytes, data } = convertModel(dir, 'model.model3.json');
    /** @param {any} owner @param {number} ch */
    const channelOf = (owner, ch) =>
      owner.channels.find((/** @type {any} */ c) => c.channel === ch)?.grid;

    const own = channelOf(data.meshes[0], 1);
    expect(gridKeys(own)).toEqual([[0.248, 0.249, 0.25, 0.75, 0.751]]);
    expect(gridForms(own)).toEqual([0, 1, 1, 1, 0]);
    // M_def relies on the runtime propagating deformer D0's opacity.
    expect(data.meshes[1].channels).toEqual([]);
    const part = channelOf(data.meshes[2], 1);
    expect(part.axes.map((/** @type {any} */ a) => a.param)).toEqual([0, 1]);
    expect(gridKeys(part)).toEqual([
      [0.248, 0.249, 0.25, 0.75, 0.751],
      [0, 0.1, 0.101],
    ]);
    expect(gridForms(part)).toEqual([0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
    const deform = channelOf(data.deformers[0], 1);
    expect(deform.axes.map((/** @type {any} */ a) => a.param)).toEqual([1, 2, 3]);
    expect(gridKeys(deform)).toEqual([
      [0, 0.1, 0.101],
      [0, 0.5],
      [0.248, 0.249, 0.25, 1],
    ]);
    expect(gridForms(deform)).toEqual([
      0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0,
    ]);
    const glue = channelOf(data.glues[0], 6);
    expect(gridKeys(glue)).toEqual([[0.248, 0.249, 0.25, 0.75, 0.751]]);
    expect(gridForms(glue)).toEqual([0, 1, 1, 0.5, 0]);
    expect(scalarAt(glue, [0.1, 0, 0.5, 0])).toBe(0);
    expect(scalarAt(glue, [0.25, 0, 0.5, 0])).toBe(1);
    expect(scalarAt(glue, [0.75, 0, 0.5, 0])).toBe(0.5);
    expect(scalarAt(glue, [0.9, 0, 0.5, 0])).toBe(0);

    const opacities = await evalMeshOpacities(new Uint8Array(bytes), [
      { ParamX: 0, ParamEye: 1, ParamNeg: 0.5, ParamLo: 0 },
      { ParamX: 0.5, ParamEye: 0.05, ParamNeg: 0.5, ParamLo: 0.5 },
      { ParamX: 0.1, ParamEye: 0.05, ParamNeg: 0.5, ParamLo: 0.5 },
      { ParamX: 0.9, ParamEye: 0.05, ParamNeg: 0.5, ParamLo: 0.5 },
      { ParamX: 0.5, ParamEye: 0.5, ParamNeg: 0.5, ParamLo: 0.5 },
      { ParamX: 0.5, ParamEye: 0.05, ParamNeg: 0.5, ParamLo: 0.1 },
      { ParamX: 0.5, ParamEye: 0.05, ParamNeg: 0.5, ParamLo: 1 },
    ]);
    expect(opacities).toEqual([
      { M_own: 0, M_def: 0, M_part: 0 },
      { M_own: 1, M_def: 1, M_part: 1 },
      { M_own: 0, M_def: 1, M_part: 0 },
      { M_own: 0, M_def: 1, M_part: 0 },
      { M_own: 1, M_def: 0, M_part: 0 },
      { M_own: 1, M_def: 0, M_part: 1 },
      { M_own: 1, M_def: 1, M_part: 1 },
    ]);
  });

  it('switches at the Cubism threshold for parameters with coarse decimals', async () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildOobMoc({ paramXDecimals: 2 }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { bytes, data } = convertModel(dir, 'model.model3.json');
    const own = data.meshes[0].channels.find((/** @type {any} */ c) => c.channel === 1)?.grid;
    expect(own.axes[0].keys.map((/** @type {number} */ k) => Math.round(k * 1000) / 1000)).toEqual([
      0.239, 0.24, 0.25, 0.75, 0.759, 0.76,
    ]);
    // Cubism is active for f32(first - 0.01) <= v < f32(last + 0.01); the guard transition stays
    // within the runtime's 0.001 snap instead of ramping over the 0.01 tolerance band.
    const state = (/** @type {number} */ ParamX) => ({
      ParamX,
      ParamEye: 1,
      ParamNeg: 0.5,
      ParamLo: 0,
    });
    const opacities = await evalMeshOpacities(
      new Uint8Array(bytes),
      [0.2395, 0.24, 0.245, 0.3, 0.7, 0.7595, 0.7601].map(state)
    );
    expect(opacities.map((o) => o.M_own)).toEqual([0, 1, 1, 1, 1, 1, 0]);
  });

  it('keeps an ancestor guard axis whose keys match an ungated own axis', async () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildDedupeMoc(),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { bytes, data } = convertModel(dir, 'model.model3.json');
    const grid = data.meshes[0].channels.find((/** @type {any} */ c) => c.channel === 1)?.grid;
    expect(grid.axes.map((/** @type {any} */ a) => a.param)).toEqual([0, 0]);
    expect(gridKeys(grid)).toEqual([
      [0.248, 0.249, 0.25, 0.75, 0.751],
      [0.248, 0.249, 0.25, 0.75, 0.751],
    ]);
    const opacities = await evalMeshOpacities(new Uint8Array(bytes), [
      { ParamX: 0.248 },
      { ParamX: 0.249 },
      { ParamX: 0.5 },
      { ParamX: 0.751 },
    ]);
    expect(opacities.map((o) => o.M)).toEqual([0, 1, 1, 0]);
  });

  it('charges blend-shape constraint points to the record budget', () => {
    const refs = 400;
    const points = 3000;
    const dir = fresh();
    writePackage(dir, {
      moc: buildRichMoc({
        mutate(fields, counts) {
          counts[29] = refs;
          counts[31] = points;
          fields['constraintIndex'] = new Array(refs).fill(0);
          fields['bsKeyformBinding.firstConstraintEntry'] = [0, 0, 0, 0];
          fields['bsKeyformBinding.constraintEntryCount'] = [refs, refs, refs, refs];
          fields['constraint.valueCount'] = [points];
          fields['constraintValue.key'] = Array.from({ length: points }, (_, i) => i / points);
          fields['constraintValue.weight'] = new Array(points).fill(1);
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(
      /constraint points is too large for the model/
    );
  });

  it('ignores band axes whose binding has no owning parameter', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildUnownedBandMoc(),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.counts.meshes).toBe(1);
    expect(data.meshes[0].channels).toEqual([]);
  });

  it('covers hit-area fallbacks', () => {
    const fallback = (/** @type {string[]} */ meshNames) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildTinyMoc({ meshNames }),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      return convertModel(dir, 'model.model3.json').data.hitAreas;
    };
    expect(fallback(['face', 'topwear'])).toEqual([
      { id: 'HitAreaHead', name: 'HitAreaHead', meshes: [0] },
      { id: 'HitAreaBody', name: 'HitAreaBody', meshes: [1] },
    ]);
    expect(fallback(['MyFace', 'necklace'])).toEqual([
      { id: 'HitAreaHead', name: 'HitAreaHead', meshes: [0] },
      { id: 'HitAreaBody', name: 'HitAreaBody', meshes: [1] },
    ]);
    expect(fallback(['x', 'bottomwear'])).toEqual([
      { id: 'HitAreaBody', name: 'HitAreaBody', meshes: [1] },
    ]);
    expect(fallback(['x'])).toEqual([]);
  });

  it('resolves standard and custom parameter roles', () => {
    const names = [
      'ParamEyeLOpen',
      'ParamEyeROpen',
      'ParamMouthOpenY',
      'ParamBreath',
      'ParamAngleX',
      'ParamAngleY',
      'ParamAngleZ',
      'ParamBodyAngleX',
      'ParamEyeBallX',
      'ParamEyeBallY',
    ];
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({ paramNames: names }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const { data, bytes } = convertModel(dir, 'model.model3.json');
    expect(data.roles.map((/** @type {any} */ r) => r.role)).toEqual([
      'EyeBlink',
      'LipSync',
      'Breath',
      'AngleX',
      'AngleY',
      'AngleZ',
      'BodyAngleX',
      'EyeBallX',
      'EyeBallY',
    ]);
    expect(chunksOf(bytes).some((c) => c.tag === 'ROLE')).toBe(true);
    const custom = fresh();
    writePackage(custom, {
      moc: buildTinyMoc({ paramNames: ['ParamEyeLOpen', 'ParamMouthOpenY', 'ParamA'] }),
      model3: {
        FileReferences: { Moc: 'model.moc3' },
        Groups: [
          { Target: 'Parameter', Name: 'EyeBlink', Ids: ['ParamA'] },
          { Target: 'Parameter', Name: 'LipSync', Ids: 'oops' },
          { Target: 'Parameter', Name: 'Mine', Ids: ['ParamMouthOpenY'] },
        ],
      },
    });
    expect(convertModel(custom, 'model.model3.json').data.roles).toEqual([
      { role: 'EyeBlink', params: [2] },
      { role: 'LipSync', params: [1] },
      { role: 'Mine', params: [1] },
    ]);
  });

  it('maps physics settings and source types', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Physics: 'p.json',
        },
      }),
      files: {
        'p.json': JSON.stringify({
          Meta: { Fps: 30, PhysicsDictionary: [{ Id: 'G1', Name: 'Group One' }] },
          PhysicsSettings: [
            {
              Id: 'G1',
              Input: [
                { Source: { Id: 'ParamA' }, Type: 'X', Reflect: false },
                { Source: { Id: 'ParamAngleX' }, Type: 'Angle' },
                { Source: {} },
                { Type: 'Y' },
              ],
              Output: [
                { Destination: { Id: 'ParamA' }, VertexIndex: 1, Type: 'X' },
                { Destination: { Id: 'ParamAngleX' }, VertexIndex: 0, Type: 'Unknown' },
                { Destination: {} },
              ],
              Vertices: [{}, {}, {}],
              Normalization: {},
            },
            {
              Id: 'G2',
              Input: [{ Source: { Id: 'ParamB' }, Type: 'Y' }],
              Output: [],
            },
          ],
        }),
      },
    });
    const { report, bytes } = convertModel(dir, 'model.model3.json');
    expect(report.counts.physics).toBe(2);
    expect(report.warnings).toEqual([]);
    expect(chunksOf(bytes).find((c) => c.tag === 'PHYS')?.version).toBe(2);
    const noY = writeRich({
      model3: richModel3({ FileReferences: { Physics: 'p.json' } }),
      files: {
        'p.json': JSON.stringify({
          Meta: { Fps: 30 },
          PhysicsSettings: [{ Id: 'G1', Input: [{ Source: { Id: 'ParamA' }, Type: 'X' }] }],
        }),
      },
    });
    const res = convertModel(noY, 'model.model3.json');
    expect(chunksOf(res.bytes).find((c) => c.tag === 'PHYS')?.version).toBe(1);
    const fpsOnly = writeRich({
      model3: richModel3({ FileReferences: { Physics: 'p.json' } }),
      files: { 'p.json': JSON.stringify({ Meta: { Fps: 60 }, PhysicsSettings: [] }) },
    });
    expect(convertModel(fpsOnly, 'model.model3.json').report.counts.physics).toBe(0);
    expect(
      chunksOf(convertModel(fpsOnly, 'model.model3.json').bytes).some((c) => c.tag === 'PHYS')
    ).toBe(true);
  });

  it('maps expressions with ids, names, blends and fades', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Moc: 'layout.moc3',
          Expressions: [
            { File: 'sub/layout.smile.exp3.json', Name: 'Smile' },
            { File: 'angry.exp3.json' },
            { File: 'multi.exp3.json' },
            { File: 'empty.exp3.json' },
            { Name: 'no file' },
            null,
          ],
        },
      }),
      files: {
        'layout.moc3': buildRichMoc(),
        'sub/layout.smile.exp3.json': JSON.stringify({
          Parameters: [{ Id: 'ParamA', Blend: 'Multiply', Value: 0.5 }],
        }),
        'angry.exp3.json': JSON.stringify({
          FadeInTime: 0.1,
          Parameters: [{ Id: 'ParamB', Blend: 'Overwrite' }],
        }),
        'multi.exp3.json': JSON.stringify({
          Parameters: [{ Id: 'ParamC' }, { Id: 'Nope', Value: 1 }],
        }),
        'empty.exp3.json': JSON.stringify({ Parameters: [{ Id: 'Nope' }] }),
      },
    });
    const removed = writeRich({
      model3: richModel3({
        FileReferences: { Moc: 'layout.moc3', Expressions: [{ File: 'empty.exp3.json' }] },
      }),
      files: {
        'layout.moc3': buildRichMoc(),
        'empty.exp3.json': JSON.stringify({ Parameters: [{ Id: 'Nope' }] }),
      },
    });
    const { data } = convertModel(dir, 'model.model3.json');
    expect(
      data.expressions.map((/** @type {any} */ e) => [e.id, e.name, e.fadeIn, e.fadeOut])
    ).toEqual([
      ['smile', 'Smile', 0.5, 0.5],
      ['angry', 'angry', 0.1, 0.5],
      ['multi', 'multi', 0.5, 0.5],
    ]);
    expect(data.expressions[1].params).toEqual([{ param: 1, blend: 2, value: 0 }]);
    expect(data.expressions[2].params).toEqual([{ param: 2, blend: 0, value: 0 }]);
    const noExpr = convertModel(removed, 'model.model3.json');
    expect(noExpr.report.counts.expressions).toBe(0);
    expect(chunksOf(noExpr.bytes).some((c) => c.tag === 'EXPR')).toBe(false);
  });

  it('maps motions: clips, curve targets, events and fades', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Motions: {
            Single: [{ File: 'single.motion3.json' }],
            Many: [
              { File: 'a.motion3.json' },
              { File: 'b.motion3.json' },
              { File: 'c.motion3.json' },
              { File: 'd.motion3.json' },
            ],
            Events: [{ File: 'events.motion3.json' }],
            Fades: [{ File: 'fades.motion3.json' }],
            Bare: [{ File: 'bare.motion3.json' }],
            Missing: [{ File: 'missing.motion3.json' }],
            Bad: [{ File: 'bad.motion3.json' }],
            NotArray: { File: 'single.motion3.json' },
            NoFile: [null, { File: '' }],
          },
        },
      }),
      files: {
        'single.motion3.json': JSON.stringify({
          Meta: { Duration: 1.5, Loop: true, FadeInTime: 0.2 },
          Curves: [
            { Target: 'Parameter', Id: 'ParamA', Segments: [0, 0, 0, 1, 1] },
            {
              Target: 'Parameter',
              Id: 'ParamB',
              Segments: [0, 0, 1, 0, 0, 0.5, 0.5, 1, 1],
              FadeOutTime: 0.3,
            },
          ],
        }),
        'a.motion3.json': JSON.stringify({ Meta: { FadeOutTime: 0.4 }, Curves: [] }),
        'b.motion3.json': JSON.stringify({ Meta: { FadeInTime: -2 }, Curves: [] }),
        'c.motion3.json': JSON.stringify({ Curves: [] }),
        'd.motion3.json': JSON.stringify({ Meta: { FadeInTime: 0.9 }, Curves: [] }),
        'events.motion3.json': JSON.stringify({
          Meta: {},
          UserData: [{ Time: 2 }, { Time: 1, Value: 5 }],
        }),
        'fades.motion3.json': JSON.stringify({
          Curves: [{ Target: 'Parameter', Id: 'ParamA', Segments: [0, 0], FadeInTime: 0.5 }],
        }),
        'bare.motion3.json': JSON.stringify({
          Meta: { Fps: 24, FadeInTime: 0.5, FadeOutTime: 0.5 },
          UserData: [],
        }),
        'bad.motion3.json': '{oops',
      },
    });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toHaveLength(1);
    expect(
      data.clips.map((/** @type {any} */ c) => [c.id, c.name, c.fadeIn, c.fadeOut, c.curves.length])
    ).toEqual([
      ['Single', 'Single', 0.2, 1, 2],
      ['Many#0', 'Many', 1, 0.4, 0],
      ['Many#1', 'Many', -1, 1, 0],
      ['Many#2', 'Many', 1, 1, 0],
      ['Many#3', 'Many', 0.9, 1, 0],
      ['Events', 'Events', 1, 1, 0],
      ['Fades', 'Fades', 1, 1, 1],
      ['Bare', 'Bare', 0.5, 0.5, 0],
    ]);
    expect(report.counts.cext).toBe(3);
    expect(data.clips[0].fps).toBe(30);
  });

  it('derives clip ids from motion files when the motion group name is empty', () => {
    const moc = JSON.stringify({ Meta: { Duration: 1 }, Curves: [] });
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Motions: {
            '': [
              { File: 'motions/mtnBody_angry.motion3.json' },
              { File: 'a/clip.motion3.json' },
              { File: 'b/clip.motion3.json' },
              { File: '.motion3.json' },
            ],
            Idle: [{ File: 'm.motion3.json' }],
          },
        },
      }),
      files: {
        'motions/mtnBody_angry.motion3.json': moc,
        'a/clip.motion3.json': moc,
        'b/clip.motion3.json': moc,
        '.motion3.json': moc,
      },
    });
    const { data } = convertModel(dir, 'model.model3.json');
    expect(data.clips.map((/** @type {any} */ c) => [c.id, c.name, c.group])).toEqual([
      ['mtnBody_angry', 'mtnBody_angry', ''],
      ['clip', 'clip', ''],
      ['clip#1', 'clip#1', ''],
      ['motion', 'motion', ''],
      ['Idle', 'Idle', 'Idle'],
    ]);
  });

  it('keeps stable unique ids for named and unnamed motion clips', () => {
    const motion = JSON.stringify({
      Meta: { Duration: 1, Fps: 30 },
      Curves: [{ Target: 'Parameter', Id: 'ParamA', Segments: [0, 0, 0, 1, 1] }],
    });
    const ids = (/** @type {any} */ motions) => {
      const dir = writeRich({
        model3: richModel3({ FileReferences: { Motions: motions } }),
        files: { 'Idle.motion3.json': motion },
      });
      return convertModel(dir, 'model.model3.json').data.clips.map((/** @type {any} */ c) => c.id);
    };
    expect(
      ids({ '': [{ File: 'Idle.motion3.json' }], Idle: [{ File: 'm2.motion3.json' }] })
    ).toEqual(['Idle', 'Idle#1']);
    expect(
      ids({ Idle: [{ File: 'm2.motion3.json' }], '': [{ File: 'Idle.motion3.json' }] })
    ).toEqual(['Idle', 'Idle#1']);
    expect(ids({ '': [{ File: 'Idle.motion3.json' }], Idle: [] })).toEqual(['Idle']);
  });

  it('skips malformed motion curves with a warning', () => {
    const dir = writeRich({
      files: {
        'm2.motion3.json': JSON.stringify({
          Meta: { Duration: 1, Fps: 30 },
          Curves: [
            { Target: 'Parameter', Id: 'ParamA', Segments: [] },
            { Target: 'Parameter', Id: 'ParamA', Segments: [0, 0, 1, 0, 0, 0.5, 'x', 1, 1] },
            { Target: 'Parameter', Id: 'ParamA', Segments: [0, 0, 0, 1, 1] },
          ],
        }),
      },
    });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toEqual([
      'motion "m2.motion3.json" curve "ParamA" has invalid segments; skipped',
      'motion "m2.motion3.json" curve "ParamA" has invalid segments; skipped',
    ]);
    expect(data.clips.find((/** @type {any} */ c) => c.group === 'Walk').curves).toHaveLength(1);
  });

  it('warns when Cubism glue blend-shape targets are skipped', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildRichMoc({
        mutate: (fields, counts) => {
          counts[34] = 1;
          fields['glueTarget.glue'] = [0];
          fields['glueTarget.firstBinding'] = [0];
          fields['glueTarget.bindingCount'] = [1];
        },
      }),
      model3: richModel3(),
      model3Name: 'model.model3.json',
      files: richFiles(),
    });
    const { report } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toEqual([
      '1 glue blend-shape binding(s) were skipped (not supported by the P2L runtime)',
    ]);
  });

  it('loads the rich converted rig in the bundled runtime', async () => {
    const dir = fresh();
    writePackage(dir, {
      // Make every rich-fixture mesh visible so the runtime returns real opacity values.
      moc: buildRichMoc({
        mutate: (fields) => {
          fields['part.initiallyVisible'][1] = 1;
          fields['mesh.visible'][1] = 1;
          fields['mesh.enabled'][2] = 1;
        },
      }),
      // The fixture pose hides every part once the runtime applies it, so leave it out here.
      model3: richModel3({ FileReferences: { Pose: undefined } }),
      model3Name: 'model.model3.json',
      files: richFiles(),
    });
    const { bytes } = convertModel(dir, 'model.model3.json');
    const opacities = await evalMeshOpacities(new Uint8Array(bytes), [
      { ParamA: 0.5, ParamB: 1.25, ParamC: 0.25, ParamD: 0, ParamAngleX: -5, ParamEyeLOpen: 1 },
      { ParamA: 0, ParamB: 0, ParamC: 0, ParamD: 1, ParamAngleX: 30, ParamEyeLOpen: 0 },
    ]);
    expect(opacities).toEqual([
      { face: 1, neck: 0.333, topwear: 0.667 },
      { face: 1, neck: 0.5, topwear: 1 },
    ]);
  });

  it('rejects bad keyform counts, point counts and parent cycles', () => {
    const base = (/** @type {any} */ fields, /** @type {Record<number, number>} */ counts) =>
      buildMoc({ counts, fields });
    const make = (/** @type {Buffer} */ moc) => {
      const dir = fresh();
      writePackage(dir, { moc, model3: { FileReferences: { Moc: 'model.moc3' } } });
      return dir;
    };
    const warpBadKf = base(
      {
        'part.id': ['P'],
        'part.band': [0],
        'part.firstKeyform': [0],
        'part.keyformCount': [1],
        'part.initiallyVisible': [1],
        'part.parent': [-1],
        'deformer.id': ['W'],
        'deformer.band': [0],
        'deformer.kind': [0],
        'deformer.kindIndex': [0],
        'deformer.parent': [-1],
        'deformer.part': [0],
        'warp.band': [0],
        'warp.firstKeyform': [0],
        'warp.keyformCount': [2],
        'warp.pointCount': [4],
        'warp.rows': [1],
        'warp.columns': [1],
        'band.firstEntry': [0],
        'band.entryCount': [0],
        'partKeyform.drawOrder': [0],
        'group.firstObject': [0],
        'group.objectCount': [0],
        positions: new Array(8).fill(0),
      },
      { 0: 1, 1: 1, 2: 1, 6: 1, 7: 2, 10: 8, 12: 1, 18: 1 }
    );
    expect(() => convertModel(make(warpBadKf), 'model.model3.json')).toThrow(
      /warp 0: keyform count 2 != band 1/
    );
    const warpBadPts = base(
      {
        'part.id': ['P'],
        'part.band': [0],
        'part.firstKeyform': [0],
        'part.keyformCount': [1],
        'part.initiallyVisible': [1],
        'part.parent': [-1],
        'deformer.id': ['W'],
        'deformer.band': [0],
        'deformer.kind': [0],
        'deformer.kindIndex': [0],
        'deformer.parent': [-1],
        'deformer.part': [0],
        'warp.band': [0],
        'warp.firstKeyform': [0],
        'warp.keyformCount': [1],
        'warp.pointCount': [3],
        'warp.rows': [1],
        'warp.columns': [1],
        'band.firstEntry': [0],
        'band.entryCount': [0],
        'partKeyform.drawOrder': [0],
        'group.firstObject': [0],
        'group.objectCount': [0],
        positions: new Array(8).fill(0),
      },
      { 0: 1, 1: 1, 2: 1, 6: 1, 7: 1, 10: 8, 12: 1, 18: 1 }
    );
    expect(() => convertModel(make(warpBadPts), 'model.model3.json')).toThrow(
      /warp 0: point count 3 != \(1\+1\)\*\(1\+1\)/
    );
    const rotBad = base(
      {
        'part.id': ['P'],
        'part.band': [0],
        'part.firstKeyform': [0],
        'part.keyformCount': [1],
        'part.initiallyVisible': [1],
        'part.parent': [-1],
        'deformer.id': ['R'],
        'deformer.band': [0],
        'deformer.kind': [1],
        'deformer.kindIndex': [0],
        'deformer.parent': [-1],
        'deformer.part': [0],
        'rotation.band': [0],
        'rotation.firstKeyform': [0],
        'rotation.keyformCount': [2],
        'band.firstEntry': [0],
        'band.entryCount': [0],
        'partKeyform.drawOrder': [0],
        'group.firstObject': [0],
        'group.objectCount': [0],
      },
      { 0: 1, 1: 1, 3: 1, 6: 1, 8: 2, 12: 1, 18: 1 }
    );
    expect(() => convertModel(make(rotBad), 'model.model3.json')).toThrow(
      /rotation 0: keyform count 2 != band 1/
    );
    const meshBad = base(
      {
        'part.id': ['P'],
        'part.band': [0],
        'part.firstKeyform': [0],
        'part.keyformCount': [1],
        'part.initiallyVisible': [1],
        'part.parent': [-1],
        'mesh.id': ['M'],
        'mesh.band': [0],
        'mesh.firstKeyform': [0],
        'mesh.keyformCount': [2],
        'mesh.vertexCount': [1],
        'mesh.flags': [0],
        'mesh.part': [0],
        'mesh.deformer': [-1],
        'band.firstEntry': [0],
        'band.entryCount': [0],
        'partKeyform.drawOrder': [0],
        'group.firstObject': [0],
        'group.objectCount': [0],
        positions: [0, 0, 0, 0],
        uvs: [0, 0],
        triangleIndices: [0],
      },
      { 0: 1, 4: 1, 6: 1, 9: 2, 10: 4, 12: 1, 15: 2, 16: 1, 18: 1 }
    );
    expect(() => convertModel(make(meshBad), 'model.model3.json')).toThrow(
      /mesh 0: keyform count 2 != band 1/
    );
    const cycle = base(
      {
        'part.id': ['P'],
        'part.band': [0],
        'part.firstKeyform': [0],
        'part.keyformCount': [1],
        'part.initiallyVisible': [1],
        'part.parent': [-1],
        'deformer.id': ['A', 'B'],
        'deformer.band': [0, 0],
        'deformer.kind': [1, 1],
        'deformer.kindIndex': [0, 1],
        'deformer.parent': [1, 0],
        'deformer.part': [0, 0],
        'rotation.band': [0, 0],
        'rotation.firstKeyform': [0, 1],
        'rotation.keyformCount': [1, 1],
        'band.firstEntry': [0],
        'band.entryCount': [0],
        'partKeyform.drawOrder': [0],
        'group.firstObject': [0],
        'group.objectCount': [0],
      },
      { 0: 1, 1: 2, 3: 2, 6: 1, 8: 2, 12: 1, 18: 1 }
    );
    expect(() => convertModel(make(cycle), 'model.model3.json')).toThrow(/deformer parent cycle/);
  });

  it('maps pose and userdata with partial entries', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: { Pose: 'pose.json', UserData: 'ud.json' },
      }),
      files: {
        'pose.json': JSON.stringify({
          Groups: [
            ['Body', { Id: 'Arm', Links: ['Body', { Id: 'Body' }, 7] }],
            ['Missing', { Id: 'Arm' }],
            ['Body', 'Arm'],
          ],
        }),
        'ud.json': JSON.stringify({
          UserData: [
            { Target: 'ArtMesh', Id: 'face', Value: 12 },
            { Target: 'ArtMesh', Id: 'face' },
            { Target: 'Other', Id: 'face', Value: 'x' },
            null,
          ],
        }),
      },
    });
    const { bytes, report } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toEqual([]);
    const tags = chunksOf(bytes).map((c) => c.tag);
    expect(tags).toContain('POSE');
    expect(tags).toContain('UDAT');
    // Single-entry pose groups produce no POSE chunk.
    const single = writeRich({
      model3: richModel3({ FileReferences: { Pose: 'pose.json', UserData: 'ud.json' } }),
      files: {
        'pose.json': JSON.stringify({ Groups: [['Body'], ['Body', 'Missing']] }),
        'ud.json': JSON.stringify({ UserData: [{ Target: 'Other', Id: 'face' }] }),
      },
    });
    const res = convertModel(single, 'model.model3.json');
    expect(chunksOf(res.bytes).map((c) => c.tag)).not.toContain('POSE');
    expect(chunksOf(res.bytes).map((c) => c.tag)).not.toContain('UDAT');
    // A pose with only unknown parts is dropped too.
    const unknown = writeRich({
      model3: richModel3({ FileReferences: { Pose: 'pose.json', UserData: 'ud.json' } }),
      files: {
        'pose.json': JSON.stringify({ FadeInTime: 0.1, Groups: [['Nope', 'Nah']] }),
        'ud.json': JSON.stringify({ UserData: [] }),
      },
    });
    expect(
      chunksOf(convertModel(unknown, 'model.model3.json').bytes).map((c) => c.tag)
    ).not.toContain('POSE');
  });
  it('ignores unvalidated blend-shape counts on moc3 v1-v3', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({ version: 3, mutate: (_f, c) => (c[25] = 2_147_483_647) }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(convertModel(dir, 'model.model3.json').report.version).toBe(3);
  });

  it('caps and deduplicates texture pages', () => {
    const repeated = writeRich({
      model3: richModel3({ FileReferences: { Textures: ['tex.png', './tex.png'] } }),
    });
    // The same page referenced twice is read once: the one-page byte limit passes for both refs.
    expect(
      convertModel(repeated, 'model.model3.json', { textureByteLimit: png(4, 4).length }).report
        .counts.textures
    ).toBe(2);
    const distinct = writeRich({
      model3: richModel3({ FileReferences: { Textures: ['tex.png', 'other.png'] } }),
      files: { 'other.png': png(4, 4) },
    });
    expect(() =>
      convertModel(distinct, 'model.model3.json', { textureByteLimit: png(4, 4).length })
    ).toThrow(/textures are too large/);
    const many = writeRich({
      model3: richModel3({ FileReferences: { Textures: new Array(65).fill('tex.png') } }),
    });
    expect(() => convertModel(many, 'model.model3.json')).toThrow(/too many textures/);
    const budget = textureByteBudget(10);
    budget(6);
    expect(() => budget(5)).toThrow(/textures are too large .* 10/);
  });

  it('accepts Cubism empty ranges that start at -1', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({ mutate: (f) => (f['parameter.firstBinding'][0] = -1) }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(convertModel(dir, 'model.model3.json').report.counts.parameters).toBe(3);
  });

  it('treats a mesh without a part as unparented', () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildRichMoc({ mutate: (f) => (f['mesh.part'][0] = -1) }),
      model3: richModel3(),
      model3Name: 'model.model3.json',
      files: richFiles(),
    });
    expect(convertModel(dir, 'model.model3.json').report.counts.meshes).toBe(3);
  });

  it('rejects out-of-range moc3 pool indexes and counts', () => {
    /** @type {(mutate: (f: Record<string, any>, c: Record<number, number>) => void) => () => any} */
    const rich = (mutate) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildRichMoc({ mutate }),
        model3: richModel3(),
        model3Name: 'model.model3.json',
        files: richFiles(),
      });
      return () => convertModel(dir, 'model.model3.json');
    };
    /** @type {[(f: Record<string, any>, c: Record<number, number>) => void, RegExp][]} */
    const cases = [
      [(f) => (f['mesh.vertexCount'][0] = 5_000_000), /mesh 0 uvs is out of range/],
      [(f) => (f['mesh.firstUv'][0] = -1), /mesh 0 uvs is out of range/],
      [(f) => (f['mesh.vertexCount'][0] = -1), /mesh 0 uvs is out of range/],
      [(f) => (f['mesh.triangleIndexCount'][0] = 100), /mesh 0 indices is out of range/],
      [(f) => (f['mesh.firstKeyform'][0] = 7), /mesh 0 keyforms is out of range/],
      [(f) => (f['meshKeyform.firstPosition'][1] = 99_999), /mesh 0 positions is out of range/],
      [
        (f) => (f['meshKeyform.firstPosition'][14] = 99_999),
        /mesh 0 blend shape positions is out of range/,
      ],
      [
        (f) => (f['bsKeyformBinding.firstKeyform'][2] = 15),
        /mesh 0 blend shape keyforms is out of range/,
      ],
      [(f) => (f['warp.firstKeyform'][0] = 14), /warp 0 keyforms is out of range/],
      [
        (f) => {
          f['warp.columns'][0] = -1;
          f['warp.pointCount'][0] = 0;
        },
        /warp 0: point count 0 != \(-1\+1\)\*\(1\+1\)/,
      ],
      [(f) => (f['warpKeyform.firstPosition'][0] = 99_999), /warp 0 positions is out of range/],
      [
        (f) => (f['bsKeyformBinding.firstKeyform'][0] = 14),
        /warp 0 blend shape keyforms is out of range/,
      ],
      [
        (f) => (f['warpKeyform.firstPosition'][14] = 99_999),
        /warp 0 blend shape positions is out of range/,
      ],
      [(f) => (f['rotation.firstKeyform'][0] = 7), /rotation 1 keyforms is out of range/],
      [
        (f) => (f['bsKeyformBinding.firstKeyform'][1] = 6),
        /rotation 1 blend shape keyforms is out of range/,
      ],
      [(f) => (f['part.keyformCount'][0] = 2), /part 0: keyform count 2 != band 1/],
      [(f) => (f['part.firstKeyform'][1] = 8), /part 1 keyforms is out of range/],
      [
        (f) => (f['bsKeyformBinding.firstKeyform'][3] = 6),
        /part 1 blend shape keyforms is out of range/,
      ],
      [(f) => (f['glue.keyformCount'][0] = 3), /glue 0: keyform count 3 != band 4/],
      [(f) => (f['glue.firstKeyform'][0] = 3), /glue 0 keyforms is out of range/],
      [
        (f) => {
          f['glue.firstInfo'][0] = 1;
          f['glue.infoCount'][0] = 2;
        },
        /glue 0 info is out of range/,
      ],
      [
        (f) => {
          f['parameter.firstBinding'][0] = 5;
          f['parameter.bindingCount'][0] = 1;
        },
        /parameter 0 bindings is out of range/,
      ],
      [
        (f) => {
          f['parameter.firstBlendShapeBinding'][3] = 5;
          f['parameter.blendShapeBindingCount'][3] = 1;
        },
        /parameter 3 blend shape bindings is out of range/,
      ],
      [(f) => (f['bsBinding.firstKey'][0] = 6), /blend shape binding 0 keys is out of range/],
      [
        (f) => {
          f['constraint.firstValue'][0] = 1;
          f['constraint.valueCount'][0] = 2;
        },
        /constraint 0 values is out of range/,
      ],
      [
        (f) => {
          f['bsKeyformBinding.firstConstraintEntry'][0] = 1;
          f['bsKeyformBinding.constraintEntryCount'][0] = 1;
        },
        /blend shape 0 constraints is out of range/,
      ],
      [
        (f) => (f['bsKeyformBinding.binding'][0] = 9),
        /blend shape keyform binding 0 is out of range/,
      ],
      [
        (f) => (f['parameter.blendShapeBindingCount'][3] = 0),
        /blend shape binding 0 has no owning parameter/,
      ],
      [(f) => (f['group.objectCount'][0] = 2_147_483_647), /group 0 objects is out of range/],
      [(f) => (f['groupObject.nestedGroup'][1] = 0), /draw group cycle/],
      [(f) => (f['groupObject.index'][0] = 9), /group 0 mesh is out of range/],
      [(f) => (f['groupObject.nestedGroup'][1] = 9), /group 0 nested group is out of range/],
      [(f) => (f['groupObject.index'][1] = 9), /group 0 part is out of range/],
      [(f) => (f['deformer.parent'][0] = 9), /deformer 0 parent is out of range/],
      [(f) => (f['deformer.part'][0] = 9), /deformer 0 part is out of range/],
      [(f) => (f['mesh.deformer'][0] = 9), /mesh 0 deformer is out of range/],
      [(f) => (f['mesh.part'][0] = 9), /mesh 0 part is out of range/],
      [(f) => (f['mesh.maskCount'][0] = 3), /mesh 0 masks is out of range/],
      [(f) => (f['maskEntries'][0] = 9), /mesh 0 mask is out of range/],
      [(f) => (f['warpTarget.warp'][0] = 9), /warpTarget\.warp is out of range/],
      [(f) => (f['warpTarget.bindingCount'][0] = 5), /warpTarget\.warp bindings is out of range/],
      [(f) => (f['constraintIndex'][0] = 5), /blend shape 0 references a missing constraint/],
      [(f) => (f['glue.meshA'][0] = 9), /glue 0 meshA is out of range/],
      [(f) => (f['part.parent'][1] = 9), /part reference is out of range/],
    ];
    for (const [mutate, match] of cases) {
      expect(rich(mutate), String(match)).toThrow(match);
    }
  });

  it('rejects bad bands, unowned varying axes, and oversized keyform grids', () => {
    /** @type {(mutate: (f: Record<string, any>, c: Record<number, number>) => void, opts?: any) => () => any} */
    const tiny = (mutate, opts = {}) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildTinyMoc({ ...opts, mutate }),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      return () => convertModel(dir, 'model.model3.json');
    };
    expect(tiny((f) => (f['band.entryCount'] = [1]))).toThrow(/band 0 entries is out of range/);
    expect(
      tiny((f, c) => {
        f['band.entryCount'] = [1];
        f['bindingIndex'] = [5];
        c[11] = 1;
      })
    ).toThrow(/band 0 binding 5 is out of range/);
    /** @type {(f: Record<string, any>, c: Record<number, number>) => void} */
    const oneBinding = (f, c) => {
      f['band.entryCount'] = [1];
      f['bindingIndex'] = [0];
      f['binding.firstKey'] = [5];
      f['binding.keyCount'] = [1];
      f['parameter.firstBinding'] = [0, 0, 0];
      f['parameter.bindingCount'] = [1, 0, 0];
      c[11] = 1;
      c[12] = 1;
      c[13] = 1;
      c[14] = 0;
    };
    expect(tiny(oneBinding)).toThrow(/binding 0 keys is out of range/);
    expect(
      tiny((f, c) => {
        oneBinding(f, c);
        f['binding.firstKey'] = [0];
        f['binding.keyCount'] = [0];
      })
    ).toThrow(/binding 0 has no keys/);
    expect(
      tiny((f, c) => {
        f['band.entryCount'] = [1];
        f['bindingIndex'] = [0];
        f['binding.firstKey'] = [0];
        f['binding.keyCount'] = [2];
        f['keys'] = [0, 1];
        f['mesh.band'] = [0];
        f['mesh.firstKeyform'] = [0];
        f['mesh.keyformCount'] = [2];
        f['meshKeyform.firstPosition'] = [0, 0];
        f['meshKeyform.opacity'] = [0.5, 1];
        f['meshKeyform.drawOrder'] = [100, 101];
        c[9] = 2;
        c[11] = 1;
        c[12] = 1;
        c[13] = 1;
        c[14] = 2;
      })
    ).toThrow(/mesh 0: keyform count 2 != band 1/);
    /** @type {'mesh' | 'part'} */
    const where = 'part';
    const hugeGrid = (/** @type {'mesh' | 'part'} */ mode) => {
      /** @type {number[]} */
      const keys = [];
      for (let half = 0; half < 2; half++) {
        for (let i = 0; i < 4097; i++) keys.push(-0.5 + i / 4096);
      }
      return tiny(
        (f, c) => {
          f['parameter.firstBinding'] = [0];
          f['parameter.bindingCount'] = [2];
          f['band.firstEntry'] = [0, 0];
          f['band.entryCount'] = [0, 2];
          f['bindingIndex'] = [0, 1];
          f['binding.firstKey'] = [0, 4097];
          f['binding.keyCount'] = [4097, 4097];
          f['keys'] = keys;
          f['part.band'] = [0, 1];
          f['part.firstKeyform'] = [0, 1];
          f['part.keyformCount'] = [1, 1];
          f['partKeyform.drawOrder'] = [10, 11];
          f['part.parent'] = [-1, -1];
          f['part.enabled'] = [1, 1];
          f['part.initiallyVisible'] = [1, 1];
          if (mode === 'part') f['mesh.part'] = [1];
          else f['mesh.band'] = [1];
          c[11] = 2;
          c[12] = 2;
          c[13] = 2;
          c[14] = 8194;
        },
        { paramNames: ['ParamX'], partNames: ['P0', 'P1'], paramDefs: [{ min: -2, max: 2 }] }
      );
    };
    expect(hugeGrid(where)).toThrow(/part 1 keyform grid is too large/);
    expect(hugeGrid('mesh')).toThrow(/mesh 0 keyform grid is too large/);
    expect(
      tiny((f, c) => {
        const keys = Array.from({ length: 4097 }, (_, i) => i / 4096);
        f['parameter.firstBinding'] = [0, 0, 0];
        f['parameter.bindingCount'] = [1, 0, 0];
        f['parameter.min'] = [0, 0, 0];
        f['parameter.max'] = [1, 1, 1];
        f['band.firstEntry'] = [0];
        f['band.entryCount'] = [1];
        f['bindingIndex'] = [0];
        f['binding.firstKey'] = [0];
        f['binding.keyCount'] = [4097];
        f['keys'] = keys;
        f['mesh.band'] = [0];
        f['mesh.firstKeyform'] = [0];
        f['mesh.keyformCount'] = [4097];
        f['mesh.vertexCount'] = [2000];
        f['mesh.firstUv'] = [0];
        f['mesh.triangleIndexCount'] = [0];
        f['meshKeyform.firstPosition'] = new Array(4097).fill(0);
        f['meshKeyform.opacity'] = new Array(4097).fill(1);
        f['meshKeyform.drawOrder'] = new Array(4097).fill(100);
        f['uvs'] = new Array(4000).fill(0);
        f['positions'] = new Array(4000).fill(0);
        c[9] = 4097;
        c[10] = 4000;
        c[11] = 1;
        c[12] = 1;
        c[13] = 1;
        c[14] = 4097;
        c[15] = 4000;
        c[16] = 0;
      })
    ).toThrow(/mesh 0 keyforms is too large/);
  });

  it('keeps blend-shape colors unchanged on moc3 v4', async () => {
    const dir = fresh();
    writePackage(dir, {
      moc: buildRichMoc({
        version: 4,
        mutate: (fields, counts) => {
          counts[23] = 16;
          counts[24] = 16;
          fields['multiplyColor.r'] = new Array(16).fill(1);
          fields['multiplyColor.g'] = new Array(16).fill(1);
          fields['multiplyColor.b'] = new Array(16).fill(1);
          fields['screenColor.r'] = new Array(16).fill(0);
          fields['screenColor.g'] = new Array(16).fill(0);
          fields['screenColor.b'] = new Array(16).fill(0);
          fields['part.initiallyVisible'][1] = 1;
          fields['mesh.visible'][1] = 1;
          fields['mesh.enabled'][2] = 1;
        },
      }),
      model3: richModel3({ FileReferences: { Pose: undefined } }),
      model3Name: 'model.model3.json',
      files: richFiles(),
    });
    const { bytes, data } = convertModel(dir, 'model.model3.json');
    expect(
      data.deformers[0].shapes[0].shapes.filter(Boolean).map((/** @type {any} */ s) => s.multiply)
    ).toEqual([
      [1, 1, 1],
      [1, 1, 1],
    ]);
    const colors = await evalMeshColors(new Uint8Array(bytes), {
      ParamA: 0.5,
      ParamB: 1.25,
      ParamC: 0.25,
      ParamD: 0,
      ParamAngleX: -5,
      ParamEyeLOpen: 1,
    });
    expect(colors.face.multiply).toEqual([1, 1, 1]);
    expect(colors.face.screen).toEqual([0, 0, 0]);
  });

  it('switches guard keys at exact Cubism cutoffs in the runtime', async () => {
    /** @param {Parameters<typeof buildAxisMoc>[0]} opts @param {number[]} probes */
    const run = async (opts, probes) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildAxisMoc(opts),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      const { bytes } = convertModel(dir, 'model.model3.json');
      return (
        await evalMeshOpacities(
          new Uint8Array(bytes),
          probes.map((ParamX) => ({ ParamX }))
        )
      ).map((o) => o.M);
    };
    expect(
      await run(
        { keys: [0.25, 0.75], decimals: 2, min: 0, max: 1 },
        [0.239, 0.24, 0.75, 0.7599, 0.76, 0.7601]
      )
    ).toEqual([0, 1, 1, 1, 0, 0]);
    expect(
      await run(
        { keys: [0.25, 0.75], decimals: 3, min: 0, max: 1 },
        [0.248, 0.249, 0.25, 0.7509, 0.751, 0.7511]
      )
    ).toEqual([0, 1, 1, 1, 0, 0]);
    expect(
      await run({ keys: [0.5], decimals: 3, min: 0, max: 1 }, [0.498, 0.499, 0.5, 0.501, 0.502])
    ).toEqual([0, 1, 1, 0, 0]);
    expect(
      await run({ keys: [0.25, 0.75], decimals: 8, min: 0, max: 1 }, [0.25, 0.75, 0.7511, 0.76])
    ).toEqual([1, 1, 0, 0]);
    expect(
      await run(
        { keys: [100000, 100001], decimals: 0, min: 99999, max: 100002, def: 100000 },
        [99999, 100000, 100001, 100002, 100002.5]
      )
    ).toEqual([1, 1, 1, 0, 0]);
    expect(
      await run(
        { keys: [100000, 100001], decimals: 3, min: 99999, max: 100002, def: 100000 },
        [99999.5, 100000, 100001, 100001.5, 100002]
      )
    ).toEqual([0, 1, 1, 0, 0]);
    const denseLast = 0.7500000596046448;
    const denseUpper = Math.fround(denseLast + Math.fround(0.001));
    expect(
      await run({ keys: [0.75, denseLast], decimals: 3, min: 0, max: 1 }, [
        0.75,
        denseLast,
        denseUpper,
      ])
    ).toEqual([1, 1, 0]);
    const dec4Upper = Math.fround(0.75 + Math.fround(0.0001));
    expect(
      await run({ keys: [0.75], decimals: 4, min: 0, max: 1 }, [0.75, dec4Upper, 0.76])
    ).toEqual([1, 0, 0]);
    const multi4 = fresh();
    writePackage(multi4, {
      moc: buildAxisMoc({ keys: [0.25, 0.75, 0.7505], decimals: 4, min: 0, max: 1 }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const grid4 = convertModel(multi4, 'model.model3.json').data.meshes[0].channels.find(
      (/** @type {any} */ c) => c.channel === 1
    )?.grid;
    expect(grid4.axes[0].keys).toContain(Math.fround(0.75));
    expect(grid4.axes[0].keys).toContain(Math.fround(0.7505));
  });

  it('caps gated-grid ancestor walks and color tables', () => {
    const nParts = 1024;
    const nMeshes = 600;
    const many = fresh();
    writePackage(many, {
      moc: buildTinyMoc({
        meshNames: Array.from({ length: nMeshes }, (_, i) => `M${i}`),
        partNames: Array.from({ length: nParts }, (_, i) => `P${i}`),
        mutate(f, c) {
          f['part.parent'] = Array.from({ length: nParts }, (_, i) => (i === 0 ? -1 : i - 1));
          f['part.band'] = new Array(nParts).fill(1);
          f['mesh.part'] = new Array(nMeshes).fill(nParts - 1);
          f['parameter.firstBinding'] = [0, 0, 0];
          f['parameter.bindingCount'] = [1, 0, 0];
          f['binding.firstKey'] = [0];
          f['binding.keyCount'] = [2];
          f['keys'] = [0.25, 0.75];
          f['band.firstEntry'] = [0, 0];
          f['band.entryCount'] = [0, 1];
          f['bindingIndex'] = [0];
          c[11] = 1;
          c[12] = 2;
          c[13] = 1;
          c[14] = 2;
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(many, 'model.model3.json')).toThrow(/is too large for the model/);

    const colors = fresh();
    const n = MAX_COLOR_ENTRIES + 1;
    const bad = Buffer.alloc(n * 4);
    buildTinyMoc({ version: 5 }).copy(bad);
    const countsOff = 64 + 480 * 4;
    bad.writeInt32LE(n, countsOff + 23 * 4);
    for (const slot of [108, 109, 110]) bad.writeUInt32LE(0, 64 + slot * 4);
    writePackage(colors, {
      moc: bad,
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(colors, 'model.model3.json')).toThrow(
      /multiply colors is too large for the model/
    );
  });

  it('caps unowned band entry scans', () => {
    const nBands = 100;
    const perBand = 50000;
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({
        meshNames: ['M'],
        paramNames: [],
        partNames: Array.from({ length: nBands }, (_, i) => `P${i}`),
        mutate(fields, counts) {
          counts[11] = perBand;
          counts[12] = nBands;
          counts[13] = 1;
          fields['binding.firstKey'] = [0];
          fields['binding.keyCount'] = [1];
          fields['keys'] = [0.5];
          fields['bindingIndex'] = new Array(perBand).fill(0);
          fields['band.firstEntry'] = new Array(nBands).fill(0);
          fields['band.entryCount'] = new Array(nBands).fill(perBand);
          fields['part.band'] = Array.from({ length: nBands }, (_, i) => i);
          fields['part.parent'] = new Array(nBands).fill(-1);
          fields['part.firstKeyform'] = Array.from({ length: nBands }, (_, i) => i);
          fields['part.keyformCount'] = new Array(nBands).fill(1);
          fields['partKeyform.drawOrder'] = new Array(nBands).fill(10);
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(
      /band \d+ entries is too large for the model/
    );
  });

  it('charges part axis expansion for shared bands', () => {
    const entries = 9000;
    const nParts = 500;
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({
        meshNames: ['M'],
        paramNames: ['ParamX'],
        paramDefs: [{ min: 0, max: 1, def: 0.5 }],
        partNames: Array.from({ length: nParts }, (_, i) => `P${i}`),
        mutate(fields, counts) {
          counts[11] = entries;
          counts[12] = 1;
          counts[13] = entries;
          counts[14] = entries;
          fields['parameter.firstBinding'] = [0];
          fields['parameter.bindingCount'] = [entries];
          fields['parameter.decimals'] = [0];
          fields['binding.firstKey'] = new Array(entries).fill(0);
          fields['binding.keyCount'] = new Array(entries).fill(1);
          fields['keys'] = new Array(entries).fill(0.5);
          fields['bindingIndex'] = Array.from({ length: entries }, (_, i) => i);
          fields['band.firstEntry'] = [0];
          fields['band.entryCount'] = [entries];
          fields['part.band'] = new Array(nParts).fill(0);
          fields['part.parent'] = new Array(nParts).fill(-1);
          fields['part.firstKeyform'] = Array.from({ length: nParts }, (_, i) => i);
          fields['part.keyformCount'] = new Array(nParts).fill(1);
          fields['partKeyform.drawOrder'] = new Array(nParts).fill(10);
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(
      /part \d+ axes is too large for the model/
    );
  });

  it('caps shared band axis expansion across objects', () => {
    const entries = 9000;
    const dir = fresh();
    writePackage(dir, {
      moc: buildTinyMoc({
        meshNames: Array.from({ length: 500 }, (_, i) => `M${i}`),
        paramNames: ['ParamX'],
        paramDefs: [{ min: 0, max: 1, def: 0.5 }],
        mutate(fields, counts) {
          counts[11] = entries;
          counts[13] = 1;
          counts[14] = 1;
          fields['parameter.firstBinding'] = [0];
          fields['parameter.bindingCount'] = [1];
          fields['parameter.decimals'] = [0];
          fields['binding.firstKey'] = [0];
          fields['binding.keyCount'] = [1];
          fields['keys'] = [0.5];
          fields['bindingIndex'] = new Array(entries).fill(0);
          fields['band.firstEntry'] = [0];
          fields['band.entryCount'] = [entries];
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(dir, 'model.model3.json')).toThrow(
      /gated grid axes is too large for the model/
    );
  });

  it('caps part and deformer parent chain depth in both directions', () => {
    const n = 1025;
    for (const up of [true, false]) {
      const parts = fresh();
      writePackage(parts, {
        moc: buildTinyMoc({
          partNames: Array.from({ length: n }, (_, i) => `P${i}`),
          mutate: (f) => {
            f['part.parent'] = Array.from({ length: n }, (_, i) =>
              up ? (i + 1 < n ? i + 1 : -1) : i - 1
            );
          },
        }),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      expect(() => convertModel(parts, 'model.model3.json')).toThrow(
        /part parent chain is too deep/
      );
      const defs = fresh();
      writePackage(defs, {
        moc: buildTinyMoc({
          mutate: (f, c) => {
            c[1] = n;
            f['deformer.parent'] = Array.from({ length: n }, (_, i) =>
              up ? (i + 1 < n ? i + 1 : -1) : i - 1
            );
          },
        }),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      expect(() => convertModel(defs, 'model.model3.json')).toThrow(
        /deformer parent chain is too deep/
      );
    }
  });

  it('folds duplicate gate axes and caps model-wide gated grids', () => {
    const dup = fresh();
    writePackage(dup, {
      moc: buildTinyMoc({
        paramNames: ['ParamX'],
        paramDefs: [{ min: -1, max: 1 }],
        mutate(f, c) {
          c[6] = 4;
          c[11] = 2;
          c[12] = 2;
          c[13] = 2;
          c[14] = 4;
          f['parameter.decimals'] = [3];
          f['parameter.firstBinding'] = [0];
          f['parameter.bindingCount'] = [2];
          f['binding.firstKey'] = [0, 2];
          f['binding.keyCount'] = [2, 2];
          f['keys'] = [0.25, 0.75, 0.25, 0.75];
          f['band.firstEntry'] = [0, 0];
          f['band.entryCount'] = [0, 2];
          f['bindingIndex'] = [0, 1];
          f['part.band'] = [1];
          f['part.keyformCount'] = [4];
          f['partKeyform.drawOrder'] = [1, 1, 1, 1];
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    const grid = convertModel(dup, 'model.model3.json').data.meshes[0].channels.find(
      (/** @type {any} */ c) => c.channel === 1
    )?.grid;
    expect(grid.axes).toHaveLength(1);
    expect(grid.axes[0].keys).toHaveLength(5);
    expect(grid.cells.map((/** @type {any} */ c) => c.form)).toEqual([0, 1, 1, 1, 0]);

    const wide = fresh();
    writePackage(wide, {
      moc: buildTinyMoc({
        paramNames: ['ParamX'],
        paramDefs: [{ min: 0, max: 2 }],
        mutate(f, c) {
          const bindings = 12;
          f['parameter.decimals'] = [2];
          f['parameter.firstBinding'] = [0];
          f['parameter.bindingCount'] = [bindings];
          const firstKey = [];
          const keys = [];
          for (let b = 0; b < bindings; b++) {
            firstKey.push(b * 2);
            keys.push(0, 0.5 + 0.01 * b);
          }
          f['binding.firstKey'] = firstKey;
          f['binding.keyCount'] = new Array(bindings).fill(2);
          f['keys'] = keys;
          f['band.firstEntry'] = [0, 0];
          f['band.entryCount'] = [0, bindings];
          f['bindingIndex'] = Array.from({ length: bindings }, (_, i) => i);
          f['part.band'] = [1];
          f['part.keyformCount'] = [1 << bindings];
          f['partKeyform.drawOrder'] = new Array(1 << bindings).fill(1);
          c[6] = 1 << bindings;
          c[11] = bindings;
          c[12] = 2;
          c[13] = bindings;
          c[14] = bindings * 2;
        },
      }),
      model3: { FileReferences: { Moc: 'model.moc3' } },
    });
    expect(() => convertModel(wide, 'model.model3.json')).toThrow(
      /gated keyform grid is too large/
    );

    const many = writeRich({
      model3: richModel3({
        FileReferences: {
          Motions: { Idle: Array.from({ length: 257 }, () => ({ File: 'm.motion3.json' })) },
        },
      }),
      files: { 'm.motion3.json': JSON.stringify({ Meta: { Duration: 1 }, Curves: [] }) },
    });
    expect(() => convertModel(many, 'model.model3.json')).toThrow(/too many companion JSON files/);
  });

  it('skips null and non-string companion entries without crashing', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Expressions: [
            { File: 'e.exp3.json', Name: 123 },
            { File: 'layout.smile.exp3.json', Name: { x: 1 } },
          ],
        },
      }),
      files: {
        'cdi.json': JSON.stringify({
          Parameters: [null, { Id: 'ParamA', Name: 123 }, { Id: 'ParamA', Name: {} }],
        }),
        'phys.json': JSON.stringify({
          Meta: {
            Fps: 30,
            PhysicsDictionary: [null, { Id: 'G1', Name: {} }, { Id: 2, Name: 3 }],
          },
          PhysicsSettings: [
            null,
            {
              Id: 'G1',
              Input: [null, { Source: { Id: 'ParamA' }, Type: 'X' }, { Source: { Id: 'ParamA' } }],
              Output: [
                null,
                { Destination: { Id: 'ParamA' }, VertexIndex: -1 },
                { Destination: { Id: 'ParamA' }, VertexIndex: 5 },
                { Destination: { Id: 'ParamA' } },
              ],
              Vertices: [null, null, { Mobility: 1 }],
              Normalization: null,
            },
            { Id: 2 },
          ],
        }),
        'e.exp3.json': JSON.stringify({
          Parameters: [null, { Id: 'ParamA' }, { Id: {}, Value: 1 }],
        }),
        'm.motion3.json': JSON.stringify({
          Meta: { Duration: 1 },
          Curves: [],
          UserData: [null, { Time: 'x', Value: {} }],
        }),
        'ud.json': JSON.stringify({
          UserData: [null, { Target: 'ArtMesh', Id: 'face', Value: {} }],
        }),
      },
    });
    const { report, data } = convertModel(dir, 'model.model3.json');
    expect(report.warnings).toContain(
      'physics "G1" has 3 output(s) with an invalid vertex index; skipped'
    );
    expect(data.params[0].name).toBe('ParamA');
    expect(data.expressions.map((/** @type {any} */ e) => [e.id, e.name])).toEqual([
      ['e', 'e'],
      ['layout.smile', 'layout.smile'],
    ]);
    expect(report.counts.physics).toBe(2);
  });

  it('rejects malformed moc3 semantics', () => {
    /** @param {(f: Record<string, any>) => void} mutate */
    const bad = (mutate) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildRichMoc({ mutate: (f) => mutate(f) }),
        model3: richModel3(),
        model3Name: 'model.model3.json',
        files: richFiles(),
      });
      return () => convertModel(dir, 'model.model3.json');
    };
    expect(bad((f) => (f['constraint.parameter'][0] = 99))).toThrow(
      /constraint 0 parameter is out of range/
    );
    expect(bad((f) => (f['bsBinding.keyCount'][0] = 0))).toThrow(
      /blend shape binding 0 has no keys/
    );
    expect(bad((f) => (f['bsBinding.baseKey'][0] = 3))).toThrow(/base key 3 is out of range/);
    expect(bad((f) => (f['bsKeyformBinding.keyformCount'][0] = 2))).toThrow(
      /blend shape 0: keyform count 2 != band 3/
    );
    expect(bad((f) => (f['deformer.kind'][0] = 2))).toThrow(/deformer 0 has unknown kind 2/);
    expect(bad((f) => (f['deformer.kindIndex'][0] = 9))).toThrow(
      /deformer 0 kindIndex is out of range/
    );
    expect(bad((f) => (f['mesh.band'][0] = 9))).toThrow(/band 9 is out of range/);
    expect(bad((f) => (f['triangleIndices'][0] = 3))).toThrow(/mesh 0 index 3 is out of range/);
  });

  it('resolves expression ids from a subdirectory moc and prefers entry fades', () => {
    const dir = writeRich({
      model3: richModel3({
        FileReferences: {
          Moc: 'sub/hero.moc3',
          Expressions: [{ File: 'hero.smile.exp3.json' }],
          Motions: {
            A: [{ File: 'a.motion3.json', FadeInTime: 0.15, FadeOutTime: 0.25 }],
            B: [{ File: 'a.motion3.json' }],
            C: [{ File: 'a.motion3.json', FadeInTime: -2 }],
          },
        },
      }),
      files: {
        'sub/hero.moc3': buildRichMoc(),
        'hero.smile.exp3.json': JSON.stringify({ Parameters: [{ Id: 'ParamA', Value: 0.4 }] }),
        'a.motion3.json': JSON.stringify({
          Meta: { FadeInTime: 0.9, FadeOutTime: 0.8 },
          Curves: [],
        }),
      },
    });
    const { data } = convertModel(dir, 'model.model3.json');
    expect(data.expressions.map((/** @type {any} */ e) => e.id)).toEqual(['smile']);
    expect(data.clips.map((/** @type {any} */ c) => [c.fadeIn, c.fadeOut])).toEqual([
      [0.15, 0.25],
      [0.9, 0.8],
      [-1, 0.8],
    ]);
  });

  it('rejects a draw group referenced twice, deep chains and an oversized draw tree', () => {
    const base = (
      /** @type {(f: Record<string, any>, c: Record<number, number>) => void} */ mutate
    ) => {
      const dir = fresh();
      writePackage(dir, {
        moc: buildTinyMoc({ mutate }),
        model3: { FileReferences: { Moc: 'model.moc3' } },
      });
      return () => convertModel(dir, 'model.model3.json');
    };
    const repeated = base((f, c) => {
      c[18] = 2;
      c[19] = 2;
      f['group.firstObject'] = [0, 0];
      f['group.objectCount'] = [2, 0];
      f['group.entryCount'] = [0, 0];
      f['group.maxDrawOrder'] = [0, 0];
      f['group.minDrawOrder'] = [0, 0];
      f['groupObject.kind'] = [1, 1];
      f['groupObject.index'] = [0, 0];
      f['groupObject.nestedGroup'] = [1, 1];
    });
    expect(repeated).toThrow(/draw group 1 is referenced more than once/);

    const deep = base((f, c) => {
      const n = 260;
      c[18] = n;
      c[19] = n - 1;
      f['group.firstObject'] = Array.from({ length: n }, (_, i) => i);
      f['group.objectCount'] = [...new Array(n - 1).fill(1), 0];
      f['group.entryCount'] = new Array(n).fill(0);
      f['group.maxDrawOrder'] = new Array(n).fill(0);
      f['group.minDrawOrder'] = new Array(n).fill(0);
      f['groupObject.kind'] = new Array(n - 1).fill(1);
      f['groupObject.index'] = new Array(n - 1).fill(0);
      f['groupObject.nestedGroup'] = Array.from({ length: n - 1 }, (_, i) => i + 1);
    });
    expect(deep).toThrow(/draw group nesting is too deep/);

    const wide = base((f, c) => {
      const n = (1 << 18) + 2;
      c[18] = 1;
      c[19] = n;
      f['group.firstObject'] = [0];
      f['group.objectCount'] = [n];
      f['group.entryCount'] = [0];
      f['group.maxDrawOrder'] = [0];
      f['group.minDrawOrder'] = [0];
      f['groupObject.kind'] = new Array(n).fill(0);
      f['groupObject.index'] = new Array(n).fill(0);
      f['groupObject.nestedGroup'] = new Array(n).fill(0);
    });
    expect(wide).toThrow(/draw tree is too large/);
  });
});
