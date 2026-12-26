import { beforeEach, describe, expect, it } from 'vitest';
import { createContact, getContact } from '../src/crm/contacts.js';
import { mergeContacts } from '../src/crm/duplicates.js';
import { eraseContact, erasureConfirmation, exportContactData } from '../src/crm/privacy.js';
import {
  checkSocialInbox,
  readsSocialInbox,
  replyToSocial,
  setSocialInbox,
  socialAnswering,
} from '../src/channels/socialInbox.js';
import { getMail, listMail, replyToMail, ticketFromMail } from '../src/channels/teamInbox.js';
import { replyToText } from '../src/channels/textInbox.js';
import { disconnectSocial, socialAccounts } from '../src/marketing/socialNetworks.js';
import { answerTicket } from '../src/service/ticketChannels.js';
import { linkTicket, solveLinkedTickets } from '../src/service/ticketLinks.js';
import { createTicket, getTicket, updateTicket } from '../src/service/tickets.js';
import { BOT, connect, fakeNet, PAGE, type Answer, type Asked } from './batch6Social.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
});
const at = () => ctx.now().toISOString().replace('.000Z', '+0000');
const none = { body: { data: [] } };
const said = (a: Asked | undefined) => a?.body as Record<string, unknown>;
const problemOf = (network: string) =>
  socialAccounts(ctx).find((a) => a.network === network)?.problem;

/** One conversation as Meta gives it: newest message first. */
const talk = (...messages: { id: string; by: 'them' | 'us'; text?: string; when?: string }[]) => ({
  body: {
    data: [
      {
        id: 't_1',
        messages: {
          data: messages.map((m) => ({
            id: m.id,
            created_time: m.when ?? at(),
            from: m.by === 'them' ? { id: '555', name: 'Kim Lee' } : { id: '100', name: 'Bloom' },
            to: {
              data: [
                m.by === 'them' ? { id: '100', name: 'Bloom' } : { id: '555', name: 'Kim Lee' },
              ],
            },
            message: m.text ?? '',
          })),
        },
      },
    ],
  },
});

async function page(more: Record<string, Answer> = {}) {
  const net = fakeNet({
    ...PAGE,
    'platform=messenger': none,
    'platform=instagram': none,
    '100/posts': none,
    '200/media': none,
    ...more,
  });
  await connect.facebook(ctx, net.deps);
  setSocialInbox(ctx, 'facebook', true);
  return net;
}

