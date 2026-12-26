import { expect, it } from 'vitest';
import {
  addAiSearchQuestion,
  aiSearchView,
  createDeal,
  prepareAiSearchQuestions,
  readPastedAnswer,
  recordAiSearchAnswer,
  saveAiDoor,
  getAiDoor,
  saveSettings,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

it('prepares the usual questions once, and never past the limit', () => {
  const ctx = makeCtx();
  addAiSearchQuestion(ctx, 'who is a good florist in leeds?');
  expect(prepareAiSearchQuestions(ctx, { trade: 'florist', town: 'Leeds' })).toEqual({ added: 4 });
  expect(prepareAiSearchQuestions(ctx, { trade: 'florist', town: 'Leeds' })).toEqual({ added: 0 });
  expect(() => prepareAiSearchQuestions(ctx, { trade: ' ', town: 'Leeds' })).toThrow();
  for (let i = 0; i < 9; i++) prepareAiSearchQuestions(ctx, { trade: `t${String(i)}`, town: 'X' });
  expect(() => prepareAiSearchQuestions(ctx, { trade: 'baker', town: 'Leeds' })).toThrow('at most');
  // All or nothing.
  expect(aiSearchView(ctx).questions).toHaveLength(50);
});

it('finds the business, its website and known rivals in a pasted answer', () => {
  const ctx = makeCtx();
  expect(readPastedAnswer(ctx, 'Try Bloom.')).toEqual({ named: false, linked: false, others: [] });
  saveSettings(ctx, {
    businessName: 'Bloom & Co',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  createDeal(ctx, { name: 'Wedding', competitor: 'Petal Co' });
  const { id } = addAiSearchQuestion(ctx, 'Who?');
  recordAiSearchAnswer(ctx, {
    questionId: id,
    service: 'Claude',
    askedOn: '2026-12-01',
    named: false,
    others: 'Rose Bros, bloom & co',
  });
  expect(readPastedAnswer(ctx, '1. Rose Bros\n2. BLOOM AND CO.\n3. Petal Co')).toEqual({
    named: true,
    linked: false,
    others: ['Rose Bros', 'Petal Co'],
  });
  expect(readPastedAnswer(ctx, 'Blooming Company')).toMatchObject({ named: false });
  saveAiDoor(ctx, { ...getAiDoor(ctx), website: 'https://www.bloom.example/shop' });
  const linked = (t: string) => readPastedAnswer(ctx, t).linked;
  expect(linked('See https://bloom.example/roses')).toBe(true);
  expect(linked('Go to www.bloom.example.')).toBe(true);
  expect(linked('See bloom.example.org or my-bloom.example')).toBe(false);
  expect(() => readPastedAnswer(ctx, ' ')).toThrow();
});
