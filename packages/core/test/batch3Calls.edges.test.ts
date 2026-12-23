import { describe, expect, it } from 'vitest';
import { decideChange } from '../src/ai/pending.js';
import { addCallNote } from '../src/calls/callNotes.js';
import { otherCurrency } from '../src/calls/evidence.js';
import { readCallNote } from '../src/calls/readNote.js';
import { listSuggestions } from '../src/calls/suggestions.js';
import { describeChange, readDetail } from '../src/calls/suggestionTools.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import { createCompany } from '../src/crm/companies.js';
import { createDeal } from '../src/crm/deals.js';
import { listTasks } from '../src/crm/activities.js';
import { fakeModel, shop, VISIT } from './batch3Calls.helpers.js';

/** The suggestions from one text and one answer of the AI. */
async function read(transcript: string, facts: unknown, s = shop()) {
  // Nobody signed in made it, as when SAM works by itself.
  const { actor: _, ...ctx } = s.ctx;
  const note = addCallNote(ctx, s.workspace, { kind: 'call', transcript });
  const model = fakeModel({ facts });
  await readCallNote(ctx, { model, registry: s.registry }, note.id);
  const items = () => listSuggestions(ctx, { noteId: note.id }).items;
  return { ...s, note, items, said: items().map((i) => i.summary) };
}
const SUMMARY = 'Save the summary as a note: “Priya wants a quote for twenty boxes.”';

describe('money in another currency', () => {
  it('is never turned into the deal’s own', async () => {
    const s = shop();
    const priya = createContact(s.ctx, { phone: '07700 900456' });
    createDeal(s.ctx, { name: 'Boxes', contactId: priya.id, currency: 'USD' });
    const facts = {
      person: { phone: '07700 900456' },
      deal: {
        amount: '2000',
        sentence: 'They want a quote for twenty boxes, their budget is £2000.',
      },
    };
    expect((await read(VISIT, facts, s)).said).toEqual([
      'Put these notes with this contact',
      SUMMARY,
    ]);
  });

  it('is known by its sign or its name', () => {
    expect(otherCurrency('about 2000', 'USD')).toBe(false);
    expect(otherCurrency('2000 dollars', 'AUD')).toBe(false);
    expect(otherCurrency('€2000', 'EUR')).toBe(false);
    expect(otherCurrency('two thousand euros', 'GBP')).toBe(true);
    expect(otherCurrency('£2000', 'SEK')).toBe(true);
  });
});

describe('when the AI finds little', () => {
  it('makes a contact from a number alone, and a task without a day', async () => {
    const r = await read('Someone rang from 07700 900456. I will send them the price list.', {
      person: { phone: '07700 900456' },
      tasks: [
        { title: 'Send the price list', sentence: 'I will send them the price list.' },
        { title: 'Send the price list', sentence: 'I will send them the price list.' },
        { title: 'Buy flowers' },
        { sentence: 'I will send them the price list.' },
      ],
      deal: { sentence: 'I will send them the price list.' },
    });
    expect(r.said).toEqual([
      'Add contact 07700 900456',
      SUMMARY,
      'Create task “Send the price list”',
    ]);
    for (const i of r.items()) {
      expect(decideChange(r.ctx, r.registry, i.id, { approve: true, by: r.owner }).status).toBe(
        'applied',
      );
    }
    expect(listTasks(r.ctx, {}).items[0]).toMatchObject({
      title: 'Send the price list',
      dueAt: null,
    });
  });

  it('knows someone by their email, and leaves out what is no email or phone', async () => {
    const s = shop();
    const ann = createContact(s.ctx, { firstName: 'Ann', email: 'ann@bloom.example' });
    const r = await read(
      'It was ann@bloom.example again, call 1234567 at x@y.',
      { person: { email: 'ann@bloom.example', phone: '0000000' } },
      s,
    );
    expect(r.said).toEqual(['Put these notes with Ann', SUMMARY]);
    expect(getContact(s.ctx, ann.id).phone).toBeNull();
    const bad = await read('Write to x@y please.', { person: { email: 'x@y' } });
    expect(bad.said).toEqual([SUMMARY]);
  });
});

describe('a proposal read again', () => {
  it('says what is there now', () => {
    const { ctx, owner, workspace } = shop();
    const co = createCompany(ctx, {
      name: 'Northwind',
      domain: 'north.example',
      ownerId: owner.id,
    });
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@x.example' });
    const deal = createDeal(ctx, {
      name: 'Boxes',
      companyId: co.id,
      contactId: ann.id,
      ownerId: owner.id,
      closeDate: '2026-12-11',
    });
    expect(readDetail(ctx, 'company', co.id, 'domain', 'x.example').now).toBe('north.example');
    expect(readDetail(ctx, 'company', co.id, 'ownerId', owner.id)).toMatchObject({
      now: 'Sam',
      next: 'Sam',
    });
    expect(readDetail(ctx, 'deal', deal.id, 'amount', '5').now).toBeNull();
    expect(readDetail(ctx, 'deal', deal.id, 'closeDate', '2026-12-12').now).toBe('11 Dec 2026');
    expect(readDetail(ctx, 'deal', deal.id, 'company', 'Northwind')).toMatchObject({
      now: 'Northwind',
      next: 'Northwind',
    });
    expect(readDetail(ctx, 'deal', deal.id, 'contactId', ann.id).now).toBe('Ann');
    expect(readDetail(ctx, 'deal', deal.id, 'ownerId', 'gone')).toMatchObject({
      now: 'Sam',
      next: 'gone',
    });

    const note = addCallNote(ctx, workspace, { kind: 'call', transcript: 'Hi' });
    expect(describeChange(ctx, 'delete_everything', {})).toBeNull();
    expect(describeChange(ctx, 'call_contact', { note: note.id })).toBeNull();
    expect(
      describeChange(ctx, 'call_contact', { note: note.id, email: 'ann@x.example' }),
    ).toBeNull();
    expect(describeChange(ctx, 'call_contact', { note: note.id, email: 'bo@x.example' })).toBe(
      'Add contact bo@x.example',
    );
    const about = addCallNote(ctx, workspace, {
      kind: 'call',
      contactId: ann.id,
      transcript: 'Hi',
    });
    expect(describeChange(ctx, 'call_contact', { note: about.id, firstName: 'Bo' })).toBeNull();
  });
});
