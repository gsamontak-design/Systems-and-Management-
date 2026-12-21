import { describe, expect, it } from 'vitest';
import { createTask, listTasks, setTaskDone, updateTask } from '../src/crm/activities.js';
import { createCompany } from '../src/crm/companies.js';
import { createContact } from '../src/crm/contacts.js';
import { createDeal, moveDeal } from '../src/crm/deals.js';
import { mergeCompanies, mergeContacts } from '../src/crm/duplicates.js';
import { ensureDefaultPipeline } from '../src/crm/pipelines.js';
import { eraseContact, exportContactData } from '../src/crm/privacy.js';
import {
  createProject,
  deleteProject,
  getProject,
  listProjects,
  projectFromDeal,
  projectTasks,
  updateProject,
} from '../src/crm/projects.js';
import { contactTimeline } from '../src/events/events.js';
import { saveSettings } from '../src/settings/settings.js';
import { actorFor, createFirstOwner, createUser, setUserDisabled } from '../src/team/users.js';
import { makeCtx } from './helpers.js';

const DAY = 86_400_000;

describe('projects', () => {
  it('are created for a customer, with progress from their tasks', () => {
    const ctx = makeCtx();
    const acme = createCompany(ctx, { name: 'Acme' });
    const ann = createContact(ctx, { email: 'ann@acme.example', companyId: acme.id });
    const p = createProject(ctx, { name: 'New website', contactId: ann.id, dueOn: '2026-12-10' });
    expect(p).toMatchObject({
      status: 'active',
      companyName: 'Acme',
      contactName: 'ann@acme.example',
      late: false,
      doneTasks: 0,
      totalTasks: 0,
    });
    const a = createTask(ctx, { title: 'Design', projectId: p.id });
    const b = createTask(ctx, { title: 'Build' });
    updateTask(ctx, b.id, { projectId: p.id });
    updateTask(ctx, b.id, { title: 'Build it' });
    setTaskDone(ctx, a.id, true);
    expect(getProject(ctx, p.id)).toMatchObject({ doneTasks: 1, totalTasks: 2 });
    expect(projectTasks(ctx, p.id).map((t) => t.title)).toEqual(['Design', 'Build it']);
    updateTask(ctx, b.id, { projectId: null });
    expect(getProject(ctx, p.id).totalTasks).toBe(1);
    expect(() => createTask(ctx, { title: 'x', projectId: 'nope' })).toThrow(/Project/);
    expect(() => updateTask(ctx, b.id, { projectId: 'nope' })).toThrow(/Project/);

    const done = updateProject(ctx, p.id, { status: 'done' });
    expect(done.doneAt).toBe(ctx.now().toISOString());
    ctx.advance(DAY);
    // Saving a done project again keeps when it was done, and tells the timeline once.
    expect(updateProject(ctx, p.id, { status: 'done', name: 'Site' }).doneAt).toBe(done.doneAt);
    const types = contactTimeline(ctx, ann.id).items.map((e) => e.type);
    expect(types.filter((t) => t.startsWith('project.')).sort()).toEqual([
      'project.created',
      'project.done',
    ]);
    expect(updateProject(ctx, p.id, { status: 'active' }).doneAt).toBeNull();

    deleteProject(ctx, p.id);
    expect(() => getProject(ctx, p.id)).toThrow(/Project/);
    expect(listTasks(ctx).items.find((t) => t.id === a.id)?.projectId).toBeNull();
  });

  it('are late from the day after the due date, where the business is', () => {
    const ctx = makeCtx(); // 3 December, midnight UTC: still 2 December in New York.
    const p = createProject(ctx, { name: 'Move', dueOn: '2026-12-02' });
    expect(p.late).toBe(true);
    saveSettings(ctx, {
      businessName: 'B',
      fromName: 'B',
      fromEmail: 'b@b.example',
      postalAddress: '1 Market St',
      timezone: 'America/New_York',
    });
    expect(getProject(ctx, p.id).late).toBe(false);
    ctx.advance(DAY);
    expect(getProject(ctx, p.id).late).toBe(true);
    expect(updateProject(ctx, p.id, { status: 'done' }).late).toBe(false);
  });

  it('repeating tasks stay in their project', () => {
    const ctx = makeCtx();
    const p = createProject(ctx, { name: 'Care plan' });
    const t = createTask(ctx, {
      title: 'Check',
      dueAt: '2026-12-03T09:00:00Z',
      repeat: 'week',
      projectId: p.id,
    });
    setTaskDone(ctx, t.id, true);
    expect(listTasks(ctx, { projectId: p.id, status: 'open' }).items).toHaveLength(1);
  });

  it('lists by status and customer, finished ones last', () => {
    const ctx = makeCtx();
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const co = createCompany(ctx, { name: 'Acme' });
    createProject(ctx, { name: 'Done', status: 'done', dueOn: '2026-01-01', companyId: co.id });
    createProject(ctx, { name: 'No date' });
    createProject(ctx, { name: 'Soon', dueOn: '2026-12-09', contactId: ann.id });
    const names = (q = {}) => listProjects(ctx, q).map((p) => p.name);
    expect(names()).toEqual(['Soon', 'No date', 'Done']);
    expect(names({ status: 'done' })).toEqual(['Done']);
    expect(names({ contactId: ann.id })).toEqual(['Soon']);
    expect(names({ companyId: co.id })).toEqual(['Done']);
    expect(names({ dealId: 'none' })).toEqual([]);
    expect(() => listProjects(ctx, { status: 'odd' as never })).toThrow(/project list/);
  });

  it('refuses bad dates, unknown customers and owners who left', () => {
    const ctx = makeCtx();
    const dates = { startsOn: '2026-12-10', dueOn: '2026-12-09' };
    expect(() => createProject(ctx, { name: 'x', ...dates })).toThrow(/due before it starts/);
    const p = createProject(ctx, { name: 'x', startsOn: '2026-12-10', details: 'About it' });
    expect(() => updateProject(ctx, p.id, { dueOn: '2026-12-01' })).toThrow(/due before/);
    expect(() => createProject(ctx, { name: 'x', contactId: 'no' })).toThrow();
    expect(() => createProject(ctx, { name: 'x', companyId: 'no' })).toThrow();
    expect(() => createProject(ctx, { name: 'x', dealId: 'no' })).toThrow();
    expect(() => createProject(ctx, { name: 'x', ownerId: 'no' })).toThrow(/owner/);
    expect(() => updateProject(ctx, p.id, { ownerId: 'no' })).toThrow(/owner/);
    expect(() => createProject(ctx, { name: ' ' })).toThrow(/project/);
  });

  it('starts from a won deal, with its name and customer', () => {
    const base = makeCtx();
    const password = 'correct horse battery';
    const boss = createFirstOwner(base, { email: 'o@x.example', name: 'O', password });
    const rep = createUser(base, { email: 'r@x.example', name: 'R', role: 'staff', password });
    const ctx = { ...base, actor: actorFor(boss) };
    const pipeline = ensureDefaultPipeline(ctx);
    const ann = createContact(ctx, { email: 'ann@x.example' });
    const deal = createDeal(ctx, { name: 'Garden', contactId: ann.id, ownerId: rep.id });
    expect(() => projectFromDeal(ctx, deal.id)).toThrow(/won deal/);
    const won = pipeline.stages.find((s) => s.outcome === 'won');
    moveDeal(ctx, deal.id, won?.id ?? '');
    const p = projectFromDeal(ctx, deal.id);
    expect(p).toMatchObject({
      name: 'Garden',
      contactId: ann.id,
      dealId: deal.id,
      dealName: 'Garden',
      ownerId: rep.id,
    });
    expect(listProjects(ctx, { dealId: deal.id })).toHaveLength(1);
    setUserDisabled(ctx, rep.id, true);
    expect(projectFromDeal(ctx, deal.id).ownerId).toBeNull();
    // The owner who left stays on projects they already had.
    expect(updateProject(ctx, p.id, { name: 'Garden 2' }).ownerId).toBe(rep.id);
  });

  it('follow merges, exports and erasing', () => {
    const ctx = makeCtx();
    const a = createContact(ctx, { email: 'a@x.example' });
    const b = createContact(ctx, { email: 'b@x.example' });
    const c1 = createCompany(ctx, { name: 'One' });
    const c2 = createCompany(ctx, { name: 'Two' });
    const p = createProject(ctx, {
      name: 'Job',
      details: 'Private words',
      contactId: b.id,
      companyId: c2.id,
    });
    mergeContacts(ctx, a.id, b.id);
    mergeCompanies(ctx, c1.id, c2.id);
    expect(getProject(ctx, p.id)).toMatchObject({ contactId: a.id, companyId: c1.id });
    expect(exportContactData(ctx, a.id).projects).toHaveLength(1);
    eraseContact(ctx, a.id, 'a@x.example');
    expect(getProject(ctx, p.id)).toMatchObject({ contactId: null, details: null, name: 'Job' });
  });
});
