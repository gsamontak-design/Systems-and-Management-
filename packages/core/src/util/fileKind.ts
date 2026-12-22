/** The files people may send in chat: pictures and PDFs. */
export type FileKind = 'png' | 'jpg' | 'gif' | 'webp' | 'pdf';

/** What a file really is, by its first bytes. Twin in packages/relay/src/chatFiles.ts. */
export function fileKind(bytes: Uint8Array): FileKind | null {
  const start = String.fromCharCode(...bytes.subarray(0, 12));
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (start.startsWith('\xff\xd8\xff')) return 'jpg';
  if (/^GIF8[79]a/.test(start)) return 'gif';
  if (start.startsWith('RIFF') && start.slice(8) === 'WEBP') return 'webp';
  return start.startsWith('%PDF-') ? 'pdf' : null;
}
