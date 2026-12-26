/**
 * A QR code of a text, drawn here so it goes to no other service. Versions 1 to 13 at level M:
 * up to 331 bytes, which any SAM address and the largest code to pay a bank transfer fit in.
 */
/** For versions 1 to 13: all codewords, correction codewords in each block, blocks. */
const SIZES = [
  [26, 10, 1],
  [44, 16, 1],
  [70, 26, 1],
  [100, 18, 2],
  [134, 24, 2],
  [172, 16, 4],
  [196, 18, 4],
  [242, 22, 4],
  [292, 22, 5],
  [346, 26, 5],
  [404, 30, 5],
  [466, 22, 8],
  [532, 22, 9],
] as const;
/** From version 10 the length takes two bytes. */
const LONG = 10;

const EXP: number[] = [];
for (let i = 0, x = 1; i < 255; i++) {
  EXP.push(x);
  x = x < 128 ? x * 2 : (x * 2) ^ 0x11d;
}
const times = (a: number, b: number) =>
  a === 0 || b === 0 ? 0 : (EXP[(EXP.indexOf(a) + EXP.indexOf(b)) % 255] ?? 0);

function correction(data: number[], n: number): number[] {
  let divisor = [1];
  for (let i = 0; i < n; i++) {
    const root = EXP[i] ?? 0;
    divisor = [...divisor, 0].map((c, j) => c ^ times(divisor[j - 1] ?? 0, root));
  }
  const rest = [...data, ...Array<number>(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const lead = rest[i] ?? 0;
    divisor.forEach((d, j) => {
      rest[i + j] = (rest[i + j] ?? 0) ^ times(d, lead);
    });
  }
  return rest.slice(data.length);
}

/** Rows of dark (true) and light squares, or null when the text is too long. */
export function qr(text: string): boolean[][] | null {
  const bytes = [...new TextEncoder().encode(text)];
  const version =
    SIZES.findIndex(
      ([all, ec, blocks], i) => bytes.length + (i + 1 < LONG ? 2 : 3) <= all - ec * blocks,
    ) + 1;
  const sizes = SIZES[version - 1];
  if (sizes === undefined) return null;
  const [all, ec, blocks] = sizes;
  const room = all - ec * blocks;

  // Byte mode, the length, the bytes, the end, then the filling.
  let bits = '0100' + bytes.length.toString(2).padStart(version < LONG ? 8 : 16, '0');
  bits += bytes.map((b) => b.toString(2).padStart(8, '0')).join('') + '0000';
  const data = (bits.match(/.{8}/g) ?? []).map((b) => Number.parseInt(b, 2));
  for (let i = 0; data.length < room; i++) data.push(i % 2 === 0 ? 0xec : 0x11);
  // When it doesn't divide evenly, the last blocks are one longer.
  const each = Math.floor(room / blocks);
  const short = blocks - (room % blocks);
  const start = (b: number) => b * each + Math.max(0, b - short);
  const parts = Array.from({ length: blocks }, (_, b) => data.slice(start(b), start(b + 1)));
  const checks = parts.map((p) => correction(p, ec));
  const mixed = [parts, checks].flatMap((group) =>
    (group.at(-1) ?? []).flatMap((_, i) => group.flatMap((p) => p[i] ?? [])),
  );
  const stream = mixed.map((b) => b.toString(2).padStart(8, '0')).join('');

  const size = 17 + 4 * version;
  const grid: (boolean | null)[][] = Array.from({ length: size }, () =>
    Array<boolean | null>(size).fill(null),
  );
  const put = (r: number, c: number, dark: boolean) => {
    const row = grid[r];
    if (row !== undefined && c >= 0 && c < size) row[c] = dark;
  };
  for (let i = 0; i < size; i++) {
    put(6, i, i % 2 === 0);
    put(i, 6, i % 2 === 0);
  }
  /** Squares within squares around a centre: dark except at the given distances. */
  const eye = (r: number, c: number, reach: number, light: number[]) => {
    for (let y = -reach; y <= reach; y++)
      for (let x = -reach; x <= reach; x++)
        put(r + y, c + x, !light.includes(Math.max(Math.abs(x), Math.abs(y))));
  };
  if (version > 1) eye(size - 7, size - 7, 2, [1]);
  if (version > 6) {
    const middle = (size - 1) / 2;
    for (const [r, c] of [
      [6, middle],
      [middle, 6],
      [middle, middle],
      [middle, size - 7],
      [size - 7, middle],
    ] as const) {
      eye(r, c, 2, [1]);
    }
    // The version itself, with its own correction, twice.
    let rest = version << 12;
    for (let i = 17; i >= 12; i--) if ((rest >> i) & 1) rest ^= 0x1f25 << (i - 12);
    for (let i = 0; i < 18; i++) {
      const dark = ((((version << 12) | rest) >> i) & 1) === 1;
      const [a, b] = [Math.floor(i / 3), size - 11 + (i % 3)];
      put(a, b, dark);
      put(b, a, dark);
    }
  }
  eye(3, 3, 4, [2, 4]);
  eye(3, size - 4, 4, [2, 4]);
  eye(size - 4, 3, 4, [2, 4]);
  // Level M with pattern 0, with its own correction, twice.
  const format = 0b101010000010010;
  for (let i = 0; i < 15; i++) {
    const dark = ((format >> i) & 1) === 1;
    put(i < 6 ? i : i < 8 ? i + 1 : size - 15 + i, 8, dark);
    put(8, i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i, dark);
  }
  put(size - 8, 8, true);

  let n = 0;
  for (let right = size - 1; right > 0; right -= right === 8 ? 3 : 2) {
    const up = ((size - 1 - (right < 7 ? right + 1 : right)) / 2) % 2 === 0;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) {
        if (grid[r]?.[c] !== null) continue;
        put(r, c, (stream[n++] === '1') !== ((r + c) % 2 === 0));
      }
    }
  }
  return grid.map((row) => row.map((v) => v === true));
}
