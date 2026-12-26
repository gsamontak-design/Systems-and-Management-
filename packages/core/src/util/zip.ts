import { crc32, inflateRawSync } from 'node:zlib';
import { SamError } from '../errors.js';

/**
 * Reads named parts out of a zip file (Word and Excel files are zips of XML). The file may
 * come from anyone, so everything it says about itself is checked, and what it unpacks to is
 * limited: a tiny file can claim to hold terabytes.
 */
const MAX_PARTS = 5000;
const MAX_UNPACKED = 40 * 1024 * 1024;

const damaged = (cause?: unknown) =>
  new SamError('VALIDATION', 'This file is damaged, or is not what its name says', { cause });

interface Part {
  method: number;
  packed: number;
  offset: number;
}

export interface Zip {
  names: string[];
  /** A part as text, or null when the file has no such part. */
  text: (name: string) => string | null;
  /** A part as it is, for a picture. */
  bytes: (name: string) => Buffer | null;
}

export function openZip(bytes: Buffer): Zip {
  const parts = new Map<string, Part>();
  try {
    // The table of contents is found from the end, before a comment of up to 64 KB.
    const end = bytes.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
    const count = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    if (count > MAX_PARTS) throw damaged();
    for (let i = 0; i < count; i += 1) {
      if (bytes.readUInt32LE(at) !== 0x02014b50) throw damaged();
      if ((bytes.readUInt16LE(at + 8) & 1) === 1) {
        throw new SamError('VALIDATION', 'This file is locked with a password. Save it without.');
      }
      const nameLength = bytes.readUInt16LE(at + 28);
      const name = bytes.toString('utf8', at + 46, at + 46 + nameLength);
      parts.set(name, {
        method: bytes.readUInt16LE(at + 10),
        packed: bytes.readUInt32LE(at + 20),
        offset: bytes.readUInt32LE(at + 42),
      });
      at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
  } catch (cause) {
    throw cause instanceof SamError ? cause : damaged(cause);
  }
  let left = MAX_UNPACKED;
  const read = (name: string): Buffer | null => {
    const p = parts.get(name);
    if (p === undefined) return null;
    try {
      const start =
        p.offset + 30 + bytes.readUInt16LE(p.offset + 26) + bytes.readUInt16LE(p.offset + 28);
      const packed = bytes.subarray(start, start + p.packed);
      if (p.method !== 0 && p.method !== 8) throw damaged();
      const out = p.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: left + 1 });
      left -= out.length;
      if (left < 0) throw new RangeError('too large');
      return out;
    } catch (cause) {
      if (cause instanceof SamError) throw cause;
      if (cause instanceof RangeError) {
        throw new SamError('VALIDATION', 'This file is too large once it is unpacked', { cause });
      }
      throw damaged(cause);
    }
  };
  return {
    names: [...parts.keys()],
    text: (name) => read(name)?.toString('utf8') ?? null,
    bytes: read,
  };
}

/** A zip of a few small files, not packed any smaller. Names are plain letters. */
export function writeZip(parts: Record<string, Buffer>): Buffer {
  const files: Buffer[] = [];
  const contents: Buffer[] = [];
  let at = 0;
  for (const [name, bytes] of Object.entries(parts)) {
    // What the part's own heading and its line in the table of contents have in common.
    const about = Buffer.alloc(26);
    about.writeUInt16LE(20, 0);
    about.writeUInt32LE(0x00210000, 6); // 1 January 1980: the same files make the same zip.
    about.writeUInt32LE(crc32(bytes), 10);
    about.writeUInt32LE(bytes.length, 14);
    about.writeUInt32LE(bytes.length, 18);
    about.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(at, 10);
    const part = Buffer.concat([Buffer.from('PK\x03\x04'), about, Buffer.from(name), bytes]);
    files.push(part);
    contents.push(Buffer.from('PK\x01\x02\x14\x00'), about, place, Buffer.from(name));
    at += part.length;
  }
  const toc = Buffer.concat(contents);
  const count = Object.keys(parts).length;
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(toc.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...files, toc, end]);
}
