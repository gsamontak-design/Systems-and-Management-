/** Pictures and PDFs in website chat. */
export const MAX_CHAT_FILE_BYTES = 5 * 1024 * 1024;

/** What a file really is, by its first bytes. Twin of fileKind in core/util/fileKind.ts. */
export function fileKind(bytes: Uint8Array): string | null {
  const start = String.fromCharCode(...bytes.subarray(0, 12));
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (start.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(start)) return 'gif';
  if (start.startsWith('RIFF') && start.slice(8) === 'WEBP') return 'webp';
  return start.startsWith('%PDF-') ? 'pdf' : null;
}

/** A file's own name, or null when it can't be read. */
export function fileName(header: string | null): string | null {
  try {
    const name = decodeURIComponent(header ?? '').trim();
    return name === '' ? null : name.slice(0, 200);
  } catch {
    return null;
  }
}

/** base64, in pieces so a big file doesn't overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

/** Always a download, never shown as a page, so nothing in a file can run here. */
export function downloadHeaders(name: string): Record<string, string> {
  return {
    'Content-Type': 'application/octet-stream',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    )}`,
  };
}
