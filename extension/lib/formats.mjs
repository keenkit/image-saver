import { safeFilename } from './filename.mjs';

export const FORMATS = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp'
});

export const DEFAULT_JPG_QUALITY = 90;

export function imageMime(format) {
  if (!Object.hasOwn(FORMATS, format)) throw new RangeError('Unsupported image format');
  return FORMATS[format];
}

export function jpgQuality(value) {
  return Number.isInteger(value) && value >= 1 && value <= 100 ? value : DEFAULT_JPG_QUALITY;
}

export function sourceUrl(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:', 'blob:', 'data:'].includes(url.protocol) && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Invalid URLs are unavailable sources.
  }
  return null;
}

export function hostPattern(url) {
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') return null;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${url.hostname}:${port}/*`;
}

export function downloadName(source, format) {
  imageMime(format);
  const url = sourceUrl(source);
  if (!hostPattern(url)) return safeFilename('', format);
  const basename = url.pathname.split('/').at(-1);
  try {
    return safeFilename(decodeURIComponent(basename), format);
  } catch {
    return safeFilename(basename, format);
  }
}
