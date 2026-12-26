import { expect, it } from 'vitest';
import { starsInText } from '../src/util/starsInText.js';

it('reads how many stars a review says it has', () => {
  expect(starsInText('Kim left a 4-star review')).toBe(4);
  expect(starsInText('5 stars. Lovely!')).toBe(5);
  expect(starsInText('Rated 1 star')).toBe(1);
  expect(starsInText('Rating: 3/5')).toBe(3);
  expect(starsInText('2 out of 5')).toBe(2);
  expect(starsInText('★★★☆☆ Fine')).toBe(3);
  expect(starsInText('⭐⭐⭐⭐ Good')).toBe(4);
});

it('says nothing when the text does not', () => {
  expect(starsInText('We waited 5 minutes')).toBeNull();
  expect(starsInText('15 stars and 6 stars')).toBeNull();
  expect(starsInText('13/5 was the day')).toBeNull();
  expect(starsInText('')).toBeNull();
});
