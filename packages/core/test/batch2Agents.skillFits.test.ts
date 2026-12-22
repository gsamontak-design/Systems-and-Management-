import { describe, expect, it } from 'vitest';
import { skillFits } from '../src/util/skillFits.js';

describe('skillFits', () => {
  it.each([
    ['Chase the overdue invoices', 'chasing an overdue invoice', true],
    ['Chase the OVERDUE invoice', 'overdue invoices', true],
    ['Call Ann', 'chasing an overdue invoice', false],
    ['The invoice for Ann', 'chasing an overdue invoice', false],
    ['Book the refunds', 'refund', true],
    ['Reply to customers', 'when a customer', false],
    ['Tidy the companies', 'company', true],
    ['Überweisung prüfen', 'Überweisung', true],
    ['invoice', 'invoice invoices refund', false],
    ['', 'refund', false],
    ['anything at all', '', false],
  ])('%s / %s', (request, useWhen, fits) => {
    expect(skillFits(request, useWhen)).toBe(fits);
  });
});
