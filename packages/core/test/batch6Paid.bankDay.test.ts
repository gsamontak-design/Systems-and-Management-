import { expect, it } from 'vitest';
import { bankDay } from '../src/util/bankDay.js';

it('reads the dates banks write', () => {
  expect(bankDay('2026-12-03', 'dmy')).toBe('2026-12-03');
  expect(bankDay('2026-12-03T10:15:00', 'mdy')).toBe('2026-12-03');
  expect(bankDay('20261203', 'dmy')).toBe('2026-12-03');
  expect(bankDay('03/12/2026', 'dmy')).toBe('2026-12-03');
  expect(bankDay('12/03/2026', 'mdy')).toBe('2026-12-03');
  expect(bankDay('3.12.26', 'dmy')).toBe('2026-12-03');
  expect(bankDay('03-12-2026 14:02', 'dmy')).toBe('2026-12-03');
  expect(bankDay(' 3/12/2026 ', 'dmy')).toBe('2026-12-03');
});

it('refuses what is no real date', () => {
  for (const text of ['', 'today', '31/02/2026', '13/13/2026', '2026-02-30', '1/2', '20261340'])
    expect(bankDay(text, 'dmy')).toBeNull();
  expect(bankDay('25/12/2026', 'mdy')).toBeNull();
});
