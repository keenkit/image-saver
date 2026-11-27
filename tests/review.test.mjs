import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const shipped = new URL('../extension/', import.meta.url);
const extension = process.env.IMAGESAVE_TEST_RELEASE
  ? pathToFileURL(resolve(process.env.IMAGESAVE_TEST_RELEASE) + '/')
  : shipped;
const importExtension = (path, id = '') => import(new URL(path + (id ? '?' + id : ''), extension).href);
const read = (path, root = import.meta.url) => readFile(new URL(path, root), 'utf8');

test('the linked privacy policy and extension text include the Limited Use statement', async () => {
  const [home, policy, messages] = await Promise.all([
    read('../site/index.html'), read('../site/privacy.html'), read('_locales/en/messages.json', extension)
  ]);
  for (const text of [policy, messages]) {
    assert.match(text, /adheres to the Chrome Web Store User Data Policy, including the Limited Use requirements/u);
  }
  assert.match(home, /href="privacy">Privacy<\/a>/u);
});

test('I2 redirects and ordinary failures stay distinct from uncertain cross-origin reads', async t => {
  const { readImage } = await importExtension('lib/read-image.mjs');
  const url = 'https://img.example/file.png';
  const fetch = t.mock.method(globalThis, 'fetch', async () => ({ type: 'opaqueredirect' }));
  assert.deepEqual(await readImage(url, 'direct', 100), { error: 'redirect' });
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, 'manual');
  fetch.mock.mockImplementation(async () => new Response('', { status: 404 }));
  assert.deepEqual(await readImage(url, 'direct', 100), { error: 'unreadable' });
  fetch.mock.mockImplementation(async () => new Response('x', { headers: {
    'content-length': '200'
  } }));
  assert.deepEqual(await readImage(url, 'direct', 100), { error: 'too_large' });
  fetch.mock.mockImplementation(async () => { throw new TypeError('Network response hidden'); });
  assert.deepEqual(await readImage(url, 'direct', 100), { error: 'uncertain_access' });
  assert.deepEqual(await readImage(url, 'granted', 100), { error: 'unreadable' });
  fetch.mock.mockImplementation(async () => { throw new DOMException('Deadline', 'TimeoutError'); });
  assert.deepEqual(await readImage(url, 'direct', 100), { error: 'unreadable' });
});

test('I3 only an explicit HTTPS same-origin session retry can send credentials', async t => {
  const { readImage } = await importExtension('lib/read-image.mjs');
  const frame = 'https://www.example/page';
  const source = 'https://www.example/selected.png';
  const previous = globalThis.location;
  globalThis.location = new URL(frame);
  t.after(() => { globalThis.location = previous; });
  const calls = t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  assert.deepEqual(await readImage(source, 'frame', 100, frame), { error: 'session_needed' });
  assert.deepEqual(await readImage(source, 'session', 100, frame), { error: 'unreadable' });
  assert.deepEqual(await readImage(source, 'session', 100, frame + '-other'), { error: 'unreadable' });
  globalThis.location = new URL('http://www.example/page');
  assert.deepEqual(await readImage('http://www.example/selected.png', 'session', 100, location.href), { error: 'insecure_source' });
  assert.equal(calls.mock.callCount(), 2);
  assert.deepEqual(calls.mock.calls.map(({ arguments: [url, options] }) =>
    [url, options.credentials, options.referrerPolicy]), [
    [source, 'omit', 'no-referrer'], [source, 'same-origin', 'no-referrer']
  ]);
});

test('I4 PNG, JPEG, WebP, AVIF and SVG are rejected before unsafe decoding', async () => {
  const { preflightImage } = await importExtension('lib/image-limits.mjs');
  const cases = [
    ['tile.png', buffer => buffer.writeUInt32BE(50_000, 16)],
    ['ridge.jpg', buffer => buffer.writeUInt16BE(50_000, buffer.indexOf(Buffer.from([0xff, 0xc0])) + 7)],
    ['mountain-lake.webp', buffer => {
      buffer.writeUInt16LE(6_000, 26);
      buffer.writeUInt16LE(6_000, 28);
    }],
    ['swatches.avif', buffer => buffer.writeUInt32BE(50_000, buffer.indexOf('ispe') + 8)]
  ];
  for (const [filename, enlarge] of cases) {
    const bytes = await readFile(new URL('./fixtures/' + filename, import.meta.url));
    assert.ok((await preflightImage(new Blob([bytes]))).type, filename);
    enlarge(bytes);
    assert.deepEqual(await preflightImage(new Blob([bytes])), { error: 'too_large' }, filename);
  }
  const svg = new Blob(['<svg>'.padEnd(256 * 1024 + 1, ' ')], { type: 'image/svg+xml' });
  assert.deepEqual(await preflightImage(svg, { allowSvg: true }), { error: 'too_large' });
  assert.equal(await read('../site/image-limits.mjs'), await read('lib/image-limits.mjs', extension));
});

