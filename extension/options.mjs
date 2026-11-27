import { DEFAULT_JPG_QUALITY, jpgQuality } from './lib/formats.mjs';
import { localize, message } from './ui.mjs';

localize();
const form = document.querySelector('#settings');
const quality = document.querySelector('#quality');
const value = document.querySelector('#value');
const status = document.querySelector('#status');
const button = form.querySelector('button');

function updateValue() {
  value.textContent = message('quality_percent', quality.value);
}
quality.addEventListener('input', () => {
  updateValue();
  status.textContent = '';
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  button.disabled = true;
  try {
    await chrome.storage.local.set({ quality: jpgQuality(quality.valueAsNumber) });
    status.textContent = message('settings_saved');
  } catch {
    status.textContent = message('settings_error');
  } finally {
    button.disabled = false;
  }
});

try {
  const saved = await chrome.storage.local.get({ quality: DEFAULT_JPG_QUALITY });
  quality.value = jpgQuality(saved.quality);
  quality.disabled = false;
  button.disabled = false;
} catch {
  status.textContent = message('settings_read_error');
}
updateValue();
