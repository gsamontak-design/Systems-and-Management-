import { expect, it } from 'vitest';
import { fileKind } from '../src/util/fileKind.js';

const b = (...parts: (string | number[])[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === 'string' ? Array.from(p).map((c) => c.charCodeAt(0)) : p)),
  );

it('knows a file by its first bytes', () => {
  expect(fileKind(b([0x89], 'PNG\r\n', [0x1a], '\n', [0, 0]))).toBe('png');
  expect(fileKind(b([0xff, 0xd8, 0xff, 0xe0, 1]))).toBe('jpg');
  expect(fileKind(b('GIF89a', [1, 2]))).toBe('gif');
  expect(fileKind(b('GIF87a', [1, 2]))).toBe('gif');
  expect(fileKind(b('RIFF', [1, 2, 3, 4], 'WEBPVP8 '))).toBe('webp');
  expect(fileKind(b('%PDF-1.7\n'))).toBe('pdf');
});

it('refuses everything else', () => {
  expect(fileKind(b())).toBeNull();
  expect(fileKind(b('PNG'))).toBeNull();
  expect(fileKind(b('RIFF', [1, 2, 3, 4], 'WAVEfmt '))).toBeNull();
  expect(fileKind(b('MZ', [0x90, 0]))).toBeNull();
  expect(fileKind(b('PK', [3, 4]))).toBeNull();
  expect(fileKind(b('<svg onload=alert(1)>'))).toBeNull();
  expect(fileKind(b(' %PDF-1.7'))).toBeNull();
  expect(fileKind(b([0xff, 0xd8]))).toBeNull();
});