function fakeChrome(t) {
  const event = () => {
    const listeners = [];
    return {
      addListener: listener => listeners.push(listener),
      fire: (...args) => listeners.map(listener => listener(...args))
    };
  };
  const area = (data = {}) => ({
    async get(key) {
      if (key === null) return { ...data };
      return Object.hasOwn(data, key) ? { [key]: data[key] } : {};
    },
    async set(entries) { Object.assign(data, entries); },
    async remove(key) { delete data[key]; }
  });
  const extensionOrigin = 'chrome-extension://unit';
  const feedback = extensionOrigin + '/feedback.html';
  const alarmTimes = new Map();
  const tabs = new Map();
  const sent = [];
  const chrome = {
    runtime: {
      id: 'unit',
      getURL: path => extensionOrigin + '/' + path,
      onInstalled: event(),
      onStartup: event(),
      onMessage: event(),
      getContexts: async () => [{}],
      sendMessage: async message => { sent.push(message); }
    },
    storage: { session: area(), local: area({ refetchAcknowledged: true }) },
    contextMenus: { onClicked: event(), removeAll: async () => {}, create: () => {} },
    i18n: { getMessage: key => key },
    tabs: {
      onRemoved: event(),
      onUpdated: event(),
      async create({ url }) {
        const tab = { id: tabs.size + 1, url };
        tabs.set(tab.id, tab);
        return tab;
      },
      async get(id) { return tabs.get(id); },
      async update(id, changes) { Object.assign(tabs.get(id), changes); }
    },
    alarms: {
      onAlarm: event(),
      async create(name, options) { alarmTimes.set(name, options); },
      async clear(name) { alarmTimes.delete(name); }
    },
    permissions: {
      onAdded: event(),
      contains: async () => false,
      remove: async () => true
    },
    downloads: {
      onChanged: event(),
      download: async () => 23,
      search: async () => [{ id: 23, state: 'in_progress' }]
    }
  };
  const previous = globalThis.chrome;
  globalThis.chrome = chrome;
  t.after(() => { globalThis.chrome = previous; });
  const ask = (tabId, type) => new Promise(resolve => chrome.runtime.onMessage.fire(
    { target: 'worker', type }, { id: 'unit', url: feedback, tab: { id: tabId } }, resolve
  ));
  return { chrome, alarmTimes, feedback, sent, tabs, ask };
}

test('I4 an oversized data URL never reaches the offscreen message channel', async t => {
  const { chrome, sent } = fakeChrome(t);
  const { handleImageAction } = await importExtension('worker.mjs', 'oversized-data');
  const source = 'data:image/png;base64,' + 'A'.repeat(32 * 1024 * 1024 + 4);
  const result = await handleImageAction({ menuItemId: 'png', srcUrl: source }, { id: 70 });
  assert.equal(result.error, 'too_large');
  assert.equal(sent.length, 0);
  assert.ok(Object.values(await chrome.storage.session.get(null)).every(job => !job.pending));
});

test('I2 existing site access survives a retry and overlapping requests cannot share a grant', async t => {
  const { chrome, feedback, ask, sent } = fakeChrome(t);
  await importExtension('worker.mjs', 'existing-access');
  const pattern = 'https://img.example:443/*';
  const pending = {
    job: { source: 'https://img.example/selected.png', format: 'png', copy: false },
    pattern, origin: 'https://img.example'
  };
  for (let i = 0; i < 2; i++) {
    const { id } = await chrome.tabs.create({ url: feedback });
    await chrome.storage.session.set({ ['feedback:' + id]: { pending, expires: Date.now() + 60_000 } });
  }
  const contains = t.mock.method(chrome.permissions, 'contains', async () => true);
  const remove = t.mock.method(chrome.permissions, 'remove');
  chrome.runtime.sendMessage = async message => {
    sent.push(message);
    return { error: 'unreadable' };
  };
  assert.deepEqual(await ask(1, 'begin-access'), { request: false });
  assert.deepEqual(await ask(2, 'begin-access'), { error: 'busy' });
  assert.equal((await ask(1, 'grant')).error, 'unreadable');
  assert.ok(contains.mock.calls.every(call => call.arguments[0].origins[0] === pattern));
  assert.equal(remove.mock.callCount(), 0);
  assert.deepEqual(sent.map(({ mode, source }) => [mode, source]), [['granted', pending.job.source]]);
  assert.deepEqual(await chrome.storage.local.get('temporaryOrigin'), {});
});

