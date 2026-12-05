import { describe, expect, it } from 'vitest';
import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';
import { createTask } from '../src/crm/activities.js';
import type { Ctx } from '../src/crm/context.js';
import {
  buildDigest,
  getDigestSettings,
  saveDigestSettings,
  sendDigest,
} from '../src/insights/digest.js';
import { saveSettings } from '../src/settings/settings.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';
const HOUR = 3_600_000;

function mailbox(): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: e.messageId });
    },
  };
}

describe('weekly summary email', () => {
  it('goes to the chosen team members once a week, at the time chosen', async () => {
    const ctx = makeCtx(); // Thursday 3 December 2026, midnight UTC
    const sam = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
    const kim = createUser(asSam, {
      email: 'kim@bloom.example',
      name: 'Kim',
      role: 'staff',
      password: PW,
    });
    expect(getDigestSettings(ctx)).toMatchObject({ on: false, nextAt: null });
    expect(() =>
      saveDigestSettings(ctx, { on: true, weekday: 1, at: '08:00', userIds: [] }),
    ).toThrow('Choose who gets');
    expect(() =>
      saveDigestSettings(ctx, { on: true, weekday: 1, at: '08:00', userIds: ['nobody'] }),
    ).toThrow('only to people on the team');
    expect(() =>
      saveDigestSettings(ctx, { on: true, weekday: 1, at: '25:00', userIds: [sam.id] }),
    ).toThrow();

    const s = saveDigestSettings(ctx, {
      on: true,
      weekday: 1,
      at: '08:00',
      userIds: [sam.id, kim.id, sam.id],
    });
    expect(s.userIds).toEqual([sam.id, kim.id]);
    expect(s.nextAt).toBe('2026-12-07T08:00:00.000Z');

    const box = mailbox();
    expect(await sendDigest(ctx, box)).toBeNull(); // not Monday yet
    // Needs the business's details to send from.
    await expect(sendDigest(ctx, box, { now: true })).rejects.toThrow('business details');
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
    });
    createTask(ctx, { title: 'Call Ann', dueAt: '2026-12-01T09:00:00.000Z' });

    ctx.advance(4 * 24 * HOUR + 8 * HOUR); // Monday 08:00
    setUserDisabled(asSam, kim.id, true);
    expect(await sendDigest(ctx, box)).toEqual({ sent: 1 });
    expect(box.sent[0]?.to).toBe('sam@bloom.example');
    expect(box.sent[0]?.subject).toBe('Bloom: your week in SAM');
    expect(box.sent[0]?.text).toContain('Overdue tasks: 1');
    expect(box.sent[0]?.html).toContain('<h3>Waiting for you</h3>');
    expect(await sendDigest(ctx, box)).toBeNull(); // once a week
    expect(getDigestSettings(ctx).nextAt).toBe('2026-12-14T08:00:00.000Z');

    // Switched off: only "send now" sends.
    saveDigestSettings(ctx, { on: false, weekday: 1, at: '08:00', userIds: [sam.id] });
    ctx.advance(7 * 24 * HOUR);
    expect(await sendDigest(ctx, box)).toBeNull();
    expect(await sendDigest(ctx, box, { now: true })).toEqual({ sent: 1 });
    expect(box.sent).toHaveLength(2);

    setUserDisabled(asSam, kim.id, false);
    saveDigestSettings(ctx, { on: false, weekday: 1, at: '08:00', userIds: [kim.id] });
    setUserDisabled(asSam, kim.id, true);
    await expect(sendDigest(ctx, box, { now: true })).rejects.toThrow('Choose who gets');
  });

  it('escapes the business name in the email', () => {
    const ctx = makeCtx();
    saveSettings(ctx, {
      businessName: 'A <b> & Co',
      fromName: 'A',
      fromEmail: 'hello@a.example',
      postalAddress: '1 Market St',
    });
    const d = buildDigest(ctx);
    expect(d.html).toContain('A &lt;b&gt; &amp; Co');
    expect(d.text).toContain('Open support tickets: 0');
    expect(d.text).toContain('Overdue invoices: 0');
  });
});
