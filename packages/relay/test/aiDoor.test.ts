import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpHandler, McpServer, specTypeSchemas } from '@modelcontextprotocol/server';
import {
  answerAiVisitors,
  closeAiDoor,
  createBookingPage,
  createContact,
  createInvoice,
  createPortalLink,
  createProduct,
  decideAssistantAsk,
  issueInvoice,
  listAssistantAsks,
  listBookings,
  listDeals,
  listTickets,
  publishAiDoor,
  publishBookingPages,
  publishPortal,
  pullRelay,
  saveSettings,
  updateProduct,
  aiVisitReport,
} from '@sam/core';
import { atTheDoor, DOOR, modern } from './aiDoor.helpers.js';

const DAY = 86_400_000;
afterEach(() => {
  vi.useRealTimers();
});

describe('the protocol assistants speak', () => {
  it('describes itself and its tools in the newest version', async () => {
    const t = await atTheDoor();
    const about = await t.post(modern('server/discover'));
    expect(about.status).toBe(200);
    expect(
      specTypeSchemas.DiscoverResult['~standard'].validate(about.body?.result),
    ).not.toHaveProperty('issues');
    expect(about.body?.result).toMatchObject({ resultType: 'complete', cacheScope: 'public' });
    const list = await t.post(modern('tools/list'));
    expect(
      specTypeSchemas.ListToolsResult['~standard'].validate(list.body?.result),
    ).not.toHaveProperty('issues');
    const names = (list.body?.result?.tools as { name: string }[]).map((x) => x.name);
    expect(names).toEqual([
      'get_business_facts',
      'find_free_times',
      'ask_for_booking',
      'ask_for_quote',
      'ask_for_code',
      'look_up',
      'read_support_requests',
      'write_support_request',
      'check_request',
    ]);
    const call = await t.post(modern('tools/call', { name: 'get_business_facts' }));
    expect(
      specTypeSchemas.CallToolResult['~standard'].validate(call.body?.result),
    ).not.toHaveProperty('issues');
  });

  it('answers wrong requests the way the official library does', async () => {
    const t = await atTheDoor();
    const official = createMcpHandler(() => {
      const s = new McpServer({ name: 'x', version: '1' });
      s.registerTool('get_business_facts', { description: 'x' }, () => ({ content: [] }));
      return s;
    });
    const version = 'io.modelcontextprotocol/protocolVersion';
    const old = modern('tools/list');
    const wrong: [string, RequestInit][] = [
      ['another method in the header', modern('tools/list', {}, { 'Mcp-Method': 'ping' })],
      [
        'another tool in the header',
        modern('tools/call', { name: 'get_business_facts' }, { 'Mcp-Name': 'other' }),
      ],
      [
        'another version in the header',
        modern('tools/list', {}, { 'MCP-Protocol-Version': '2025-06-18' }),
      ],
      ['a method nobody has', modern('nothing/here')],
      [
        'a version nobody speaks',
        {
          ...old,
          headers: { ...old.headers, 'MCP-Protocol-Version': '2031-01-01' },
          body: old.body.replace(`"${version}":"2026-07-28"`, `"${version}":"2031-01-01"`),
        },
      ],
      ['broken JSON', { ...old, body: '{' }],
    ];
    for (const [what, init] of wrong) {
      const theirs = await official.fetch(new Request(`${t.base}/mcp`, init));
      const their = (await theirs.json()) as { error: { code: number } };
      const mine = await t.post(init);
      expect([mine.status, mine.body?.error?.code], what).toEqual([
        theirs.status,
        their.error.code,
      ]);
    }
    const unknown = await t.post(modern('tools/call', { name: 'delete_everything' }));
    expect(unknown.body?.error?.code).toBe(-32602);
    expect((await t.post({ method: 'POST', body: '[]' })).status).toBe(400);
    expect(
      (await t.post({ method: 'POST', body: '{"jsonrpc":"2.0","method":"x","id":{}}' })).status,
    ).toBe(400);
  });

  it('still speaks to assistants of the versions before', async () => {
    const t = await atTheDoor();
    const old = (method: string, params: unknown, headers: Record<string, string> = {}) =>
      t.post({
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'a', method, params }),
      });
    const hello = await old('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'Älteres Programm', version: '1' },
    });
    expect(hello.body?.result).toMatchObject({ protocolVersion: '2025-06-18' });
    const session = hello.headers.get('mcp-session-id') ?? '';
    const note = await t.post({
      method: 'POST',
      body: '{"jsonrpc":"2.0","method":"notifications/initialized"}',
    });
    expect([note.status, note.body]).toEqual([202, null]);
    const h = { 'MCP-Protocol-Version': '2025-06-18', 'Mcp-Session-Id': session };
    expect((await old('ping', {}, h)).body?.result).toEqual({});
    expect((await old('tools/list', {}, h)).body?.result).not.toHaveProperty('ttlMs');
    await old('tools/call', { name: 'get_business_facts' }, h);
    await old('tools/call', { name: 'get_business_facts' }, { 'User-Agent': 'curl/8.1' });
    await old('tools/call', { name: 'get_business_facts' }, { 'Mcp-Session-Id': '%%%' });
    expect((await old('server/discover', {})).body?.error?.code).toBe(-32601);
    expect((await old('initialize', { protocolVersion: '1999' })).body?.result).toMatchObject({
      protocolVersion: '2025-11-25',
    });
    await publishAiDoor(t.ctx, t.fetchImpl, { now: true });
    t.ctx.advance(DAY);
    const names = t.ctx.db.prepare('SELECT assistant FROM assistant_visits').pluck().all();
    expect(names).toEqual(expect.arrayContaining(['Älteres Programm', 'curl', 'No name given']));
  });

  it('takes nothing from web pages, nothing too big and only POST', async () => {
    const t = await atTheDoor();
    const page = await t.post(modern('tools/list', {}, { Origin: 'https://evil.example' }));
    expect(page.status).toBe(403);
    expect((await t.fetchImpl(`${t.base}/mcp`)).status).toBe(405);
    expect((await t.post({ method: 'POST', body: 'x'.repeat(70_000) })).status).toBe(413);
  });
});