test('I2 a newly granted retry finishes its read and releases access before decoding', async t => {
  const { chrome } = fakeChrome(t);
  await importExtension('offscreen.mjs', 'release-after-read');
  const bytes = await readFile(new URL('./fixtures/tile.png', import.meta.url));
  let finished = false;
  let decoded = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  chrome.runtime.sendMessage = async message => {
    assert.deepEqual(message, { target: 'worker', type: 'retry-read-complete' });
    finished = true;
    return {};
  };
  const original = globalThis.createImageBitmap;
  globalThis.createImageBitmap = () => {
    assert.ok(finished);
    decoded = true;
    throw new Error('Stop before render');
  };
  t.after(() => { globalThis.createImageBitmap = original; });
  const result = await new Promise(resolve => {
    const [asyncResponse] = chrome.runtime.onMessage.fire({
      target: 'offscreen', type: 'convert', source: 'https://img.example/selected.png',
      mode: 'retry', format: 'png', quality: 90
    }, { id: 'unit', url: chrome.runtime.getURL('worker.mjs') }, resolve);
    if (!asyncResponse) resolve(undefined);
  });
  assert.deepEqual(result, { error: 'decode' });
  assert.ok(decoded);
});

test('I5 copy opens at selection time and preparation only returns a local PNG for a fresh click', async t => {
  const { chrome, tabs, ask } = fakeChrome(t);
  const { handleImageAction } = await importExtension('worker.mjs', 'explicit-copy');
  const url = 'blob:chrome-extension://unit/converted';
  let tabsAtRead;
  chrome.runtime.sendMessage = async message => {
    assert.equal(message.type, 'convert');
    tabsAtRead = tabs.size;
    return { url };
  };
  const manifest = JSON.parse(await read('manifest.json', extension));
  assert.ok(!manifest.permissions.includes('clipboardWrite'));
  const result = await handleImageAction({
    menuItemId: 'copy', srcUrl: 'https://img.example/selected.png', pageUrl: 'https://page.example/'
  }, { id: 70 });
  assert.equal(tabsAtRead, 1);
  assert.equal(result.copyUrl, url);
  assert.equal((await ask(1, 'get')).copyUrl, url);
});

test('I6 exact release registers only four HTTP(S) image commands', async t => {
  const { chrome } = fakeChrome(t);
  await importExtension('worker.mjs', 'menu-registration');
  const create = t.mock.method(chrome.contextMenus, 'create');
  await Promise.all(chrome.runtime.onInstalled.fire());
  assert.deepEqual(create.mock.calls.map(({ arguments: [menu] }) => menu), ['png', 'jpg', 'webp', 'copy'].map(id => ({
    id, title: 'menu_' + id, contexts: ['image'], documentUrlPatterns: ['http://*/*', 'https://*/*']
  })));
  const manifest = JSON.parse(await read('manifest.json', extension));
  assert.equal(manifest.version, '0.1.2');
  assert.equal(manifest.host_permissions, undefined);
});

test('I7 a pending signed URL expires on a wakeup alarm without opening the feedback page', async t => {
  const { chrome, alarmTimes } = fakeChrome(t);
  chrome.runtime.sendMessage = async () => ({ error: 'uncertain_access' });
  const { handleImageAction } = await importExtension('worker.mjs', 'job-expiry');
  const url = 'https://img.example/signed.png?token=test';
  const result = await handleImageAction({ menuItemId: 'png', srcUrl: url, pageUrl: 'https://elsewhere.example' }, { id: 70 });
  assert.ok(result.access);
  const key = 'feedback:1';
  const job = (await chrome.storage.session.get(key))[key];
  assert.equal(job.pending.job.source, url);
  assert.equal(alarmTimes.get(key).when, job.expires);
  t.mock.method(Date, 'now', () => job.expires);
  chrome.alarms.onAlarm.fire({ name: key });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await chrome.storage.session.get(key), {});
});

