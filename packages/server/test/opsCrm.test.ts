import { describe, expect, it } from 'vitest';
import { initWorkspace, listAudit } from '@sam/core';
import { attachmentHeader } from '../src/api.js';
import { tempDir } from '../../core/test/helpers.js';
import { owner, teammate } from './kit.js';

describe('app API: contacts area', () => {
  it('companies: create, list, open with people and timeline, edit, archive', async () => {
    const { ok, call, ids } = await owner();
    const co = await ok<{ id: string }>('createCompany', {
      company: { name: 'Lee Studio', domain: 'lee.example', industry: 'Design' },
    });
    await ok('updateContact', { id: ids.ann, patch: { companyId: co.id } });
    expect((await ok<{ items: unknown[] }>('companies', { search: 'Lee' })).items).toHaveLength(1);
    const page = await ok<{ company: { name: string }; contacts: { id: string }[] }>('company', {
      id: co.id,
    });
    expect(page.company.name).toBe('Lee Studio');
    expect(page.contacts.map((c) => c.id)).toEqual([ids.ann]);
    expect(await ok('updateCompany', { id: co.id, patch: { industry: 'Art' } })).toMatchObject({
      industry: 'Art',
    });
    const archived = await ok<{ archivedAt: string | null }>('archiveCompany', {
      id: co.id,
      archived: true,
    });
    expect(archived.archivedAt).not.toBeNull();
    const contact = await ok<{ company: { id: string } | null }>('contact', { id: ids.ann });
    expect(contact.company?.id).toBe(co.id);
    expect((await call('createCompany', { company: {} })).status).toBe(400);
  });

  it('call scripts: make one, run it on a contact, change and remove it', async () => {
    const { ok, ids } = await owner();
    const p = await ok<{ id: string }>('createPlaybook', {
      playbook: { name: 'Intro call', questions: [{ key: 'need', label: 'Need', type: 'text' }] },
    });
    expect(await ok<unknown[]>('playbooks')).toHaveLength(1);
    expect(await ok('playbook', { id: p.id })).toMatchObject({ name: 'Intro call' });
    const r = await ok<{ note: { body: string } }>('runPlaybook', {
      id: p.id,
      contactId: ids.ann,
      run: { answers: { need: 'Flowers' } },
    });
    expect(r.note.body).toContain('Need: Flowers');
    await ok('updatePlaybook', {
      id: p.id,
      playbook: { name: 'Intro', questions: [{ key: 'need', label: 'Need', type: 'long' }] },
    });
    await ok('deletePlaybook', { id: p.id });
    const file = await ok<{ filename: string; rows: number }>('exportCsv', { kind: 'contacts' });
    expect(file.rows).toBeGreaterThan(0);
    expect(file.filename).toMatch(/^contacts-/);
    expect(await ok('stageRules')).toEqual({});
    expect(await ok('stuckDays')).toEqual({});
    expect(await ok('stuckDeals')).toEqual([]);
    const pipes = await ok<{ stages: { id: string; outcome: string }[] }[]>('pipelines');
    const first = pipes[0]?.stages.find((st) => st.outcome === 'open')?.id ?? '';
    expect(await ok('saveStuckDays', { days: { [first]: 1 } })).toEqual({ [first]: 1 });
    expect(await ok('saveStageRules', { rules: {} })).toEqual({});
  });

  it('lists: preview, save, members, edit, delete', async () => {
    const { ok } = await owner();
    const filter = { all: [{ field: 'lifecycleStage', op: 'eq', value: 'lead' }] };
    const preview = await ok<{ count: number; sample: unknown[] }>('previewFilter', { filter });
    expect(preview.count).toBeGreaterThan(0);
    const seg = await ok<{ id: string }>('createSegment', { segment: { name: 'Leads', filter } });
    const all = await ok<{ name: string; size: number }[]>('segments');
    expect(all).toEqual([expect.objectContaining({ name: 'Leads', size: preview.count })]);
    const one = await ok<{ members: { items: unknown[] } }>('segment', { id: seg.id });
    expect(one.members.items).toHaveLength(preview.count);
    await ok('updateSegment', { id: seg.id, patch: { name: 'Hot leads' } });
    await ok('deleteSegment', { id: seg.id });
    expect(await ok('segments')).toEqual([]);
  });

  it('import: preview suggests columns, a dry run saves nothing, then it imports', async () => {
    const { ok, call } = await owner();
    await ok('defineCustomField', {
      field: { objectType: 'contact', key: 'flower', label: 'Flower', type: 'text' },
    });
    const csv = 'E-mail,First name,Flower\nzed@zed.example,Zed,Rose\nbad,Bad,\n';
    const preview = await ok<{ headers: string[]; mapping: Record<string, string>; rows: number }>(
      'importPreview',
      { csv },
    );
    expect(preview.rows).toBe(2);
    expect(preview.mapping['E-mail']).toBe('email');
    const mapping = { ...preview.mapping, Flower: 'custom.flower' };
    const dry = await ok<{ created: number; failed: number; dryRun: boolean }>('importContacts', {
      csv,
      options: { mapping, dryRun: true },
    });
    expect(dry).toMatchObject({ created: 1, failed: 1, dryRun: true });
    expect((await ok<{ items: unknown[] }>('contacts', { search: 'zed' })).items).toHaveLength(0);
    await ok('importContacts', { csv, options: { mapping } });
    const zed = (
      await ok<{ items: { custom: Record<string, unknown> }[] }>('contacts', { search: 'zed' })
    ).items[0];
    expect(zed?.custom).toEqual({ flower: 'Rose' });
    expect((await call('importPreview', { csv: '' })).status).toBe(400);
    expect(await ok('customFields', { objectType: 'contact' })).toEqual([
      expect.objectContaining({ key: 'flower' }),
    ]);
    expect((await call('customFields', { objectType: 'pets' })).status).toBe(400);
  });

  it('import companies and deals: preview by kind, dry run, then import', async () => {
    const { ok, call } = await owner();
    const companies = 'Company,Website,Sector\nRiver Florists,river.example,Flowers\n';
    const preview = await ok<{ mapping: Record<string, string>; customFields: string[] }>(
      'importPreview',
      { csv: companies, kind: 'companies' },
    );
    expect(preview.mapping).toEqual({ Company: 'name', Website: 'domain', Sector: 'industry' });
    expect(
      await ok('importCompanies', { csv: companies, options: { dryRun: true } }),
    ).toMatchObject({ created: 1, dryRun: true });
    expect(await ok('importCompanies', { csv: companies })).toMatchObject({ created: 1 });
    expect(await ok('importCompanies', { csv: companies })).toMatchObject({ updated: 1 });
    const deals =
      'Deal,Value,Company,Stage\nRiver weddings,500,river.example,Nope\nRiver,9,River Florists,\n';
    const dealPreview = await ok<{ mapping: Record<string, string> }>('importPreview', {
      csv: deals,
      kind: 'deals',
    });
    expect(dealPreview.mapping).toMatchObject({ Deal: 'name', Value: 'amount', Stage: 'stage' });
    expect(await ok('importDeals', { csv: deals })).toMatchObject({
      created: 1,
      failed: 1,
      errors: [{ line: 2, message: 'no stage called "Nope"' }],
    });
    expect((await call('importPreview', { csv: deals, kind: 'pets' })).status).toBe(400);
    expect((await call('importDeals', { csv: '' })).status).toBe(400);
  });

  it('search: finds records of every kind; viewers may search but not import', async () => {
    const { ok, call } = await owner();
    await ok('createCompany', { company: { name: 'Lee Studio', domain: 'lee.example' } });
    const found = await ok<{ kind: string; hits: { title: string }[] }[]>('search', {
      text: 'lee',
    });
    expect(found.map((g) => g.kind)).toContain('company');
    expect(found.find((g) => g.kind === 'company')?.hits[0]?.title).toBe('Lee Studio');
    expect(await ok('search', { text: 'l' })).toEqual([]);
    expect(await ok('search')).toEqual([]);
    await ok('createUser', {
      user: {
        email: 'vi@bloom.example',
        name: 'Vi',
        role: 'viewer',
        password: 'correct horse battery',
      },
    });
    await ok('login', { email: 'vi@bloom.example', password: 'correct horse battery' });
    expect((await ok<unknown[]>('search', { text: 'lee' })).length).toBeGreaterThan(0);
    expect((await call('importCompanies', { csv: 'name\nX' })).status).toBe(403);
    expect((await call('importDeals', { csv: 'name\nX' })).status).toBe(403);
  });

  it('duplicates: found with the people, merged, and remembered', async () => {
    const { ok, ids } = await owner();
    const twin = await ok<{ id: string }>('createContact', {
      contact: {
        email: 'ann.lee@other.example',
        firstName: 'Ann',
        lastName: 'Lee',
        phone: '+447700900111',
      },
    });
    const groups = await ok<{ contactIds: string[]; contacts: { id: string }[] }[]>('duplicates');
    const group = groups.find((g) => g.contactIds.includes(twin.id));
    expect(group?.contacts.map((c) => c.id).sort()).toEqual([ids.ann, twin.id].sort());
    await ok('mergeContacts', { primaryId: ids.ann, duplicateId: twin.id });
    expect(await ok<unknown[]>('mergeHistory', { contactId: ids.ann })).toHaveLength(1);
  });

  it('consent: subscribe, unsubscribe, unblock', async () => {
    const { ok, call, ids } = await owner();
    interface Row {
      channel: string;
      subscription: { status: string } | null;
      suppressed: string | null;
    }
    const email = (rows: Row[]) => rows.find((r) => r.channel === 'email');
    expect(email(await ok<Row[]>('consent', { contactId: ids.ann }))?.subscription).toBeNull();
    const on = await ok<Row[]>('subscribe', {
      contactId: ids.ann,
      subscription: { channel: 'email', basis: 'consent', source: 'test' },
    });
    expect(email(on)?.subscription?.status).toBe('subscribed');
    const off = await ok<Row[]>('unsubscribe', { contactId: ids.ann, channel: 'email' });
    expect(email(off)?.suppressed).toBe('unsubscribed');
    const back = await ok<Row[]>('unsuppress', { contactId: ids.ann, channel: 'email' });
    expect(email(back)?.suppressed).toBeNull();
    expect((await call('unsubscribe', { contactId: ids.ann, channel: 'fax' })).status).toBe(400);
    const noPhone = await ok<{ id: string }>('createContact', {
      contact: { email: 'x@y.example' },
    });
    const rows = await ok<Row[]>('unsuppress', { contactId: noPhone.id, channel: 'sms' });
    expect(rows.find((r) => r.channel === 'sms')?.suppressed).toBeNull();
  });

  it('small edits: tasks, notes, deals and pipelines', async () => {
    const { ok, ids } = await owner();
    const task = await ok<{ id: string }>('createTask', {
      task: { title: 'Ring', contactId: ids.ann },
    });
    expect(await ok('updateTask', { id: task.id, patch: { title: 'Ring Ann' } })).toMatchObject({
      title: 'Ring Ann',
    });
    await ok('deleteTask', { id: task.id });
    const note = await ok<{ id: string }>('addNote', { note: { contactId: ids.ann, body: 'Hi' } });
    expect(await ok('updateNote', { id: note.id, patch: { pinned: true } })).toMatchObject({
      pinned: true,
    });
    await ok('deleteNote', { id: note.id });
    const deals = await ok<{ items: { id: string }[] }>('deals', {});
    const deal = deals.items[0];
    if (deal !== undefined) {
      const gone = await ok<{ archivedAt: string | null }>('archiveDeal', {
        id: deal.id,
        archived: true,
      });
      expect(gone.archivedAt).not.toBeNull();
    }
    const p = await ok<{ name: string }>('createPipeline', {
      pipeline: {
        name: 'Weddings',
        stages: [
          { name: 'Enquiry' },
          { name: 'Booked', outcome: 'won' },
          { name: 'Lost', outcome: 'lost' },
        ],
      },
    });
    expect(p.name).toBe('Weddings');
  });
  it('lost deals: the app asks why, the list of reasons and the report', async () => {
    const { ok, call, ids } = await owner();
    const [pipe] = await ok<{ stages: { id: string; outcome: string }[] }[]>('pipelines');
    const lost = pipe?.stages.find((st) => st.outcome === 'lost')?.id ?? '';
    const won = pipe?.stages.find((st) => st.outcome === 'won')?.id ?? '';
    const deal = await ok<{ id: string }>('createDeal', {
      deal: { name: 'Wedding', contactId: ids.ann, amount: 300 },
    });
    const refused = await call('moveDeal', { id: deal.id, stageId: lost, reason: '  ' });
    expect(refused.body.error?.message).toBe('Say why the deal was lost');
    expect(await ok('moveDeal', { id: deal.id, stageId: lost, reason: 'Price' })).toMatchObject({
      reason: 'Price',
    });
    // Moving into the stage it is already in needs nothing.
    await ok('moveDeal', { id: deal.id, stageId: lost });
    expect(await ok('moveDeal', { id: deal.id, stageId: won })).toMatchObject({ reason: null });
    await ok('moveDeal', { id: deal.id, stageId: lost, reason: 'No budget' });
    expect(await ok<string[]>('lostReasons')).toContain('No budget');
    expect(await ok('saveLostReasons', { reasons: ['Too far'] })).toEqual(['Too far']);
    expect((await call('saveLostReasons', { reasons: [] })).status).toBe(400);
    const report = await ok<{ rows: unknown[] }>('lostReasonReport', {
      period: { period: 'this_year' },
    });
    expect(report.rows).toEqual([{ reason: 'No budget', count: 1, amountCents: { GBP: 30000 } }]);
    expect((await call('lostReasonReport', { period: { period: 'soon' } })).status).toBe(400);
  });

  it('people on a deal: add with a role, change, list both ways, remove', async () => {
    const { ok, call, ids } = await owner();
    const deal = await ok<{ id: string }>('createDeal', {
      deal: { name: 'Shop fit-out', contactId: ids.ann },
    });
    await ok('addDealContact', { dealId: deal.id, contactId: ids.bo, role: 'champion' });
    await ok('setDealContactRole', { dealId: deal.id, contactId: ids.bo, role: 'billing' });
    const list = await ok<{ contact: { id: string }; role: string | null; main: boolean }[]>(
      'dealContacts',
      { dealId: deal.id },
    );
    expect(list.map((x) => [x.contact.id, x.role, x.main])).toEqual([
      [ids.ann, null, true],
      [ids.bo, 'billing', false],
    ]);
    const card = await ok<{ deals: { id: string; role: string | null }[] }>('contact', {
      id: ids.bo,
    });
    expect(card.deals).toEqual([expect.objectContaining({ id: deal.id, role: 'billing' })]);
    expect(await ok<unknown[]>('contactDeals', { contactId: ids.bo })).toHaveLength(1);
    expect((await call('addDealContact', { dealId: deal.id, contactId: ids.bo })).status).toBe(409);
    expect(
      (await call('setDealContactRole', { dealId: deal.id, contactId: ids.bo, role: 'boss' }))
        .status,
    ).toBe(400);
    await ok('removeDealContact', { dealId: deal.id, contactId: ids.bo });
    expect(await ok<unknown[]>('contactDeals', { contactId: ids.bo })).toEqual([]);
  });

  it('company duplicates: found, merged by an owner, not by staff', async () => {
    const { ok, call } = await owner();
    const a = await ok<{ id: string }>('createCompany', {
      company: { name: 'Lee Studio', domain: 'lee.example' },
    });
    const b = await ok<{ id: string }>('createCompany', { company: { name: 'Lee Studio Ltd' } });
    const groups =
      await ok<{ companyIds: string[]; companies: { id: string }[] }[]>('companyDuplicates');
    expect(groups.map((g) => g.companies.map((c) => c.id))).toEqual([[a.id, b.id]]);
    expect((await call('mergeCompanies', { primaryId: a.id, duplicateId: a.id })).status).toBe(400);
    await ok('createUser', {
      user: { email: 'kim@bloom.example', name: 'Kim', role: 'staff', password: 'kim password 1' },
    });
    await ok('login', { email: 'kim@bloom.example', password: 'kim password 1' });
    expect((await call('mergeCompanies', { primaryId: a.id, duplicateId: b.id })).status).toBe(403);
    await ok('login', { email: 'sam@bloom.example', password: 'correct horse battery' });
    expect(await ok('mergeCompanies', { primaryId: a.id, duplicateId: b.id })).toMatchObject({
      id: a.id,
    });
    expect(await ok('companyDuplicates')).toEqual([]);
  });

  it('privacy: export one person, then erase them with a typed confirmation', async () => {
    const { ok, call, ctx, base, ids } = await owner();
    const data = await ok<{ contact: { email: string }; tasks: unknown[] }>('exportContactData', {
      id: ids.ann,
    });
    expect(data.contact.email).toBe('ann@lee.example');
    expect(data.tasks).toHaveLength(1);
    await ok('updateContact', { id: ids.ann, patch: { lastName: 'Lee-Smith' } });
    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('exportContactData', { id: ids.ann })).toBe(403);
    expect(await staff('eraseContact', { id: ids.ann, confirmation: 'ann@lee.example' })).toBe(403);
    expect((await call('eraseContact', { id: ids.ann, confirmation: 'Ann' })).status).toBe(400);
    expect((await call('eraseContact', { id: ids.ann })).status).toBe(400);
    expect(await ok('eraseContact', { id: ids.ann, confirmation: 'ann@lee.example' })).toEqual({
      erased: true,
    });
    expect((await call('contact', { id: ids.ann })).status).toBe(404);
    // The activity log records it without the person's email.
    const log = JSON.stringify(listAudit(ctx, { objectId: ids.ann }).items);
    expect(log).toContain('erased');
    expect(JSON.stringify(listAudit(ctx, { action: 'app.eraseContact' }).items)).not.toContain(
      'ann@lee.example',
    );
    expect(log).not.toContain('ann@lee.example');
    // Earlier changes to them stay in the log, without what was typed.
    const edits = listAudit(ctx, { action: 'app.updateContact' }).items;
    expect(edits.map((e) => e.details)).toEqual([{ erased: true }]);
    expect(JSON.stringify(edits)).not.toContain('Lee-Smith');
  });

  it('companies come with live totals', async () => {
    const { ok, ids } = await owner();
    const co = await ok<{ id: string }>('createCompany', { company: { name: 'Lee Studio' } });
    await ok('updateContact', { id: ids.ann, patch: { companyId: co.id } });
    await ok('createDeal', { deal: { name: 'Fit-out', amount: 120, companyId: co.id } });
    const totals = { contacts: 1, openDealCents: { GBP: 12000 }, wonCents: {}, openTickets: 0 };
    const list = await ok<{ items: { totals: unknown }[] }>('companies', { search: 'Lee' });
    expect(list.items[0]?.totals).toMatchObject(totals);
    expect(await ok('company', { id: co.id })).toMatchObject({ totals });
  });

  it('a deal page: details, people, notes, tasks, quotes, invoices and timeline', async () => {
    const { ok, call, ids } = await owner();
    const deal = await ok<{ id: string }>('createDeal', {
      deal: { name: 'Shop fit-out', contactId: ids.ann, amount: 500 },
    });
    await ok('addNote', { note: { dealId: deal.id, body: 'Wants oak' } });
    await ok('createTask', { task: { dealId: deal.id, title: 'Send plans' } });
    const page = await ok<{
      deal: { name: string };
      pipeline: { stages: unknown[] };
      company: null;
      people: { main: boolean }[];
      notes: { body: string }[];
      tasks: { title: string }[];
      quotes: unknown[];
      invoices: unknown[];
      timeline: { items: { type: string }[] };
    }>('dealPage', { id: deal.id });
    expect(page.deal.name).toBe('Shop fit-out');
    expect(page.pipeline.stages.length).toBeGreaterThan(0);
    expect(page.company).toBeNull();
    expect(page.people.map((p) => p.main)).toEqual([true]);
    expect(page.notes.map((n) => n.body)).toEqual(['Wants oak']);
    expect(page.tasks.map((t) => t.title)).toEqual(['Send plans']);
    expect(page.quotes).toEqual([]);
    expect(page.invoices).toEqual([]);
    expect(page.timeline.items.map((e) => e.type)).toContain('deal.created');
    expect((await call('dealPage', { id: 'nope' })).status).toBe(404);
  });

  it('files: attach, list, download as an attachment, delete (uploader or admin)', async () => {
    const workspace = initWorkspace(tempDir('ops'), { name: 'Shop' });
    const { ok, call, raw, ctx, base, ids } = await owner({ workspace });
    const data = Buffer.from('<script>alert(1)</script>').toString('base64');
    const f = await ok<{ id: string; name: string }>('attachFile', {
      recordType: 'contact',
      recordId: ids.ann,
      name: 'notes "été".html',
      data,
    });
    expect(f.name).toBe('notes été.html');
    const list = await ok<{ id: string; canDelete: boolean }[]>('files', {
      recordType: 'contact',
      recordId: ids.ann,
    });
    expect(list).toEqual([expect.objectContaining({ id: f.id, canDelete: true })]);
    const res = await raw('downloadFile', { id: f.id });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toBe(attachmentHeader('notes été.html'));
    expect(await res.text()).toBe('<script>alert(1)</script>');
    // The file's contents are not written to the activity log.
    expect(JSON.stringify(listAudit(ctx, { action: 'app.attachFile' }).items)).not.toContain(data);
    expect(
      (await call('attachFile', { recordType: 'deal', recordId: 'x', name: 'a', data })).status,
    ).toBe(404);
    expect((await call('files', { recordType: 'invoice', recordId: ids.ann })).status).toBe(400);

    const staff = await teammate(ctx, base, 'staff');
    expect(await staff('downloadFile', { id: f.id })).toBe(200);
    expect(await staff('deleteFile', { id: f.id })).toBe(403);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(
      await viewer('attachFile', { recordType: 'contact', recordId: ids.ann, name: 'a', data }),
    ).toBe(403);
    expect(await ok('deleteFile', { id: f.id })).toBeNull();
    expect((await call('downloadFile', { id: f.id })).status).toBe(404);

    // Outside the SAM app there is no workspace folder for files.
    const plain = await owner();
    expect(
      (
        await plain.call('attachFile', {
          recordType: 'contact',
          recordId: plain.ids.ann,
          name: 'a',
          data,
        })
      ).status,
    ).toBe(409);
  });

  it('history: every change to a contact, company or deal, with who made it', async () => {
    const { ok, call, ctx, base, ids } = await owner();
    await ok('updateContact', { id: ids.ann, patch: { firstName: 'Annie' } });
    const page = await ok<{ items: { label: string; to: string; changedByName: string }[] }>(
      'history',
      { type: 'contact', id: ids.ann },
    );
    expect(page.items[0]).toMatchObject({ label: 'First name', to: 'Annie', changedByName: 'Sam' });
    expect((await call('history', { type: 'invoice', id: ids.ann })).status).toBe(400);
    const viewer = await teammate(ctx, base, 'viewer');
    expect(await viewer('history', { type: 'contact', id: ids.ann })).toBe(200);
  });

  it('download names are made safe for the header', () => {
    expect(attachmentHeader('a"b\\c.txt')).toBe(
      `attachment; filename="a_b_c.txt"; filename*=UTF-8''a%22b%5Cc.txt`,
    );
    expect(attachmentHeader('été.pdf')).toContain('filename="_t_.pdf"');
  });
});
