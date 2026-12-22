import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { createCtx, type Ctx } from '../src/crm/context.js';
import { createContact, listContacts } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { saveSettings } from '../src/settings/settings.js';
import type { EmailTransport } from '../src/channels/email.js';
import { saveReport } from '../src/insights/reports.js';
import { addReportSchedule, sendDueReports } from '../src/insights/reportSchedules.js';
import { saveDigestSettings, sendDigest } from '../src/insights/digest.js';
import { isLimited, seenBy, seenByNow } from '../src/team/access.js';
import {
  deleteRole,
  hideableFields,
  listRoles,
  saveRole,
  setUserAccess,
} from '../src/team/roles.js';
import {
  actorFor,
  can,
  createFirstOwner,
  createUser,
  getUser,
  setUserDisabled,
  updateUser,
} from '../src/team/users.js';
import { makeCtx, tempDir } from './helpers.js';

const BUSINESS = {
  businessName: 'Bloom',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St',
};
const password = 'correct horse battery';
function team(ctx: Ctx = makeCtx()) {
  const boss = createFirstOwner(ctx, { email: 'sam@b.example', name: 'Sam', password });
  const asBoss: Ctx = { ...ctx, actor: actorFor(boss) };
  const kim = createUser(asBoss, { email: 'kim@b.example', name: 'Kim', role: 'staff', password });
  return { ctx, boss, asBoss, kim };
}
const role = {
  name: 'Helper',
  permissions: ['write' as const],
  sees: 'all' as const,
  hiddenFields: [],
};

describe('661: roles of your own', () => {
  it('starts as before: Staff and Viewer see everything', () => {
    const { ctx, kim } = team();
    expect(listRoles(ctx).map((r) => [r.name, r.builtIn, r.sees, r.people])).toEqual([
      ['Staff', true, 'all', ['Kim']],
      ['Viewer', true, 'all', []],
    ]);
    expect(isLimited(kim)).toBe(false);
    expect(kim.permissions).toEqual(['read', 'write']);
  });

  it('is only for whoever manages the team, and can’t be used to get more', () => {
    const { ctx, asBoss, boss, kim } = team();
    const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
    expect(() => saveRole(asKim, role)).toThrow('Only an owner');
    expect(() => setUserAccess(asKim, kim.id, { sees: null, team: 'x' })).toThrow('Only an owner');
    // Managing the team can't be ticked, and doesn't count if it is in the database anyway.
    expect(() => saveRole(asBoss, { ...role, permissions: ['manage_team' as never] })).toThrow();
    const made = saveRole(asBoss, role);
    ctx.db
      .prepare('UPDATE roles SET permissions = ? WHERE id = ?')
      .run('["read","manage_team","delete"]', made.id);
    const now = updateUser(asBoss, kim.id, { role: made.id });
    expect(now).toMatchObject({
      role: 'viewer',
      roleName: 'Helper',
      permissions: ['read', 'delete'],
    });
    expect(can(now, 'manage_team')).toBe(false);
    // The last owner stays, whichever way someone tries.
    expect(() => updateUser(asBoss, boss.id, { role: made.id })).toThrow();
    expect(() => setUserDisabled(asBoss, boss.id, true)).toThrow();
    expect(getUser(ctx, boss.id).permissions).toContain('manage_team');
    // A new name for the person leaves the role alone.
    expect(updateUser(asBoss, kim.id, { name: 'Kimmy' }).roleId).toBe(made.id);
    expect(updateUser(asBoss, kim.id, { role: 'staff' })).toMatchObject({ roleId: 'staff' });
  });

  it('checks what is saved', () => {
    const { asBoss, kim } = team();
    const made = saveRole(asBoss, role);
    expect(() => saveRole(asBoss, { ...role, name: 'helper' })).toThrow('already a role');
    expect(() => saveRole(asBoss, { ...role, name: 'Owner' })).toThrow('already a role');
    expect(() =>
      saveRole(asBoss, { ...role, name: 'X', permissions: ['configure'], sees: 'own' }),
    ).toThrow('reach everything');
    expect(() => saveRole(asBoss, role, 'nope')).toThrow('gone');
    expect(() => updateUser(asBoss, kim.id, { role: 'nope' })).toThrow('Choose one of the roles');
    // SAM's own keep their name and what they may do.
    expect(
      saveRole(
        asBoss,
        { name: 'Z', permissions: ['delete'], sees: 'team', hiddenFields: [] },
        'staff',
      ),
    ).toMatchObject({ name: 'Staff', permissions: ['read', 'write'], sees: 'team' });
    updateUser(asBoss, kim.id, { role: made.id });
    expect(() => {
      deleteRole(asBoss, made.id);
    }).toThrow('Give Kim another role first');
    expect(() => {
      deleteRole(asBoss, 'viewer');
    }).toThrow('SAM’s own');
    updateUser(asBoss, kim.id, { role: 'viewer' });
    deleteRole(asBoss, made.id);
    expect(listRoles(asBoss)).toHaveLength(2);
  });

  it('offers only fields that can be left out', () => {
    const { ctx, asBoss } = team();
    const field = { objectType: 'contact' as const, type: 'text' as const };
    defineCustomField(ctx, { ...field, key: 'size', label: 'Size' });
    defineCustomField(ctx, { ...field, key: 'must', label: 'Must', required: true });
    expect(hideableFields(ctx).map((f) => f.key)).toEqual([
      'notes',
      'deal.amount',
      'contact.custom.size',
    ]);
    const saved = saveRole(asBoss, {
      ...role,
      hiddenFields: ['contact.custom.size', 'contact.custom.must', 'gone'],
    });
    expect(saved.hiddenFields).toEqual(['contact.custom.size']);
  });
});

