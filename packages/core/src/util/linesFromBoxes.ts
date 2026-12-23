/**
 * The lines of text in a picture, top first, from the pieces found on it. `y` is a piece's
 * bottom edge, measured from the bottom of the picture; pieces at about the same height are
 * one line ("TOTAL" on the left, the amount on the right).
 */
export function linesFromBoxes(
  boxes: readonly { text: string; x: number; y: number; h: number }[],
): string[] {
  const middle = (b: { y: number; h: number }) => b.y + b.h / 2;
  const lines: (typeof boxes)[number][][] = [];
  for (const box of [...boxes].sort((a, b) => middle(b) - middle(a))) {
    const line = lines.at(-1);
    const first = line?.[0];
    if (
      line !== undefined &&
      first !== undefined &&
      middle(first) - middle(box) < Math.max(first.h, box.h) / 2
    ) {
      line.push(box);
    } else lines.push([box]);
  }
  return lines.map((l) =>
    l
      .sort((a, b) => a.x - b.x)
      .map((b) => b.text)
      .join(' '),
  );
}
