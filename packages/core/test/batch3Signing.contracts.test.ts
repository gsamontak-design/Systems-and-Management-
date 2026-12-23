import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CONTRACT_FIELDS,
  cancelSignature,
  checkSignature,
  createCompany,
  createContact,
  updateContact,
  createContract,
  createDeal,
  createQuote,
  createWrittenContract,
  deleteClause,
  deleteContractTemplate,
  deleteWrittenContract,
  eraseContact,
  exportContactData,
  findSigned,
  getWrittenContract,
  listClauses,
  listContractTemplates,
  listSignatures,
  listWrittenContracts,
  maskEmail,
  mergeContacts,
  publishSignatures,
  receiveSignature,
  requestSignature,
  saveClause,
  saveContractTemplate,
  saveRelayConnection,
  sendSignatureMail,
  sha256,
  signatureFile,
  SIGN_AGREEMENT,
  strokesOf,
  updateWrittenContract,
  writtenContractPdf,
  type OutgoingEmail,
} from '../src/index.js';
import { ensureOwnerCtx } from './batch1Money.helpers.js';
import { readPdf } from './batch3Signing.helpers.js';
import { makeCtx, type TestCtx } from './helpers.js';

const WORK = {
  title: 'The work',
  body: 'We care for the garden of {{company.name | the customer}}.',
};

function setup() {
  const ctx = makeCtx();
  ensureOwnerCtx(ctx);
  const bloom = createCompany(ctx, { name: 'Oak Ltd' });
  const ann = createContact(ctx, {
    email: 'ann@mail.example',
    firstName: 'Ann',
    companyId: bloom.id,
  });
  return { ctx, ann, oak: bloom };
}

/** A relay that takes everything and remembers it, and mail that is kept. */
function online(
  ctx: TestCtx,
  answer: (path: string) => Response = () => Response.json({ missing: [] }),
) {
  saveRelayConnection(ctx, {
    url: 'https://relay.example',
    siteId: 'site-1234567890abcdef',
    pullKey: 'k'.repeat(43),
  });
  const puts: string[] = [];
  const mails: OutgoingEmail[] = [];
  return {
    puts,
    mails,
    fetchImpl: ((url: string) => {
      const path = new URL(url).pathname.replace('/v1/sites/site-1234567890abcdef', '');
      puts.push(path);
      return Promise.resolve(answer(path));
    }) as typeof fetch,
    transport: {
      send: (m: OutgoingEmail) => {
        mails.push(m);
        return Promise.resolve({ providerMessageId: `m${String(mails.length)}` });
      },
    },
    token: () => /\/sign\/([\w-]+)/.exec(mails.at(-1)?.text ?? '')?.[1] ?? '',
    code: () => /code is (\d{6})/.exec(mails.at(-1)?.text ?? '')?.[1] ?? '',
  };
}

describe('the clause library and templates', () => {
  it('are added, changed and deleted, with fields SAM knows', () => {
    const { ctx } = setup();
    const c = saveClause(ctx, { title: 'Paying', body: 'Within 14 days.' });
    expect(saveClause(ctx, { title: 'Paying', body: 'Within 30 days.' }, c.id).body).toContain(
      '30',
    );
    expect(listClauses(ctx)).toHaveLength(1);
    expect(() => saveClause(ctx, { title: 'Paying', body: 'x' })).toThrow('already one');
    expect(() => saveClause(ctx, { title: 'New', body: 'x' }, 'gone')).toThrow('was not found');
    expect(() => saveClause(ctx, { title: 'New', body: 'Dear {{nobody.name}}' })).toThrow(
      "can't fill in {{nobody.name}}",
    );
    deleteClause(ctx, c.id);
    expect(() => {
      deleteClause(ctx, c.id);
    }).toThrow('was not found');

    const t = saveContractTemplate(ctx, { name: 'Care', sections: [WORK] });
    expect(saveContractTemplate(ctx, { name: 'Care 2', sections: [WORK] }, t.id).name).toBe(
      'Care 2',
    );
    expect(() => saveContractTemplate(ctx, { name: 'x', sections: [WORK] }, 'gone')).toThrow();
    deleteContractTemplate(ctx, t.id);
    expect(listContractTemplates(ctx)).toEqual([]);
  });
});

