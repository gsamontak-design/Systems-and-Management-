import { createServer, connect, type AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  addNote,
  askAssistant,
  assertAiMayRead,
  asSeenBy,
  createCompany,
  createContact,
  createDeal,
  createProject,
  createTask,
  createTicket,
  createUser,
  EVERYTHING,
  forOutsideAi,
  getContact,
  listAudit,
  listContacts,
  listDeals,
  listNotes,
  listSealed,
  listTasks,
  listTickets,
  searchRecords,
  nothingLeaves,
  onANetwork,
  privately,
  pullThePlug,
  PLUG_JOBS,
  recordWhatLeaves,
  saveReachSettings,
  sealClient,
  sealedFor,
  seenBy,
  setNothingLeaves,
  summarizeContact,
  unsealClient,
  webStatus,
  whatLeft,
  lookUpWeb,
  mergeCompanies,
  lastPlugTest,
  noteWayOut,
  type ChatModel,
  type Ctx,
} from '../src/index.js';
import { getUser } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const team = (ctx: Ctx) => {
  const owner = createUser(ctx, { email: 'o@x.example', name: 'Olga', password: 'a long password', role: 'owner' }); // prettier-ignore
  const admin = createUser(ctx, { email: 'a@x.example', name: 'Adam', password: 'a long password', role: 'admin' }); // prettier-ignore
  return { owner, admin };
};
const model = (reply = 'Fine.') => {
  const asked: string[] = [];
  const m: ChatModel = {
    name: 'fake',
    chat: (messages) => {
      asked.push(messages.map((x) => x.content).join('\n'));
      return Promise.resolve({ content: reply, toolCalls: [] });
    },
  };
  return { m, asked };
};

describe('what left this computer', () => {
  it('sees a connection made by any code, and nothing inside this computer', async () => {
    const ctx = makeCtx();
    const stop = recordWhatLeaves(ctx);
    const server = createServer((s) => s.end('hello')).listen(0);
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;
    const go = (host: string) =>
      new Promise<void>((done) => {
        const s = connect(port, host, () => s.write('12345'));
        s.resume();
        s.on('close', () => {
          done();
        }).on('error', () => undefined);
      });
    await go('127.0.0.1');
    expect(whatLeft(ctx).lines).toEqual([]);
    const own = Object.values(networkInterfaces()).flat().find((a) => a?.internal === false && a.family === 'IPv4')?.address; // prettier-ignore
    if (own !== undefined) {
      await go(own);
      await forOutsideAi('A test', () => go(own));
      const { lines, aiTimes, watching } = whatLeft(ctx);
      expect(watching).toBe(true);
      expect(lines.find((l) => !l.ai)).toMatchObject({ host: own, times: 1, sent: 5, received: 5 });
      expect(lines.find((l) => l.ai)).toMatchObject({ reason: 'A test', times: 1 });
      expect(aiTimes).toBe(1);
    }
    noteWayOut('npx some-app', 'The program of an app', true);
    expect(whatLeft(ctx).lines.some((l) => l.host === 'npx some-app' && l.ai)).toBe(true);
    stop();
    server.close();
  });

  it('has no code that leaves in a way this cannot see', () => {
    // Sockets are all seen. These are the other ways out, each with the only files that may use it.
    const ways: [RegExp, string[]][] = [
      [/node:(dgram|http2|worker_threads|cluster)/, []],
      [/node:child_process/, ['ai/engine.ts', 'revenue/macPdf.ts', 'security/secretBox.ts', 'ai/mcpClient.ts', 'calls/listen.ts', 'calls/media.ts', 'service/readDocuments.ts', 'src/diskEncryption.ts', 'src/nightWatch.ts', 'src/readers.ts', 'src/staysOn.ts', 'src/updates.ts']],
      [/\b(curl|wget|osascript)\b/, ['calls/media.ts', 'inbound/robots.ts', 'revenue/macPdf.ts', 'service/readDocuments.ts']],
    ]; // prettier-ignore
    const root = fileURLToPath(new URL('../..', import.meta.url));
    const found = ways.map(([, ok]) => ({ ok, files: [] as string[] }));
    for (const pkg of ['core', 'channels', 'server', 'mcp']) {
      const dir = join(root, pkg, 'src');
      for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        if (!f.endsWith('.ts')) continue;
        const code = readFileSync(join(dir, f), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
        ways.forEach(([way], i) => {
          if (way.test(code)) found[i]?.files.push(join(pkg, 'src', f));
        });
      }
    }
    for (const { ok, files } of found) {
      expect(files.filter((f) => !ok.some((o) => f.endsWith(o)))).toEqual([]);
    }
  });
});

