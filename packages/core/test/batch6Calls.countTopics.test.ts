import { describe, expect, it } from 'vitest';
import { countTopics } from '../src/util/countTopics.js';

describe('how often each topic is named', () => {
  it('counts whole words, whatever their capitals, most often first', () => {
    expect(
      countTopics('The price? Price first. Delivery on Friday. Priceless.', ['delivery', 'price']),
    ).toEqual([
      { topic: 'price', count: 2 },
      { topic: 'delivery', count: 1 },
    ]);
  });
  it('takes topics of more words, odd signs and other letters as they are', () => {
    expect(
      countTopics('Opening hours, opening  hours. C++ (c++)', ['opening hours', 'C++']),
    ).toEqual([
      { topic: 'opening hours', count: 2 },
      { topic: 'C++', count: 2 },
    ]);
    expect(countTopics('Größe und größer', ['größe'])).toEqual([{ topic: 'größe', count: 1 }]);
  });
  it('leaves out what was not named', () => {
    expect(countTopics('Hello', ['price', ' '])).toEqual([]);
  });
});
