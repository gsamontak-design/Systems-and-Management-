import { expect, it } from 'vitest';
import { fixLocalPart } from '../src/util/fixLocalPart.js';

it.each([
  ['jane', null],
  ['jane..doe', 'jane.doe'],
  ['jane....doe', 'jane.doe'],
  ['.jane.', 'jane'],
  ['<jane', 'jane'],
  ['ja,ne;', 'jane'],
  ['jane.(x)', 'jane.x'],
  ['a.,.b', 'a.b'],
  ['a\\"[b]:', 'ab'],
  ['...', null],
  ["o'neil+news", null],
])('corrects %s to %s', (typed, fixed) => {
  expect(fixLocalPart(typed)).toBe(fixed);
});
