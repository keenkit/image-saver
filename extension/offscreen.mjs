import { FORMATS, imageMime, sourceUrl } from './lib/formats.mjs';
import { dataUrlError, fitsDimensions, MAX_IMAGE_BYTES, preflightImage } from './lib/image-limits.mjs';
import { readImage } from './lib/read-image.mjs';

const workerUrl = chrome.runtime.getURL('worker.mjs');
const outputs = new Map();
const outputLifetime = 5 * 60 * 1000;
const outputBudget = 96 * 1024 * 1024;
let retainedBytes = 0;
let converting = false;

function release(url) {
  const output = outputs.get(url);
  if (!output) return;
  URL.revokeObjectURL(url);
  clearTimeout(output.timer);
  retainedBytes -= output.size;
  outputs.delete(url);
}

async function convert({ source, format, quality, mode }) {
  let read;
  try {
    read = await readImage(source, mode, MAX_IMAGE_BYTES);
  } finally {
    if (mode === 'retry') {
      const result = await chrome.runtime.sendMessage({ target: 'worker', type: 'retry-read-complete' });
      if (!result || result.error) throw new Error('Retry could not complete');
    }
  }
  const { blob, error } = read;
  if (error) return { error };
  let bitmap;
  let image;
  let sourceObject;
  let canvas;
  try {
    const checked = await preflightImage(blob, { allowSvg: true, allowGif: true });
    if (checked.error) return { error: checked.error };
    try {
      if (checked.type === 'image/svg+xml') {
        sourceObject = URL.createObjectURL(checked.blob);
        image = new Image();
        image.src = sourceObject;
        await image.decode();
      } else {
        bitmap = await createImageBitmap(blob.slice(0, blob.size, checked.type));
      }
    } catch {
      return { error: 'decode' };
    }
    const width = bitmap?.width ?? image.naturalWidth;
    const height = bitmap?.height ?? image.naturalHeight;
    if (!fitsDimensions(width, height)) return { error: 'too_large' };

    canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { alpha: format !== 'jpg' });
    if (format === 'jpg') {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, width, height);
    }
    context.drawImage(bitmap ?? image, 0, 0, width, height);
    bitmap?.close();
    bitmap = undefined;
    if (image) image.removeAttribute('src');
    const type = imageMime(format);
    const output = await canvas.convertToBlob({ type, quality: format === 'jpg' ? quality / 100 : undefined });
    if (output.type !== type) return { error: 'convert' };
    if (retainedBytes + output.size > outputBudget || outputs.size >= 16) return { error: 'busy' };

    const url = URL.createObjectURL(output);
    retainedBytes += output.size;
    outputs.set(url, { size: output.size, timer: setTimeout(() => release(url), outputLifetime) });
    return { url };
  } finally {
    bitmap?.close();
    if (sourceObject) URL.revokeObjectURL(sourceObject);
    if (canvas) canvas.width = 0;
  }
}

function conversionError({ mode, source, format, quality }, keys) {
  if (keys.length !== 6 || !Object.hasOwn(FORMATS, format) ||
      !Number.isInteger(quality) || quality < 1 || quality > 100 || typeof source !== 'string') return 'unreadable';
  if (mode === 'local') return /^data:/iu.test(source) ? dataUrlError(source) : 'unreadable';
  if (!['direct', 'granted', 'retry'].includes(mode) || sourceUrl(source)?.protocol !== 'https:') {
    return 'unreadable';
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== 'offscreen' || sender.id !== chrome.runtime.id ||
      sender.url !== workerUrl || sender.tab) return;
  const keys = Object.keys(message);
  if (message.type === 'release' && keys.length === 3 && typeof message.url === 'string') {
    release(message.url);
    respond({});
  }
  if (message.type === 'convert') {
    const error = conversionError(message, keys);
    if (error || converting) {
      respond({ error: error ?? 'busy' });
      return;
    }
    converting = true;
    convert(message).catch(() => ({ error: 'convert' })).finally(() => {
      converting = false;
    }).then(respond);
    return true;
  }
});
