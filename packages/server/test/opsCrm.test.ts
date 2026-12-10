import { describe, expect, it } from 'vitest';
import { owner } from './kit.js';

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
});