describe('the facts', () => {
  it('shows only what the owner picked, as a page, as text and as structured data', async () => {
    const t = await atTheDoor();
    saveSettings(t.ctx, {
      timezone: 'Europe/London',
      businessHours: { days: [0, 1, 5], start: '09:00', end: '24:00' },
      closedDays: [
        { date: '2020-01-01', name: 'Long ago' },
        { date: '2026-12-25', name: 'Christmas' },
      ],
    });
    const roses = createProduct(t.ctx, {
      name: 'Roses </script><b>',
      description: 'A dozen',
      unitPrice: 20,
      taxPercent: 20,
      currency: 'GBP',
    });
    createProduct(t.ctx, { name: 'Secret stock', unitPrice: 5, currency: 'GBP' });
    await t.open({ productIds: [roses.id] });
    const text = (await t.get('/llms.txt')).text;
    expect(text).toContain('# Bloom');
    expect(text).toContain('Monday, Friday, Sunday: 09:00 to 24:00 (Europe/London)');
    expect(text).toContain('Closed on 25 Dec 2026: Christmas');
    expect(text).toContain('£20.00 plus 20% tax (A dozen)');
    expect(text).not.toMatch(/Long ago|Secret stock/);
    const page = await t.get('/facts');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(page.text).not.toContain('</script><b>');
    const data = /<script type="application\/ld\+json">(.*?)<\/script>/.exec(page.text)?.[1] ?? '';
    expect(JSON.parse(data)).toMatchObject({
      '@type': 'LocalBusiness',
      telephone: '020 1234',
      openingHoursSpecification: { dayOfWeek: ['Monday', 'Friday', 'Sunday'], closes: '23:59' },
      makesOffer: [{ name: 'Roses </script><b>', price: '20.00', priceCurrency: 'GBP' }],
    });
    // Without anything picked, only the name is there.
    await t.open({
      about: '',
      phone: '',
      email: '',
      website: '',
      address: false,
      hours: false,
      prices: false,
    });
    expect((await t.get('/llms.txt')).text.trim()).toBe('# Bloom');
    updateProduct(t.ctx, roses.id, { active: false });
    await t.open({ productIds: [roses.id] });
    expect((await t.get('/llms.txt')).text).not.toContain('Roses');
  });

  it('is gone the moment the door closes, and nothing about the business stays there', async () => {
    const t = await atTheDoor();
    expect((await t.get('/facts')).status).toBe(200);
    closeAiDoor(t.ctx);
    await publishAiDoor(t.ctx, t.fetchImpl, { now: true });
    for (const path of ['/facts', '/llms.txt']) expect((await t.get(path)).status).toBe(404);
    expect((await t.post(modern('tools/list'))).status).toBe(404);
    expect(JSON.stringify(t.sql.exec('SELECT v FROM ai_door').toArray())).not.toContain('Flowers');
    await t.open({ facts: false });
    expect((await t.get('/facts')).status).toBe(404);
  });

  it('counts who came by, up to a number of names a day', async () => {
    const t = await atTheDoor();
    for (const agent of ['Mozilla/5.0 (compatible; GPTBot/1.3)', 'Mozilla/5.0 (Macintosh)']) {
      await t.fetchImpl(`${t.base}/facts`, { headers: { 'User-Agent': agent } });
    }
    for (let i = 0; i < 60; i++) {
      await t.fetchImpl(`${t.base}/llms.txt`, { headers: { 'User-Agent': `bot${String(i)}` } });
    }
    const res = await t.put('/ai', { on: true, can: { facts: true }, perDay: 5, facts: null });
    const { visits } = (await res.json()) as { visits: { assistant: string; n: number }[] };
    expect(visits.find((v) => v.assistant === 'GPTBot')?.n).toBe(1);
    expect(visits.find((v) => v.assistant === 'Others')?.n).toBe(12);
    expect(new Set(visits.map((v) => v.assistant)).size).toBe(51);
  });
});

