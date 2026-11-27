import { DEFAULT_JPG_QUALITY, downloadName, hostPattern, jpgQuality, sourceUrl } from './lib/formats.mjs';
import { dataUrlError, MAX_IMAGE_BYTES } from './lib/image-limits.mjs';
import { readImage } from './lib/read-image.mjs';

const menuFormats = { png: 'png', jpg: 'jpg', webp: 'webp', copy: 'png' };
const feedbackUrl = chrome.runtime.getURL('feedback.html');
const offscreenUrl = chrome.runtime.getURL('offscreen.html');
const jobLifetime = 5 * 60 * 1000;
const permissionKey = 'temporaryOrigin';
const permissionAlarm = 'remove-temporary-origin';
const noticeKey = 'refetchAcknowledged';
const jobKey = tabId => 'feedback:' + tabId;
const downloadKey = id => 'download:' + id;
let preparing = false;
let permissionUpdates = Promise.resolve();
let finishRetryRead;

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.contextMenus.removeAll();
  for (const id of Object.keys(menuFormats)) {
    chrome.contextMenus.create({
      id,
      title: chrome.i18n.getMessage('menu_' + id),
      contexts: ['image'],
      documentUrlPatterns: ['http://*/*', 'https://*/*']
    });
  }
});

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    documentUrls: [offscreenUrl],
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (!contexts.length) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Read, decode and convert the selected image and provide its temporary local output URL.'
    });
  }
}

function release(url) {
  return chrome.runtime.sendMessage({ target: 'offscreen', type: 'release', url }).catch(() => {});
}

async function frameSource(job, frame, mode) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId: frame.tabId, frameIds: [frame.frameId] },
      func: readImage,
      args: [job.source, mode, MAX_IMAGE_BYTES, frame.url]
    });
    return result?.result;
  } catch {
    // A cross-origin frame or one that has navigated may be inaccessible.
    return undefined;
  }
}

async function storeJob(tabId, job) {
  const key = jobKey(tabId);
  const expires = Math.min(job.expires ?? Infinity, Date.now() + jobLifetime);
  await chrome.storage.session.set({ [key]: { ...job, expires } });
  await chrome.alarms.create(key, { when: expires });
}

async function purgeJob(tabId) {
  const key = jobKey(tabId);
  const { [key]: job } = await chrome.storage.session.get(key);
  await chrome.storage.session.remove(key);
  await chrome.alarms.clear(key);
  if (job?.copyUrl) await release(job.copyUrl);
}

async function getJob(tabId) {
  const key = jobKey(tabId);
  const { [key]: job } = await chrome.storage.session.get(key);
  if (job && job.expires > Date.now()) return job;
  if (job) await purgeJob(tabId);
  return { error: 'job_missing' };
}

async function isFeedbackTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  return [tab?.url, tab?.pendingUrl].includes(feedbackUrl);
}

async function openFeedback(job) {
  const tab = await chrome.tabs.create({ url: feedbackUrl });
  try {
    await storeJob(tab.id, job);
    if (!await isFeedbackTab(tab.id)) {
      await purgeJob(tab.id);
      return;
    }
    return tab.id;
  } catch {
    await chrome.tabs.remove(tab.id).catch(() => {});
    await purgeJob(tab.id);
  }
}

async function updateJob(tabId, result) {
  if (tabId === undefined) return;
  const job = await getJob(tabId);
  if (job.error === 'job_missing' || !await isFeedbackTab(tabId)) {
    if (result.copyUrl) await release(result.copyUrl);
    return;
  }
  await storeJob(tabId, { ...result, expires: job.expires });
  if (!await isFeedbackTab(tabId)) {
    await purgeJob(tabId);
    return false;
  }
  return true;
}

async function finishDownload(id, state) {
  const key = downloadKey(id);
  const { [key]: download } = await chrome.storage.session.get(key);
  if (!download) return;
  await chrome.storage.session.remove(key);
  await release(download.url);
  const job = await getJob(download.tabId);
  if (job.downloadId === id) await storeJob(download.tabId, { ...job, state });
}

chrome.downloads.onChanged.addListener(({ id, state }) => {
  if (state?.current === 'complete' || state?.current === 'interrupted') {
    finishDownload(id, state.current).catch(() => {});
  }
});

