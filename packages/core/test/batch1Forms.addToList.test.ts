import { describe, expect, it } from 'vitest';
import { addToList } from '../src/forms/addToList.js';

describe('addToList', () => {
  it('adds new answers after the earlier ones', () => {
    expect(addToList('Lawns', ['Hedges'])).toBe('Lawns, Hedges');
    expect(addToList('Lawns, Hedges', ['Trees', 'Ponds'])).toBe('Lawns, Hedges, Trees, Ponds');
    expect(addToList('', ['Lawns'])).toBe('Lawns');
  });
  it('never adds the same answer twice, whatever its capitals', () => {
    expect(addToList('Lawns, Hedges', ['lawns'])).toBe('Lawns, Hedges');
    expect(addToList('', ['Lawns', 'LAWNS', 'Trees'])).toBe('Lawns, Trees');
    expect(addToList('Lawns', ['Lawn'])).toBe('Lawns, Lawn');
  });
  it('ignores blanks and keeps the earlier text exactly', () => {
    expect(addToList('Lawns', ['', '  ', ' Trees '])).toBe('Lawns, Trees');
    expect(addToList('Call  after 5', [])).toBe('Call  after 5');
    expect(addToList('  ', ['Trees'])).toBe('Trees');
  });
});