it('refuses every outside AI while nothing may leave, and writes it down', async () => {
  const ctx = makeCtx();
  const { owner, admin } = team(ctx);
  saveReachSettings(ctx, owner, { web: true });
  expect(() => setNothingLeaves(ctx, admin, true)).toThrow('Only the owner');
  setNothingLeaves(ctx, owner, true);
  expect(nothingLeaves(ctx)).toBe(true);
  await expect(
    lookUpWeb(ctx, null, { question: 'What are tulips?', way: 'wikipedia', words: 'tulips' }),
  ).rejects.toThrow('Nothing leaves for AI');
  expect(webStatus(ctx).on).toBe(false);
  const refusals = listAudit(ctx, {}).items.filter((a) => a.action === 'ai.kept_in');
  expect(refusals).toHaveLength(1);
  setNothingLeaves(ctx, owner, false);
  expect(webStatus(ctx).on).toBe(true);
});

describe('sealed clients', () => {
  function setUp() {
    const ctx = makeCtx();
    const people = team(ctx);
    const acme = createCompany(ctx, { name: 'Acme Secret' });
    const ann = createContact(ctx, { firstName: 'Ann', lastName: 'Hidden', email: 'ann@h.example', companyId: acme.id }); // prettier-ignore
    const bob = createContact(ctx, { firstName: 'Bob', lastName: 'Open', email: 'bob@o.example' });
    addNote(ctx, { contactId: ann.id, body: 'The merger' });
    createDeal(ctx, { name: 'Merger', contactId: ann.id, amount: 100 });
    createDeal(ctx, { name: 'Garden', contactId: bob.id, amount: 100 });
    createTask(ctx, { title: 'Call Ann', contactId: ann.id });
    createTask(ctx, { title: 'Order paper' });
    createTicket(ctx, { subject: 'Secret', contactId: ann.id });
    const project = createProject(ctx, { name: 'Project Night' });
    createTask(ctx, { title: 'Night work', projectId: project.id });
    return { ctx, ...people, acme, ann, bob, project };
  }

  it('is not there for anyone who is not on the list', async () => {
    const { ctx, owner, admin, acme, ann, project } = setUp();
    expect(() => sealClient(ctx, admin, { kind: 'contact', recordId: ann.id })).toThrow('owner');
    sealClient(ctx, owner, { kind: 'company', recordId: acme.id });
    sealClient(ctx, owner, { kind: 'project', recordId: project.id });
    const adam = getUser(ctx, admin.id);
    expect(adam.sealedOut).toHaveLength(2);
    await seenBy(ctx, adam, (c) => {
      expect(listContacts(c, {}).items.map((x) => x.firstName)).toEqual(['Bob']);
      expect(listDeals(c, {}).items.map((x) => x.name)).toEqual(['Garden']);
      expect(listTasks(c, {}).items.map((x) => x.title)).toEqual(['Order paper']);
      expect(listTickets(c, {}).items).toEqual([]);
      expect(listNotes(c, { contactId: ann.id })).toEqual([]);
      expect(() => getContact(c, ann.id)).toThrow('not found');
      expect(JSON.stringify(searchRecords(c, 'Hidden'))).not.toContain('Ann');
      expect(JSON.stringify(listAudit(c, {}))).not.toMatch(/Acme Secret|Project Night/);
      expect(c.db.prepare('SELECT count(*) FROM sealed_clients').pluck().get()).toBe(0);
    });
    // The owner, and whoever is put on the list, see everything.
    await seenBy(ctx, getUser(ctx, owner.id), (c) => {
      expect(listContacts(c, {}).items).toHaveLength(2);
    });
    const seal = sealClient(ctx, owner, { kind: 'company', recordId: acme.id, people: [admin.id] });
    expect(seal.people).toEqual([{ id: admin.id, name: 'Adam' }]);
    expect(listSealed(ctx, owner)).toHaveLength(2);
    expect(getUser(ctx, admin.id).sealedOut).toHaveLength(1);
    const twin = createCompany(ctx, { name: 'Acme again' });
    mergeCompanies(ctx, twin.id, acme.id);
    expect(listSealed(ctx, owner).map((s) => s.name)).toContain('Acme again');
    unsealClient(ctx, owner, seal.id);
    expect(listSealed(ctx, owner).map((s) => s.name)).toEqual(['Project Night']);
  });

  it('never reaches an AI or another app, unless the owner lets the AI on this computer', async () => {
    const { ctx, owner, ann, bob } = setUp();
    sealClient(ctx, owner, { kind: 'contact', recordId: ann.id });
    const { m, asked } = model();
    const safe = privately(ctx, m);
    await expect(summarizeContact(ctx, safe, ann.id)).rejects.toThrow('sealed');
    await expect(askAssistant(ctx, safe, 'How is Ann Hidden?', {})).rejects.toThrow('sealed');
    expect(asked).toEqual([]);
    await summarizeContact(ctx, safe, bob.id);
    expect(asked).toHaveLength(1);
    // What the AI looks up itself has no sealed client in it.
    await seenBy(ctx, asSeenBy(ctx, EVERYTHING, 'ai'), (c) => {
      expect(listContacts(c, {}).items.map((x) => x.firstName)).toEqual(['Bob']);
    });
    sealClient(ctx, owner, { kind: 'contact', recordId: ann.id, aiMayRead: true });
    assertAiMayRead(ctx, ann.id);
    await summarizeContact(ctx, safe, ann.id);
    expect(asked).toHaveLength(2);
    expect(sealedFor(ctx, 'outside', { contactId: ann.id })).toBe(true);
    expect(sealedFor(ctx, 'outside', { contactId: bob.id })).toBe(false);
    await seenBy(ctx, asSeenBy(ctx, EVERYTHING, 'outside'), (c) => {
      expect(listContacts(c, {}).items.map((x) => x.firstName)).toEqual(['Bob']);
    });
  });
});

