import { expect, it } from 'vitest';
import { wrongName } from '../src/crm/wrongName.js';

it('says why a name looks wrong', () => {
  for (const [given, want] of [
    ['', null],
    ['  ', null],
    ['Ann', null],
    ['ANN', null],
    ["O'Brien-Smith", null],
    ['李小龙', null],
    ['ANNA', 'The name is all in capitals'],
    ['ÉMILE', 'The name is all in capitals'],
    [' Test ', 'The name looks like a placeholder'],
    ['n/a', 'The name looks like a placeholder'],
    ['---', 'The name has no letters'],
    ['Bob2', 'The name has numbers in it'],
    ['bob@x.example', 'The name is an email address'],
  ] as const) {
    expect(wrongName(given), given).toBe(want);
  }
});
