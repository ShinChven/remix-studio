const IMAGE_SIGNATURES: Array<{ type: string; ext: string; test: (b: Uint8Array) => boolean }> = [
  { type: 'image/png', ext: 'png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/gif', ext: 'gif', test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
  {
    type: 'image/webp',
    ext: 'webp',
    test: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  },
  { type: 'image/bmp', ext: 'bmp', test: (b) => b[0] === 0x42 && b[1] === 0x4d },
];

const EXTENSION_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
};

/**
 * Give a file its image MIME type when the source left it blank or generic. Keyboard and
 * clipboard sources on Android (Gboard's clipboard, image keyboards) often hand over files
 * typed as `''` or `application/octet-stream`; the extension or the leading bytes say what
 * they really are. Returns the file unchanged when it already has an image type, and null when
 * it is not an image.
 */
export async function asImageFile(file: File): Promise<File | null> {
  if (file.type.startsWith('image/')) return file;
  if (file.type && file.type !== 'application/octet-stream') return null;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  let type = EXTENSION_TYPES[ext];
  let extension = ext;
  if (!type) {
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    const match = IMAGE_SIGNATURES.find((sig) => sig.test(head));
    if (!match) return null;
    type = match.type;
    extension = match.ext;
  }
  const name = file.name && file.name.includes('.') ? file.name : `pasted-image.${extension}`;
  return new File([file], name, { type, lastModified: file.lastModified });
}

/** Every file a DataTransfer carries, from both `items` and `files`, without duplicates. */
function dataTransferFiles(data: DataTransfer): File[] {
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  for (const file of Array.from(data.files ?? [])) {
    if (!files.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified)) files.push(file);
  }
  return files;
}

/** An image source a paste carries as markup or text instead of a file: a data: or blob: URL. */
function inlineImageSource(data: DataTransfer): string | null {
  const html = data.getData('text/html');
  if (html) {
    const src = new DOMParser().parseFromString(html, 'text/html').querySelector('img')?.getAttribute('src');
    if (src && /^(data:image\/|blob:)/i.test(src)) return src;
  }
  const text = data.getData('text/plain').trim();
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(text)) return text;
  return null;
}

/**
 * Whether a paste or input DataTransfer may carry an image. Synchronous, so a handler can decide
 * to `preventDefault()` before reading the image itself.
 */
export function mayCarryImage(data: DataTransfer | null | undefined): data is DataTransfer {
  if (!data) return false;
  if (Array.from(data.items ?? []).some((item) => item.kind === 'file')) return true;
  if ((data.files?.length ?? 0) > 0) return true;
  return inlineImageSource(data) !== null;
}

/**
 * The images in a paste or input DataTransfer. Files come first; when there are none, an inline
 * image (an `<img>` with a data: or blob: source, or a bare data:image URL) is read into a file.
 * Read everything synchronously needed before the first await: a DataTransfer empties once its
 * event has finished dispatching.
 */
export async function imagesFromDataTransfer(data: DataTransfer): Promise<File[]> {
  const files = dataTransferFiles(data);
  const inline = files.length === 0 ? inlineImageSource(data) : null;
  if (files.length > 0) {
    const images = await Promise.all(files.map(asImageFile));
    return images.filter((f): f is File => f !== null);
  }
  if (!inline) return [];
  try {
    const blob = await (await fetch(inline)).blob();
    const image = await asImageFile(new File([blob], 'pasted-image', { type: blob.type }));
    return image ? [image] : [];
  } catch {
    return [];
  }
}
