import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixture = name => join(root, 'tests', 'fixtures', name);
const inputs = {
  'tile.png': 'image/png', 'ridge.jpg': 'image/jpeg', 'mountain-lake.webp': 'image/webp',
  'hills.svg': 'image/svg+xml', 'swatches.avif': 'image/avif'
};
const images = new Map(await Promise.all(Object.entries(inputs).map(async ([name, type]) => [
  '/' + name, [type, await readFile(fixture(name))]
])));
const statics = new Map(await Promise.all(Object.entries({
  'index.html': 'text/html', 'privacy.html': 'text/html', 'site.css': 'text/css',
  'converter.mjs': 'text/javascript', 'image-limits.mjs': 'text/javascript',
  'filename.mjs': 'text/javascript', 'icon.svg': 'image/svg+xml'
}).map(async ([name, type]) => ['/image-saver/' + name, [type, await readFile(join(root, 'site', name))]])));
const siteCsp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
for (const entry of statics.values()) entry.push({ 'Content-Security-Policy': siteCsp });
statics.set('/image-saver/', statics.get('/image-saver/index.html'));
statics.set('/image-saver/privacy', statics.get('/image-saver/privacy.html'));

const traffic = [];
const held = new Map();
const holdNext = new Set();
const seenVariants = new Set();
const png = images.get('/tile.png');
const webp = images.get('/mountain-lake.webp');
const oversized = Buffer.from(png[1]);
oversized.writeUInt32BE(30_000, 16);

function fixtureServer(create, handler) {
  return create((request, response) => {
    const url = new URL(request.url, (request.socket.encrypted ? 'https://' : 'http://') + request.headers.host);
    traffic.push({ url: url.href, method: request.method, cookie: request.headers.cookie, referrer: request.headers.referer });
    if (['/redirect.png', '/cdn-redirect.png'].includes(url.pathname)) {
      const cors = url.pathname === '/redirect.png' ? { 'Access-Control-Allow-Origin': '*' } : {};
      response.writeHead(302, { Location: '/unexpected.png', 'Cache-Control': 'no-store', ...cors }).end();
      return;
    }
    if (url.pathname === '/private.png' && !request.headers.cookie?.includes('qaSession=local')) {
      response.writeHead(401, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const entry = handler(url);
    if (!entry) {
      response.writeHead(404, { 'Access-Control-Allow-Origin': '*' }).end();
      return;
    }
    const [type, body, headers] = entry;
    const end = () => {
      held.delete(url.href);
      response.writeHead(200, {
        'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers
      }).end(body);
    };
    if (holdNext.delete(url.href)) held.set(url.href, end);
    else end();
  });
}

function listen(server, protocol) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(protocol + '://127.0.0.1:' + server.address().port));
  });
}

function signature(bytes, format) {
  if (format === 'png') {
    assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  } else if (format === 'jpg') {
    assert.deepEqual([...bytes.subarray(0, 3)], [255, 216, 255]);
    assert.deepEqual([...bytes.subarray(-2)], [255, 217]);
  } else {
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
  }
}

async function decoded(page, bytes) {
  return page.evaluate(async data => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)]));
    const { width, height } = bitmap;
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const pixel = [...context.getImageData(0, 0, 1, 1).data];
    bitmap.close();
    return { width, height, pixel };
  }, bytes.toString('base64'));
}

async function until(check, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw new Error(message);
}

