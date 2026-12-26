import { describe, expect, it } from 'vitest';
import {
  addProspects,
  companyFacts,
  createCompany,
  createContact,
  createUser,
  eraseContact,
  erasureConfirmation,
  findBusiness,
  getCompany,
  getContact,
  getProspect,
  getTemplate,
  listTemplates,
  prospectToSam,
  readProspect,
  removeProspect,
  saveGoodCustomer,
  saveHouseKey,
  saveSettings,
  SamError,
  searchBusinesses,
  sendFirstMessage,
  setAiStopped,
  setMarketingApproval,
  subscribe,
  suppress,
  unsubscribe,
  updateProspect,
  type EmailTransport,
  type OutgoingEmail,
} from '../src/index.js';
import { fakeAi } from './batch6FrontDesk.fakes.js';
import {
  fakeNet,
  HOUSE,
  HOUSE_KEY,
  houseCompany,
  ROSE_CONTACT,
  ROSE_HOME,
} from './batch7Companies.fakes.js';
import { makeCtx, type TestCtx } from './helpers.js';

const rose = () =>
  fakeNet({
    'https://rosebakery.test/': ROSE_HOME,
    'https://rosebakery.test/contact': ROSE_CONTACT,
  });
const CLAIMS = {
  claims: [
    {
      says: 'They bake sourdough bread for cafés.',
      page: 1,
      words: 'bake sourdough bread for cafés',
    },
    { says: 'The owner is Rosie.', page: 1, words: 'We bake sourdough bread' },
    { says: 'They have 40 ovens.', page: 1, words: 'We bake sourdough bread' },
    { says: 'They write to {{email}}.', page: 1, words: 'We bake sourdough bread' },
  ],
};
const DRAFT = {
  fits: 'They bake for cafés. They have 99 shops.',
  subject: 'Flour for\nyour bakery',
  message:
    'Hello, we mill flour near Leeds.\n\nSee https://bad.test now! We save you 50 percent. Shall we send a bag {{first_name}}? Would you like to try our flour?',
};
const ai = () => fakeAi((system) => (system.includes('You describe a company') ? CLAIMS : DRAFT));

function fakeMail() {
  const sent: OutgoingEmail[] = [];
  const transport: EmailTransport = {
    send: (m) => {
      sent.push(m);
      return Promise.resolve({ providerMessageId: `m${String(sent.length)}` });
    },
  };
  return { sent, transport };
}

function business(ctx: TestCtx) {
  saveSettings(ctx, {
    businessName: 'Mill Lane Flour',
    fromName: 'Mill Lane Flour',
    fromEmail: 'hello@flour.test',
    postalAddress: '1 Mill Lane, Leeds',
  });
  saveGoodCustomer(ctx, 'Small bakeries that need good flour');
}
const onlyOne = (ctx: TestCtx) => findBusiness(ctx).list[0]?.id ?? '';

async function drafted() {
  const ctx = makeCtx();
  business(ctx);
  addProspects(ctx, { typed: 'Rose Bakery, rosebakery.test' });
  const id = onlyOne(ctx);
  await readProspect(ctx, ai().model, id, rose().deps);
  return { ctx, id, ...fakeMail() };
}

