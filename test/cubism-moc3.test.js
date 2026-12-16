import { describe, expect, it } from 'vitest';
import { parseMoc } from '../src/tools/cubism/moc3.js';
import { buildMoc, buildRichMoc, buildTinyMoc } from './cubism-fixtures.js';

describe('parseMoc', () => {
  it('rejects a buffer that is not a .moc3 file', () => {
    expect(() => parseMoc(Buffer.from('MOC2'))).toThrow(/not a \.moc3 file/);
    expect(() => parseMoc(Buffer.alloc(64))).toThrow(/bad magic bytes/);
  });

  it('rejects unsupported versions with a fix', () => {
    const buf = Buffer.alloc(64);
    buf.write('MOC3', 0, 'latin1');
    buf[4] = 0;
    expect(() => parseMoc(buf)).toThrow(/unsupported \.moc3 version 0[\s\S]*Fix:/);
    buf[4] = 7;
    expect(() => parseMoc(buf)).toThrow(/unsupported \.moc3 version 7/);
  });

  it('rejects truncated tables and fields', () => {
    const ok = buildTinyMoc({ version: 5 });
    expect(() => parseMoc(ok.subarray(0, 100))).toThrow(/truncated \.moc3 file \(slot table\)/);
    expect(() => parseMoc(ok.subarray(0, 2000))).toThrow(/truncated \.moc3 file \(count table\)/);
    expect(() => parseMoc(ok.subarray(0, 2250))).toThrow(/truncated \.moc3 file \(canvas\)/);
    // Point a field slot past the end of the buffer.
    const bad = Buffer.from(ok);
    bad.writeUInt32LE(0xfffffff0, 64 + 71 * 4); // positions slot
    expect(() => parseMoc(bad)).toThrow(/truncated \.moc3 file \(positions:/);
  });

  it('rejects negative counts and excessive field allocations', () => {
    const bad = Buffer.from(buildTinyMoc({ version: 5 }));
    bad.writeInt32LE(-1, 64 + 480 * 4); // count 0 (part count)
    expect(() => parseMoc(bad)).toThrow(/invalid \.moc3 count -1 at 0[\s\S]*Fix:/);
    expect(() => parseMoc(buildRichMoc(), { maxAlloc: 100 })).toThrow(
      /\.moc3 fields are too large \(.* limit 100\)[\s\S]*Fix:/
    );
  });

  it('parses the canvas and empty field arrays of an empty model', () => {
    const m = parseMoc(
      buildMoc({
        version: 5,
        canvas: { pixelsPerUnit: 50, originX: 1, originY: 2, width: 30, height: 40, flags: 7 },
      })
    );
    expect(m.version).toBe(5);
    expect(m.big).toBe(false);
    expect(m.counts.length).toBe(64);
    expect(m.canvas).toEqual({
      pixelsPerUnit: 50,
      originX: 1,
      originY: 2,
      width: 30,
      height: 40,
      flags: 7,
    });
    expect(m.fields['part.id']).toEqual([]);
    expect(m.fields['positions'].length).toBe(0);
  });

  it('parses versions 1-6 with the right table and field sizes', () => {
    for (const version of [1, 2, 3, 4, 5, 6]) {
      const m = parseMoc(buildTinyMoc({ version }));
      expect(m.version).toBe(version);
      expect(m.counts.length).toBe(version >= 5 ? 64 : 32);
      expect(m.fields['mesh.id']).toEqual(['mesh']);
      if (version < 4) expect(m.fields['parameter.type']).toBeUndefined();
      else expect(m.fields['parameter.type']).toBeDefined();
      if (version < 6) expect(m.fields['mesh.blendMode']).toBeUndefined();
      else expect(m.fields['mesh.blendMode']).toBeDefined();
    }
  });

  it('reads big-endian files', () => {
    const m = parseMoc(
      buildTinyMoc({
        version: 5,
        big: true,
        meshNames: ['面'],
        paramDefs: [{ min: -2, max: 4, def: 1.5 }],
      })
    );
    expect(m.big).toBe(true);
    expect(m.fields['mesh.id']).toEqual(['面']);
    expect(m.fields['parameter.min'][0]).toBe(-2);
    expect(m.fields['parameter.default'][0]).toBe(1.5);
    expect(Array.from(m.fields['triangleIndices'])).toEqual([0, 1, 2]);
    expect(Array.from(m.fields['mesh.flags'])).toEqual([0]);
  });

  it('reads names shorter and longer than the 64-byte field', () => {
    const long = 'B'.repeat(64);
    const m = parseMoc(
      buildMoc({
        counts: { 0: 2 },
        fields: { 'part.id': ['A', long], 'part.band': [1, 2] },
      })
    );
    expect(m.fields['part.id']).toEqual(['A', long]);
    expect(Array.from(m.fields['part.band'])).toEqual([1, 2]);
  });

  it('reads the rich fixture across versions and byte orders', () => {
    for (const version of [1, 4, 5, 6]) {
      for (const big of [false, true]) {
        const m = parseMoc(buildRichMoc({ version, big }));
        expect(m.fields['mesh.id']).toEqual(['face', 'neck', 'topwear']);
        expect(Array.from(m.fields['groupObject.kind'])).toEqual([0, 1, 0, 0]);
        expect(Array.from(m.fields['glueInfo.vertex'])).toEqual([0, 1]);
        if (version >= 4) expect(m.fields['multiplyColor.r'][0]).toBe(1);
      }
    }
  });
});
