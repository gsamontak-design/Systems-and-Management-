import { describe, expect, it } from 'vitest';
import { setAiStopped } from '../src/ai/aiSwitch.js';
import { decideChange, listPendingChanges } from '../src/ai/pending.js';
import { addCallNote } from '../src/calls/callNotes.js';
import { dealProgressRules, openDealOf, saveDealProgressRule } from '../src/calls/dealProgress.js';
import { emailDetails } from '../src/calls/emailDetails.js';
import {
  addOwnField,
  keepCurrentSettings,
  keepDetailsCurrent,
  progressFromEmails,
  saveKeepCurrent,
} from '../src/calls/keepCurrent.js';
import { findFixes } from '../src/calls/qualityFixes.js';
import { readCallNote } from '../src/calls/readNote.js';
import { listSuggestions } from '../src/calls/suggestions.js';
import { readDetail } from '../src/calls/suggestionTools.js';
import { createCompany, getCompany } from '../src/crm/companies.js';
import { createContact, getContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { createDeal, getDeal } from '../src/crm/deals.js';
import { recordHistory } from '../src/crm/history.js';
import { undoAiChanges } from '../src/crm/aiUndo.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { saveStageRules } from '../src/crm/stageRules.js';
import { dealTimeline, recordEvent } from '../src/events/events.js';
import { fakeModel, shop } from './batch3Calls.helpers.js';

const SIGNED = `Hi Sam,

Thanks for the samples, they were great.

Kind regards,
Ann Lee
Head Buyer, Bloom & Co Ltd
M: +44 7700 900123 | F: +44 20 7946 0000
12 Market Street, Leeds
LS1 4AB
www.bloom.example`;

const email = (ctx: Ctx, contactId: string, text: string, direction = 'in') =>
  recordEvent(ctx, {
    type: 'email.saved',
    contactId,
    source: 'system',
    occurredAt: ctx.now().toISOString(),
    properties: { direction, subject: 'Hello', text },
  });

const values = (text: string, known: Partial<Parameters<typeof emailDetails>[1]> = {}) =>
  Object.fromEntries(
    emailDetails(text, { name: 'Ann Lee', phone: null, ...known }).map((d) => [d.field, d.value]),
  );

describe('74: details in an email', () => {
  it('reads a signature', () => {
    expect(values(SIGNED)).toEqual({
      phone: '+447700900123',
      jobTitle: 'Head Buyer',
      company: 'Bloom & Co Ltd',
      address: '12 Market Street, Leeds, LS1 4AB',
    });
    // The phone SAM has is in there too, written another way: nothing new.
    expect(values(SIGNED, { phone: '07700900123' }).phone).toBeUndefined();
    expect(values('See you then.\nAnn Lee\nOwner\nBloom Ltd\n0113 496 0000')).toEqual({
      jobTitle: 'Owner',
      company: 'Bloom Ltd',
      phone: '01134960000',
    });
  });

  it('reads plain sentences', () => {
    expect(values('My new number is 07700 900 456. Bye!')).toEqual({ phone: '07700900456' });
    expect(values('Please use my new email address: ann@new.example.')).toEqual({});
    expect(values('My new email address is ann@new.example.')).toEqual({
      email: 'ann@new.example',
    });
    expect(values('Our new address is 5 High Road, York.')).toEqual({
      address: '5 High Road, York',
    });
    expect(values("I'm now the marketing director at Rosewood.")).toEqual({
      jobTitle: 'marketing director',
      company: 'Rosewood',
    });
  });

  it('leaves everything else alone', () => {
    expect(values('My new order number is 12345678.')).toEqual({});
    expect(values('Call me on 07700 900456 about the manager.')).toEqual({});
    expect(values('Thanks,\nAnn Lee\nSent from my iPhone')).toEqual({});
    expect(values('')).toEqual({});
  });

  it('proposes what is new, with the line it came from; a no stays a no', () => {
    const { ctx, owner, registry } = shop();
    const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', phone: '0123456789' });
    email(ctx, ann.id, SIGNED);
    // The first time only marks where to start: old email is not gone through.
    expect(keepDetailsCurrent(ctx, registry)).toBe(0);
    email(ctx, ann.id, SIGNED);
    email(ctx, ann.id, SIGNED, 'out');
    recordEvent(ctx, {
      type: 'email.replied',
      contactId: ann.id,
      source: 'api',
      properties: { text: SIGNED },
    });
    // No contact field for a job title or an address yet, so only two.
    expect(keepDetailsCurrent(ctx, registry)).toBe(2);
    const { items } = listSuggestions(ctx, { contactId: ann.id });
    expect(items.map((i) => [i.summary, i.sentence])).toEqual([
      [
        'Ann Lee: change the phone from 0123456789 to +447700900123',
        'M: +44 7700 900123 | F: +44 20 7946 0000',
      ],
      ['Ann Lee: add the company Bloom & Co Ltd (a new company)', 'Head Buyer, Bloom & Co Ltd'],
    ]);
    decideChange(ctx, registry, items[0]?.id ?? '', { approve: false, by: owner });
    setAiStopped(ctx, true);
    // Plain rules, no AI: a yes works with the AI switched off.
    expect(
      decideChange(ctx, registry, items[1]?.id ?? '', { approve: true, by: owner }).status,
    ).toBe('applied');
    email(ctx, ann.id, SIGNED);
    expect(keepDetailsCurrent(ctx, registry)).toBe(0);
    expect(getContact(ctx, ann.id).phone).toBe('0123456789');
  });

  it('saves by itself only what the owner chose, and that can be undone', () => {
    const { ctx, registry } = shop();
    keepDetailsCurrent(ctx, registry);
    const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Lee', phone: '0123456789' });
    expect(keepCurrentSettings(ctx).map((s) => [s.field, s.choice, s.hasField])).toEqual([
      ['phone', 'ask', true],
      ['jobTitle', 'ask', false],
      ['address', 'ask', false],
      ['company', 'ask', true],
      ['email', 'ask', true],
    ]);
    addOwnField(ctx, 'jobTitle');
    expect(addOwnField(ctx, 'jobTitle')[1]?.hasField).toBe(true);
    expect(() => addOwnField(ctx, 'phone')).toThrow('needs no field');
    expect(() => saveKeepCurrent(ctx, { field: 'email', choice: 'save' })).toThrow('always needs');
    saveKeepCurrent(ctx, { field: 'phone', choice: 'save' });
    saveKeepCurrent(ctx, { field: 'company', choice: 'off' });
    email(ctx, ann.id, SIGNED);
    expect(keepDetailsCurrent(ctx, registry)).toBe(2);
    expect(getContact(ctx, ann.id)).toMatchObject({ phone: '+447700900123', custom: {} });
    expect(listSuggestions(ctx, { contactId: ann.id }).items).toMatchObject([
      { field: 'phone', status: 'applied', alone: true },
      { field: 'jobTitle', status: 'waiting', alone: false },
    ]);
    const change = recordHistory(ctx, { type: 'contact', id: ann.id }).items.find(
      (c) => c.field === 'phone' && c.changedBy === 'ai',
    );
    undoAiChanges(ctx, { changeId: change?.id ?? '' });
    expect(getContact(ctx, ann.id).phone).toBe('0123456789');
    // The next email with the same signature does not bring it back.
    email(ctx, ann.id, SIGNED);
    expect(keepDetailsCurrent(ctx, registry)).toBe(0);
  });

  it('skips old mail, archived people and details that can’t be saved', () => {
    const { ctx, registry } = shop();
    keepDetailsCurrent(ctx, registry);
    const ann = createContact(ctx, { firstName: 'Ann' });
    recordEvent(ctx, {
      type: 'email.saved',
      contactId: ann.id,
      source: 'system',
      occurredAt: '2025-01-01T00:00:00Z',
      properties: { direction: 'in', text: SIGNED },
    });
    expect(keepDetailsCurrent(ctx, registry)).toBe(0);
    ctx.db.prepare('UPDATE contacts SET archived_at = ? WHERE id = ?').run('2026-01-01', ann.id);
    email(ctx, ann.id, SIGNED);
    expect(keepDetailsCurrent(ctx, registry)).toBe(0);
  });
});

describe('77: suggested fixes', () => {
  it('finds mistakes and gaps the other records can fill', () => {
    const { ctx, owner, registry } = shop();
    const co = createCompany(ctx, { name: 'Northwind', ownerId: owner.id });
    const web = createCompany(ctx, { name: 'Rosewood', domain: 'rosewood.example' });
    const ann = createContact(ctx, {
      firstName: 'ANN',
      lastName: 'lee',
      email: 'ann@gmial.com',
      companyId: co.id,
    });
    const bob = createContact(ctx, {
      firstName: 'Bob',
      email: 'bob@north.example',
      companyId: co.id,
    });
    const cat = createContact(
      ctx,
      { firstName: 'Cat', email: 'cat@rosewood.example', ownerId: owner.id },
      { autoAssociateCompany: false },
    );
    const one = createDeal(ctx, { name: 'One', companyId: web.id });
    const two = createDeal(ctx, { name: 'Two', contactId: cat.id });
    ctx.db.prepare('UPDATE deals SET owner_id = NULL, company_id = NULL WHERE id = ?').run(two.id);
    expect(findFixes(ctx)).toEqual({ found: 8, more: false });
    expect(findFixes(ctx)).toEqual({ found: 0, more: false });
    const { items } = listSuggestions(ctx, { origin: 'quality', waiting: true });
    expect(items.map((i) => i.summary)).toEqual([
      'ANN lee: change the email from ann@gmial.com to ann@gmail.com',
      'ANN lee: change the first name from ANN to Ann',
      'ANN lee: change the last name from lee to Lee',
      'ANN lee: add the owner Sam',
      'Bob: add the owner Sam',
      'Cat: add the company Rosewood',
      'Northwind: add the website north.example',
      'Two: add the owner Sam',
    ]);
    expect(items[0]?.sentence).toContain('looks mistyped');
    for (const i of items) decideChange(ctx, registry, i.id, { approve: true, by: owner });
    expect(getContact(ctx, ann.id)).toMatchObject({
      email: 'ann@gmail.com',
      firstName: 'Ann',
      lastName: 'Lee',
      ownerId: owner.id,
    });
    expect(getContact(ctx, bob.id).ownerId).toBe(owner.id);
    expect(getCompany(ctx, co.id).domain).toBe('north.example');
    expect(getContact(ctx, cat.id).companyId).toBe(web.id);
    expect(getDeal(ctx, two.id)).toMatchObject({ ownerId: owner.id });
    // Now that Cat works at Rosewood, SAM knows more about both deals.
    expect(findFixes(ctx).found).toBe(2);
    expect(listSuggestions(ctx, { dealId: two.id, waiting: true }).items[0]?.summary).toBe(
      'Two: add the company Rosewood',
    );
    const last = listSuggestions(ctx, { dealId: one.id, waiting: true }).items[0];
    expect(last?.summary).toBe('One: add the contact Cat');
    decideChange(ctx, registry, last?.id ?? '', { approve: true, by: owner });
    expect(getDeal(ctx, one.id).contactId).toBe(cat.id);
  });

  it('proposes no more than someone can look through', () => {
    const { ctx } = shop();
    for (let i = 0; i < 201; i++) createContact(ctx, { firstName: 'ann' });
    expect(findFixes(ctx)).toEqual({ found: 200, more: true });
    expect(findFixes(ctx)).toEqual({ found: 1, more: false });
  });

  it('refuses details it does not know', () => {
    const { ctx } = shop();
    const co = createCompany(ctx, { name: 'Northwind' });
    const deal = createDeal(ctx, { name: 'One' });
    const ann = createContact(ctx, { email: 'ann@x.example' });
    expect(() => readDetail(ctx, 'company', co.id, 'name', 'x')).toThrow('can’t change');
    expect(() => readDetail(ctx, 'deal', deal.id, 'amount', 'lots')).toThrow('not an amount');
    expect(() => readDetail(ctx, 'contact', ann.id, 'jobTitle', 'x')).toThrow('no field for');
    expect(readDetail(ctx, 'contact', ann.id, 'ownerId', 'gone').next).toBe('gone');
    expect(readDetail(ctx, 'company', co.id, 'industry', 'Food')).toMatchObject({
      now: null,
      next: 'Food',
      recordName: 'Northwind',
    });
  });
});

function deals() {
  const s = shop();
  const { stages } = ensureDefaultPipeline(s.ctx);
  const ann = createContact(s.ctx, { firstName: 'Ann' });
  const deal = createDeal(s.ctx, { name: 'Boxes', contactId: ann.id, stageId: stages[0]?.id });
  const [, second, third] = stages;
  return { ...s, stages, ann, deal, second: second?.id ?? '', third: third?.id ?? '' };
}
const happened = (sentence: string, number = 1) => ({
  happened: { happened: [{ number, sentence }] },
});

describe('110: a deal moves itself forward', () => {
  it('proposes the stage whose rule an email meets, and says why on the deal', async () => {
    const { ctx, owner, registry, ann, deal, second, third } = deals();
    const model = fakeModel(happened('Could you send us a quote for this?'));
    await progressFromEmails(ctx, { model, registry });
    saveDealProgressRule(ctx, {
      stageId: second,
      whenText: 'They ask for a quote',
      automatic: false,
    });
    saveDealProgressRule(ctx, { stageId: third, whenText: 'They say yes', automatic: false });
    expect(dealProgressRules(ctx)).toHaveLength(2);
    email(ctx, ann.id, 'Hello Sam. Could you send us a quote for this?');
    // The furthest stage is number 1, so this answer is about "They say yes".
    expect(await progressFromEmails(ctx, { model, registry })).toBe(1);
    const [change] = listSuggestions(ctx, { dealId: deal.id }).items;
    expect(change).toMatchObject({
      origin: 'progress',
      sentence: 'Could you send us a quote for this?',
    });
    expect(getDeal(ctx, deal.id).stageId).toBe(deal.stageId);
    decideChange(ctx, registry, change?.id ?? '', { approve: true, by: owner });
    expect(getDeal(ctx, deal.id).stageId).toBe(third);
    expect(
      dealTimeline(ctx, deal.id).items.find((e) => e.type === 'deal.progress_noticed')?.properties,
    ).toMatchObject({ reason: 'Could you send us a quote for this?' });
  });

  it('moves by itself only where that is turned on, and a stage’s needs still count', async () => {
    const { ctx, registry, ann, deal, second } = deals();
    const model = fakeModel(happened('Yes, please send a quote.'));
    await progressFromEmails(ctx, { model, registry });
    saveDealProgressRule(ctx, {
      stageId: second,
      whenText: 'They ask for a quote',
      automatic: true,
    });
    saveStageRules(ctx, { [second]: ['amount'] });
    email(ctx, ann.id, 'Yes, please send a quote.');
    await progressFromEmails(ctx, { model, registry });
    // The amount is missing: it waits, with the reason when someone says yes.
    expect(getDeal(ctx, deal.id).stageId).toBe(deal.stageId);
    expect(listPendingChanges(ctx, { status: 'waiting' }).items).toHaveLength(1);
    saveStageRules(ctx, {});
    ctx.db.prepare('DELETE FROM pending_changes').run();
    email(ctx, ann.id, 'Yes, please send a quote.');
    await progressFromEmails(ctx, { model, registry });
    expect(getDeal(ctx, deal.id).stageId).toBe(second);
    expect(recordHistory(ctx, { type: 'deal', id: deal.id }).items[0]).toMatchObject({
      field: 'stageId',
      changedBy: 'ai',
    });
  });

  it('does nothing on a made-up sentence, without rules, or with the AI off', async () => {
    const { ctx, registry, ann, deal, second } = deals();
    const model = fakeModel(happened('They signed the contract yesterday.'));
    const deps = { model, registry };
    await progressFromEmails(ctx, deps);
    email(ctx, ann.id, 'How are you?');
    expect(await progressFromEmails(ctx, deps)).toBe(0);
    expect(model.asked).toEqual([]);
    saveDealProgressRule(ctx, { stageId: second, whenText: 'They sign', automatic: true });
    email(ctx, ann.id, 'How are you?');
    setAiStopped(ctx, true);
    expect(await progressFromEmails(ctx, deps)).toBe(0);
    setAiStopped(ctx, false);
    expect(await progressFromEmails(ctx, deps)).toBe(0);
    expect(model.asked).toHaveLength(1);
    // Two open deals and none named: SAM can't tell which one it is about.
    createDeal(ctx, { name: 'Ribbon', contactId: ann.id });
    expect(openDealOf(ctx, ann.id, 'hello')).toBeNull();
    expect(openDealOf(ctx, ann.id, 'about the boxes')).toBe(deal.id);
    email(ctx, ann.id, 'How are you?');
    expect(await progressFromEmails(ctx, deps)).toBe(0);
  });

  it('works from call notes too', async () => {
    const { ctx, registry, workspace, ann, deal, second } = deals();
    saveDealProgressRule(ctx, {
      stageId: second,
      whenText: 'They ask for a quote',
      automatic: false,
    });
    const note = addCallNote(ctx, workspace, {
      kind: 'call',
      contactId: ann.id,
      transcript: 'We spoke for a while. She asked me for a quote.',
    });
    const model = fakeModel({ facts: {}, ...happened('She asked me for a quote.') });
    await readCallNote(ctx, { model, registry }, note.id);
    expect(listSuggestions(ctx, { noteId: note.id, dealId: deal.id }).items).toHaveLength(1);
  });

  it('closes no deal by itself, and takes a rule away again', () => {
    const { ctx, stages, second } = deals();
    const stage = (outcome: string) => stages.find((s) => s.outcome === outcome)?.id ?? '';
    const rule = { whenText: 'x', automatic: true };
    expect(() => saveDealProgressRule(ctx, { ...rule, stageId: stage('won') })).toThrow(
      'person’s yes',
    );
    expect(() => saveDealProgressRule(ctx, { ...rule, stageId: stage('lost') })).toThrow('forward');
    saveDealProgressRule(ctx, { ...rule, stageId: second });
    expect(saveDealProgressRule(ctx, { stageId: second, whenText: '', automatic: false })).toEqual(
      [],
    );
  });
});