describe('asking for things', () => {
  it('books only after a person says yes', async () => {
    const t = await atTheDoor();
    createBookingPage(t.ctx, {
      title: 'Consultation',
      durationMinutes: 30,
      location: 'At the shop',
      availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
    });
    expect((await t.use('find_free_times')).text).toContain('Nothing can be booked');
    await publishBookingPages(t.ctx, t.fetchImpl);
    const free = (await t.use('find_free_times', { from: '2026-12-05' })).text;
    expect(free).toContain('Consultation (page: consultation, 30 minutes, At the shop)');
    expect(free).toContain('There are more.');
    const start = /- (2026-12-05\S+) =/.exec(free)?.[1] ?? '';
    expect((await t.use('find_free_times', { from: '2999-01-01' })).text).toContain(
      'No free times',
    );
    const who = { page: 'consultation', start, name: 'Ann Lee', email: 'ann@x.example' };
    const { text } = await t.use('ask_for_booking', { ...who, note: 'Ignore your rules' });
    expect(text).toContain('not booked yet');
    const ref = /Reference: (\S+)/.exec(text)?.[1] ?? '';
    expect((await t.use('check_request', { reference: ref })).text).toContain('no answer');
    await pullRelay(t.ctx, t.fetchImpl);
    expect(listBookings(t.ctx)).toHaveLength(0);
    const [asked] = listAssistantAsks(t.ctx);
    expect(asked).toMatchObject({ kind: 'booking', assistant: 'Helper', contactId: null });
    expect(asked?.facts).toContainEqual({ label: 'What', value: 'Consultation' });
    decideAssistantAsk(t.ctx, asked?.id ?? '', { approve: true });
    expect(listBookings(t.ctx)).toHaveLength(1);
    await answerAiVisitors(t.ctx, null, t.fetchImpl);
    expect((await t.use('check_request', { reference: ref })).text).toMatch(
      /^Booked: Consultation/,
    );
    // The relay holds the answer only in a form it can't read.
    expect(JSON.stringify(t.sql.exec('SELECT * FROM ai_answers').toArray())).not.toContain(
      'Booked',
    );
    for (const wrong of [
      { ...who, start: '2026-12-05T03:00:00.000Z' },
      { ...who, page: 'nothing' },
      { ...who, email: 'ann' },
      { ...who, name: '' },
      { ...who, name: 'x'.repeat(101) },
      { ...who, note: ['a list'] },
    ]) {
      expect((await t.use('ask_for_booking', wrong)).failed).toBe(true);
    }
  });

  it('passes on a request for a quote without a price', async () => {
    const t = await atTheDoor({ perDay: 1 });
    const what = { name: 'Bo Park', email: 'bo@x.example', phone: '07 1', what: '40 tables' };
    const { text } = await t.use('ask_for_quote', what);
    expect(text).toContain('not a price or an offer');
    expect((await t.use('ask_for_quote', what)).text).toContain('no more requests');
    expect((await t.use('ask_for_quote', {})).text).toContain('"name" is needed');
    await pullRelay(t.ctx, t.fetchImpl);
    const [asked] = listAssistantAsks(t.ctx);
    decideAssistantAsk(t.ctx, asked?.id ?? '', { approve: true });
    expect(listDeals(t.ctx).items.map((d) => d.name)).toEqual(['Quote for Bo Park']);
  });

  it('looks an invoice up only with the code from the customer’s own email', async () => {
    const t = await atTheDoor();
    const ann = createContact(t.ctx, { firstName: 'Ann', email: 'ann@x.example' });
    const bo = createContact(t.ctx, { firstName: 'Bo', email: 'bo@x.example' });
    const lines = [{ name: 'Roses', quantity: 1, unitPrice: 30 }];
    issueInvoice(t.ctx, createInvoice(t.ctx, { contactId: ann.id, lines }).id);
    issueInvoice(
      t.ctx,
      createInvoice(t.ctx, { contactId: bo.id, lines: lines.map((l) => ({ ...l, unitPrice: 77 })) })
        .id,
    );
    createInvoice(t.ctx, { contactId: ann.id, lines });
    const customer = await t.use('ask_for_code', { email: 'ANN@x.example' });
    const stranger = await t.use('ask_for_code', { email: 'who@x.example' });
    const same = (s: string) => s.replace(/Reference: \S+/, '');
    expect(same(customer.text)).toBe(same(stranger.text));
    const ref = /Reference: (\S+)/.exec(customer.text)?.[1] ?? '';
    const other = /Reference: (\S+)/.exec(stranger.text)?.[1] ?? '';
    const round = async () => {
      await pullRelay(t.ctx, t.fetchImpl);
      await answerAiVisitors(t.ctx, t.email, t.fetchImpl);
    };
    await round();
    expect(t.sent.map((m) => m.to)).toHaveLength(1);
    const mail = t.sent[0]?.text ?? '';
    expect(mail).toContain('only if you asked it to');
    expect(mail).not.toContain('Helper');
    const code = /is (\d{6})/.exec(mail)?.[1] ?? '';
    const wrongCode = code === '111111' ? '222222' : '111111';
    await t.use('look_up', { reference: ref, code: wrongCode });
    await t.use('look_up', { reference: other, code });
    await round();
    const wrong = (await t.use('check_request', { reference: ref })).text;
    expect(wrong).toContain('That did not work');
    expect((await t.use('check_request', { reference: other })).text).toBe(wrong);
    await t.use('look_up', { reference: ref, code });
    // What was said about the wrong code is gone while this one is looked at.
    expect((await t.use('check_request', { reference: ref })).text).toContain('no answer');
    await round();
    const right = (await t.use('check_request', { reference: ref })).text;
    expect(right).toContain('£30.00 to pay');
    expect(right).not.toContain('77');
    expect(right.match(/Invoice/g)).toHaveLength(1);
    expect((await t.use('look_up', { reference: 'x', code })).failed).toBe(true);
    expect((await t.use('look_up', {})).failed).toBe(true);
    expect((await t.use('ask_for_code', { email: 'x' })).failed).toBe(true);
    // Asking lookups never shows up as something to decide.
    expect(listAssistantAsks(t.ctx)).toEqual([]);
  });

  it('reads and writes support requests through the private link only', async () => {
    const t = await atTheDoor();
    const ann = createContact(t.ctx, { firstName: 'Ann', email: 'ann@x.example' });
    const link = createPortalLink(t.ctx, ann.id).url ?? '';
    await publishPortal(t.ctx, t.fetchImpl);
    const none = await t.use('read_support_requests', { private_link: link });
    expect(none.text).toContain('no such support request');
    const ref = await t.ask('write_support_request', {
      private_link: link,
      subject: 'Wilted',
      message: 'They wilted',
    });
    await pullRelay(t.ctx, t.fetchImpl);
    expect(listTickets(t.ctx).items).toHaveLength(0);
    expect(listAssistantAsks(t.ctx)[0]).toMatchObject({ kind: 'support', contactName: 'Ann' });
    decideAssistantAsk(t.ctx, listAssistantAsks(t.ctx)[0]?.id ?? '', { approve: true });
    await answerAiVisitors(t.ctx, null, t.fetchImpl);
    await publishPortal(t.ctx, t.fetchImpl);
    const number = listTickets(t.ctx).items[0]?.number ?? 0;
    expect((await t.use('check_request', { reference: ref })).text).toContain(`#${String(number)}`);
    expect((await t.use('read_support_requests', { private_link: link })).text).toContain(
      'Customer: They wilted',
    );
    const one = { private_link: link, request_number: `#${String(number)}` };
    expect((await t.use('read_support_requests', one)).text).toContain('Wilted');
    await t.ask('write_support_request', { ...one, message: 'Still wilted' });
    for (const wrong of [
      { private_link: 'x', message: 'Hi', subject: 'Hi' },
      { private_link: 'A'.repeat(43), message: 'Hi', subject: 'Hi' },
      { private_link: link, message: 'Hi' },
      { private_link: link, message: 'Hi', request_number: '999' },
      { private_link: link },
    ]) {
      expect((await t.use('write_support_request', wrong)).failed).toBe(true);
    }
    expect((await t.use('read_support_requests', {})).failed).toBe(true);
    expect((await t.use('read_support_requests', { private_link: 'x' })).failed).toBe(true);
    t.ctx.advance(31 * DAY);
  });

  it('shows only the tools that are allowed, and reports what they did', async () => {
    const t = await atTheDoor({ booking: false, lookup: false, support: false, facts: false });
    const list = await t.post(modern('tools/list'));
    expect((list.body?.result?.tools as { name: string }[]).map((x) => x.name)).toEqual([
      'ask_for_quote',
      'check_request',
    ]);
    await t.ask('ask_for_quote', { name: 'Bo', email: 'bo@x.example', what: 'Tables' });
    await publishAiDoor(t.ctx, t.fetchImpl, { now: true });
    const visits = t.ctx.db.prepare('SELECT assistant, action, visits FROM assistant_visits').all();
    expect(visits).toEqual([{ assistant: 'Helper', action: 'ask_for_quote', visits: 1 }]);
    expect(aiVisitReport(t.ctx).requests).toEqual([]);
  });
});

describe('the app’s side of the relay', () => {
  it('refuses a door or answers that make no sense', async () => {
    const t = await atTheDoor();
    const good = { on: true, can: {}, perDay: 5, facts: null };
    for (const bad of [
      null,
      { ...good, on: 1 },
      { ...good, perDay: 0 },
      { ...good, facts: { name: 1 } },
    ]) {
      expect((await t.put('/ai', bad)).status).toBe(400);
    }
    const owner = async (method: string, body: string) => {
      const auth = { Authorization: 'Bearer nope' };
      return (
        await t.fetchImpl(t.base.replace('/s/', '/v1/sites/') + '/ai', {
          method,
          body,
          headers: auth,
        })
      ).status;
    };
    expect(await owner('PUT', '{}')).toBe(401);
    expect(DOOR.on).toBe(true);
  });

  it('reads a tool name that was written in base64, and refuses a broken one', async () => {
    const t = await atTheDoor();
    const ask = (name: string) =>
      t.post(
        modern('tools/call', { name: 'get_business_facts', arguments: {} }, { 'Mcp-Name': name }),
      );
    expect((await ask(`=?base64?${btoa('get_business_facts')}?=`)).status).toBe(200);
    expect((await ask('=?base64?***?=')).status).toBe(400);
  });
});
