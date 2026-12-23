import { expect, it } from 'vitest';
import { linesFromBoxes } from '../src/util/linesFromBoxes.js';

const box = (text: string, x: number, y: number, h = 0.04) => ({ text, x, y, h });

it('puts words at the same height on one line, top line first', () => {
  expect(linesFromBoxes([])).toEqual([]);
  expect(
    linesFromBoxes([
      box('TOTAL', 0.04, 0.25),
      box('Shop', 0.04, 0.9),
      box('£42.00', 0.8, 0.245, 0.047),
      box('£7.00', 0.83, 0.33),
      box('VAT 20%', 0.04, 0.333),
    ]),
  ).toEqual(['Shop', 'VAT 20% £7.00', 'TOTAL £42.00']);
});

it('keeps close lines apart and does not change what it was given', () => {
  const boxes = [box('b', 0.1, 0.5), box('a', 0.1, 0.54), box('c', 0.05, 0.5)];
  expect(linesFromBoxes(boxes)).toEqual(['a', 'c b']);
  expect(boxes.map((b) => b.text)).toEqual(['b', 'a', 'c']);
});
