/** The column number, from 0, of a spreadsheet cell such as "B12"; -1 when it is not one. */
export function columnIndex(cell: string): number {
  const letters = /^([A-Z]{1,3})\d+$/.exec(cell)?.[1];
  if (letters === undefined) return -1;
  const n = letters.split('').reduce((sum, c) => sum * 26 + c.charCodeAt(0) - 64, 0) - 1;
  return n > 16_383 ? -1 : n;
}
