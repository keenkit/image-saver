// Also passed to scripting.executeScript, so all dependencies are local.
export async function readImage(source, mode, maxBytes, expectedDocument) {
  let response;
  const inFrame = mode === 'frame' || mode === 'session';
  try {
    const image = new URL(source);
    if (image.protocol === 'http:') return { error: 'insecure_source' };
    if (inFrame) {
      const expected = new URL(expectedDocument);
      const here = new URL(location.href);
      expected.hash = '';
      here.hash = '';
      if (expected.href !== here.href || image.origin !== location.origin ||
          (mode === 'session' && image.protocol !== 'https:')) {
        return { error: 'unreadable' };
      }
    }
    response = await fetch(source, {
      credentials: mode === 'session' ? 'same-origin' : 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
      signal: AbortSignal.timeout(12000)
    });
  } catch (error) {
    // A cross-origin fetch can hide its status behind a generic network error.
    return { error: error.name === 'TypeError' && mode === 'direct' ? 'uncertain_access' : 'unreadable' };
  }

  try {
    if (response.type === 'opaqueredirect') return { error: 'redirect' };
    if (!response.ok || Number(response.headers.get('content-length')) > maxBytes) {
      await response.body?.cancel();
      if (response.ok) return { error: 'too_large' };
      if (mode === 'frame' && source.startsWith('https:') && [401, 403].includes(response.status)) {
        return { error: 'session_needed' };
      }
      return { error: 'unreadable' };
    }
    if (!response.body) return { error: 'unreadable' };
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { error: 'too_large' };
      }
      chunks.push(value);
    }

    const blob = new Blob(chunks, { type: response.headers.get('content-type')?.split(';')[0] });
    if (!inFrame) return { blob };
    const dataUrl = await new Promise((resolve, reject) => {
      const file = new FileReader();
      file.onload = () => resolve(file.result);
      file.onerror = () => reject(file.error);
      file.readAsDataURL(blob);
    });
    return { dataUrl };
  } catch {
    return { error: 'unreadable' };
  }
}
