import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MODEL_FILES, resolveAsset } from '../src/shared/assets.js';

const roots = { appDir: '/app/renderer', modelDir: '/data/model' };

describe('resolveAsset', () => {
  it('serves renderer files from the app folder with their type', () => {
    expect(resolveAsset('echan://app/index.html', roots)).toEqual({
      file: path.join('/app/renderer', 'index.html'),
      type: 'text/html; charset=utf-8',
    });
    expect(resolveAsset('echan://app/lib/renderer.js', roots)).toEqual({
      file: path.join('/app/renderer', 'lib', 'renderer.js'),
      type: 'text/javascript; charset=utf-8',
    });
    expect(resolveAsset('echan://app/style.css', roots)?.type).toBe('text/css; charset=utf-8');
    expect(resolveAsset('echan://app/audio-worklet.js', roots)?.type).toMatch(/javascript/);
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

  it('refuses traversal, other hosts, other schemes, and unknown types', () => {
    // The URL parser collapses dot segments, so traversal stays inside the app folder.
    for (const url of ['echan://app/../../x.js', 'echan://app/%2e%2e/%2e%2e/x.js']) {
      expect(resolveAsset(url, roots)?.file).toBe(path.join('/app/renderer', 'x.js'));
    }
    expect(resolveAsset('echan://app/a%5c..%5c..%5cx.js', roots)).toBeNull();
    expect(resolveAsset('echan://app/', roots)).toBeNull();
    expect(resolveAsset('echan://app/a//b.js', roots)).toBeNull();
    expect(resolveAsset('echan://app/readme.md', roots)).toBeNull();
    expect(resolveAsset('echan://evil/index.html', roots)).toBeNull();
    expect(resolveAsset('echan://model/rig.json', roots)).toBeNull();
    expect(resolveAsset('file:///etc/passwd', roots)).toBeNull();
    expect(resolveAsset('not a url', roots)).toBeNull();
    expect(resolveAsset('echan://app/%E0%A4%A', roots)).toBeNull();
  });
});
