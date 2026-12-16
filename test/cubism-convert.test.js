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
  channelGrid,
  convertModel,
  evalGridAdd,
  formGrid,
  normalizeParam,
  parseCurveList,
  reduceGrid,
} from '../src/tools/cubism/convert.js';
import { fresh } from './support.js';
import {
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
    expect(parseCurveList([0, 0, 0, 1]).segments).toEqual([]);
    expect(parseCurveList([0, 0, 1, 0, 0]).segments).toEqual([]);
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
    const { report } = convertModel(dir, 'model.model3.json');
    expect(report.counts.deformers).toBe(3);
    expect(report.counts.glues).toBe(1);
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
    expect(gridKeys(own)).toEqual([[0.249, 0.25, 0.75, 0.751]]);
    expect(gridForms(own)).toEqual([0, 1, 1, 0]);
    // M_def relies on the runtime propagating deformer D0's opacity.
    expect(data.meshes[1].channels).toEqual([]);
    const part = channelOf(data.meshes[2], 1);
    expect(part.axes.map((/** @type {any} */ a) => a.param)).toEqual([0, 1]);
    expect(gridKeys(part)).toEqual([
      [0.249, 0.25, 0.75, 0.751],
      [0, 0.1, 0.101],
    ]);
    expect(gridForms(part)).toEqual([0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0]);
    const deform = channelOf(data.deformers[0], 1);
    expect(deform.axes.map((/** @type {any} */ a) => a.param)).toEqual([1, 2, 3]);
    expect(gridKeys(deform)).toEqual([
      [0, 0.1, 0.101],
      [0, 0.5],
      [0.249, 0.25, 1],
    ]);
    expect(gridForms(deform)).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 0]);
    const glue = channelOf(data.glues[0], 6);
    expect(gridKeys(glue)).toEqual([[0.249, 0.25, 0.75, 0.751]]);
    expect(gridForms(glue)).toEqual([0, 1, 0.5, 0]);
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
                { Destination: { Id: 'ParamAngleX' }, Type: 'Unknown' },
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
});