describe('messages on Facebook and Instagram', () => {
  it('reads nothing until it is switched on, and then only what is new', async () => {
    const net = fakeNet({ ...PAGE });
    await connect.facebook(ctx, net.deps);
    expect(readsSocialInbox(ctx)).toBe(false);
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    ctx.advance(HOUR);
    setSocialInbox(ctx, 'facebook', true);
    setSocialInbox(ctx, 'facebook', true);
    net.rules['platform=messenger'] = talk(
      { id: 'm_2', by: 'them', text: 'Are you open on Sunday?' },
      { id: 'm_1', by: 'them', text: 'An old message', when: '2026-12-02T10:00:00+0000' },
    );
    net.rules['100/posts'] = none;
    expect(await checkSocialInbox(ctx, net.deps)).toBe(1);
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    const { items } = listMail(ctx, { channel: 'facebook' });
    expect(items).toMatchObject([
      { contactName: 'Kim Lee', preview: 'Are you open on Sunday?', unread: 1, status: 'open' },
    ]);
    expect(getContact(ctx, items[0]?.contactId ?? '').source).toBe('facebook');
  });

  it('answers within 24 hours of their last message, and not a minute later', async () => {
    const net = await page({ '/messages': { body: { message_id: 'm_9' } } });
    net.rules['platform=messenger'] = talk({ id: 'm_1', by: 'them', text: 'Hello?' });
    await checkSocialInbox(ctx, net.deps);
    const id = listMail(ctx).items[0]?.id ?? '';
    expect(getMail(ctx, id).replyTo).toBe('Kim Lee');
    expect(socialAnswering(ctx, id)).toMatchObject({
      closed: null,
      until: '2026-12-04T00:00:00.000Z',
    });
    ctx.advance(23 * HOUR);
    const done = await replyToSocial(ctx, id, { body: 'Yes, till five.', done: true }, net.deps);
    expect(done).toMatchObject({ status: 'done', unread: 0 });
    expect(said(net.to('100/messages').at(-1))).toEqual({
      recipient: { id: '555' },
      messaging_type: 'RESPONSE',
      message: { text: 'Yes, till five.' },
    });
    // Reading our own answer back adds nothing, whatever number it has there.
    net.rules['platform=messenger'] = talk(
      { id: 'm_9', by: 'us', text: 'Yes, till five.' },
      { id: 'm_other', by: 'us', text: 'Yes, till five.' },
    );
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    ctx.advance(HOUR);
    const before = net.asked.length;
    await expect(replyToSocial(ctx, id, { body: 'Hi' }, net.deps)).rejects.toThrow(
      'that has passed',
    );
    expect(net.asked).toHaveLength(before);
    expect(getMail(ctx, id).messages).toHaveLength(2);
  });

  it('shows what was answered on the phone, but starts nothing from it', async () => {
    const net = await page();
    net.rules['platform=messenger'] = talk({ id: 'm_1', by: 'us', text: 'We wrote first' });
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    net.rules['platform=messenger'] = talk(
      { id: 'm_3', by: 'us', text: 'Sure!' },
      { id: 'm_2', by: 'them' },
    );
    expect(await checkSocialInbox(ctx, net.deps)).toBe(2);
    const [c] = listMail(ctx).items;
    expect(c?.unread).toBe(0);
    expect(getMail(ctx, c?.id ?? '').messages.map((m) => m.body)).toContain(
      'Sent something SAM can’t show (a picture, a sticker or a file)',
    );
  });

  it('takes comments in, and answers them in public at any time', async () => {
    const net = await page({
      '100/posts': {
        body: {
          data: [
            {
              id: '100_1',
              message: 'Tulips are in!',
              comments: {
                data: [
                  {
                    id: '100_1_9',
                    message: 'How much?',
                    created_time: at(),
                    from: { id: '555', name: 'Kim Lee' },
                  },
                  { id: '100_1_8', message: 'Our own', created_time: at(), from: { id: '100' } },
                ],
              },
            },
          ],
        },
      },
      '200/media': {
        body: {
          data: [
            {
              caption: '',
              comments: {
                data: [
                  { id: '17', text: 'Lovely', timestamp: at(), username: 'kim.lee' },
                  { id: '18', text: 'Thanks', timestamp: at(), username: 'bloom' },
                ],
              },
            },
          ],
        },
      },
      '100_1_9/comments': { body: { id: '100_1_10' } },
      '17/replies': { body: { id: '19' } },
    });
    setSocialInbox(ctx, 'instagram', true);
    expect(await checkSocialInbox(ctx, net.deps)).toBe(2);
    const { items } = listMail(ctx);
    expect(items.map((c) => c.subject).sort()).toEqual([
      'Comment on your post',
      'Comment on “Tulips are in!”',
    ]);
    ctx.advance(72 * HOUR);
    for (const c of items) {
      expect(socialAnswering(ctx, c.id)).toMatchObject({ kind: 'comment', closed: null });
      await replyToSocial(ctx, c.id, { body: '20 pounds' }, net.deps);
    }
    expect(said(net.to('/replies')[0])).toEqual({ message: '20 pounds' });
    expect(net.to('100_1_9/comments')).toHaveLength(1);
  });

  it('says it when comments come without a name', async () => {
    const net = await page({
      '100/posts': {
        body: { data: [{ comments: { data: [{ id: '1', message: 'Hi', created_time: at() }] } }] },
      },
    });
    await checkSocialInbox(ctx, net.deps);
    expect(problemOf('facebook')).toContain('did not say who wrote a comment');
    expect(listMail(ctx).items).toEqual([]);
  });

  it('leaves a network alone for a while after trouble, and the others go on', async () => {
    const net = await page({ 'platform=messenger': 'offline', ...BOT, getUpdates: { body: {} } });
    await connect.telegram(ctx, net.deps);
    await checkSocialInbox(ctx, net.deps);
    expect(problemOf('facebook')).toContain('could not be reached');
    expect(problemOf('telegram')).toBeNull();
    await checkSocialInbox(ctx, net.deps);
    expect(net.to('platform=messenger')).toHaveLength(1);
    expect(net.to('getUpdates')).toHaveLength(2);
    ctx.advance(HOUR);
    net.rules['platform=messenger'] = none;
    await checkSocialInbox(ctx, net.deps);
    expect(problemOf('facebook')).toBeNull();
  });

  it('keeps nothing when it was switched off meanwhile', async () => {
    const net = await page();
    net.rules['platform=messenger'] = () => {
      setSocialInbox(ctx, 'facebook', false);
      return talk({ id: 'm_1', by: 'them', text: 'Hello?' });
    };
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    expect(listMail(ctx).items).toEqual([]);
  });

  it('says when an answer may have arrived, and never sends it again by itself', async () => {
    const net = await page();
    net.rules['platform=messenger'] = talk({ id: 'm_1', by: 'them', text: 'Hello?' });
    await checkSocialInbox(ctx, net.deps);
    const id = listMail(ctx).items[0]?.id ?? '';
    net.rules['/messages'] = 'offline';
    await expect(replyToSocial(ctx, id, { body: 'Hi' }, net.deps)).rejects.toThrow(
      'Look there before you send it again',
    );
    expect(net.to('100/messages')).toHaveLength(1);
    net.rules['/messages'] = { status: 403, body: { error: { code: 10, message: 'Outside' } } };
    await expect(replyToSocial(ctx, id, { body: 'Hi' }, net.deps)).rejects.toThrow(
      'could not be sent: Facebook said no: “Outside”',
    );
    expect(getMail(ctx, id).messages.filter((m) => m.problem !== null)).toHaveLength(2);
    await expect(replyToSocial(ctx, id, { body: 'x'.repeat(2001) }, net.deps)).rejects.toThrow(
      '2,000',
    );
    disconnectSocial(ctx, 'facebook');
    expect(socialAnswering(ctx, id).closed).toContain('not connected any more');
  });
});