const profile = await mkdtemp(join(root, '.qa-profile-'));
const previousTmp = process.env.TMPDIR;
process.env.TMPDIR = profile;
const servers = [];
let context;
let passed = 0;
try {
  const keyPath = join(profile, 'key.pem');
  const certPath = join(profile, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath,
    '-out', certPath, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
  const cert = await readFile(certPath);
  const options = { key: await readFile(keyPath), cert };
  const https = handler => createHttps(options, handler);
  const spki = createPublicKey(cert).export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const cdn = fixtureServer(https, url => {
    if (url.pathname === '/frame') return frameHtml();
    if (url.pathname === '/cors.webp') return [...webp, { 'Access-Control-Allow-Origin': '*' }];
    if (url.pathname === '/cdn.webp') return webp;
    if (url.pathname === '/unexpected.png') return png;
  });
  servers.push(cdn);
  const cdnOrigin = (await listen(cdn, 'https')).replace('127.0.0.1', 'localhost');
  function frameHtml() {
    return ['text/html', `<!doctype html><img id="target" width="160" height="98">
    <script>const data = Uint8Array.from(atob('${png[1].toString('base64')}'), x => x.charCodeAt(0));
      target.src = URL.createObjectURL(new Blob([data], {type: 'image/png'}));</script>`];
  }
  function localPage(url) {
    if (url.pathname === '/frame') return frameHtml();
    if (url.pathname === '/') {
      const key = url.searchParams.get('image') ?? 'tile';
      const sources = {
        cdn: cdnOrigin + '/cdn.webp', cdnRedirect: cdnOrigin + '/cdn-redirect.png',
        cors: cdnOrigin + '/cors.webp', private: '/private.png', signed: '/private.png?signature=qa',
        slow: '/slow.png', tile: '/tile.png', jpg: '/ridge.jpg', webp: '/mountain-lake.webp', svg: '/hills.svg',
        dangerous: '/script.svg', large: '/large.png', redirect: '/redirect.png', missing: '/missing.png',
        widthOnly: '/width-only.svg', heightOnly: '/height-only.svg',
        tricky: '/photo%E2%80%8E%E2%80%AE%01.png', data: 'data:image/png;base64,' + png[1].toString('base64')
      };
      const frame = key === 'sameframe' || key === 'crossframe';
      return ['text/html', `<!doctype html><title>KeenKit Image Saver QA</title>
        <body style="margin:0;background:#eef3f2;color:#14312b;font:18px system-ui;padding:50px 65px">
        <h1 style="font-size:36px;margin:0 0 12px">KeenKit Image Saver</h1>
        <p>Choose a format from the image menu.</p>
        ${frame ? `<iframe style="border:0" src="${key === 'crossframe' ? cdnOrigin : ''}/frame"></iframe>` :
          `<img id="target" src="${sources[key]}" width="300" height="170" alt="Selected image">`}
        <button id="write-text" style="display:block;margin-top:24px" onclick="window.clipboardWritten = navigator.clipboard.writeText('new clipboard contents')">Copy sample text</button>`,
      { 'Set-Cookie': 'qaSession=local; SameSite=Strict; Path=/' }];
    }
    if (url.pathname === '/script.svg') return ['image/svg+xml', Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="/unexpected.png"/></svg>'
    )];
    if (['/width-only.svg', '/height-only.svg'].includes(url.pathname)) {
      const specified = url.pathname === '/width-only.svg' ? 'width' : 'height';
      return ['image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" ${specified}="120" viewBox="0 0 24 12"><rect width="24" height="12" fill="red"/></svg>`];
    }
    if (['/large.png', '/missing.png'].includes(url.pathname)) {
      // Chrome must have a valid displayed image so it offers the native image menu.
      if (!seenVariants.has(url.href)) {
        seenVariants.add(url.href);
        return png;
      }
      return url.pathname === '/large.png' ? [png[0], oversized] : undefined;
    }
    if (['/tricky.png', '/slow.png', '/private.png', '/unexpected.png'].includes(url.pathname) ||
        url.pathname.startsWith('/photo')) return png;
    return statics.get(url.pathname) ?? images.get(url.pathname);
  }
  const host = fixtureServer(https, localPage);
  const insecure = fixtureServer(createHttp, localPage);
  servers.push(host, insecure);
  const origin = await listen(host, 'https');
  const httpOrigin = await listen(insecure, 'http');
  const secondPort = origin.replace('127.0.0.1', 'localhost');

  const releaseExtension = process.argv[2]
    ? join(profile, 'extension')
    : join(root, 'extension');
  if (process.argv[2]) {
    await mkdir(releaseExtension);
    execFileSync('unzip', ['-q', resolve(process.argv[2]), '-d', releaseExtension]);
  }
  const check = async (name, run) => {
    await run();
    console.log('PASS ' + name);
    passed++;
  };

  async function launch(extension, label) {
    const downloads = join(profile, label + '-downloads');
    const userData = join(profile, label + '-chromium');
    await mkdir(join(userData, 'Default'), { recursive: true });
    await mkdir(downloads);
    await writeFile(join(userData, 'Default', 'Preferences'), JSON.stringify({
      download: { default_directory: downloads, prompt_for_download: false }
    }));
    context = await chromium.launchPersistentContext(userData, {
      channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
      downloadsPath: downloads,
      args: [
        `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
        '--disable-dev-shm-usage', `--ignore-certificate-errors-spki-list=${pin}`
      ]
    });
    context.setDefaultTimeout(12000);
    const page = context.pages()[0];
    const protocol = await context.newCDPSession(page);
    await protocol.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: true });
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    return { downloads, page, protocol, worker };
  }

  const release = await launch(releaseExtension, 'release');
  console.log((await release.protocol.send('Browser.getVersion')).product);
  await check('I6 exact release starts with no host grants or automatic scripts', async () => {
    const installed = await release.worker.evaluate(async () => ({
      manifest: chrome.runtime.getManifest(), origins: (await chrome.permissions.getAll()).origins ?? []
    }));
    assert.deepEqual(installed.origins, []);
    assert.equal(installed.manifest.version, '0.1.2');
    assert.equal(installed.manifest.content_scripts, undefined);
    assert.ok(installed.manifest.permissions.includes('activeTab'));
    assert.ok(!installed.manifest.permissions.includes('clipboardWrite'));
    const url = new URL('/options.html', release.worker.url()).href;
    await release.page.goto(url);
    await release.page.getByText('90%', { exact: true }).waitFor();
    await release.page.getByText(/including the Limited Use requirements/u).waitFor();
  });
  await check('I8 exact release displays the optional access scope and Cancel', async () => {
    await release.page.evaluate(async origin => {
      const tab = await chrome.tabs.getCurrent();
      await chrome.storage.session.set({
        ['feedback:' + tab.id]: {
          pending: { origin, pattern: origin + '/*' }, expires: Date.now() + 60_000
        }
      });
    }, cdnOrigin);
    await release.page.goto(new URL('/feedback.html', release.worker.url()).href);
    await release.page.getByRole('heading', { name: 'Retry with site access?' }).waitFor();
    await release.page.getByText(/all paths on this scheme, host, and port/u).waitFor();
    await release.page.getByRole('button', { name: 'Cancel' }).waitFor();
  });
  await context.close();

  // The native menu cannot be invoked headlessly. Enable the same originating-frame
  // reads in a test copy and call the production click handler with its normal data.
  const qaExtension = join(profile, 'qa-extension');
  await cp(releaseExtension, qaExtension, { recursive: true });
  const manifestPath = join(qaExtension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const baseline = [origin + '/*'];
  const cdnPattern = cdnOrigin + '/*';
  manifest.host_permissions = [...baseline, cdnPattern];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const workerPath = join(qaExtension, 'worker.mjs');
  await writeFile(workerPath, await readFile(workerPath, 'utf8') +
    '\nglobalThis.invokeImageAction = handleImageAction;\n');
  const feedbackPath = join(qaExtension, 'feedback.mjs');
  await writeFile(feedbackPath, 'chrome.permissions.request = request => window.testSiteAccess(request);\n' +
    await readFile(feedbackPath, 'utf8'));
  const { downloads, page, protocol, worker } = await launch(qaExtension, 'qa');
  const extensionOrigin = 'chrome-extension://' + new URL(worker.url()).hostname;
  const extensionId = new URL(worker.url()).hostname;
  const feedbackURL = extensionOrigin + '/feedback.html';
  const permissions = () => worker.evaluate(async () => (await chrome.permissions.getAll()).origins ?? []);
  const initialGrants = baseline;
  const errors = [];
  const observe = page => page.on('pageerror', error => errors.push(error.message));
  context.on('page', observe);
  observe(page);

  const permissionCalls = [];
  let consent = false;
  const management = await context.newPage();
  await management.goto('chrome://extensions/');
  await management.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));

  async function changeChromeSiteAccess(method, pattern) {
    await management.evaluate(({ extensionId, method, pattern }) =>
      new Promise((resolve, reject) => {
        chrome.developerPrivate[method](extensionId, pattern, () => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else resolve();
        });
      }), { extensionId, method, pattern });
  }

  await management.evaluate(extensionId =>
    chrome.developerPrivate.updateExtensionConfiguration({ extensionId, hostAccess: 'ON_SPECIFIC_SITES' }), extensionId);
  for (const pattern of baseline) await changeChromeSiteAccess('addHostPermission', pattern);
  assert.deepEqual([...await permissions()].sort(), initialGrants);

  await context.exposeBinding('testSiteAccess', async ({ page }, request) => {
    assert.equal(page.url(), feedbackURL);
    permissionCalls.push(request);
    if (!consent) return false;
    assert.deepEqual(request, { origins: [cdnPattern] });
    await changeChromeSiteAccess('addHostPermission', cdnPattern);
    return true;
  });
  // QA hosts are required declarations with per-site access withheld. Substitute
  // Chrome's test-profile site-access controls for removing a required host.
  await worker.evaluate(() => {
    chrome.permissions.remove = request => new Promise(resolve => {
      globalThis.testRemove = { request, resolve };
    });
  });

  async function finishRemoval(pattern) {
    const request = await until(() => worker.evaluate(() => globalThis.testRemove?.request),
      'No permission removal was requested');
    assert.deepEqual(request, { origins: [pattern] });
    await changeChromeSiteAccess('removeHostPermission', pattern);
    await worker.evaluate(() => {
      globalThis.testRemove.resolve(true);
      delete globalThis.testRemove;
    });
  }

  async function load(key, base = origin) {
    await page.goto(base + '/?image=' + key);
    const image = key.endsWith('frame') ? page.frameLocator('iframe').locator('#target') : page.locator('#target');
    await image.evaluate(image => image.decode());
    return image;
  }

  async function menu(image, choice = 0) {
    const { srcUrl, documentUrl, topLevel } = await image.evaluate(image => ({
      srcUrl: image.currentSrc, documentUrl: location.href, topLevel: window === top
    }));
    const pageUrl = page.url();
    return worker.evaluate(async ({ srcUrl, documentUrl, topLevel, pageUrl, choice }) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      const frames = topLevel ? [] : await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true }, func: () => location.href
      });
      const frameId = topLevel ? 0 : (frames.find(frame => frame.result === documentUrl)?.frameId ?? -1);
      return globalThis.invokeImageAction({
        menuItemId: ['png', 'jpg', 'webp', 'copy'][choice],
        srcUrl, pageUrl, frameId, ...(topLevel ? {} : { frameUrl: documentUrl })
      }, tab);
    }, { srcUrl, documentUrl, topLevel, pageUrl, choice });
  }

  async function feedback(operation) {
    const opened = context.waitForEvent('page');
    const action = operation();
    action.catch(() => {}); // Still awaited by the scenario after feedback opens.
    // A copy action opens feedback before its network request completes.
    const tab = await opened;
    await tab.waitForURL(feedbackURL);
    return { tab, action };
  }

  async function complete(name, format, dimensions) {
    const item = await until(async () => (await worker.evaluate(() => chrome.downloads.search({ state: 'complete' })))
      .find(download => download.filename.split('/').at(-1) === name), 'Missing extension download ' + name);
    const bytes = await readFile(item.filename);
    signature(bytes, format);
    const { width, height, pixel } = await decoded(page, bytes);
    assert.deepEqual([width, height], dimensions);
    return { bytes, pixel };
  }

  const optionsPage = await context.newPage();
  await optionsPage.goto(extensionOrigin + '/options.html');
  await optionsPage.waitForFunction(() => document.querySelector('#value').textContent === '90%');
  const slider = optionsPage.getByRole('slider', { name: 'JPG quality' });
  async function quality(value) {
    await slider.fill(String(value));
    await optionsPage.getByRole('button', { name: 'Save settings' }).click();
    await optionsPage.getByRole('status').filter({ hasText: 'Settings saved.' }).waitFor();
    await optionsPage.reload();
    await optionsPage.waitForFunction(value => document.querySelector('#quality').value === value, String(value));
  }

  await check('I13 first refetch waits for the notice and Cancel sends no request', async () => {
    const notice = 'To convert this image, KeenKit downloads it again from the site it came from. Nothing is sent to KeenKit.';
    const first = await load('tile');
    traffic.length = 0;
    const { tab: declined, action: declining } = await feedback(() => menu(first));
    await declining;
    await declined.getByText(notice, { exact: true }).waitFor();
    assert.deepEqual(traffic, []);
    await declined.getByRole('button', { name: 'Cancel' }).click();
    await declined.getByRole('heading', { name: 'Request cancelled' }).waitFor();
    assert.deepEqual(traffic, []);
    await declined.close();

    const selected = await load('cors');
    traffic.length = 0;
    const { tab: accepted, action: accepting } = await feedback(() => menu(selected, 2));
    await accepting;
    await accepted.getByText(notice, { exact: true }).waitFor();
    assert.deepEqual(traffic, []);
    await accepted.getByRole('button', { name: 'Continue' }).click();
    await accepted.getByRole('heading', { name: 'Download complete.' }).waitFor();
    await complete('cors.webp', 'webp', [840, 480]);
    assert.deepEqual(traffic.map(entry => entry.url), [cdnOrigin + '/cors.webp']);
    await accepted.close();
  });

  await check('I6 production handler targets the selected page or frame', async () => {
    assert.deepEqual([...await permissions()].sort(), initialGrants);
    await menu(await load('tile'));
    await complete('tile.png', 'png', [36, 22]);
    const image = await load('private');
    traffic.length = 0;
    const { tab: session, action: sessionAction } = await feedback(() => menu(image));
    await sessionAction;
    await session.getByRole('heading', { name: 'Retry with your signed-in session?' }).waitFor();
    assert.deepEqual(traffic.map(({ url, cookie, referrer }) => [url, cookie, referrer]),
      [[origin + '/private.png', undefined, undefined]]);
    await session.getByRole('button', { name: 'Retry using my session' }).click();
    await session.getByRole('heading', { name: 'Download complete.' }).waitFor();
    await complete('private.png', 'png', [36, 22]);
    assert.deepEqual(traffic.map(({ url, method, cookie, referrer }) => [url, method, cookie, referrer]), [
      [origin + '/private.png', 'GET', undefined, undefined],
      [origin + '/private.png', 'GET', 'qaSession=local', undefined]
    ]);
    await session.close();
    await menu(await load('sameframe'));
    await complete('image.png', 'png', [36, 22]);
    const crossFrame = await load('crossframe');
    const { tab: failed, action: failedAction } = await feedback(() => menu(crossFrame));
    await failedAction;
    await failed.getByRole('status').filter({ hasText: 'This temporary image could not be read.' }).waitFor();
    await failed.close();
    assert.deepEqual([...await permissions()].sort(), initialGrants);
  });

  await check('I3 signed HTTP URLs stay local and HTTPS CORS reads omit referrers and cookies', async () => {
    const httpImage = await load('signed', httpOrigin);
    traffic.length = 0;
    const { tab: rejected, action: rejectedAction } = await feedback(() => menu(httpImage));
    await rejectedAction;
    await rejected.getByRole('heading', { name: 'Image unavailable' }).waitFor();
    await rejected.getByRole('status').filter({ hasText: 'Image Saver can only download images again over HTTPS.' }).waitFor();
    assert.deepEqual(traffic, []);
    assert.equal(await rejected.getByRole('button', { name: 'Retry using my session' }).isVisible(), false);
    await rejected.close();
    const cors = await load('cors');
    traffic.length = 0;
    await menu(cors, 1);
    await complete('cors.jpg', 'jpg', [840, 480]);
    assert.deepEqual(traffic, [{ url: cdnOrigin + '/cors.webp', method: 'GET', cookie: undefined, referrer: undefined }]);
  });

  await check('I15 rasterized SVGs retain the viewBox ratio with either side specified', async () => {
    await menu(await load('widthOnly'));
    await complete('width-only.png', 'png', [120, 60]);
    await menu(await load('heightOnly'));
    await complete('height-only.png', 'png', [240, 120]);
  });

  await check('I2 stubbed consent, exact origin, real retry and removal, and redirects', async () => {
    const redirectedImage = await load('redirect');
    traffic.length = 0;
    const { tab: redirect, action: redirectAction } = await feedback(() => menu(redirectedImage));
    await redirectAction;
    await redirect.getByRole('status').filter({ hasText: 'Image Saver did not follow it.' }).waitFor();
    assert.deepEqual(traffic.map(entry => entry.url), [origin + '/redirect.png']);
    assert.equal(await redirect.getByRole('button', { name: 'Allow site access and retry' }).isVisible(), false);
    await redirect.close();

    const image = await load('cdn');
    traffic.length = 0;
    const { tab: access, action: accessAction } = await feedback(() => menu(image, 2));
    await accessAction;
    await access.getByRole('heading', { name: 'Retry with site access?' }).waitFor();
    await access.getByText(cdnOrigin, { exact: false }).waitFor();
    const allow = access.getByRole('button', { name: 'Allow site access and retry' });
    assert.ok(await access.getByRole('button', { name: 'Cancel' }).isVisible());
    assert.deepEqual([...await permissions()].sort(), initialGrants);
    await allow.click();
    await access.getByRole('status').filter({ hasText: 'Site access was declined.' }).waitFor();
    assert.deepEqual([...await permissions()].sort(), initialGrants);

    consent = true;
    holdNext.add(cdnOrigin + '/cdn.webp');
    await allow.click();
    await until(() => held.has(cdnOrigin + '/cdn.webp'), 'The accepted retry did not start a request');
    const matching = cdnOrigin + '/*';
    assert.deepEqual(permissionCalls, [{ origins: [matching] }, { origins: [matching] }]);
    assert.deepEqual([...await permissions()].sort(), [...initialGrants, matching].sort());
    assert.equal(await worker.evaluate(url => chrome.permissions.contains({ origins: [url] }), secondPort + '/*'), false);
    assert.deepEqual(traffic.map(({ url, cookie, referrer }) => [url, cookie, referrer]),
      [[cdnOrigin + '/cdn.webp', undefined, undefined], [cdnOrigin + '/cdn.webp', undefined, undefined]]);
    held.get(cdnOrigin + '/cdn.webp')();
    await finishRemoval(cdnPattern);
    await access.getByRole('heading', { name: 'Download complete.' }).waitFor();
    await complete('cdn.webp', 'webp', [840, 480]);
    assert.deepEqual([...await permissions()].sort(), initialGrants);
    assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get('temporaryOrigin')), {});
    await access.close();

    const imageRedirect = await load('cdnRedirect');
    traffic.length = 0;
    const { tab: redirectedRetry, action } = await feedback(() => menu(imageRedirect));
    await action;
    await redirectedRetry.getByRole('button', { name: 'Allow site access and retry' }).click();
    await finishRemoval(cdnPattern);
    await redirectedRetry.getByRole('status').filter({ hasText: 'Image Saver did not follow it.' }).waitFor();
    assert.deepEqual(traffic.map(({ url }) => url), Array(2).fill(cdnOrigin + '/cdn-redirect.png'));
    assert.deepEqual([...await permissions()].sort(), initialGrants);
    await redirectedRetry.close();
  });

  await check('I4 serialized reads, oversized dimensions and restricted SVG', async () => {
    const slow = await load('slow');
    holdNext.add(origin + '/slow.png');
    const { tab: copyPage, action: copyPageAction } = await feedback(() => menu(slow, 3));
    await copyPage.getByRole('heading', { name: 'Preparing image…' }).waitFor();
    await until(() => held.has(origin + '/slow.png'), 'Slow request did not reach the fixture');
    const second = page.locator('#target');
    await second.evaluate(async (image, url) => { image.src = url; await image.decode(); }, origin + '/tile.png');
    traffic.length = 0;
    const { tab: blocked, action: blockedAction } = await feedback(() => menu(second));
    await blockedAction;
    await blocked.getByRole('status').filter({ hasText: 'Image Saver is preparing another image.' }).waitFor();
    assert.deepEqual(traffic, []);
    await blocked.close();
    held.get(origin + '/slow.png')();
    await copyPage.getByRole('button', { name: 'Copy PNG' }).waitFor();
    await copyPageAction;
    await copyPage.close();

    const large = await load('large');
    const { tab: largePage, action: largePageAction } = await feedback(() => menu(large));
    await largePageAction;
    await largePage.getByRole('status').filter({ hasText: '24 megapixel limits' }).waitFor();
    await largePage.close();
    const svg = await load('dangerous');
    traffic.length = 0;
    const { tab: unsupported, action: unsupportedAction } = await feedback(() => menu(svg));
    await unsupportedAction;
    await unsupported.getByRole('status').filter({ hasText: 'unsupported format or SVG feature' }).waitFor();
    assert.deepEqual(traffic.map(entry => entry.url), [origin + '/script.svg']);
    await unsupported.close();
  });

  await check('I5 ready tab preserves a newer clipboard entry and copies on a fresh click', async () => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const image = await load('slow');
    holdNext.add(origin + '/slow.png');
    const { tab: copyPage, action: copyPageAction } = await feedback(() => menu(image, 3));
    await copyPage.getByRole('heading', { name: 'Preparing image…' }).waitFor();
    await until(() => held.has(origin + '/slow.png'), 'Slow copy request did not reach the fixture');
    await page.bringToFront();
    await page.locator('#write-text').click();
    await page.evaluate(() => window.clipboardWritten);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'new clipboard contents');
    held.get(origin + '/slow.png')();
    await copyPage.getByRole('button', { name: 'Copy PNG' }).waitFor();
    await copyPageAction;
    const actual = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab.url;
    });
    assert.equal(actual, page.url());
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'new clipboard contents');
    await copyPage.bringToFront();
    await copyPage.getByRole('button', { name: 'Copy PNG' }).click();
    await copyPage.getByRole('status').filter({ hasText: 'Image copied as PNG.' }).waitFor();
    await copyPage.close();
    await page.bringToFront();
    const clipboard = await page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return new Uint8Array(await (await item.getType('image/png')).arrayBuffer()).toBase64();
    });
    assert.deepEqual(await decoded(page, Buffer.from(clipboard, 'base64')), { width: 36, height: 22, pixel: [0, 0, 0, 0] });
  });

  await check('I5 allowing site access prepares a PNG without writing to the clipboard', async () => {
    const image = await load('cdn');
    await page.bringToFront();
    await page.locator('#write-text').click();
    await page.evaluate(() => window.clipboardWritten);
    const { tab, action } = await feedback(() => menu(image, 3));
    await action;
    await tab.getByRole('button', { name: 'Allow site access and retry' }).click();
    await finishRemoval(cdnPattern);
    const copy = tab.getByRole('button', { name: 'Copy PNG' });
    await copy.waitFor();
    await page.bringToFront();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'new clipboard contents');
    await tab.bringToFront();
    await copy.click();
    await tab.getByRole('status').filter({ hasText: 'Image copied as PNG.' }).waitFor();
    await tab.close();
  });

  await check('I7 feedback navigation and Cancel purge pending URLs', async () => {
    const image = await load('cdn');
    for (const leave of [tab => tab.goto(secondPort + '/image-saver/'), tab => tab.getByRole('button', { name: 'Cancel' }).click()]) {
      const { tab: tab, action: tabAction } = await feedback(() => menu(image));
    await tabAction;
      await tab.getByRole('heading', { name: 'Retry with site access?' }).waitFor();
      await leave(tab);
      await until(async () => !JSON.stringify(await worker.evaluate(() => chrome.storage.session.get(null))).includes('/cdn.webp'), 'Pending URL was retained');
      await tab.close();
    }
  });

  await check('I11 tightened CSP permits image SVG, data and blob and blocks feedback network', async () => {
    await menu(await load('svg'));
    await complete('hills.png', 'png', [58, 32]);
    await menu(await load('data'), 2);
    await complete('image.webp', 'webp', [36, 22]);
    const bad = await load('missing');
    const { tab: tab, action: tabAction } = await feedback(() => menu(bad));
    await tabAction;
    await tab.getByRole('heading', { name: 'Image unavailable' }).waitFor();
    const target = origin + '/unexpected.png';
    traffic.length = 0;
    const blocked = await tab.evaluate(url => fetch(url).then(() => false, () => true), target);
    assert.ok(blocked);
    assert.deepEqual(traffic, []);
    await tab.close();
  });

  await check('I8/I9 source-derived and browser-displayed filenames', async () => {
    await menu(await load('webp'));
    await complete('mountain-lake.png', 'png', [840, 480]);
    await menu(await load('tricky'));
    await complete('photo___.png', 'png', [36, 22]);
    await quality(28);
    await menu(await load('tile'), 1);
    const first = await complete('tile.jpg', 'jpg', [36, 22]);
    assert.ok(first.pixel.every(channel => channel > 240));
    await quality(95);
    await menu(await load('tile'), 1);
    const second = await complete('tile (1).jpg', 'jpg', [36, 22]);
    assert.ok(second.bytes.length > first.bytes.length);
    await menu(await load('jpg'), 2);
    await complete('ridge.webp', 'webp', [41, 23]);
  });

  await check('I1/I4/I9 companion converter formats, local preview, safe filenames and policy link', async () => {
    await protocol.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
    await page.goto(origin + '/image-saver/');
    await page.waitForLoadState('networkidle');
    const file = page.getByLabel('Choose image');
    const output = page.getByRole('button', { name: 'Convert and download' });
    assert.equal(await output.isDisabled(), true);
    traffic.length = 0;
    for (const [name, format, dimensions] of [
      ['mountain-lake.webp', 'jpg', [840, 480]], ['swatches.avif', 'png', [34, 26]],
      ['tile.png', 'webp', [36, 22]], ['ridge.jpg', 'png', [41, 23]]
    ]) {
      await file.setInputFiles(fixture(name));
      await page.getByText(`${dimensions[0]} × ${dimensions[1]} px`).waitFor();
      assert.equal(await page.locator('#preview').evaluate(canvas => canvas.width), Math.min(800, dimensions[0]));
      const label = format === 'webp' ? 'WebP' : format.toUpperCase();
      await page.getByRole('radio', { name: label, exact: true }).check();
      const [download] = await Promise.all([page.waitForEvent('download'), output.click()]);
      assert.equal(download.suggestedFilename(), name.replace(/\.[^.]+$/, '.' + format));
      const bytes = await readFile(await download.path());
      signature(bytes, format);
      const { width, height } = await decoded(page, bytes);
      assert.deepEqual([width, height], dimensions);
    }
    await file.setInputFiles({ name: 'Local\u061c\u200f\u202e\u0001.png', mimeType: 'image/png', buffer: png[1] });
    await page.getByText('36 × 22 px').waitFor();
    const [download] = await Promise.all([page.waitForEvent('download'), output.click()]);
    assert.equal(download.suggestedFilename(), 'Local____.png');
    const oversizedSelected = { name: 'large.png', mimeType: 'image/png', buffer: oversized };
    await page.evaluate(() => { window.createImageBitmap = () => { throw new Error('Unexpected decode'); }; });
    await file.setInputFiles(oversizedSelected);
    await page.getByRole('status').filter({ hasText: 'Choose an image with at most 24 megapixels' }).waitFor();
    await file.setInputFiles(fixture('hills.svg'));
    await page.getByRole('status').filter({ hasText: 'Choose a WebP, still AVIF, PNG, or JPG image.' }).waitFor();
    assert.equal(await output.isDisabled(), true);
    assert.deepEqual(traffic, [], 'Converting files makes no server requests');
    await page.setViewportSize({ width: 375, height: 812 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    assert.equal(page.url(), origin + '/image-saver/privacy');
    await page.getByRole('heading', { name: 'Privacy policy' }).waitFor();
    assert.match(await page.locator('main').innerText(), /Limited Use requirements/);
  });
  assert.deepEqual(errors, []);
  console.log(`${passed} end-to-end scenarios passed`);
} finally {
  for (const end of held.values()) end();
  await context?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(profile, { recursive: true, force: true });
}
