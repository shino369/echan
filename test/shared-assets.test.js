import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODEL_FILES, resolveAsset } from '../src/shared/assets.js';

const roots = { srcDir: '/app/src', modelDir: '/data/model' };

describe('resolveAsset', () => {
  it('serves the renderer and shared folders from the source folder with their type', () => {
    expect(resolveAsset('echan://app/renderer/index.html', roots)).toEqual({
      file: path.join('/app/src', 'renderer', 'index.html'),
      type: 'text/html; charset=utf-8',
    });
    expect(resolveAsset('echan://app/shared/mixer.js', roots)).toEqual({
      file: path.join('/app/src', 'shared', 'mixer.js'),
      type: 'text/javascript; charset=utf-8',
    });
    expect(resolveAsset('echan://app/renderer/style.css', roots)?.type).toBe(
      'text/css; charset=utf-8'
    );
  });

  it('serves the bundled renderer fonts', () => {
    expect(resolveAsset('echan://app/renderer/fonts/YuseiMagic-Regular.ttf', roots)).toEqual({
      file: path.join('/app/src', 'renderer', 'fonts', 'YuseiMagic-Regular.ttf'),
      type: 'font/ttf',
    });
    expect(resolveAsset('echan://app/renderer/fonts/LXGWWenKaiTC-Medium.woff2', roots)).toEqual({
      file: path.join('/app/src', 'renderer', 'fonts', 'LXGWWenKaiTC-Medium.woff2'),
      type: 'font/woff2',
    });
  });

  it('keeps the main process, preload, and tools private', () => {
    expect(resolveAsset('echan://app/main/main.js', roots)).toBeNull();
    expect(resolveAsset('echan://app/preload/preload.cjs', roots)).toBeNull();
    expect(resolveAsset('echan://app/tools/import-viewer.js', roots)).toBeNull();
    expect(resolveAsset('echan://app/index.html', roots)).toBeNull();
  });

  it('serves only the known model files', () => {
    for (const name of MODEL_FILES) {
      expect(resolveAsset(`echan://app/model/${name}`, roots)?.file).toBe(
        path.join('/data/model', name)
      );
    }
    expect(resolveAsset('echan://app/model/p2l_runtime.wasm', roots)?.type).toBe(
      'application/wasm'
    );
    expect(resolveAsset('echan://app/model/rig.p2lrt', roots)?.type).toBe(
      'application/octet-stream'
    );
    expect(resolveAsset('echan://app/model/rig.json', roots)?.type).toBe('application/json');
    expect(resolveAsset('echan://app/model/secret.txt', roots)).toBeNull();
    expect(resolveAsset('echan://app/model/other.js', roots)).toBeNull();
  });

  it('refuses traversal, encoded separators, other hosts, other schemes, and unknown types', () => {
    for (const url of [
      // The URL parser collapses dot segments, so traversal cannot leave an allowed folder.
      'echan://app/renderer/../main/main.js',
      'echan://app/renderer/%2e%2e/%2e%2e/x.js',
      'echan://app/renderer/a%5c..%5c..%5cx.js',
      'echan://app/renderer%2f..%2f..%2fpackage.json',
      'echan://app/renderer%2F..%2F..%2Fpackage.json',
      'echan://app/renderer/..%2f..%2fcli%2fecho.js',
      'echan://app/renderer%5c..%5cmain.js',
      'echan://app/renderer/%2e%2e%2fmain%2fmain.js',
      'echan://app/model/%2e%2e%2frig.json',
      'echan://app/renderer/a%00.js',
      'echan://app/',
      'echan://app/renderer/a//b.js',
      'echan://app/renderer/readme.md',
      'echan://evil/renderer/index.html',
      'echan://model/rig.json',
      'file:///etc/passwd',
      'not a url',
      'echan://app/renderer/%E0%A4%A',
    ])
      expect(resolveAsset(url, roots), url).toBeNull();
  });

  it('serves a plain file with an encoded space', () => {
    expect(resolveAsset('echan://app/renderer/my%20file.js', roots)?.file).toBe(
      path.join('/app/src', 'renderer', 'my file.js')
    );
  });
});