test('the extension explains how it names downloads', async () => {
  const localized = await read('_locales/en/messages.json', extension);
  assert.match(localized, /download names are based on the source URL/iu);
});

test('I9 strips all bidi controls and C0/C1 controls from web and local filenames', async () => {
  const { downloadName } = await importExtension('lib/formats.mjs');
  const { safeFilename } = await importExtension('lib/filename.mjs');
  const name = 'Local\u061c\u200e\u200f\u202e\u2069\u0001\u0085.png';
  assert.equal(downloadName('https://example.test/' + encodeURIComponent(name), 'jpg'), 'Local_______.jpg');
  assert.equal(safeFilename(name, 'jpg'), 'Local_______.jpg');
  assert.equal(await read('../site/filename.mjs'), await read('lib/filename.mjs', extension));
});

test('I10 offscreen rejects non-worker senders and invalid conversion messages before fetching', async t => {
  const { chrome } = fakeChrome(t);
  await importExtension('offscreen.mjs', 'sender-validation');
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('invalid image'));
  const message = {
    target: 'offscreen', type: 'convert', source: 'https://example.test/image.png',
    format: 'png', quality: 90, mode: 'direct'
  };
  const sender = { id: 'unit', url: chrome.runtime.getURL('worker.mjs') };
  const ask = (message, sender) => new Promise(resolve => {
    const [result] = chrome.runtime.onMessage.fire(message, sender, resolve);
    if (result === undefined) resolve(undefined);
  });
  assert.equal(await ask(message, { ...sender, url: chrome.runtime.getURL('other.html') }), undefined);
  for (const change of [
    { format: 'gif' }, { mode: 'session' }, { source: 'file:///image.png' },
    { mode: 'local' }, { extra: true }, { quality: 101 }
  ]) {
    assert.deepEqual(await ask({ ...message, ...change }, sender), { error: 'unreadable' });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('I11 offscreen, settings and feedback restrict resource types to their own needs', async () => {
  const [options, feedback, offscreen, manifest] = await Promise.all(
    ['options.html', 'feedback.html', 'offscreen.html', 'manifest.json'].map(path => read(path, extension))
  );
  for (const page of [options, feedback, offscreen, manifest]) {
    assert.match(page, /default-src 'none'/u);
    assert.match(page, /form-action 'none'/u);
  }
  assert.match(options, /connect-src 'none'/u);
  assert.match(feedback, /connect-src blob:;/u);
  assert.match(offscreen, /img-src blob:;/u);
});

test('I12 a download interrupted after an ID was issued updates open feedback and releases output', async t => {
  const { chrome, feedback, ask, sent, tabs } = fakeChrome(t);
  await importExtension('worker.mjs', 'download-interruption');
  const tab = await chrome.tabs.create({ url: feedback });
  assert.ok(tabs.has(tab.id));
  const url = 'blob:chrome-extension://unit/converted';
  const job = { source: 'https://img.example/selected.png', format: 'png', copy: false };
  const pattern = 'https://img.example:443/*';
  const expires = Date.now() + 60_000;
  await chrome.storage.session.set({ 'feedback:1': { pending: { job, pattern, origin: 'https://img.example' }, expires } });
  chrome.permissions.contains = async () => true;
  await chrome.storage.local.set({ temporaryOrigin: { tabId: 1, pattern, expires, owned: false } });
  chrome.runtime.sendMessage = async message => {
    sent.push(message);
    return message.type === 'convert' ? { url } : {};
  };
  assert.equal((await ask(1, 'grant')).downloadId, 23);
  assert.equal((await ask(1, 'get')).state, undefined);
  chrome.downloads.onChanged.fire({ id: 23, state: { current: 'interrupted' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await ask(1, 'get')).state, 'interrupted');
  assert.ok(sent.some(message => message.type === 'release' && message.url === url));
  assert.deepEqual(await chrome.storage.session.get('download:23'), {});
});

test('I2 closing feedback during a retry releases temporary access before the read finishes', async t => {
  const { chrome, feedback, ask, tabs } = fakeChrome(t);
  await importExtension('worker.mjs', 'close-during-retry');
  const pattern = 'https://img.example:443/*';
  const expires = Date.now() + 60_000;
  const pending = {
    job: { source: 'https://img.example/selected.png', format: 'png', copy: false },
    pattern, origin: 'https://img.example'
  };
  let active = false;
  chrome.permissions.contains = async () => active;
  const remove = t.mock.method(chrome.permissions, 'remove', async () => { active = false; return true; });
  const { id } = await chrome.tabs.create({ url: feedback });
  await chrome.storage.session.set({ ['feedback:' + id]: { pending, expires } });
  assert.deepEqual(await ask(id, 'begin-access'), { request: true });
  active = true;
  const readStarted = Promise.withResolvers();
  const readFinished = Promise.withResolvers();
  chrome.runtime.sendMessage = async () => {
    readStarted.resolve();
    return readFinished.promise;
  };
  const retry = ask(id, 'grant');
  await readStarted.promise;
  tabs.delete(id);
  chrome.tabs.onRemoved.fire(id);
  await new Promise(resolve => setImmediate(resolve));
  const releasedOnClose = !active;
  readFinished.resolve({ error: 'unreadable' });
  await retry;
  assert.ok(releasedOnClose);
  assert.equal(remove.mock.callCount(), 1);
  assert.deepEqual(await chrome.storage.local.get('temporaryOrigin'), {});
});

test('I3 signed HTTP image URLs are rejected before any network request', async t => {
  const { readImage } = await importExtension('lib/read-image.mjs');
  const { sent } = fakeChrome(t);
  const { handleImageAction } = await importExtension('worker.mjs', 'signed-http');
  const url = 'http://img.example/selected.png?signature=private';
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('test'));
  for (const mode of ['direct', 'frame', 'session', 'granted', 'retry']) {
    assert.deepEqual(await readImage(url, mode, 100), { error: 'insecure_source' });
  }
  assert.equal(fetch.mock.callCount(), 0);
  const result = await handleImageAction({ menuItemId: 'png', srcUrl: url }, { id: 70 });
  assert.equal(result.error, 'insecure_source');
  assert.deepEqual(sent, []);
  const manifest = JSON.parse(await read('manifest.json', extension));
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*']);
});

test('I7 the policy distinguishes the five-minute usability deadline from alarm delivery', async () => {
  const policy = await read('../site/privacy.html');
  assert.match(policy, /pending requests expire after five minutes/iu);
  assert.match(policy, /your browser delivers the cleanup alarm, which may be delayed while the device sleeps/iu);
  assert.doesNotMatch(policy, /pending URLs are kept in session storage for up to five minutes/iu);
});

test('I12 feedback reconciles an interruption delivered while the retry reply is pending', async t => {
  const { chrome } = fakeChrome(t);
  chrome.storage.onChanged = { addListener(listener) { this.listener = listener; } };
  chrome.tabs.getCurrent = async () => ({ id: 1 });
  const nodes = new Map(['#heading', '#detail', '#allow', '#cancel', '#copy'].map(id => [id, {
    addEventListener(type, listener) { this[type] = listener; }
  }]));
  const original = globalThis.document;
  globalThis.document = {
    documentElement: {}, querySelectorAll: () => [], querySelector: id => nodes.get(id)
  };
  t.after(() => { globalThis.document = original; });
  let stored = { session: { origin: 'https://img.example' } };
  chrome.runtime.sendMessage = async ({ type }) => {
    if (type === 'get') return stored;
    assert.equal(type, 'session');
    const reply = { downloadId: 23 };
    stored = { ...reply, state: 'interrupted' };
    await chrome.storage.onChanged.listener({ 'feedback:1': {} }, 'session');
    return reply;
  };
  await importExtension('feedback.mjs', 'retry-result-race');
  await nodes.get('#allow').click();
  assert.equal(nodes.get('#heading').textContent, 'download_interrupted');
});

test('I13 the notice gates only the selected HTTPS image and remembers acknowledgement', async t => {
  const { chrome, ask, sent } = fakeChrome(t);
  await chrome.storage.local.remove('refetchAcknowledged');
  const { handleImageAction } = await importExtension('worker.mjs', 'notice');
  chrome.runtime.sendMessage = async message => {
    sent.push(message);
    return { error: 'unreadable' };
  };
  const info = { menuItemId: 'png', srcUrl: 'https://img.example/declined.png' };
  assert.deepEqual(await handleImageAction(info, { id: 70 }), { notice: true });
  assert.deepEqual(sent, []);
  assert.deepEqual(await ask(1, 'cancel'), { cancelled: true });
  assert.equal((await ask(1, 'acknowledge')).error, 'job_missing');
  assert.deepEqual(sent, []);
  assert.deepEqual(await chrome.storage.local.get('refetchAcknowledged'), {});

  const chosen = 'https://img.example/chosen.png?token=selected';
  assert.deepEqual(await handleImageAction({ ...info, srcUrl: chosen }, { id: 70 }), { notice: true });
  assert.equal((await ask(2, 'acknowledge')).error, 'unreadable');
  assert.deepEqual(await chrome.storage.local.get('refetchAcknowledged'), { refetchAcknowledged: true });
  const later = 'https://img.example/later.png';
  assert.equal((await handleImageAction({ ...info, srcUrl: later }, { id: 70 })).error, 'unreadable');
  assert.deepEqual(sent.map(message => message.source), [chosen, later]);
  const disclosure = await read('../site/privacy.html');
  assert.match(disclosure, /download only that selected image again from the site it came from over HTTPS/u);
  assert.match(disclosure, /Nothing is sent to KeenKit\./u);
});

test('I14 expiry keeps an unsettled grant record and retries removal after lost feedback', async t => {
  const { chrome, feedback, ask, tabs, alarmTimes, sent } = fakeChrome(t);
  await importExtension('worker.mjs', 'late-native-grant');
  const pattern = 'https://img.example:443/*';
  const expires = Date.now() + 60_000;
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const { id } = await chrome.tabs.create({ url: feedback });
  const key = 'feedback:' + id;
  await chrome.storage.session.set({ [key]: { pending: { pattern, origin: 'https://img.example' }, expires } });
  let active = false;
  chrome.permissions.contains = async () => active;
  const remove = t.mock.method(chrome.permissions, 'remove', async () => {
    if (remove.mock.callCount() === 0) return false;
    active = false;
    return true;
  });
  assert.deepEqual(await ask(id, 'begin-access'), { request: true });

  t.mock.method(Date, 'now', () => expires);
  chrome.alarms.onAlarm.fire({ name: 'remove-temporary-origin' });
  chrome.alarms.onAlarm.fire({ name: key });
  await tick();
  assert.deepEqual(await chrome.storage.session.get(key), {});
  assert.ok((await chrome.storage.local.get('temporaryOrigin')).temporaryOrigin);
  tabs.delete(id);
  chrome.tabs.onRemoved.fire(id);
  await tick();

  active = true;
  await Promise.all(chrome.permissions.onAdded.fire({ origins: [pattern] }));
  await tick();
  assert.equal(active, true);
  assert.equal(remove.mock.callCount(), 1);
  assert.ok((await chrome.storage.local.get('temporaryOrigin')).temporaryOrigin);
  assert.ok(alarmTimes.has('remove-temporary-origin'));
  chrome.runtime.onStartup.fire();
  await tick();
  assert.equal(active, false);
  assert.deepEqual(await chrome.storage.local.get('temporaryOrigin'), {});
  assert.deepEqual(sent, []);
});

test('I15 SVGs with one specified side derive the other from the viewBox before applying limits', async t => {
  const { preflightImage } = await importExtension('lib/image-limits.mjs');
  const previous = { DOMParser: globalThis.DOMParser, XMLSerializer: globalThis.XMLSerializer };
  t.after(() => Object.assign(globalThis, previous));
  let dimensions;
  globalThis.DOMParser = class {
    parseFromString(markup) {
      dimensions = new Map(Array.from(markup.matchAll(/(width|height|viewBox)="([^"]+)"/gu),
        ([, name, value]) => [name, value]));
      const root = {
        nodeType: 1, localName: 'svg', namespaceURI: 'http://www.w3.org/2000/svg',
        attributes: [...dimensions].map(([name, value]) => ({ name, value })),
        getAttribute: name => dimensions.get(name) ?? null,
        setAttribute: (name, value) => dimensions.set(name, value)
      };
      return { documentElement: root, childNodes: [root],
        createTreeWalker: () => ({ currentNode: root, firstChild: () => null }) };
    }
  };
  globalThis.XMLSerializer = class {
    serializeToString() { return '<svg/>'; }
  };
  const check = (side, viewBox = '0 0 24 12') => preflightImage(
    new Blob([`<svg viewBox="${viewBox}" ${side}/>`], { type: 'image/svg+xml' }), { allowSvg: true }
  );
  for (const [side, expected] of [['width="120"', [120, 60]], ['height="120"', [240, 120]]]) {
    assert.equal((await check(side)).type, 'image/svg+xml');
    assert.deepEqual([dimensions.get('width'), dimensions.get('height')], expected);
  }
  assert.deepEqual(await check('height="100"', '0 0 400 1'), { error: 'too_large' });
});