async function publish(result, job, tabId) {
  if (!result?.url) {
    result ??= { error: 'convert' };
    if (tabId !== undefined) await updateJob(tabId, result);
    else if (result.notice || result.pending || result.error) await openFeedback(result);
    return result;
  }
  const { url } = result;
  if (job.copy) {
    const ready = { copyUrl: url };
    if (tabId === undefined) await release(url);
    else await updateJob(tabId, ready);
    return ready;
  }

  let id;
  try {
    id = await chrome.downloads.download({ url, filename: downloadName(job.source, job.format), conflictAction: 'uniquify' });
  } catch {
    await release(url);
    const failed = { error: 'download' };
    if (tabId === undefined) await openFeedback(failed);
    else await updateJob(tabId, failed);
    return failed;
  }

  const started = { downloadId: id };
  try {
    await updateJob(tabId, started);
    await chrome.storage.session.set({ [downloadKey(id)]: { url, tabId } });
    // A small download can reach a terminal state before download() returns.
    const [item] = await chrome.downloads.search({ id });
    if (item?.state !== 'in_progress') await finishDownload(id, item?.state ?? 'interrupted');
  } catch {
    // Chrome still owns the download and the offscreen URL has its own expiry.
  }
  return started;
}

async function convert(job, source, mode) {
  const { quality } = job.format === 'jpg'
    ? await chrome.storage.local.get({ quality: DEFAULT_JPG_QUALITY })
    : {};
  await ensureOffscreen();
  return chrome.runtime.sendMessage({
    target: 'offscreen', type: 'convert', source, mode, format: job.format, quality: jpgQuality(quality)
  });
}

async function run(job, source, frame) {
  if (source.protocol === 'data:') return convert(job, job.source, 'local');

  const sameOrigin = source.origin === sourceUrl(frame.url)?.origin;
  if (sameOrigin && frame.tabId !== undefined) {
    const read = await frameSource(job, frame, 'frame');
    if (read?.dataUrl) return convert(job, read.dataUrl, 'local');
    if (read?.error === 'session_needed') return { pending: { job, frame, origin: source.origin } };
    if (read?.error && source.protocol !== 'blob:') return read;
  }
  if (source.protocol === 'blob:') return { error: 'blob_gone' };

  const pattern = hostPattern(source);
  const hasAccess = await chrome.permissions.contains({ origins: [pattern] });
  const result = await convert(job, job.source, sameOrigin || hasAccess ? 'granted' : 'direct');
  if (result?.error !== 'uncertain_access') return result;
  return { pending: { job, pattern, origin: source.origin } };
}

function publicJob(job) {
  if (job.notice) return { notice: true };
  if (job.pending) {
    const { origin, pattern } = job.pending;
    if (pattern) return { access: { origin, pattern } };
    return { session: { origin } };
  }
  const { error, copyUrl, downloadId, copied, working, state } = job;
  return { error, copyUrl, downloadId, copied, working, state };
}

async function readPermissionAttempts() {
  const attempt = (await chrome.storage.local.get(permissionKey))[permissionKey];
  // Older releases stored one attempt directly under this key.
  if (Array.isArray(attempt)) return attempt;
  return attempt ? [attempt] : [];
}

function updatePermissions(update) {
  const result = permissionUpdates.then(update);
  permissionUpdates = result.catch(() => {});
  return result;
}

async function storePermissionAttempts(attempts) {
  if (attempts.length) await chrome.storage.local.set({ [permissionKey]: attempts });
  else await chrome.storage.local.remove(permissionKey);
  const next = Math.min(...attempts.map(attempt => attempt.abandoned
    ? attempt.retryAt ?? Infinity : attempt.expires));
  if (Number.isFinite(next)) await chrome.alarms.create(permissionAlarm, { when: next });
  else await chrome.alarms.clear(permissionAlarm);
}

async function cleanPermission(attempt) {
  if (!attempt.owned) return;
  const permissions = { origins: [attempt.pattern] };
  try {
    if (await chrome.permissions.contains(permissions)) {
      // The addition itself settles a prompt whose feedback page disappeared.
      attempt.settled = true;
      await chrome.permissions.remove(permissions);
      if (await chrome.permissions.contains(permissions)) throw new Error('Site access is still active');
    }
  } catch {
    return { ...attempt, abandoned: true, retryAt: Date.now() + 30_000 };
  }
  // An absent grant does not prove that a native prompt has finished.
  if (!attempt.settled) return { ...attempt, abandoned: true, retryAt: undefined };
}