describe('finding companies', () => {
  it('searches the UK register and says which are known already', async () => {
    const ctx = makeCtx();
    const net = fakeNet({
      [`${HOUSE}/advanced-search/companies`]: {
        items: [
          houseCompany(),
          houseCompany({ company_name: 'KNOWN LTD', company_number: '00000001' }),
          houseCompany({ company_name: 'NEW LTD', company_number: '00000002', sic_codes: ['1'] }),
        ],
      },
    });
    const search = { kind: '10710', town: 'Leeds' };
    await expect(searchBusinesses(ctx, search, net.deps)).rejects.toThrow('free key');
    saveHouseKey(ctx, HOUSE_KEY);
    await expect(searchBusinesses(ctx, { kind: '10710' }, net.deps)).rejects.toThrow('give a town');
    await expect(searchBusinesses(ctx, { kind: '1', town: 'x' }, net.deps)).rejects.toThrow(
      'from the list',
    );
    createCompany(ctx, { name: 'Known' });
    const { found, more } = await searchBusinesses(ctx, search, net.deps);
    expect(more).toBe(false);
    const asked = new URL(net.asked[0]?.url ?? '').searchParams;
    expect(Object.fromEntries(asked)).toEqual({
      sic_codes: '10710',
      location: 'Leeds',
      company_status: 'active',
      size: '50',
    });
    expect(found.map((f) => [f.name, f.industry, f.skip])).toEqual([
      ['ROSE BAKERY LTD', 'Bakeries', null],
      ['KNOWN LTD', 'Bakeries', 'already in SAM'],
      ['NEW LTD', 'Bakeries', null],
    ]);
    const { url: _, skip: __, ...first } = found[0] ?? { url: '', skip: '' };
    expect(addProspects(ctx, { picked: [first, first] })).toEqual({
      added: 1,
      skipped: ['ROSE BAKERY LTD: twice in what you gave'],
    });
    const again = await searchBusinesses(ctx, { words: 'rose' }, net.deps);
    expect(again.found[0]?.skip).toBe('already on your list');

    const id = onlyOne(ctx);
    const added = prospectToSam(ctx, id);
    expect(getCompany(ctx, added.companyId ?? '')).toMatchObject({
      name: 'ROSE BAKERY LTD',
      industry: 'Bakeries',
      postcode: 'LS1 4AB',
    });
    expect(companyFacts(ctx, added.companyId ?? '').found.map((f) => f.kind)).toEqual([
      'address',
      'number',
    ]);
    expect(prospectToSam(ctx, id).companyId).toBe(added.companyId);
    removeProspect(ctx, id);
    expect((await searchBusinesses(ctx, search, net.deps)).found[0]?.skip).toBe('already in SAM');
    expect(() => {
      removeProspect(ctx, id);
    }).toThrow('not found');
  });

  it('takes a typed list, without who is known or asked for no email', () => {
    const ctx = makeCtx();
    createContact(ctx, { email: 'ann@person.test' });
    createCompany(ctx, { name: 'Whatever', domain: 'site.test' });
    suppress(ctx, 'email', 'office@stop.test', 'unsubscribed');
    const out = addProspects(ctx, {
      typed:
        'Rose Bakery, https://rosebakery.test/shop\n\nJust a Name\nonly.test\nPerson, person.test\nSite; www.site.test\nStop, stop.test\nrose bakery\n--',
    });
    expect(out).toEqual({
      added: 3,
      skipped: [
        'Person: already in SAM',
        'Site: already in SAM',
        'Stop: asked for no more email',
        'rose bakery: twice in what you gave',
      ],
    });
    expect(
      findBusiness(ctx)
        .list.map((p) => p.name)
        .sort(),
    ).toEqual(['Just a Name', 'Rose Bakery', 'only.test']);
    expect(addProspects(ctx, { typed: 'Rose, rosebakery.test' }).skipped).toEqual([
      'Rose: already on your list',
    ]);
    expect(() => addProspects(ctx, { typed: ' \n' })).toThrow('Pick a company');
    const many = Array.from({ length: 499 }, (_, i) => `Number ${String(i)}`).join('\n');
    expect(() => addProspects(ctx, { typed: many })).toThrow('holds 500');
  });
});

describe('reading a website and drafting', () => {
  it('keeps only what the website says, and drafts from that', async () => {
    const ctx = makeCtx();
    business(ctx);
    addProspects(ctx, { typed: 'Rose Bakery, rosebakery.test' });
    const { model, asked } = ai();
    const p = await readProspect(ctx, model, onlyOne(ctx), rose().deps);
    expect(p.about).toEqual([
      {
        says: 'They bake sourdough bread for cafés.',
        words: 'bake sourdough bread for cafés',
        url: 'https://rosebakery.test/',
      },
    ]);
    expect(p).toMatchObject({
      email: 'info@rosebakery.test',
      phone: '+441134960000',
      fits: 'They bake for cafés.',
      subject: 'Flour for your bakery',
      note: null,
      sentAt: null,
      contactId: null,
    });
    expect(p.body).toBe('Hello, we mill flour near Leeds.\n\nWould you like to try our flour?');
    expect(asked.join(' ')).not.toContain('rosie@');
    // What a person wrote stays when it is read again.
    updateProspect(ctx, { id: p.id, subject: 'My words', email: 'sales@rosebakery.test' });
    const again = await readProspect(ctx, model, p.id, rose().deps);
    expect(again).toMatchObject({ subject: 'My words', email: 'sales@rosebakery.test' });
  });

  it('goes on without the AI, and says what is missing', async () => {
    const ctx = makeCtx();
    addProspects(ctx, { typed: 'Rose Bakery' });
    const id = onlyOne(ctx);
    const read = (model: Parameters<typeof readProspect>[1]) =>
      readProspect(ctx, model, id, rose().deps);
    await expect(read(null)).rejects.toThrow('address of their website');
    updateProspect(ctx, { id, website: 'rosebakery.test' });
    expect((await read(null)).note).toContain('The AI is off');
    expect((await read(ai().model)).note).toContain('Describe a good customer first');
    expect((await read(fakeAi(() => 'no json').model)).note).toContain('found nothing');
    saveGoodCustomer(ctx, 'Bakeries');
    const broken = fakeAi((s) => {
      if (s.includes('You describe')) return CLAIMS;
      throw new SamError('CONFLICT', 'The AI is busy');
    });
    expect((await read(broken.model)).note).toBe('The AI is busy.');
    const bug = fakeAi(() => {
      throw new Error('bug');
    });
    await expect(read(bug.model)).rejects.toThrow('bug');
    const silent = fakeAi((s) => (s.includes('You describe') ? CLAIMS : 'nothing'));
    expect((await read(silent.model)).body).toBeNull();
    setAiStopped(ctx, true);
    updateProspect(ctx, { id, email: '' });
    suppress(ctx, 'email', 'info@rosebakery.test', 'unsubscribed');
    const p = await read(ai().model);
    expect(p.note).toContain('do-not-send list');
    expect(p.email).toBeNull();
  });

  it('takes only a general address', () => {
    const ctx = makeCtx();
    addProspects(ctx, { typed: 'Rose Bakery' });
    const id = onlyOne(ctx);
    for (const email of ['rosie@rosebakery.test', 'info@gmail.com', 'info']) {
      expect(() => updateProspect(ctx, { id, email }), email).toThrow('general address');
    }
    expect(updateProspect(ctx, { id, body: 'x', subject: '', website: '' })).toMatchObject({
      body: 'x',
      subject: null,
      website: null,
    });
  });
});

