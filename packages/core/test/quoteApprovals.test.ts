import { describe, expect, it } from 'vitest';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createContact } from '../src/crm/contacts.js';
import type { Ctx } from '../src/crm/context.js';
import { getApprovalRule, saveApprovalRule } from '../src/revenue/approvals.js';
import {
  createQuote,
  decideQuoteApproval,
  getQuote,
  requestQuoteApproval,
  sendQuote,
  updateQuote,
} from '../src/revenue/quotes.js';
import { saveSettings } from '../src/settings/settings.js';
import { listNotifications } from '../src/team/notifications.js';
import { actorFor, createFirstOwner, createUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
    defaultCurrency: 'USD',
  });
  const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const kim = createUser(asSam, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: PW,
  });
  const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const sent: OutgoingEmail[] = [];
  const mail: EmailTransport = {
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
  return { ctx, sam, asSam, kim, asKim, ann, mail, sent };
}

const line = (discountPercent: number) => [
  { name: 'Roses', quantity: 10, unitPrice: 10, discountPercent },
];

describe('quote discount approvals', () => {
  it('needs nothing until the workspace has a rule', async () => {
    const { ctx, ann, mail, sent } = setup();
    expect(getApprovalRule(ctx)).toEqual({ maxDiscountPercent: null, maxTotal: null });
    const q = createQuote(ctx, { title: 'Flowers', contactId: ann.id, lines: line(50) });
    expect(q.approvalStatus).toBeNull();
    await sendQuote(ctx, mail, q.id);
    expect(sent).toHaveLength(1);
  });

  it('blocks sending until an admin approves; changing prices asks again', async () => {
    const { ctx, sam, asSam, kim, asKim, ann, mail, sent } = setup();
    expect(() => saveApprovalRule(ctx, { maxDiscountPercent: 120, maxTotal: null })).toThrow();
    saveApprovalRule(ctx, { maxDiscountPercent: 15, maxTotal: 1000 });
    const small = createQuote(ctx, { title: 'Small', contactId: ann.id, lines: line(10) });
    expect(small.approvalStatus).toBeNull();
    const big = createQuote(ctx, { title: 'Big', contactId: ann.id, lines: line(0) });
    expect(
      updateQuote(ctx, big.id, { lines: [{ name: 'Tent', quantity: 1, unitPrice: 2000 }] }),
    ).toMatchObject({ approvalStatus: 'needed', approvalReason: 'the total is over 1000' });

    const q = createQuote(ctx, { title: 'Flowers', contactId: ann.id, lines: line(20) });
    expect(q).toMatchObject({
      approvalStatus: 'needed',
      approvalReason: 'the discount is over 15%',
    });
    await expect(sendQuote(ctx, mail, q.id)).rejects.toThrow('needs approval before it is sent');
    expect(() => decideQuoteApproval(asKim, kim, q.id, { decision: 'approved' })).toThrow(
      'not allowed',
    );

    const asked = requestQuoteApproval(asKim, kim, q.id);
    expect(asked).toMatchObject({ approvalStatus: 'pending', approvalRequestedByName: 'Kim' });
    expect(listNotifications(ctx, sam.id).items[0]?.text).toBe(
      'Kim asks you to approve quote Q-1003 for Ann',
    );
    expect(listNotifications(ctx, kim.id).items.map((n) => n.type)).not.toContain(
      'quote.approval_requested',
    );

    const no = decideQuoteApproval(asSam, sam, q.id, { decision: 'rejected', note: 'Too much' });
    expect(no).toMatchObject({ approvalStatus: 'rejected', approvalNote: 'Too much' });
    expect(listNotifications(ctx, kim.id).items[0]?.text).toBe(
      'Quote Q-1003 for Ann was rejected by Sam: Too much',
    );
    await expect(sendQuote(ctx, mail, q.id)).rejects.toThrow('needs approval');

    requestQuoteApproval(asKim, kim, q.id);
    const yes = decideQuoteApproval(asSam, sam, q.id, { decision: 'approved' });
    expect(yes).toMatchObject({ approvalStatus: 'approved', approvalDecidedByName: 'Sam' });
    // Saving the same lines keeps the yes; a new discount needs a new one.
    expect(updateQuote(ctx, q.id, { title: 'Roses', lines: line(20) }).approvalStatus).toBe(
      'approved',
    );
    expect(updateQuote(ctx, q.id, { lines: line(30) }).approvalStatus).toBe('needed');
    requestQuoteApproval(asKim, kim, q.id);
    decideQuoteApproval(asSam, sam, q.id, { decision: 'approved' });
    await sendQuote(ctx, mail, q.id);
    expect(sent).toHaveLength(1);
    expect(getQuote(ctx, q.id)).toMatchObject({ status: 'sent', approvalStatus: 'approved' });
    expect(() => requestQuoteApproval(asKim, kim, q.id)).toThrow('already sent');
    expect(() => requestQuoteApproval(asKim, kim, small.id)).toThrow("doesn't need approval");
  });
});