describe('writing a contract', () => {
  it('starts from a template, fills its fields in and keeps versions', () => {
    const { ctx, ann, oak } = setup();
    const quote = createQuote(ctx, {
      title: 'Garden',
      contactId: ann.id,
      lines: [{ name: 'Work', quantity: 1, unitPrice: 1200 }],
    });
    const deal = createDeal(ctx, { name: 'Oak garden', amount: 1200, contactId: ann.id });
    const all = CONTRACT_FIELDS.map((f) => `${f.label}={{${f.key}}}`).join('\n');
    const t = saveContractTemplate(ctx, { name: 'Care for a year', sections: [WORK] });
    let w = createWrittenContract(ctx, { templateId: t.id, quoteId: quote.id });
    expect(w).toMatchObject({
      number: 1001,
      title: 'Care for a year',
      status: 'draft',
      contactName: 'Ann',
      version: 1,
      quoteNumber: 1001,
      missing: [],
    });
    expect(w.filled.sections[0]?.body).toBe('We care for the garden of Oak Ltd.');
    w = updateWrittenContract(ctx, w.id, { sections: [WORK, { title: 'All', body: all }] });
    expect(w.version).toBe(2);
    expect(w.missing).toEqual([
      'Contract: start date',
      'Contract: end date',
      'Deal: name',
      'Deal: amount',
    ]);
    const service = createContract(ctx, {
      name: 'Oak care',
      companyId: oak.id,
      unit: 'hours',
      included: 10,
    });
    w = updateWrittenContract(ctx, w.id, {
      dealId: deal.id,
      serviceContractId: service.id,
      startsOn: '2027-01-01',
      endsOn: '2027-12-31',
    });
    // Other facts, the same words.
    expect(w).toMatchObject({ version: 2, missing: [], serviceContractName: 'Oak care' });
    const text = w.filled.sections[1]?.body ?? '';
    for (const words of [
      'Customer: name=Ann',
      'business: name=Bloom',
      'number=C-1001',
      'start date=1 Jan 2027',
      'Deal: amount=£1,200.00',
      'Quote: number=Q-1001',
      'Quote: total=£1,200.00',
    ]) {
      expect(text).toContain(words);
    }
    expect(w.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(w.versions[1]?.sections).toHaveLength(1);
    const pdf = writtenContractPdf(ctx, w.id);
    expect(pdf.name).toBe('C-1001.pdf');
    expect(listWrittenContracts(ctx, { dealId: deal.id })).toHaveLength(1);
    expect(listWrittenContracts(ctx, { contactId: 'other' })).toEqual([]);

    expect(() => updateWrittenContract(ctx, w.id, { endsOn: '2026-01-01' })).toThrow('end before');
    expect(() => updateWrittenContract(ctx, w.id, { title: '{{x}}' })).toThrow("can't fill in");
    expect(() => createWrittenContract(ctx, {})).toThrow('Give the contract a name');
    expect(() => getWrittenContract(ctx, 'gone')).toThrow('was not found');
    deleteWrittenContract(ctx, w.id);
    expect(listWrittenContracts(ctx)).toEqual([]);
  });

  it('prints a long one over pages, and says it is a draft', () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, {
      title: 'Long',
      contactId: ann.id,
      sections: Array.from({ length: 12 }, (_, i) => ({
        title: `Part ${String(i + 1)}`,
        body: 'A sentence that goes on for a while, as they do in contracts. '.repeat(12),
      })),
    });
    const { text, pages } = readPdf(writtenContractPdf(ctx, w.id).bytes);
    expect(pages).toBeGreaterThan(2);
    expect(text).toContain('12. Part 12');
    expect(text).toContain('draft');
    expect(readPdf(writtenContractPdf(ctx, w.id, true).bytes).text).not.toContain('draft');
  });
});

