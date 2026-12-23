import { expect, it } from 'vitest';
import { recordTags } from '../src/util/recordTags.js';

it.each([
  [
    'v=DMARC1; p=none; rua=mailto:a@b.example',
    { v: 'DMARC1', p: 'none', rua: 'mailto:a@b.example' },
  ],
  ['v=DKIM1; P = abc== ;;junk; =x; p=x', { v: 'DKIM1', p: 'abc==' }],
  ['p=', { p: '' }],
  ['', {}],
])('reads %s', (record, tags) => {
  expect(Object.fromEntries(recordTags(record))).toEqual(tags);
});
