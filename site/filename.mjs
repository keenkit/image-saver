const imageExtension = /\.(?:apng|avif|bmp|gif|heic|heif|ico|jpe?g|jxl|jfif|png|svgz?|tiff?|webp)$/iu;
const reservedFile = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export function safeFilename(basename, format) {
  let stem = basename.normalize('NFC')
    .replace(/[\p{Bidi_Control}\p{Cc}<>:"/\\|?*]/gu, '_')
    .replace(imageExtension, '')
    .replace(/^[.\s]+|[.\s]+$/gu, '');
  stem = Array.from(stem).slice(0, 56).join('').replace(/[.\s]+$/gu, '');
  if (!stem) stem = 'image';
  if (reservedFile.test(stem)) stem = '_' + stem;
  return `${stem}.${format}`;
}
