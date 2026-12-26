/**
 * How long each side of a recorded call spoke, measured on this Mac from the sound itself: the
 * two sides are kept apart in the file. A tenth of a second counts as speech when it is clearly
 * louder than that side's own silence.
 */
const HEADER_MOST = 4096;

/** Reads an uncompressed 16-bit file with two channels, bit by bit; null when it isn't one. */
export async function talkSeconds(
  file: AsyncIterable<Uint8Array>,
): Promise<{ first: number; second: number } | null> {
  let head: Buffer = Buffer.alloc(0);
  let perTenth = 0;
  let rest: Buffer = Buffer.alloc(0);
  const loud: [number[], number[]] = [[], []];
  let sum: [number, number] = [0, 0];
  let count = 0;
  const take = (bytes: Buffer) => {
    const all = rest.length === 0 ? bytes : Buffer.concat([rest, bytes]);
    let i = 0;
    for (; i + 4 <= all.length; i += 4) {
      sum[0] += all.readInt16LE(i) ** 2;
      sum[1] += all.readInt16LE(i + 2) ** 2;
      if (++count === perTenth) {
        loud[0].push(Math.sqrt(sum[0] / count));
        loud[1].push(Math.sqrt(sum[1] / count));
        sum = [0, 0];
        count = 0;
      }
    }
    rest = all.subarray(i);
  };
  for await (const part of file) {
    if (perTenth > 0) {
      take(Buffer.from(part));
      continue;
    }
    head = Buffer.concat([head, part]);
    const start = dataStart(head);
    if (start === 'more' && head.length < HEADER_MOST) continue;
    if (start === null || start === 'more') return null;
    perTenth = Math.round(start.rate / 10);
    take(head.subarray(start.at));
  }
  if (perTenth === 0) return null;
  return { first: spoken(loud[0]), second: spoken(loud[1]) };
}

/** Where the sound starts in the file, and its samples a second. */
function dataStart(b: Buffer): { at: number; rate: number } | 'more' | null {
  if (b.length < 12) return 'more';
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return null;
  let rate = 0;
  for (let at = 12; ;) {
    if (at + 8 > b.length) return 'more';
    const name = b.toString('latin1', at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (name === 'data') return rate === 0 ? null : { at: at + 8, rate };
    if (name === 'fmt ') {
      if (at + 24 > b.length) return 'more';
      const plain =
        b.readUInt16LE(at + 8) === 1 &&
        b.readUInt16LE(at + 10) === 2 &&
        b.readUInt16LE(at + 22) === 16;
      rate = b.readUInt32LE(at + 12);
      if (!plain || rate < 4000 || rate > 96_000) return null;
    }
    at += 8 + size + (size % 2);
  }
}

function spoken(levels: number[]): number {
  if (levels.length === 0) return 0;
  const quiet = [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 10)] ?? 0;
  const least = Math.max(200, quiet * 3);
  return Math.round(levels.filter((l) => l > least).length / 10);
}
