import { expect, it } from 'vitest';
import { plainSlack } from '../src/util/plainSlack.js';

it('turns what Slack sends into the words a person typed', () => {
  expect(plainSlack('<@U0BOT1> who owes me money?')).toBe('who owes me money?');
  expect(plainSlack('Add <mailto:ann@a.example|ann@a.example> please')).toBe(
    'Add ann@a.example please',
  );
  expect(plainSlack('See <https://a.example/x> and <https://b.example|our site>')).toBe(
    'See https://a.example/x and our site',
  );
  expect(plainSlack('in <#C123|sales> <!channel>  now')).toBe('in sales now');
  expect(plainSlack('Bo &amp; Co &lt;3 &amp;lt;')).toBe('Bo & Co <3 &lt;');
  expect(plainSlack('a < b')).toBe('a < b');
  expect(plainSlack('')).toBe('');
});