describe('the first message', () => {
  it('goes out once, with who sends it and a way out, and lands in SAM', async () => {
    const { ctx, id, sent, transport } = await drafted();
    const p = await sendFirstMessage(ctx, transport, { id, country: 'GB' });
    expect(p.sentAt).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: 'info@rosebakery.test', subject: 'Flour for your bakery' });
    expect(sent[0]?.text).toContain('Mill Lane Flour, 1 Mill Lane, Leeds');
    expect(sent[0]?.text).toContain('nsubscribe');
    expect(getCompany(ctx, p.companyId ?? '').domain).toBe('rosebakery.test');
    await expect(sendFirstMessage(ctx, transport, { id, country: 'GB' })).rejects.toThrow(
      'sent already',
    );
    expect(() => updateProspect(ctx, { id, body: 'more' })).toThrow('sent already');
    // Erased from SAM, the address goes from this list too.
    const contactId = p.contactId ?? '';
    eraseContact(ctx, contactId, erasureConfirmation(getContact(ctx, contactId)));
    expect(getProspect(ctx, id).email).toBeNull();
  });

  it('needs a yes where the law asks for one', async () => {
    const { ctx, id, sent, transport } = await drafted();
    const send = () => sendFirstMessage(ctx, transport, { id, country: 'DE' });
    await expect(send()).rejects.toThrow('In Germany a company has to agree');
    expect(getProspect(ctx, id).companyId).toBeNull();
    const contactId = prospectToSam(ctx, id).contactId ?? '';
    subscribe(ctx, contactId, { channel: 'email', basis: 'legitimate_interest', source: 'x' });
    await expect(send()).rejects.toThrow('has to agree');
    subscribe(ctx, contactId, { channel: 'email', basis: 'consent', source: 'By phone' });
    await send();
    expect(sent).toHaveLength(1);
  });

  it('asks a person to check where SAM does not know the rules', async () => {
    const { ctx, id, sent, transport } = await drafted();
    const input = { id, country: 'IN' };
    await expect(sendFirstMessage(ctx, transport, input)).rejects.toThrow('rules in India');
    await expect(sendFirstMessage(ctx, transport, { id, country: '' })).rejects.toThrow('country');
    await sendFirstMessage(ctx, transport, { ...input, checked: true });
    expect(sent).toHaveLength(1);
  });

  it('never goes to someone who said no', async () => {
    const { ctx, id, sent, transport } = await drafted();
    const send = () => sendFirstMessage(ctx, transport, { id, country: 'GB' });
    const contactId = prospectToSam(ctx, id).contactId ?? '';
    unsubscribe(ctx, contactId, 'email', 'x');
    await expect(send()).rejects.toThrow(/do-not-send|agreed/);
    suppress(ctx, 'email', 'info@rosebakery.test', 'complaint');
    await expect(send()).rejects.toThrow('do-not-send');
    updateProspect(ctx, { id, email: '' });
    await expect(send()).rejects.toThrow('needs an address');
    expect(sent).toEqual([]);
  });

  it('waits for an admin where marketing needs approval, and can be tried again', async () => {
    const { ctx, id, transport, sent } = await drafted();
    const sam = createUser(ctx, {
      email: 'sam@flour.test',
      name: 'Sam',
      role: 'owner',
      password: 'a long enough password',
    });
    setMarketingApproval(ctx, sam, true);
    const send = (t = transport) => sendFirstMessage(ctx, t, { id, country: 'GB' });
    await expect(send()).rejects.toThrow('approval');
    setMarketingApproval(ctx, sam, false);
    updateProspect(ctx, { id, body: 'Other words' });
    const down: EmailTransport = { send: () => Promise.reject(new Error('mailbox down')) };
    await expect(send(down)).rejects.toThrow('mailbox down');
    expect(getProspect(ctx, id).sentAt).toBeNull();
    await send();
    expect(sent[0]?.text).toContain('Other words');
    expect(listTemplates(ctx)).toHaveLength(1);
    expect(getTemplate(ctx, listTemplates(ctx)[0]?.id ?? '').kind).toBe('marketing');
  });
});
