import { localize, message } from './ui.mjs';

localize();
const heading = document.querySelector('#heading');
const detail = document.querySelector('#detail');
const allow = document.querySelector('#allow');
const cancel = document.querySelector('#cancel');
const copy = document.querySelector('#copy');
const tab = await chrome.tabs.getCurrent();
let current;
let acting = false;
let refreshId = 0;

async function send(type) {
  try {
    return await chrome.runtime.sendMessage({ target: 'worker', type }) ?? { error: 'job_missing' };
  } catch {
    return { error: 'job_missing' };
  }
}

function show(result) {
  current = result;
  allow.hidden = !(result.notice || result.access || result.session);
  cancel.hidden = allow.hidden;
  copy.hidden = !result.copyUrl;
  allow.disabled = cancel.disabled = copy.disabled = acting;
  if (result.notice) {
    allow.textContent = message('refetch_button');
    heading.textContent = message('refetch_title');
    detail.textContent = message('refetch_detail');
  } else if (result.access || result.session) {
    const usesSession = Boolean(result.session);
    const { origin } = result.session ?? result.access;
    allow.textContent = message(usesSession ? 'session_button' : 'allow_button');
    heading.textContent = message(usesSession ? 'session_title' : 'allow_title');
    detail.textContent = message(usesSession ? 'session_detail' : 'allow_detail', origin);
  } else if (result.working) {
    heading.textContent = message('working');
    detail.textContent = message('source_brief');
  } else if (result.copyUrl || result.copied) {
    heading.textContent = message('copy_title');
    detail.textContent = message(result.copied ? 'copy_ok' : 'copy_ready');
    if (result.copyUrl && !acting && document.activeElement === document.body) copy.focus();
  } else if (result.downloadId !== undefined) {
    heading.textContent = message('download_' + (result.state ?? 'started'));
    detail.textContent = message(result.state === 'interrupted' ? 'download_help' : 'local_note');
  } else if (result.cancelled) {
    heading.textContent = message('cancelled');
    detail.textContent = '';
  } else {
    heading.textContent = message('error_title');
    const key = result.error === 'job_missing' ? result.error : 'error_' + result.error;
    detail.textContent = message(key) || message('error_convert');
  }
}

async function refresh() {
  const id = ++refreshId;
  const result = await send('get');
  if (!acting && id === refreshId) show(result);
}

copy.addEventListener('click', async () => {
  acting = true;
  copy.disabled = true;
  detail.textContent = message('copy_working');
  try {
    // Start the write on the click itself. ClipboardItem can resolve the local blob afterward.
    const image = fetch(current.copyUrl).then(response => {
      if (!response.ok) throw new Error('Image unavailable');
      return response.blob();
    });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })]);
    show(await send('copied'));
  } catch {
    detail.textContent = message('copy_error');
  } finally {
    acting = false;
    copy.disabled = false;
  }
});

allow.addEventListener('click', async () => {
  const selected = current;
  acting = true;
  refreshId++;
  allow.disabled = cancel.disabled = true;
  let result;
  if (selected.notice || selected.session) {
    show({ working: true });
    result = await send(selected.notice ? 'acknowledge' : 'session');
  } else {
    const attempt = await send('begin-access');
    if (attempt.error) {
      result = attempt;
    } else {
      const granted = !attempt.request ||
        await chrome.permissions.request({ origins: [selected.access.pattern] }).catch(() => false);
      if (granted) show({ working: true });
      result = await send(granted ? 'grant' : 'deny');
    }
  }
  acting = false;
  if (result.denied || result.error === 'busy') {
    show(selected);
    detail.textContent = message(result.denied ? 'permission_denied' : 'error_busy');
  } else if (result.downloadId !== undefined) {
    await refresh();
  } else {
    show(result);
  }
});

cancel.addEventListener('click', async () => {
  acting = true;
  refreshId++;
  allow.disabled = cancel.disabled = true;
  const result = await send('cancel');
  acting = false;
  show(result);
});

if (tab) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (acting || current?.cancelled || area !== 'session' || !changes['feedback:' + tab.id]) return;
    return refresh();
  });
}
await refresh();
