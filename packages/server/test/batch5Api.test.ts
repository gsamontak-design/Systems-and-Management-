import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createUser,
  defineCustomField,
  eraseContact,
  saveRole,
  setUserDisabled,
  listAudit,
  type ApiKeyInput,
  type ChatModel,
  type Ctx,
  type User,
} from '@sam/core';
import { OPERATIONS } from '../src/api.js';
import { EXAMPLES } from '../src/publicApi/examples.js';
import { PER_MINUTE } from '../src/publicApi/limit.js';
import { inputsOf, openApi } from '../src/publicApi/openapi.js';
import { byKey, ROUTES } from '../src/publicApi/routes.js';
import { owner } from './kit.js';

afterEach(() => {
  vi.restoreAllMocks();
});

interface Reply {
  status: number;
  headers: Headers;
  body: { data?: never; next?: string | null; error?: { code: string; message: string } };
}

async function api(app: Parameters<typeof owner>[0] = {}) {
  const sam = await owner(app);
  const make = async (input: ApiKeyInput) =>
    (await sam.ok<{ key: string; apiKey: { id: string } }>('createApiKey', { ...input })).key;
  const as =
    (key: string) =>
    async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ): Promise<Reply> => {
      const res = await fetch(`${sam.base}/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return {
        status: res.status,
        headers: res.headers,
        body: (await res.json()) as Reply['body'],
      };
    };
  const all = as(await make({ name: 'Everything', access: 'change', maySend: true }));
  return { ...sam, make, as, all };
}
const data = (r: Reply) => r.body.data as unknown as Record<string, unknown>;
/** Someone who was there from the start. */
const first = (ctx: Ctx) =>
  String(ctx.db.prepare('SELECT id FROM contacts ORDER BY id LIMIT 1').pluck().get());
const list = (r: Reply) => r.body.data as unknown as { id: string }[];

describe('the public API', () => {
  it('runs every example on the guide page', async () => {
    const { all, ok } = await api();
    const guide = await ok<{ examples: typeof EXAMPLES }>('apiGuide');
    expect(guide.examples).toEqual(EXAMPLES);
    const ids: Record<string, string> = {};
    const fill = (s: string) => s.replace(/[A-Z]+_ID/g, (w) => ids[w] ?? w);
    for (const e of guide.examples) {
      const body = e.body && (JSON.parse(fill(JSON.stringify(e.body))) as unknown);
      const r = await all(
        e.method,
        fill(e.path).replace('/v1', ''),
        body,
        e.repeat === undefined ? {} : { 'Idempotency-Key': e.repeat },
      );
      expect([e.title, r.status < 300, r.body.error]).toEqual([e.title, true, undefined]);
      if (e.id !== undefined) ids[e.id] = String(data(r).id);
    }
    const found = await all('GET', '/contacts?search=ann%40example.com');
    expect(list(found)).toEqual([
      expect.objectContaining({ id: ids.CONTACT_ID, phone: '+14155550123' }),
    ]);
  });

  it('reads and changes each kind of record', async () => {
    const { all } = await api();
    const id = async (path: string, body: unknown) => {
      const r = await all('POST', path, body);
      expect([path, r.status, r.body.error]).toEqual([path, 201, undefined]);
      return String(data(r).id);
    };
    const contact = await id('/contacts', { firstName: 'Bo', email: 'bo@shop.example' });
    const company = await id('/companies', { name: 'Shop' });
    const deal = await id('/deals', { name: 'Fence', amount: 10, contactId: contact });
    const task = await id('/tasks', { title: 'Measure' });
    const project = await id('/projects', { name: 'Fence work' });
    const ticket = await id('/tickets', { subject: 'Gate stuck', contactId: contact });
    const product = await id('/products', { name: 'Post', unitPrice: 5 });
    const note = await id('/notes', { body: 'Likes oak', contactId: contact });
    await id('/activities', { type: 'call', contactId: contact, note: 'Rang twice' }).catch(
      () => undefined,
    );
    const lines = [{ name: 'Post', quantity: 2, unitPrice: 5 }];
    const invoice = await id('/invoices', { contactId: contact, lines });
    const quote = await id('/quotes', { title: 'Fence', contactId: contact, lines });

    for (const [path, one, patch] of [
      ['contacts', contact, { lastName: 'Ek' }],
      ['companies', company, { name: 'Shop two' }],
      ['deals', deal, { name: 'Long fence' }],
      ['projects', project, { name: 'Long fence work' }],
      ['tickets', ticket, { priority: 'high' }],
      ['invoices', invoice, { notes: 'Thank you' }],
      ['quotes', quote, { title: 'Long fence', validUntil: '2027-01-31' }],
    ] as const) {
      expect([path, (await all('PATCH', `/${path}/${one}`, patch)).body.error]).toEqual([
        path,
        undefined,
      ]);
      // The record alone, not everything the screen shows around it.
      expect(data(await all('GET', `/${path}/${one}`))).toMatchObject({ id: one, ...patch });
      expect(list(await all('GET', `/${path}`)).map((r) => r.id)).toContain(one);
    }
    expect((await all('PATCH', `/products/${product}`, { active: false })).status).toBe(200);
    expect(data(await all('POST', `/tasks/${task}/done`, { done: true }))).toMatchObject({
      status: 'done',
    });
    expect(list(await all('GET', `/contacts/${contact}/notes`))).toEqual([
      expect.objectContaining({ id: note, body: 'Likes oak' }),
    ]);
    expect((await all('DELETE', `/notes/${note}`)).body).toEqual({ data: null });
    await all('POST', `/invoices/${invoice}/issue`);
    await all('POST', `/invoices/${invoice}/payments`, { amount: 10, method: 'cash' });
    expect(list(await all('GET', `/invoices/${invoice}/payments`))).toHaveLength(1);
    await all('POST', `/tickets/${ticket}/notes`, { body: 'Ask Eva' });
    expect(list(await all('GET', `/tickets/${ticket}/messages`))).toHaveLength(1);
    // The business's own kinds of records, and what has no address of its own.
    await all('POST', '/actions/defineObject', {
      object: { key: 'boat', label: 'Boat', plural: 'Boats', fields: [] },
    });
    const boat = await id('/objects/boat/records', { name: 'Marie' });
    await all('PATCH', `/records/${boat}`, { name: 'Marie II' });
    expect(list(await all('GET', '/objects/boat/records'))).toEqual([
      expect.objectContaining({ id: boat, name: 'Marie II' }),
    ]);
    for (const path of [
      'pipelines',
      'expenses',
      'orders',
      'objects',
      'equipment',
      'time-entries',
    ]) {
      expect([path, (await all('GET', `/${path}`)).status]).toEqual([path, 200]);
    }
  });

  it('gives lists in pages, whole ones too', async () => {
    const { all } = await api();
    for (const path of ['contacts', 'products']) {
      for (const n of [1, 2, 3]) {
        const body =
          path === 'contacts'
            ? { firstName: `P${String(n)}` }
            : { name: `P${String(n)}`, unitPrice: 1 };
        await all('POST', `/${path}`, body);
      }
      const seen: string[] = [];
      let next: string | null | undefined;
      do {
        const r = await all('GET', `/${path}?limit=2${next == null ? '' : `&after=${next}`}`);
        expect(list(r).length).toBeLessThanOrEqual(2);
        seen.push(...list(r).map((x) => x.id));
        next = r.body.next;
      } while (next !== null && next !== undefined);
      const whole = list(await all('GET', `/${path}?limit=500`)).map((x) => x.id);
      expect(seen).toEqual(whole);
    }
    for (const bad of ['limit=0', 'limit=900', 'limit=x', 'after=gone', 'color=red']) {
      const r = await all('GET', `/products?${bad}`);
      expect([bad, r.status, r.body.error?.code]).toEqual([bad, 400, 'VALIDATION']);
    }
    // Filters keep their kind: true or false, and several values with a comma.
    expect((await all('GET', '/products?includeInactive=true')).status).toBe(200);
    expect((await all('GET', '/tickets?status=open,pending')).status).toBe(200);
  });

  it('says plainly what is wrong', async () => {
    const { all, as, base } = await api();
    const check = async (r: Promise<Reply>, status: number, words: RegExp) => {
      const got = await r;
      expect([got.status, got.body.error?.message]).toEqual([
        status,
        expect.stringMatching(words) as string,
      ]);
    };
    await check(as('sam_wrong')('GET', '/contacts'), 401, /valid API key/);
    await check(all('GET', '/contacts/none'), 404, /not found/i);
    await check(all('GET', '/nothing'), 404, /openapi\.json/);
    await check(all('DELETE', '/contacts'), 405, /GET or POST/);
    await check(all('GET', '/actions/search'), 405, /POST/);
    await check(all('POST', '/actions/unknownThing'), 404, /unknownThing/);
    await check(all('POST', '/contacts', { firstName: 'A', shoe: 4 }), 400, /shoe.*firstName/);
    await check(all('POST', '/deals', { amount: 'much' }), 400, /deal/);
    await check(all('GET', '/contacts/none?x=1'), 400, /no filters/);
    await check(all('DELETE', '/notes/none', { a: 1 }), 400, /no body/);
    const res = await fetch(`${base}/v1/openapi.json`);
    expect(((await res.json()) as { openapi: string }).openapi).toBe('3.1.0');
  });

  it('repeats an answer instead of a change', async () => {
    const { all, ctx } = await api();
    const once = { 'Idempotency-Key': 'new-1' };
    const once1 = await all('POST', '/contacts', { firstName: 'Once' }, once);
    const again = await all('POST', '/contacts', { firstName: 'Once' }, once);
    expect(again.status).toBe(201);
    expect(data(again).id).toBe(data(once1).id);
    expect([once1, again].map((r) => r.headers.get('idempotent-replayed'))).toEqual([null, 'true']);
    expect(list(await all('GET', '/contacts?search=once'))).toHaveLength(1);

    const other = await all('POST', '/contacts', { firstName: 'Other' }, once);
    expect([other.status, other.body.error?.message]).toEqual([
      409,
      expect.stringContaining('another request'),
    ]);
    const bad = await all('POST', '/contacts', {}, { 'Idempotency-Key': 'a b' });
    expect(bad.status).toBe(400);

    // Refused: nothing changed, so the same name can be used for the corrected try.
    const retry = { 'Idempotency-Key': 'retry-1' };
    const path = `/contacts/${data(once1).id as string}`;
    ctx.db.prepare("UPDATE contacts SET email = 'taken@x.example' WHERE id = ?").run(first(ctx));
    const patch = { email: 'taken@x.example' };
    expect((await all('PATCH', path, patch, retry)).status).toBe(409);
    ctx.db.prepare('UPDATE contacts SET email = NULL WHERE id = ?').run(first(ctx));
    expect((await all('PATCH', path, patch, retry)).status).toBe(200);

    // Still running (or SAM stopped halfway): never done a second time.
    ctx.db.prepare("UPDATE api_answers SET status = NULL WHERE repeat_key = 'new-1'").run();
    const running = await all('POST', '/contacts', { firstName: 'Once' }, once);
    expect(running.body.error?.message).toMatch(/has not finished/);

    // Erasing someone also empties the answers kept about them.
    eraseContact(ctx, String(data(once1).id), 'taken@x.example');
    expect(ctx.db.prepare('SELECT count(answer) AS n FROM api_answers').get()).toEqual({ n: 0 });
    expect((await all('PATCH', path, patch, retry)).body).toEqual({ data: null });

    ctx.advance(25 * 3_600_000);
    expect((await all('POST', '/contacts', { firstName: 'Late' }, once)).status).toBe(201);
  });

  it('does not try again what broke halfway', async () => {
    const { all, ctx } = await api();
    const broken = vi.spyOn(OPERATIONS, 'createTask', 'get').mockReturnValue({
      permission: 'write',
      run: () => {
        throw new Error('disk full');
      },
    });
    const once = { 'Idempotency-Key': 'halfway' };
    const r = await all('POST', '/tasks', { title: 'x' }, once);
    expect(r.body.error).toEqual({ code: 'INTERNAL', message: 'Something went wrong' });
    broken.mockRestore();
    expect((await all('POST', '/tasks', { title: 'x' }, once)).status).toBe(500);
    expect(ctx.db.prepare("SELECT 1 FROM tasks WHERE title = 'x'").get()).toBeUndefined();
  });

  it('keeps each key to what it is for', async () => {
    const { make, as, ctx, base } = await api();
    const reader = as(await make({ name: 'Reader', access: 'read' }));
    expect((await reader('GET', '/deals')).status).toBe(200);
    expect((await reader('POST', '/actions/overview', {})).status).toBe(200);
    const no = await reader('POST', '/contacts', { firstName: 'No' });
    expect([no.status, no.body.error?.message]).toEqual([403, 'This key can only read']);
    expect(
      (await reader('POST', '/events', { type: 'shop.visit', email: 'a@b.example' })).status,
    ).toBe(403);

    const people = as(await make({ name: 'People', access: 'change', parts: ['people'] }));
    expect((await people('POST', '/contacts', { firstName: 'Yes' })).status).toBe(201);
    expect((await people('GET', '/invoices')).status).toBe(403);
    expect((await people('POST', '/actions/invoices', {})).status).toBe(403);
    // A contact is only the contact: no invoices or tickets come along.
    expect(Object.keys(data(await people('GET', `/contacts/${first(ctx)}`)))).not.toContain(
      'invoices',
    );

    const quiet = as(await make({ name: 'Quiet', access: 'change' }));
    const t = await quiet('POST', '/tickets', { subject: 'Hi', contactId: first(ctx) });
    const ticket = String(data(t).id);
    expect(
      (await quiet('POST', `/tickets/${ticket}/replies`, { body: 'Hello' })).body.error?.message,
    ).toMatch(/may not send/);
    expect((await quiet('POST', `/tickets/${ticket}/notes`, { body: 'Hello' })).status).toBe(200);
    expect((await quiet('POST', '/actions/createWorkflow', {})).status).toBe(403);

    // A key from before sends events, as it did, and nothing else.
    const old = as(await make({ name: 'Website' }));
    expect(
      (await old('POST', '/events', { type: 'shop.visit', email: 'a@b.example' })).status,
    ).toBe(201);
    expect((await old('GET', '/contacts')).body.error?.message).toMatch(
      /only send people and events/,
    );

    // Never through a key, whatever it may do.
    const all = as(await make({ name: 'All', access: 'change', maySend: true }));
    for (const name of [
      'createApiKey',
      'users',
      'saveStripe',
      'decideApproval',
      'decideAssistantAsk',
      'phonePairing',
      'applyChanges',
      'outgoingWebhooks',
      'backupNow',
      'me',
    ]) {
      expect([name, (await all('POST', `/actions/${name}`, {})).status]).toEqual([name, 403]);
    }
    // And only on this computer.
    const { request } = await import('node:http');
    const status = await new Promise((done) => {
      const url = new URL(base);
      const req = request(
        {
          host: url.hostname,
          port: url.port,
          path: '/v1/contacts',
          headers: { Host: 'evil.example' },
        },
        (res) => {
          res.resume();
          done(res.statusCode);
        },
      );
      req.end();
    });
    expect(status).toBe(403);
    const entry = listAudit(ctx, { action: 'api.createTicket' }).items[0];
    expect(entry).toMatchObject({
      actorKind: 'api',
      summary: 'Sam’s key “Quiet” used createTicket',
    });
  });

  it('stands for a person: their role, records and hidden fields', async () => {
    const { ctx, ok, as, call, base } = await api();
    defineCustomField(ctx, {
      objectType: 'contact',
      key: 'salary',
      label: 'Salary',
      type: 'text',
    });
    const seller = saveRole(ctx, {
      ...{ name: 'Seller', permissions: ['write'], sees: 'own' },
      hiddenFields: ['contact.custom.salary'],
    });
    const eva: User = createUser(ctx, {
      ...{ email: 'eva@bloom.example', name: 'Eva', role: seller.id },
      password: 'correct horse battery',
    });
    const { key } = await ok<{ key: string }>('createApiKey', {
      ...{ name: 'Eva’s phone', access: 'change', userId: eva.id, maySend: true },
    });
    const mine = as(key);
    expect(list(await mine('GET', '/contacts'))).toEqual([]);
    const made = await mine('POST', '/contacts', { firstName: 'Hers' });
    expect(data(made).ownerId).toBe(eva.id);
    ctx.db
      .prepare(`UPDATE contacts SET custom = '{"salary":"99"}' WHERE id = ?`)
      .run(data(made).id);
    expect(
      JSON.stringify((await mine('GET', `/contacts/${String(data(made).id)}`)).body),
    ).not.toContain('99');
    expect((await mine('POST', '/actions/saveSettings', {})).status).toBe(403);
    // Someone who can't manage the team can't make a key that stands for the owner.
    createUser(ctx, {
      ...{
        email: 'ad@bloom.example',
        name: 'Ad',
        role: 'admin',
        password: 'correct horse battery',
      },
    });
    const { users } = { users: await ok<User[]>('users') };
    await call('login', { email: 'ad@bloom.example', password: 'correct horse battery' });
    const boss = users.find((u) => u.role === 'owner')?.id;
    expect((await call('createApiKey', { name: 'x', access: 'read', userId: boss })).status).toBe(
      403,
    );
    expect((await call('createApiKey', { name: 'x', access: 'read' })).status).toBe(200);
    setUserDisabled(ctx, eva.id, true);
    expect((await mine('GET', '/contacts')).status).toBe(401);
    expect(base).toContain('127.0.0.1');
  });

  it('asks a program that goes too fast to wait', async () => {
    const { all, ctx } = await api();
    for (let i = 0; i < PER_MINUTE; i += 1) await all('GET', '/objects');
    const r = await all('GET', '/objects');
    expect([r.status, r.headers.get('retry-after')]).toEqual([429, '60']);
    ctx.advance(60_000);
    expect((await all('GET', '/objects')).status).toBe(200);
    // Hundreds of requests: more than the usual 5 seconds on a busy computer.
  }, 30_000);

  it('sends a file as a file', async () => {
    const { make, base } = await api({ model: null as ChatModel | null });
    const key = await make({ name: 'Files', access: 'read' });
    const res = await fetch(`${base}/v1/actions/exportCsv`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      body: JSON.stringify({ kind: 'contacts' }),
    });
    expect(res.status).toBe(200);
  });
});

describe('the API file', () => {
  const doc = openApi() as unknown as {
    paths: Record<string, Record<string, { operationId: string; requestBody?: unknown }>>;
  };

  it('lists every address and action, each with its own name', () => {
    for (const r of ROUTES) {
      expect(Object.hasOwn(OPERATIONS, r.op), r.op).toBe(true);
      expect(
        byKey(r.op, OPERATIONS[r.op] ?? { permission: 'manage_team', run: () => null }),
        r.op,
      ).toBe(true);
      expect(doc.paths[r.path]?.[r.method.toLowerCase()], r.path).toBeDefined();
    }
    const names = Object.values(doc.paths).flatMap((p) =>
      Object.values(p).map((o) => o.operationId),
    );
    expect(new Set(names).size).toBe(names.length);
    expect(doc.paths['/actions/createApiKey']).toBeUndefined();
    expect(doc.paths['/actions/similarPeople']).toBeDefined();
  });

  it('describes fields from the checks the code makes', () => {
    expect(JSON.stringify(doc.paths['/contacts']?.post?.requestBody)).toContain('"firstName"');
    expect(OPERATIONS.moveDeal && inputsOf(OPERATIONS.moveDeal)).toMatchObject({
      properties: {
        id: { type: 'string' },
        stageId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['id', 'stageId'],
    });
  });

  it('keeps its addresses: taking one away breaks other people’s programs', () => {
    expect(ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toMatchSnapshot();
  });
});
