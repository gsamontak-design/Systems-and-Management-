import { expect, it } from 'vitest';
import { unusual } from '../src/util/unusual.js';

it('sees a clear drop or rise, and stays quiet when there is little to go on', () => {
  const usual = [20, 22, 19, 21, 20, 23, 18, 20];
  expect(unusual(20, usual)).toBeNull();
  expect(unusual(12, usual)).toBeNull();
  expect(unusual(6, usual)).toEqual({ direction: 'down', usual: 20 });
  expect(unusual(0, usual)).toEqual({ direction: 'down', usual: 20 });
  expect(unusual(48, usual)).toBeNull();
  expect(unusual(60, usual)).toEqual({ direction: 'up', usual: 20 });
  // Too few weeks, or too few a day.
  expect(unusual(0, [20, 22, 19])).toBeNull();
  expect(unusual(0, [3, 4, 2, 3, 4])).toBeNull();
  expect(unusual(30, [0, 0, 0, 0, 0])).toBeNull();
  // Five a day: only nothing at all is odd.
  expect(unusual(1, [5, 5, 5, 5])).toBeNull();
  expect(unusual(0, [5, 5, 5, 5])).toEqual({ direction: 'down', usual: 5 });
  // It always goes up and down a lot here.
  expect(unusual(10, [5, 60, 10, 70, 8, 65, 30, 40])).toBeNull();
  // The middle of an even number of weeks is between two.
  expect(unusual(0, [10, 11, 12, 13])).toEqual({ direction: 'down', usual: 11.5 });
  const kept = [9, 1, 8, 2, 7, 30];
  unusual(1, kept);
  expect(kept).toEqual([9, 1, 8, 2, 7, 30]);
});
