export const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
export const MAX_PIXELS = 24_000_000;
export const MAX_SIDE = 16_384;
const MAX_SVG_BYTES = 256 * 1024;
const SVG_NS = 'http://www.w3.org/2000/svg';

export function fitsDimensions(width, height) {
  return width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS;
}

function dimensions(type, width, height) {
  if (!width || !height) return { error: 'decode' };
  return fitsDimensions(width, height) ? { type } : { error: 'too_large' };
}

export function dataUrlError(value) {
  const maxEncoded = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
  if (value.length > maxEncoded + 256) return 'too_large';
  const comma = value.indexOf(',');
  if (comma < 5 || comma > 256) return 'decode';
  const payload = value.length - comma - 1;
  const header = value.slice(5, comma);
  if (/[^\x00-\x7f]/u.test(header)) return 'decode';
  if (header.toLowerCase().endsWith(';base64')) {
    // URL escaping and whitespace can only lower the number of base64 digits.
    if (payload > maxEncoded) return 'too_large';
    if (/[^A-Za-z0-9+/=%\s-]/u.test(value.slice(comma + 1))) return 'decode';
  } else {
    // Non-base64 bytes must already be URL-encoded so normalization cannot
    // expand the string after the size check.
    if (payload > MAX_IMAGE_BYTES) return 'too_large';
    if (/[^\x00-\x7f]/u.test(value.slice(comma + 1))) return 'decode';
  }
}

function png(view, tag) {
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const canvas = dimensions('image/png', width, height);
  if (canvas.error) return canvas;
  for (let offset = 33; offset + 12 <= view.byteLength;) {
    const size = view.getUint32(offset);
    const end = offset + 12 + size;
    if (end > view.byteLength) return { error: 'decode' };
    const type = tag(offset + 4);
    if (type === 'fcTL') {
      if (size !== 26) return { error: 'decode' };
      const frameWidth = view.getUint32(offset + 12);
      const frameHeight = view.getUint32(offset + 16);
      if (!frameWidth || !frameHeight) return { error: 'decode' };
      if (view.getUint32(offset + 20) + frameWidth > width ||
          view.getUint32(offset + 24) + frameHeight > height) return { error: 'too_large' };
    }
    if (type === 'IEND') return canvas;
    offset = end;
  }
  return { error: 'decode' };
}

function jpeg(view) {
  // Read the frame header before scan data, including uncommon JPEG modes.
  for (let offset = 2; offset + 4 <= view.byteLength;) {
    if (view.getUint8(offset++) !== 0xff) break;
    while (offset < view.byteLength && view.getUint8(offset) === 0xff) offset++;
    if (offset + 2 >= view.byteLength) break;
    const marker = view.getUint8(offset++);
    const size = view.getUint16(offset);
    if (marker === 0xda || marker === 0xd9 || size < 2 || offset + size > view.byteLength) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size < 8) break;
      return dimensions('image/jpeg', view.getUint16(offset + 5), view.getUint16(offset + 3));
    }
    offset += size;
  }
  return { error: 'decode' };
}

