import { expect, it } from 'vitest';
import { distanceKm } from '../src/util/distanceKm.js';

const london = { lat: 51.5074, lng: -0.1278 };
const paris = { lat: 48.8566, lng: 2.3522 };

it('measures over the ground, the same both ways', () => {
  expect(distanceKm(london, paris)).toBeCloseTo(343.6, 0);
  expect(distanceKm(paris, london)).toBeCloseTo(distanceKm(london, paris), 9);
  expect(distanceKm(london, london)).toBe(0);
});

it('takes the short way over the date line, and copes with opposite sides of the world', () => {
  expect(distanceKm({ lat: 0, lng: 179.5 }, { lat: 0, lng: -179.5 })).toBeCloseTo(111.2, 0);
  expect(distanceKm({ lat: 90, lng: 0 }, { lat: -90, lng: 50 })).toBeCloseTo(20015, 0);
  expect(distanceKm({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(20015, 0);
});
