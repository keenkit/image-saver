import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_JPG_QUALITY, downloadName, hostPattern, imageMime, jpgQuality, sourceUrl
} from '../extension/lib/formats.mjs';

test('uses the URL basename and replaces a source image suffix', () => {
  assert.equal(downloadName('https://example.test/album/blue%20lake.WEBP?v=5#x', 'jpg'), 'blue lake.jpg');
  assert.equal(downloadName('https://example.test/trees.v2.jpeg', 'png'), 'trees.v2.png');
  assert.equal(downloadName('https://example.test/render?file=tree.png', 'webp'), 'render.webp');
});

test('uses a generic name when the URL has no useful basename', () => {
  for (const url of ['data:image/png;base64,123', 'blob:https://example.test/id', 'https://example.test/', 'invalid']) {
    assert.equal(downloadName(url, 'png'), 'image.png');
  }
});

test('keeps a filename portable and removes separators and direction overrides', () => {
  assert.equal(downloadName('https://example.test/%2E%2E%2Ffolder%5Cbad%3Aname%E2%80%AE.png', 'jpg'), '_folder_bad_name_.jpg');
  assert.equal(downloadName('https://example.test/CON.png', 'webp'), '_CON.webp');
  assert.equal(downloadName('https://example.test/aux.backup.svg', 'png'), '_aux.backup.png');
  assert.equal(downloadName('https://example.test/Cafe%CC%81.png', 'webp'), 'Café.webp');
  assert.equal(downloadName('https://example.test/malformed%2.png', 'jpg'), 'malformed%2.jpg');
});

test('bounds long names without splitting Unicode surrogate pairs', () => {
  const basename = '🦊'.repeat(80);
  const result = downloadName('https://example.test/' + encodeURIComponent(basename) + '.png', 'webp');
  assert.equal(result, '🦊'.repeat(56) + '.webp');
  assert.ok(Buffer.byteLength(result) < 255);
});

test('maps output names to exact MIME types and rejects unsupported keys', () => {
  assert.equal(imageMime('png'), 'image/png');
  assert.equal(imageMime('jpg'), 'image/jpeg');
  assert.equal(imageMime('webp'), 'image/webp');
  assert.throws(() => imageMime('jpeg'), RangeError);
  assert.throws(() => imageMime('toString'), RangeError);
  assert.throws(() => downloadName('https://example.test/sample.png', 'gif'), RangeError);
});

test('accepts integer JPG quality settings in range and otherwise uses the default', () => {
  for (const value of [1, 30, 90, 100]) assert.equal(jpgQuality(value), value);
  for (const value of [undefined, null, '95', 0, -1, 101, 90.5]) {
    assert.equal(jpgQuality(value), DEFAULT_JPG_QUALITY);
  }
});

test('accepts only intended source schemes and scopes HTTP access to host and port', () => {
  assert.equal(hostPattern(sourceUrl('http://localhost:8721/path?q=5')), 'http://localhost:8721/*');
  assert.equal(hostPattern(sourceUrl('https://cdn.example.test/a.png')), 'https://cdn.example.test:443/*');
  assert.equal(hostPattern(sourceUrl('http://[::1]:9123/a.png')), 'http://[::1]:9123/*');
  assert.equal(hostPattern(sourceUrl('blob:http://localhost/id')), null);
  assert.equal(hostPattern(sourceUrl('data:image/png;base64,a')), null);
  for (const url of ['file:///image.png', 'ftp://a/b', 'javascript:1', 'https://user:pass@site.test/a']) {
    assert.equal(sourceUrl(url), null);
  }
});
