import { expect, it } from 'vitest';
import { amountCents } from '../src/util/amountCents.js';

it('reads an amount however it is written', () => {
  const cases: [string, number | null][] = [
    ['£42.00', 4200],
    ['1,234.56', 123456],
    ['1.234,56 €', 123456],
    ['1 234,50', 123450],
    ['12,5', 1250],
    ['1,234', 123400],
    ['1.234.567', 123456700],
    ['42', 4200],
    ['$0.99', 99],
    ['USD 19.99', 1999],
    ['', null],
    ['free', null],
    ['12.34.5', null],
    ['1,23,4', null],
    ['3 for 5.00', null],
    ['-5.00', null],
  ];
  for (const [text, cents] of cases) expect([text, amountCents(text)]).toEqual([text, cents]);
});
