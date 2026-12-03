import { createDecipheriv, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { isSamError, type SamError } from '../src/errors.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import {
  createPortalLink,
  listPortalLinks,
  portalView,
  publishPortal,
  receivePortalMessage,
  revokePortalLink,
  sealPortal,
  sendPortalLink,
} from '../src/service/portal.js';
import { createTicket, ticketMessages, updateTicket } from '../src/service/tickets.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

function setup(relay = true) {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  if (relay) {
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'abcdefghijklmnop',
      pullKey: 'k'.repeat(43),
    });
  }
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  return { ctx, ann };
}

async function rejects(p: Promise<unknown>): Promise<SamError> {
  try {
    await p;
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

const tokenOf = (url: string | null) => (url ?? '').slice((url ?? '').lastIndexOf('/') + 1);

describe('customer portal', () => {
  it('makes private links that expire and can be switched off', () => {
    const { ctx, ann } = setup();
    const link = createPortalLink(ctx, ann.id, { days: 7 });
    expect(link.url).toMatch(/^https:\/\/relay\.example\/s\/abcdefghijklmnop\/portal\/[\w-]{43}$/);
    expect(link.expiresAt).toBe('2026-12-10T00:00:00.000Z');
    expect(err(() => createPortalLink(ctx, ann.id, { days: 0 })).code).toBe('VALIDATION');
    expect(revokePortalLink(ctx, link.id).revokedAt).not.toBeNull();
    expect(revokePortalLink(ctx, link.id).revokedAt).toBe(link.createdAt);
    expect(err(() => revokePortalLink(ctx, 'nope')).code).toBe('NOT_FOUND');
    expect(listPortalLinks(ctx, ann.id)).toHaveLength(1);
    const { ctx: offline, ann: a2 } = setup(false);
    expect(createPortalLink(offline, a2.id).url).toBeNull();
  });

  it('seals the page so only the link can open it', () => {
    const { ctx, ann } = setup();
    const view = portalView(ctx, ann.id);
    expect(view).toMatchObject({ businessName: 'Bloom', name: 'Ann', tickets: [] });
    const token = 'a'.repeat(43);
    const box = sealPortal(token, view);
    const key = Buffer.from(
      hkdfSync('sha256', Buffer.from(token), Buffer.alloc(0), 'sam-portal-v1', 32),
    );
    const raw = Buffer.from(box.ct, 'base64url');
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64url'));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString();
    expect(JSON.parse(plain)).toEqual(view);
  });

  it('takes replies only on the customer’s own tickets, and new requests once', () => {
    const { ctx, ann } = setup();
    const bo = createContact(ctx, { email: 'bo@mail.example' });
    const mine = createTicket(ctx, { subject: 'Late', contactId: ann.id });
    const theirs = createTicket(ctx, { subject: 'Other', contactId: bo.id });
    updateTicket(ctx, mine.id, { status: 'solved' });
    const token = tokenOf(createPortalLink(ctx, ann.id).url);
    expect(
      receivePortalMessage(
        ctx,
        { token, action: 'reply', ticket: mine.number, text: 'Still late' },
        { key: 'k1' },
      ),
    ).toEqual({ ticketNumber: mine.number });
    receivePortalMessage(
      ctx,
      { token, action: 'reply', ticket: mine.number, text: 'Still late' },
      { key: 'k1' },
    );
    expect(ticketMessages(ctx, mine.id).filter((m) => m.body === 'Still late')).toHaveLength(1);
    expect(
      err(() =>
        receivePortalMessage(
          ctx,
          { token, action: 'reply', ticket: theirs.number, text: 'x' },
          { key: 'k2' },
        ),
      ).code,
    ).toBe('NOT_FOUND');
    const first = receivePortalMessage(
      ctx,
      { token, action: 'new', subject: 'Card', text: 'Add a card' },
      { key: 'k3', at: new Date('2026-12-02T00:00:00Z') },
    );
    expect(
      receivePortalMessage(
        ctx,
        { token, action: 'new', subject: 'Card', text: 'Add a card' },
        { key: 'k3' },
      ),
    ).toEqual(first);
    expect(
      err(() => receivePortalMessage(ctx, { token, action: 'delete' }, { key: 'k4' })).code,
    ).toBe('VALIDATION');
    expect(
      err(() =>
        receivePortalMessage(
          ctx,
          { token: 'z'.repeat(43), action: 'new', subject: 's', text: 't' },
          { key: 'k5' },
        ),
      ).code,
    ).toBe('UNAUTHORIZED');
    ctx.advance(31 * DAY);
    expect(
      err(() =>
        receivePortalMessage(ctx, { token, action: 'new', subject: 's', text: 't' }, { key: 'k6' }),
      ).message,
    ).toContain('expired');
  });

  it('emails the link, and publishes only live links', async () => {
    const { ctx, ann } = setup();
    const sent: string[] = [];
    await sendPortalLink(
      ctx,
      {
        send: (e) => {
          sent.push(e.text);
          return Promise.resolve({ providerMessageId: 'p' });
        },
      },
      ann.id,
      { days: 2 },
    );
    expect(sent[0]).toContain(
      'See your requests: https://relay.example/s/abcdefghijklmnop/portal/',
    );
    expect(sent[0]).toContain('The link works until 2026-12-05.');
    createPortalLink(ctx, ann.id);
    const bodies: string[] = [];
    const ok = ((_url: string, init?: RequestInit) => {
      bodies.push(init?.body as string);
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as unknown as typeof fetch;
    expect(await publishPortal(ctx, ok)).toEqual({ links: 2 });
    ctx.advance(3 * DAY);
    expect(await publishPortal(ctx, ok)).toEqual({ links: 1 });
    const refuse = (() =>
      Promise.resolve(
        new Response('{"error":{"message":"Too big"}}', { status: 413 }),
      )) as typeof fetch;
    expect((await rejects(publishPortal(ctx, refuse))).message).toBe(
      'The relay did not take the portal: Too big',
    );
    const broken = (() => Promise.resolve(new Response('x', { status: 500 }))) as typeof fetch;
    expect((await rejects(publishPortal(ctx, broken))).message).toContain('500');
    const { ctx: offline, ann: a2 } = setup(false);
    expect((await rejects(publishPortal(offline))).message).toContain('not connected');
    expect(
      (
        await rejects(
          sendPortalLink(offline, { send: () => Promise.reject(new Error('no')) }, a2.id),
        )
      ).message,
    ).toContain('not connected');
  });
});