function recoverPermissions({ tabId, restarted, origins } = {}) {
  return updatePermissions(async () => {
    const attempts = await readPermissionAttempts();
    const remaining = [];
    let changed = false;
    for (const attempt of attempts) {
      const added = origins?.includes(attempt.pattern);
      const abandoned = attempt.tabId === tabId || restarted ||
        (!attempt.abandoned && attempt.expires <= Date.now()) ||
        (attempt.retryAt !== undefined && attempt.retryAt <= Date.now()) ||
        (added && (attempt.abandoned || !await isFeedbackTab(attempt.tabId)));
      if (abandoned) {
        // A browser restart ends prompts from the previous browser session.
        const pending = await cleanPermission({ ...attempt, settled: attempt.settled || added || restarted });
        if (pending) remaining.push(pending);
        changed = true;
      } else if (added && !attempt.settled) {
        remaining.push({ ...attempt, settled: true });
        changed = true;
      } else {
        remaining.push(attempt);
      }
    }
    if (changed) await storePermissionAttempts(remaining);
    return remaining;
  });
}

async function runSelected(job, source, frame) {
  const attempts = await recoverPermissions();
  const pattern = hostPattern(source);
  if (attempts.some(attempt => attempt.pattern === pattern)) return { error: 'busy' };
  return run(job, source, frame);
}

export async function handleImageAction(info, tab) {
  if (!Object.hasOwn(menuFormats, info.menuItemId)) return {};
  if (preparing) {
    const result = { error: 'busy' };
    await openFeedback(result);
    return result;
  }
  preparing = true;
  let tabId;
  try {
    if (info.menuItemId === 'copy') tabId = await openFeedback({ working: true });
    if (info.menuItemId === 'copy' && tabId === undefined) return { error: 'convert' };
    // Never parse or send an oversized data URL to another extension context.
    const raw = typeof info.srcUrl === 'string' ? info.srcUrl : '';
    const dataError = /^data:/iu.test(raw) ? dataUrlError(raw)
      : /^[\u0000-\u0020]*d[\t\r\n]*a[\t\r\n]*t[\t\r\n]*a[\t\r\n]*:/iu.test(raw) ? 'decode' : undefined;
    const source = dataError ? null : sourceUrl(info.srcUrl);
    const job = source && { source: source.href, format: menuFormats[info.menuItemId], copy: info.menuItemId === 'copy' };
    const frame = { tabId: tab?.id, frameId: info.frameId ?? 0, url: info.frameUrl ?? info.pageUrl };
    let result;
    if (!job) result = { error: dataError ?? 'unreadable' };
    else if (source.protocol === 'http:') result = { error: 'insecure_source' };
    else if (source.protocol === 'https:' && !(await chrome.storage.local.get(noticeKey))[noticeKey]) {
      result = { notice: { job, frame } };
    } else result = await runSelected(job, source, frame);
    return publicJob(await publish(result, job, tabId));
  } catch {
    return publicJob(await publish({ error: 'convert' }, undefined, tabId));
  } finally {
    preparing = false;
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  handleImageAction(info, tab).catch(() => {});
});

async function discardFeedback(tabId) {
  await purgeJob(tabId);
  await recoverPermissions({ tabId });
}

chrome.tabs.onRemoved.addListener(tabId => discardFeedback(tabId).catch(() => {}));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (tab.url !== feedbackUrl && tab.pendingUrl !== feedbackUrl &&
      (change.url || change.status === 'complete')) discardFeedback(tabId).catch(() => {});
});
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === permissionAlarm) recoverPermissions().catch(() => {});
  if (name.startsWith('feedback:')) {
    const tabId = Number(name.slice(9));
    getJob(tabId).then(job => {
      if (job.error === 'job_missing') return recoverPermissions({ tabId });
    }).catch(() => {});
  }
});
chrome.runtime.onStartup.addListener(() => recoverPermissions({ restarted: true }).catch(() => {}));
chrome.permissions.onAdded.addListener(({ origins }) => recoverPermissions({ origins }).catch(() => {}));

async function beginAccess(tabId) {
  await recoverPermissions();
  return updatePermissions(async () => {
    const job = await getJob(tabId);
    const pattern = job.pending?.pattern;
    if (!pattern || !await isFeedbackTab(tabId)) return { error: 'job_missing' };
    const attempts = await readPermissionAttempts();
    if (preparing || attempts.some(attempt => !attempt.abandoned || attempt.pattern === pattern || attempt.tabId === tabId)) {
      return { error: 'busy' };
    }
    // Record ownership before the prompt. Only a newly requested grant is eligible for removal.
    const owned = !await chrome.permissions.contains({ origins: [pattern] });
    await storePermissionAttempts([...attempts, { tabId, pattern, expires: job.expires, owned, settled: !owned }]);
    return { request: owned };
  });
}

