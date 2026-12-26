import { expect, it } from 'vitest';
import { upiLink } from '../src/util/upiLink.js';

it('makes the text of a UPI code', () => {
  expect(
    upiLink({ id: 'bloom@okbank', name: 'Bloom & Co', cents: 123450, label: 'INV-1001' }),
  ).toBe('upi://pay?pa=bloom@okbank&pn=Bloom%20%26%20Co&am=1234.50&cu=INR&tn=INV-1001&tr=INV1001');
  expect(upiLink({ id: 'a.b-c@upi', name: 'দোকান', cents: 5, label: 'INV-7' })).toBe(
    `upi://pay?pa=a.b-c@upi&pn=${encodeURIComponent('দোকান')}&am=0.05&cu=INR&tn=INV-7&tr=INV7`,
  );
});