function webp(view, tag) {
  const end = view.getUint32(4, true) + 8;
  const uint24 = offset => view.getUint16(offset, true) + view.getUint8(offset + 2) * 65536;
  if (end > view.byteLength) return { error: 'decode' };
  let found = false;
  function check(start, limit, inFrame) {
    for (let offset = start; offset < limit;) {
      if (offset + 8 > limit) return { error: 'decode' };
      const size = view.getUint32(offset + 4, true);
      const data = offset + 8;
      if (data + size > limit) return { error: 'decode' };
      let result;
      switch (tag(offset)) {
        case 'VP8X':
          if (inFrame || size !== 10) return { error: 'decode' };
          result = dimensions('image/webp', uint24(data + 4) + 1, uint24(data + 7) + 1);
          break;
        case 'VP8L': {
          if (size < 5 || view.getUint8(data) !== 0x2f) return { error: 'decode' };
          const bits = view.getUint32(data + 1, true);
          result = dimensions('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
          found = true;
          break;
        }
        case 'VP8 ':
          if (size < 10 || view.getUint16(data + 3) !== 0x9d01 || view.getUint8(data + 5) !== 0x2a) return { error: 'decode' };
          result = dimensions('image/webp', view.getUint16(data + 6, true) & 0x3fff, view.getUint16(data + 8, true) & 0x3fff);
          found = true;
          break;
        case 'ANMF':
          if (inFrame || size < 16) return { error: 'decode' };
          result = dimensions('image/webp', uint24(data + 6) + 1, uint24(data + 9) + 1);
          if (!result.error) result = check(data + 16, data + size, true);
          break;
      }
      if (result?.error) return result;
      offset = data + size + (size % 2);
      if (offset > limit) return { error: 'decode' };
    }
  }
  return check(12, end, false) ?? (found ? { type: 'image/webp' } : { error: 'decode' });
}

function avif(view, tag) {
  let still = false;
  let extents = 0;
  function check(start, end, level) {
    for (let offset = start; offset < end;) {
      if (offset + 8 > end) return { error: 'decode' };
      const size32 = view.getUint32(offset);
      const header = size32 === 1 ? 16 : 8;
      if (offset + header > end) return { error: 'decode' };
      const size = size32 === 1 ? Number(view.getBigUint64(offset + 8)) : size32 || end - offset;
      if (size < header || offset + size > end) return { error: 'decode' };
      const type = tag(offset + 4);
      const data = offset + header;
      const limit = offset + size;
      if (level === 0 && type === 'ftyp') {
        if (size < header + 8) return { error: 'decode' };
        for (let brand = data; brand + 4 <= limit; brand += 4) {
          if (brand === data + 4) continue;
          if (tag(brand) === 'avis') return { error: 'decode' };
          still ||= tag(brand) === 'avif';
        }
      }
      if (level === 0 && type === 'moov') return { error: 'decode' };
      if (level === 0 && type === 'meta' && data + 4 > limit) return { error: 'decode' };
      if ((level === 0 && type === 'meta') || (level === 1 && type === 'iprp') || (level === 2 && type === 'ipco')) {
        const error = check(data + (type === 'meta' ? 4 : 0), limit, level + 1);
        if (error) return error;
      }
      if (level === 3 && type === 'ispe') {
        if (size !== header + 12 || view.getUint32(data) !== 0) return { error: 'decode' };
        const result = dimensions('image/avif', view.getUint32(data + 4), view.getUint32(data + 8));
        if (result.error) return result;
        if (++extents > 256) return { error: 'too_large' };
      }
      offset = limit;
    }
  }
  return check(0, view.byteLength, 0) ?? (still && extents ? { type: 'image/avif' } : { error: 'decode' });
}

function gif(view) {
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const canvas = dimensions('image/gif', width, height);
  if (canvas.error) return canvas;
  const colors = flags => flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
  let offset = 13 + colors(view.getUint8(10));
  let frames = 0;
  while (offset < view.byteLength) {
    const type = view.getUint8(offset++);
    if (type === 0x3b) return frames ? canvas : { error: 'decode' };
    if (type === 0x2c && offset + 9 < view.byteLength) {
      const left = view.getUint16(offset, true);
      const top = view.getUint16(offset + 2, true);
      const frameWidth = view.getUint16(offset + 4, true);
      const frameHeight = view.getUint16(offset + 6, true);
      if (left + frameWidth > width || top + frameHeight > height) return { error: 'too_large' };
      if (!frameWidth || !frameHeight) return { error: 'decode' };
      offset += 10 + colors(view.getUint8(offset + 8));
      frames++;
    } else if (type === 0x21) {
      offset++;
    } else {
      break;
    }
    while (offset < view.byteLength) {
      const size = view.getUint8(offset++);
      if (!size) break;
      offset += size;
    }
  }
  return { error: 'decode' };
}

const svgElements = new Set('svg g defs title desc path rect circle ellipse line polyline polygon linearGradient radialGradient stop'.split(' '));
const svgAttributes = new Set(('width height viewBox preserveAspectRatio x y x1 y1 x2 y2 cx cy r rx ry d points ' +
  'fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-linecap stroke-linejoin stroke-miterlimit ' +
  'stroke-dasharray stroke-dashoffset opacity transform gradientTransform gradientUnits spreadMethod fx fy fr ' +
  'offset stop-color stop-opacity id version').split(' '));

async function svg(blob) {
  if (blob.size > MAX_SVG_BYTES) return { error: 'too_large' };
  const markup = await blob.text();
  if (/<!DOCTYPE|<!ENTITY/iu.test(markup)) return { error: 'decode' };
  const document = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const root = document.documentElement;
  if (root.localName !== 'svg' || root.namespaceURI !== SVG_NS) return { error: 'decode' };
  if ([...document.childNodes].some(node => node.nodeType === 7)) return { error: 'decode' };
  const walker = document.createTreeWalker(root, 0xffffffff);
  let count = 0;
  let depth = 0;
  for (let node = root; node;) {
    if (++count > 4096 || depth > 32) return { error: 'too_large' };
    if (![1, 3, 4, 8].includes(node.nodeType)) return { error: 'decode' };
    if (node.nodeType === 1) {
      if (node.namespaceURI !== SVG_NS || !svgElements.has(node.localName) ||
          (node !== root && node.localName === 'svg')) return { error: 'decode' };
      for (const { name, value, namespaceURI } of node.attributes) {
        if (node === root && name === 'xmlns' && value === SVG_NS) continue;
        if (namespaceURI || !svgAttributes.has(name)) return { error: 'decode' };
        if (['fill', 'stroke'].includes(name) && !/^(?:[\w #.,%()+-]+|url\(#[\w.-]+\))$/u.test(value)) {
          return { error: 'decode' };
        }
      }
    }
    if (walker.firstChild()) {
      node = walker.currentNode;
      depth++;
    } else {
      while (walker.currentNode !== root && !walker.nextSibling()) {
        walker.parentNode();
        depth--;
      }
      node = walker.currentNode === root ? null : walker.currentNode;
    }
  }
  const length = name => {
    const value = root.getAttribute(name);
    return value === null ? undefined : /^(?:\d+(?:\.\d*)?|\.\d+)(?:px)?$/u.test(value.trim()) ? Number.parseFloat(value) : NaN;
  };
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/u).map(Number);
  const specifiedWidth = length('width');
  const specifiedHeight = length('height');
  const ratio = box?.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
    ? box[2] / box[3] : undefined;
  let width = specifiedWidth ?? box?.[2] ?? 300;
  let height = specifiedHeight ?? box?.[3] ?? 150;
  if (ratio) {
    if (specifiedWidth === undefined && specifiedHeight !== undefined) width = specifiedHeight * ratio;
    if (specifiedHeight === undefined && specifiedWidth !== undefined) height = specifiedWidth / ratio;
  }
  width = Math.ceil(width);
  height = Math.ceil(height);
  const result = dimensions('image/svg+xml', width, height);
  if (result.error) return result;
  root.setAttribute('width', width);
  root.setAttribute('height', height);
  return { ...result, blob: new Blob([new XMLSerializer().serializeToString(root)], { type: result.type }) };
}

export async function preflightImage(blob, { allowSvg = false, allowGif = false } = {}) {
  if (blob.size > MAX_IMAGE_BYTES) return { error: 'too_large' };
  if (allowSvg && blob.type === 'image/svg+xml') return svg(blob);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const tag = offset => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
      view.getUint32(8) === 13 && tag(12) === 'IHDR') {
    return png(view, tag);
  }
  if (bytes[0] === 255 && bytes[1] === 216) return jpeg(view);
  if (bytes.length >= 20 && tag(0) === 'RIFF' && tag(8) === 'WEBP') return webp(view, tag);
  if (bytes.length >= 16 && tag(4) === 'ftyp') return avif(view, tag);
  if (allowGif && bytes.length >= 14 && ['GIF87a', 'GIF89a'].includes(tag(0) + tag(4).slice(0, 2))) return gif(view);
  return { error: 'decode' };
}