async function finishAccess(tabId, granted) {
  const retry = await updatePermissions(async () => {
    const attempts = await readPermissionAttempts();
    const attempt = attempts.find(attempt => attempt.tabId === tabId);
    if (!attempt) return { error: 'job_missing' };
    attempt.settled = true;
    const job = await getJob(tabId);
    const pending = job.pending;
    let result;
    if (attempt.abandoned || pending?.pattern !== attempt.pattern || !await isFeedbackTab(tabId)) {
      result = { error: 'job_missing' };
    } else if (!granted) result = { denied: true };
    else if (!await chrome.permissions.contains({ origins: [attempt.pattern] })) result = { error: 'job_missing' };
    else if (preparing) result = { error: 'busy' };
    if (result) {
      const remaining = await cleanPermission(attempt);
      await storePermissionAttempts(attempts.filter(entry => entry !== attempt).concat(remaining ?? []));
      return result;
    }
    preparing = true;
    try {
      await storePermissionAttempts(attempts);
    } catch (error) {
      preparing = false;
      throw error;
    }
    return { pending, owned: attempt.owned };
  });
  if (!retry.pending) return retry;

  const { pending, owned } = retry;
  let cleanup;
  const clean = () => cleanup ??= recoverPermissions({ tabId });
  try {
    let result;
    try {
      if (!await updateJob(tabId, { working: true })) return { error: 'job_missing' };
      if (owned) finishRetryRead = clean;
      result = await convert(pending.job, pending.job.source, owned ? 'retry' : 'granted');
    } finally {
      finishRetryRead = undefined;
      await clean();
    }
    await publish(result, pending.job, tabId);
    return publicJob(await getJob(tabId));
  } finally {
    preparing = false;
  }
}

async function retrySession(tabId, pending) {
  if (preparing) return { error: 'busy' };
  preparing = true;
  try {
    await updateJob(tabId, { working: true });
    const { job, frame } = pending;
    const read = await frameSource(job, frame, 'session');
    const result = read?.dataUrl ? await convert(job, read.dataUrl, 'local') : read ?? { error: 'unreadable' };
    await publish(result, job, tabId);
    return publicJob(await getJob(tabId));
  } finally {
    preparing = false;
  }
}

async function acknowledgeRefetch(tabId, { job, frame }) {
  if (preparing) return { error: 'busy' };
  preparing = true;
  try {
    if (!await updateJob(tabId, { working: true })) return { error: 'job_missing' };
    await chrome.storage.local.set({ [noticeKey]: true });
    const result = await runSelected(job, sourceUrl(job.source), frame);
    await publish(result, job, tabId);
    return publicJob(await getJob(tabId));
  } finally {
    preparing = false;
  }
}

async function feedbackMessage(type, tabId) {
  const job = await getJob(tabId);
  if (type === 'get') return publicJob(job);
  if (type === 'cancel') {
    await discardFeedback(tabId);
    return { cancelled: true };
  }
  if (type === 'copied' && job.copyUrl) {
    await updateJob(tabId, { copied: true });
    await release(job.copyUrl);
    return { copied: true };
  }
  if (type === 'acknowledge' && job.notice) return acknowledgeRefetch(tabId, job.notice);
  if (type === 'begin-access' && job.pending?.pattern) return beginAccess(tabId);
  if (type === 'grant' || type === 'deny') return finishAccess(tabId, type === 'grant');
  if (type === 'session' && job.pending?.frame) return retrySession(tabId, job.pending);
  return { error: 'job_missing' };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.target !== 'worker' || sender.id !== chrome.runtime.id) return;
  if (sender.url === offscreenUrl && !sender.tab && message.type === 'retry-read-complete' &&
      Object.keys(message).length === 2 && finishRetryRead) {
    finishRetryRead().then(() => respond({}), () => respond({ error: 'convert' }));
    return true;
  }
  if (sender.url !== feedbackUrl || sender.tab?.id === undefined) return;
  feedbackMessage(message.type, sender.tab.id).then(respond, () => respond({ error: 'convert' }));
  return true;
});
