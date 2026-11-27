import { fitsDimensions, MAX_IMAGE_BYTES, preflightImage } from './image-limits.mjs';
import { safeFilename } from './filename.mjs';

const input = document.querySelector('#file');
const dropArea = document.querySelector('#drop-area');
const preview = document.querySelector('#preview');
const empty = document.querySelector('#empty-preview');
const details = document.querySelector('#file-details');
const button = document.querySelector('#convert');
const status = document.querySelector('#status');
const quality = document.querySelector('#quality');
const qualityControl = document.querySelector('#quality-control');
const formats = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

let busy = false;
let selected;
let dragDepth = 0;
let outputUrl;
let outputTimer;

function reset() {
  selected?.bitmap.close();
  selected = undefined;
  preview.width = 0;
  preview.height = 0;
  preview.hidden = true;
  empty.hidden = false;
  details.hidden = true;
  button.disabled = true;
}

async function select(file) {
  if (!file || busy) return;
  busy = input.disabled = true;
  reset();
  status.textContent = 'Reading image…';
  let bitmap;
  try {
    if (file.size > MAX_IMAGE_BYTES) throw new Error('Choose a file that is 24 MiB or smaller.');
    const checked = await preflightImage(file);
    const dimensionMessage = 'Choose an image with at most 24 megapixels and no side greater than 16,384 pixels.';
    if (checked.error === 'too_large') throw new Error(dimensionMessage);
    if (checked.error) throw new Error('Choose a WebP, still AVIF, PNG, or JPG image.');
    try {
      bitmap = await createImageBitmap(file.slice(0, file.size, checked.type));
    } catch {
      throw new Error('Your browser could not open this image. The file may be damaged or unsupported.');
    }
    const { width, height } = bitmap;
    if (!fitsDimensions(width, height)) throw new Error(dimensionMessage);
    const scale = Math.min(1, 800 / Math.max(width, height));
    preview.width = Math.max(1, Math.round(width * scale));
    preview.height = Math.max(1, Math.round(height * scale));
    preview.getContext('2d').drawImage(bitmap, 0, 0, preview.width, preview.height);
    preview.hidden = false;
    empty.hidden = true;
    details.hidden = false;
    document.querySelector('#file-name').textContent = file.name.replace(/[\p{Bidi_Control}\p{Cc}]/gu, '_');
    document.querySelector('#dimensions').textContent = `${width} × ${height} px`;
    selected = { name: file.name, bitmap };
    bitmap = undefined;
    button.disabled = false;
    status.textContent = '';
  } catch (error) {
    status.textContent = error.message;
  } finally {
    bitmap?.close();
    busy = input.disabled = false;
  }
}

function outputFormat() {
  return document.querySelector('input[name="format"]:checked').value;
}

function updateQuality() {
  qualityControl.hidden = outputFormat() !== 'jpg';
  document.querySelector('#quality-value').textContent = quality.value + '%';
}

async function convert() {
  if (!selected || busy) return;
  busy = input.disabled = button.disabled = true;
  const { name, bitmap } = selected;
  const format = outputFormat();
  const type = formats[format];
  status.textContent = 'Converting image…';
  let canvas;
  try {
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { alpha: format !== 'jpg' });
    if (format === 'jpg') {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(bitmap, 0, 0);
    const output = await canvas.convertToBlob({ type, quality: quality.valueAsNumber / 100 });
    if (output.type !== type || output.size > 96 * 1024 * 1024) throw new Error('Output unavailable');
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    clearTimeout(outputTimer);
    const url = outputUrl = URL.createObjectURL(output);
    const link = document.createElement('a');
    link.download = safeFilename(name, format);
    link.href = url;
    link.click();
    outputTimer = setTimeout(() => {
      URL.revokeObjectURL(url);
      outputUrl = undefined;
    }, 60_000);
    status.textContent = 'Download started.';
  } catch {
    status.textContent = 'This image could not be converted. Try another format or a smaller file.';
  } finally {
    if (canvas) canvas.width = 0;
    busy = input.disabled = button.disabled = false;
  }
}

input.addEventListener('change', () => {
  const [file] = input.files;
  input.value = '';
  select(file);
});
dropArea.addEventListener('dragenter', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  dragDepth++;
  dropArea.dataset.dragging = '';
});
dropArea.addEventListener('dragover', event => {
  if (!event.dataTransfer.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
dropArea.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) delete dropArea.dataset.dragging;
});
dropArea.addEventListener('drop', event => {
  event.preventDefault();
  dragDepth = 0;
  delete dropArea.dataset.dragging;
  if (event.dataTransfer.files.length > 1) {
    status.textContent = 'Choose one image at a time.';
    return;
  }
  select(event.dataTransfer.files[0]);
});

for (const radio of document.querySelectorAll('input[name="format"]')) {
  radio.addEventListener('change', updateQuality);
}
quality.addEventListener('input', updateQuality);
button.addEventListener('click', convert);
