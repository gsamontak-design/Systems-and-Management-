import { expect, it } from 'vitest';
import { parseCoordinates } from '../src/util/parseCoordinates.js';

it('reads the ways people copy a place from a map', () => {
  for (const text of [
    '51.5074, -0.1278',
    ' 51.5074 -0.1278 ',
    '51.5074,-0.1278',
    '51.5074; -0.1278',
    '(51.5074, -0.1278)',
    '51.5074° N, 0.1278° W',
    '51.5074N 0.1278W',
  ]) {
    expect(parseCoordinates(text), text).toEqual({ lat: 51.5074, lng: -0.1278 });
  }
  expect(parseCoordinates('33.8688 S, 151.2093 E')).toEqual({ lat: -33.8688, lng: 151.2093 });
  expect(parseCoordinates('40, 3')).toEqual({ lat: 40, lng: 3 });
});

it('says null to anything else, and to places off the earth', () => {
  for (const text of [
    '',
    'London',
    '51.5',
    '1, 2, 3',
    '91, 0',
    '-90.1, 0',
    '0, 180.5',
    '51.5, x',
  ]) {
    expect(parseCoordinates(text), text).toBeNull();
  }
});