describe('Telegram', () => {
  const update = (n: number, text: string | undefined, more: Record<string, unknown> = {}) => ({
    update_id: n,
    message: {
      message_id: n,
      date: ctx.now().getTime() / 1000,
      from: { id: 42, is_bot: false, first_name: 'Ana', last_name: 'Silva' },
      chat: { id: 42, type: 'private' },
      ...(text === undefined ? { sticker: {} } : { text }),
      ...more,
    },
  });

  it('takes in what people write to the bot, once, and answers there', async () => {
    const net = fakeNet({
      ...BOT,
      getUpdates: (a) => ({
        body: {
          ok: true,
          result: [
            update(1, '/start'),
            update(2, 'Do you deliver?'),
            update(3, undefined),
            update(4, 'In a group', { chat: { id: -5, type: 'group' } }),
            { update_id: 5, edited_message: {} },
          ].filter((u) => u.update_id >= Number(said(a).offset ?? 0)),
        },
      }),
      sendMessage: { body: { ok: true, result: { message_id: 6 } } },
    });
    await connect.telegram(ctx, net.deps);
    expect(await checkSocialInbox(ctx, net.deps)).toBe(2);
    expect(await checkSocialInbox(ctx, net.deps)).toBe(0);
    expect(said(net.to('getUpdates').at(-1)).offset).toBe(6);
    const [c] = listMail(ctx).items;
    expect(c).toMatchObject({ contactName: 'Ana Silva', channel: 'telegram', unread: 2 });
    ctx.advance(100 * HOUR);
    expect(socialAnswering(ctx, c?.id ?? '')).toMatchObject({ until: null, closed: null });
    await replyToSocial(ctx, c?.id ?? '', { body: 'We do!' }, net.deps);
    expect(said(net.to('sendMessage')[0])).toEqual({ chat_id: 42, text: 'We do!' });
  });

  it('explains that another program has the bot, without giving the key away', async () => {
    const net = fakeNet({
      ...BOT,
      getUpdates: {
        status: 409,
        body: { ok: false, description: "Conflict: can't use getUpdates while webhook is active" },
      },
    });
    await connect.telegram(ctx, net.deps);
    await checkSocialInbox(ctx, net.deps);
    expect(problemOf('telegram')).toContain('Make a bot only for SAM');
    net.rules.getUpdates = 'offline';
    ctx.advance(HOUR);
    await checkSocialInbox(ctx, net.deps);
    expect(problemOf('telegram')).toBe('Telegram could not be reached');
    net.rules.getMe = { body: { ok: true } };
    await expect(connect.telegram(ctx, net.deps)).rejects.toThrow('does not know');
  });

  it('goes on in a ticket, and moves with the contact', async () => {
    const net = fakeNet({
      ...BOT,
      getUpdates: { body: { result: [update(2, 'My vase broke')] } },
      sendMessage: { body: { result: { message_id: 9 } } },
    });
    await connect.telegram(ctx, net.deps);
    await checkSocialInbox(ctx, net.deps);
    const c = listMail(ctx).items[0];
    const id = c?.id ?? '';
    await expect(replyToMail(ctx, {} as never, id, { body: 'x' })).rejects.toThrow(
      'social network',
    );
    await expect(replyToText(ctx, {} as never, id, { body: 'x' })).rejects.toThrow(
      'social network',
    );
    const ticket = ticketFromMail(ctx, id);
    expect(ticket.channel).toBe('chat');
    await expect(replyToSocial(ctx, id, { body: 'x' }, net.deps)).rejects.toThrow('ticket now');
    const deps = { social: net.deps };
    expect(
      await answerTicket(ctx, ticket.id, { body: 'Only us', internal: true }, deps),
    ).toMatchObject({ sentBy: null });
    expect(await answerTicket(ctx, ticket.id, { body: 'A new one is coming' }, deps)).toMatchObject(
      {
        sentBy: 'social',
      },
    );
    expect(net.to('sendMessage')).toHaveLength(1);
    // The next message goes to the ticket; after it closed, a new conversation starts.
    net.rules.getUpdates = { body: { result: [update(3, 'Thanks')] } };
    await checkSocialInbox(ctx, net.deps);
    expect(listMail(ctx).items).toHaveLength(1);
    updateTicket(ctx, ticket.id, { status: 'closed' });
    net.rules.getUpdates = { body: { result: [update(4, 'Hello again')] } };
    await checkSocialInbox(ctx, net.deps);
    expect(listMail(ctx).items).toHaveLength(2);

    const old = c?.contactId ?? '';
    const ana = createContact(ctx, { email: 'ana@example.com' }).id;
    mergeContacts(ctx, ana, old);
    net.rules.getUpdates = { body: { result: [update(5, 'Me again')] } };
    await checkSocialInbox(ctx, net.deps);
    expect(new Set(listMail(ctx).items.map((x) => x.contactId))).toEqual(new Set([ana]));
    expect(exportContactData(ctx, ana).socialAccounts).toMatchObject([{ person_id: '42' }]);
    eraseContact(ctx, ana, erasureConfirmation(getContact(ctx, ana)));
    expect(ctx.db.prepare('SELECT count(*) FROM social_people').pluck().get()).toBe(0);
  });

  it('solves linked tickets even where no answer can be sent any more', async () => {
    const net = await page();
    net.rules['platform=messenger'] = talk({ id: 'm_1', by: 'them', text: 'It is down' });
    await checkSocialInbox(ctx, net.deps);
    const theirs = ticketFromMail(ctx, listMail(ctx).items[0]?.id ?? '');
    const main = createTicket(ctx, { subject: 'Down', channel: 'manual' });
    linkTicket(ctx, theirs.id, main.id);
    updateTicket(ctx, main.id, { status: 'solved' });
    ctx.advance(48 * HOUR);
    await expect(answerTicket(ctx, theirs.id, { body: 'Hi' }, {})).rejects.toThrow('has passed');
    const r = await solveLinkedTickets(ctx, main.id, { body: 'Fixed' });
    expect(r.problems).toHaveLength(1);
    expect(getTicket(ctx, theirs.id).status).toBe('solved');
  });
});