describe('sending to sign, on this computer', () => {
  it('says what is missing before anything leaves', async () => {
    const { ctx, ann } = setup();
    const empty = createWrittenContract(ctx, { title: 'Care' });
    const o = { writtenContractId: empty.id };
    const none = { send: () => Promise.reject(new Error('no mail')) };
    await expect(requestSignature(ctx, none, o)).rejects.toThrow('Connect the website relay');
    const net = online(ctx);
    const ask = (of: Parameters<typeof requestSignature>[2]) =>
      requestSignature(ctx, net.transport, of, net.fetchImpl);
    await expect(ask(o)).rejects.toThrow('no text yet');
    updateWrittenContract(ctx, empty.id, { sections: [{ title: 'A', body: '{{deal.name}}' }] });
    await expect(ask(o)).rejects.toThrow('Still to fill in: Deal: name');
    updateWrittenContract(ctx, empty.id, { sections: [WORK] });
    await expect(ask(o)).rejects.toThrow('Choose a customer');
    const q = createQuote(ctx, {
      title: 'Pick',
      contactId: ann.id,
      lines: [
        { name: 'A', quantity: 1, unitPrice: 1 },
        { name: 'B', quantity: 1, unitPrice: 1, optional: true },
      ],
    });
    await expect(ask({ quoteId: q.id })).rejects.toThrow('still has choices');
    expect(net.puts).toEqual([]);
    expect(net.mails).toEqual([]);
  });

  it('copes with an old relay, a failing one and failing mail: nothing is left waiting', async () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, { title: 'Care', contactId: ann.id, sections: [WORK] });
    const of = { writtenContractId: w.id };
    let status = 404;
    const net = online(ctx, () => new Response('{}', { status }));
    await expect(requestSignature(ctx, net.transport, of, net.fetchImpl)).rejects.toThrow(
      'too old for signing',
    );
    status = 500;
    await expect(requestSignature(ctx, net.transport, of, net.fetchImpl)).rejects.toThrow('500');
    status = 200;
    const broken = { send: () => Promise.reject(new Error('mail is down')) };
    await expect(requestSignature(ctx, broken, of, net.fetchImpl)).rejects.toThrow('mail is down');
    expect(listSignatures(ctx, of)).toEqual([]);
    expect(getWrittenContract(ctx, w.id).status).toBe('draft');
    // And a relay that never heard of signing isn't asked about it.
    net.puts.length = 0;
    expect(await publishSignatures(ctx, net.fetchImpl)).toEqual({ pages: 0 });
    expect(net.puts).toEqual([]);
  });

  it('checks everything again when the answer comes, and seals what it keeps', async () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, { title: 'Care', contactId: ann.id, sections: [WORK] });
    const net = online(ctx);
    const r = await requestSignature(
      ctx,
      net.transport,
      { writtenContractId: w.id },
      net.fetchImpl,
    );
    const token = net.token();
    expect(net.mails[0]?.subject).toBe('Please sign: Contract C-1001: Care');
    const say = (body: object, at = ctx.now()) => {
      receiveSignature(ctx, { token, ...body }, at);
    };
    const signing = (more: object = {}) => ({
      action: 'sign',
      name: 'Ann Lee',
      drawn: '10,150 60,40 110,160;150,60 220,140 260,40 330,150 400,90 580,120',
      code: net.code(),
      agreed: true,
      sha256: r.sha256,
      ip: '203.0.113.7',
      browser: 'Safari',
      ...more,
    });
    expect(() => {
      say({ action: 'code', token: 'other' });
    }).toThrow('not genuine');
    expect(() => {
      say(signing({ code: '123456' }));
    }).toThrow('code was wrong');
    say({ action: 'code' });
    expect(await sendSignatureMail(ctx, net.transport, net.fetchImpl)).toEqual({
      codes: 1,
      copies: 0,
    });
    // The code is only in the email: here there is just its fingerprint.
    const row = JSON.stringify(ctx.db.prepare('SELECT * FROM signature_requests').get());
    expect(row).not.toContain(net.code());
    expect(() => {
      say(signing({ sha256: sha256('other') }));
    }).toThrow('not the one that was sent');
    expect(() => {
      say(signing({ agreed: false }));
    }).toThrow();
    expect(() => {
      say(signing({ drawn: 'javascript:1' }));
    }).toThrow();
    expect(() => {
      say(signing(), new Date(ctx.now().getTime() + 31 * 60_000));
    }).toThrow('too old');
    expect(() => {
      say(signing(), new Date('2028-01-01'));
    }).toThrow('expired');
    expect(() => checkSignature(ctx, r.id)).toThrow('not signed yet');
    expect(() => signatureFile(ctx, r.id, 'certificate')).toThrow('not signed yet');

    ctx.advance(60_000);
    const answer = signing();
    say(answer);
    say(answer); // Delivered twice.
    expect(listSignatures(ctx, { writtenContractId: w.id })).toHaveLength(1);
    expect(checkSignature(ctx, r.id)).toEqual({ result: 'ok', documentOk: true });
    const cert = signatureFile(ctx, r.id, 'certificate');
    if (process.env.SAM_PDFS !== undefined) {
      mkdirSync(process.env.SAM_PDFS, { recursive: true });
      writeFileSync(join(process.env.SAM_PDFS, 'certificate.pdf'), cert.bytes);
      writeFileSync(
        join(process.env.SAM_PDFS, 'contract.pdf'),
        signatureFile(ctx, r.id, 'document').bytes,
      );
    }
    const { text } = readPdf(cert.bytes);
    for (const words of ['Ann Lee', '203.0.113.7', 'Safari', r.sha256, 'UTC', 'not a qualified']) {
      expect(text.replace(/\s+/g, ' ')).toContain(words);
    }
    expect(text.replace(/\s+/g, ' ')).toContain(SIGN_AGREEMENT);
    expect(() => cancelSignature(ctx, r.id)).toThrow('not waiting');

    // The database refuses to change it, and when someone gets round that, SAM notices.
    const change = (sql: string, ...v: unknown[]) => ctx.db.prepare(sql).run(...v);
    expect(() => change("UPDATE signature_requests SET evidence = '{}'")).toThrow();
    expect(() => change("UPDATE signature_requests SET document = x'00'")).toThrow();
    for (const t of ['signature_requests_signed', 'signature_requests_document']) {
      ctx.db.exec(`DROP TRIGGER ${t}`);
    }
    const { evidence } = ctx.db.prepare('SELECT evidence FROM signature_requests').get() as {
      evidence: string;
    };
    change('UPDATE signature_requests SET evidence = ?', evidence.replace('Ann Lee', 'Bob Lee'));
    expect(checkSignature(ctx, r.id)).toEqual({ result: 'changed', documentOk: true });
    change('UPDATE signature_requests SET evidence = ?', evidence);
    change("DELETE FROM workspace_meta WHERE key = 'signing_key'");
    expect(checkSignature(ctx, r.id).result).toBe('unknown');
    change("UPDATE signature_requests SET document = x'00'");
    expect(checkSignature(ctx, r.id)).toEqual({ result: 'changed', documentOk: false });
    expect(() => findSigned(ctx, 'nonsense')).toThrow();
  });

  it('sends at most ten codes, and only once each', async () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, { title: 'Care', contactId: ann.id, sections: [WORK] });
    const net = online(ctx);
    await requestSignature(ctx, net.transport, { writtenContractId: w.id }, net.fetchImpl);
    const token = net.token();
    let codes = 0;
    for (let i = 0; i < 12; i += 1) {
      receiveSignature(ctx, { action: 'code', token }, ctx.now());
      codes += (await sendSignatureMail(ctx, net.transport, net.fetchImpl)).codes;
    }
    expect(codes).toBe(10);
    expect((await sendSignatureMail(ctx, net.transport, net.fetchImpl)).codes).toBe(0);
    expect(maskEmail('ann@mail.example')).toBe('a***@mail.example');
    expect(strokesOf('1,2 3,4;5,6')).toEqual([
      [
        [1, 2],
        [3, 4],
      ],
      [[5, 6]],
    ]);
  });

  it('never sends a code to another address than the one on the certificate', async () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, { title: 'Care', contactId: ann.id, sections: [WORK] });
    const net = online(ctx);
    await requestSignature(ctx, net.transport, { writtenContractId: w.id }, net.fetchImpl);
    receiveSignature(ctx, { action: 'code', token: net.token() }, ctx.now());
    updateContact(ctx, ann.id, { email: 'new@mail.example' });
    expect((await sendSignatureMail(ctx, net.transport, net.fetchImpl)).codes).toBe(0);
    expect(
      ctx.db
        .prepare("SELECT properties FROM events WHERE type = 'signature.refused'")
        .pluck()
        .all()
        .join(),
    ).toContain('no longer');
  });

  it('goes with the customer: in their copy, when merged and when erased', async () => {
    const { ctx, ann } = setup();
    const w = createWrittenContract(ctx, { title: 'Care', contactId: ann.id, sections: [WORK] });
    const net = online(ctx);
    await requestSignature(ctx, net.transport, { writtenContractId: w.id }, net.fetchImpl);
    const copy = JSON.stringify(exportContactData(ctx, ann.id));
    expect(copy).toContain('Contract C-1001: Care');
    expect(copy).not.toContain(net.token());
    const other = createContact(ctx, { email: 'ann2@mail.example' });
    mergeContacts(ctx, other.id, ann.id);
    expect(getWrittenContract(ctx, w.id).contactId).toBe(other.id);
    expect(listSignatures(ctx, { writtenContractId: w.id })[0]?.contactId).toBe(other.id);
    eraseContact(ctx, other.id, 'ann2@mail.example');
    expect(ctx.db.prepare('SELECT count(*) AS n FROM signature_requests').get()).toEqual({ n: 0 });
    expect(listWrittenContracts(ctx)).toEqual([]);
  });
});