describe('656: a connection that holds only what someone may see', () => {
  it('works on the real file, closes again, can’t be written to and stays quick', async () => {
    const db = openDatabase(`${tempDir('access')}/sam.db`);
    migrateUp(db, migrations);
    const { ctx, asBoss, kim } = team(createCtx(db));
    db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        createContact(ctx, { firstName: `P${String(i)}`, ...(i < 3 ? { ownerId: kim.id } : {}) });
      }
    })();
    const limited = setUserAccess(asBoss, kim.id, { sees: 'own', team: '' });
    expect(limited.team).toBeNull();
    let inside: Ctx | null = null;
    const at = performance.now();
    const seen = await seenBy(ctx, limited, (c) => {
      inside = c;
      return listContacts(c, { limit: 100 }).items.length;
    });
    const took = performance.now() - at;
    expect(seen).toBe(3);
    expect((inside as Ctx | null)?.db.open).toBe(false);
    expect(took).toBeLessThan(2000);
    await expect(
      seenBy(ctx, limited, (c) => createContact(c, { firstName: 'X' })),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(() => seenByNow(ctx, limited, (c) => c.db.exec('DELETE FROM contacts'))).toThrow(
      'hidden from you',
    );
    expect(() =>
      seenByNow(ctx, limited, () => {
        throw new Error('something else');
      }),
    ).toThrow('something else');
    // Someone who sees everything works on the ordinary connection.
    expect(seenByNow(ctx, getUser(ctx, String(asBoss.actor?.id)), (c) => c)).toBe(ctx);
    db.close();
  });

  it('emailed reports and the weekly summary hold only what each reader may see', async () => {
    const base = makeCtx();
    const { asBoss: ctx, boss, kim } = team(base);
    setUserAccess(ctx, kim.id, { sees: 'own', team: null });
    saveSettings(ctx, BUSINESS);
    createContact(ctx, { firstName: 'Zebedee', source: 'secretsource' });
    const report = saveReport(ctx, {
      name: 'New people',
      definition: { object: 'contacts', groupBy: 'source' },
    });
    addReportSchedule(ctx, {
      reportId: report.id,
      every: 'week',
      at: '08:00',
      userIds: [boss.id, kim.id],
    });
    saveDigestSettings(ctx, { on: true, weekday: 1, at: '08:00', userIds: [boss.id, kim.id] });
    base.advance(8 * 86_400_000);
    const sent = new Map<string, string>();
    const box = {
      send: (e: { to: string; text: string; html?: string; messageId: string }) => {
        sent.set(e.to, `${e.text}${e.html ?? ''}`);
        return Promise.resolve({ providerMessageId: e.messageId });
      },
    } as EmailTransport;
    await sendDueReports(ctx, box);
    expect(sent.get('sam@b.example')).toContain('secretsource');
    expect(sent.get('kim@b.example')).toContain('New people');
    expect(sent.get('kim@b.example')).not.toContain('secretsource');
    await sendDigest(ctx, box, { now: true });
    expect(sent.get('sam@b.example')).not.toBe(sent.get('kim@b.example'));
  });
});

describe('migration 65', () => {
  it('goes back to exactly the earlier tables, and keeps the people', () => {
    const db = openDatabase(`${tempDir('down')}/sam.db`);
    const schema = () =>
      db
        .prepare(
          "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
    migrateUp(db, migrations, { target: 64 });
    const before = schema();
    migrateUp(db, migrations, { target: 65 });
    expect(schema()).not.toEqual(before);
    const at = '2026-12-01T00:00:00.000Z';
    db.prepare(
      `INSERT INTO users (id, email, name, role, password_hash, created_at, updated_at)
       VALUES ('u1', 'sam@b.example', 'Sam', 'owner', 'x', ?, ?)`,
    ).run(at, at);
    migrateDown(db, migrations, 64);
    expect(schema()).toEqual(before);
    expect(db.prepare('SELECT id, role FROM users').all()).toEqual([{ id: 'u1', role: 'owner' }]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
});
