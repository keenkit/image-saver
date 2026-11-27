# KeenKit Image Saver

Right-click an image in Chrome or Microsoft Edge to save it as PNG, JPG, or WebP, or copy it as PNG. Set your preferred JPG quality in the extension settings.

KeenKit Image Saver is for people who need an image in a different format from the one a page serves. It puts those format choices in the browser’s image menu and converts the image on your device.

For availability, see https://keenkit.app/image-saver/.

## Permissions

| Permission | Why it is used |
| --- | --- |
| `contextMenus` | Adds save and copy commands to the browser’s image menu. |
| `activeTab` | Grants temporary access to the current tab when you choose an image command. |
| `scripting` | Checks the selected image’s frame when needed to identify its origin. |
| `downloads` | Saves converted files and reports download failures. |
| `offscreen` | Decodes and converts images in a local extension document. |
| `storage` | Keeps JPG quality and consent settings, pending jobs, and temporary access cleanup records. |
| `alarms` | Expires pending jobs and retries cleanup of temporary site access. |
| Optional HTTPS site access | Lets you grant access to the selected image’s origin when a retry needs it. |

## Privacy

The extension can request the selected image again over HTTPS from its source. The first refetch asks you to continue, and requests omit credentials by default. You can explicitly retry an eligible same-origin request with your browser session. Conversion runs locally and KeenKit receives no data from it. [Privacy policy](https://keenkit.app/image-saver/privacy)

## Build and test

The checked-in extension files are ready to load. In Chrome or Edge, open the browser’s extensions page, enable developer mode, choose **Load unpacked**, and select `extension/`.

Pack with Python 3.11 or later. The ZIP is written to `dist/`.

```sh
python3 scripts/pack.py extension
```

Run the unit tests with Node.js 24. They require no npm dependencies.

```sh
npm run test:unit
```

For the headless Chromium end-to-end tests, install the development dependency and browser once. Run the suite with `DISPLAY` unset. The fixture servers use OpenSSL.

```sh
npm install
npx playwright install chromium
npm run test:e2e
```

Manual browser checks: use the native right-click image menu, then accept and decline the native site-access prompt on a cross-origin image. With `unzip` installed, you can also run the suite against a local ZIP with `npm run test:e2e -- dist/image-saver-<version>.zip`.

## Verify a store package

Check out the source for the version shown in your installed extension. Give the verifier a downloaded store package or a locally built ZIP.

```sh
python3 scripts/verify_package.py /path/to/package.crx extension
```

The script reads ZIP, CRX2, CRX3, and XPI payloads. It compares the SHA-256 of every extension file and reports missing, extra, and changed files. It lists any recognized store-generated signing metadata it skips. Package signature validation is a separate check performed by the browser.

## License and security

[MIT License](LICENSE). Report security issues privately to support@keenkit.app. See [Security](SECURITY.md).

Written and reviewed by AI agents (OpenAI Codex and Anthropic Claude); every release passes an adversarial review.