describe('pull the plug', () => {
  const none = () => ({ lo0: [{ address: '127.0.0.1', internal: true }] }) as never;
  const wifi = () => ({ en0: [{ address: '192.168.1.4', internal: false }], awdl0: [{ address: 'fe80::1', internal: false }] }) as never; // prettier-ignore
  it('only starts without a network, and does ten jobs on made-up customers', async () => {
    const ctx = makeCtx();
    const { m } = model('A fine answer.');
    expect(onANetwork(wifi)).toBe(true);
    expect(onANetwork(none)).toBe(false);
    await expect(pullThePlug(ctx, m, { cards: wifi })).rejects.toThrow('still on a network');
    let heard = 0;
    const r = await pullThePlug(ctx, m, { cards: none, onJob: (done) => (heard = done.length) });
    expect(heard).toBe(PLUG_JOBS.length);
    expect(r.jobs).toHaveLength(10);
    expect(r.jobs.filter((j) => !j.ok)).toEqual([]);
    expect(r).toMatchObject({ offline: true, wentOut: 0, model: 'fake' });
    expect(lastPlugTest(ctx)).toEqual(r);
    expect(listContacts(ctx, {}).items).toEqual([]);
    const broken: ChatModel = { name: 'x', chat: () => Promise.reject(new Error('no')) };
    expect((await pullThePlug(ctx, broken, { cards: none })).jobs.every((j) => !j.ok)).toBe(true);
    const gone = AbortSignal.abort();
    await expect(pullThePlug(ctx, m, { cards: none, signal: gone })).rejects.toThrow('stopped');
  }, 20_000);
});
