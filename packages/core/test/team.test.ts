import { describe, expect, it } from 'vitest';
import { applyChanges } from '../src/ai/assistant.js';
import { seedEvalWorkspace } from '../src/ai/evals.js';
import {
  decideChange,
  getPendingChange,
  listPendingChanges,
  queueChange,
  toolPermission,
} from '../src/ai/pending.js';
import { aiTools } from '../src/ai/tools.js';
import { listTasks } from '../src/crm/activities.js';
import type { Ctx } from '../src/crm/context.js';
import { isSamError } from '../src/errors.js';
import { audit, listAudit } from '../src/team/audit.js';
import {
  actorFor,
  authenticateSession,
  can,
  changePassword,
  createFirstOwner,
  createUser,
  findUserByEmail,
  getUser,
  hashPassword,
  listUsers,
  login,
  logout,
  requirePermission,
  setUserDisabled,
  updateUser,
  verifyPassword,
} from '../src/team/users.js';
import { builtInActions } from '../src/workflows/actions.js';
import { makeCtx } from './helpers.js';

const PW = 'correct horse battery';

function err(fn: () => unknown): { code: string; message: string } {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return { code: e.code, message: e.message };
    throw e;
  }
  throw new Error('expected an error');
}

function team() {
  const ctx = makeCtx();
  const sam = createFirstOwner(ctx, { email: 'Sam@Bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(sam) };
  const kim = createUser(asSam, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: PW,
  });
  return { ctx, sam, asSam, kim };
}

describe('team, roles and sign-in', () => {
  it('hashes passwords safely', () => {
    const h = hashPassword(PW);
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(h).not.toContain(PW);
    expect(hashPassword(PW)).not.toBe(h);
    expect(verifyPassword(PW, h)).toBe(true);
    expect(verifyPassword('wrong password!', h)).toBe(false);
    expect(verifyPassword(PW, 'md5$abc')).toBe(false);
    expect(verifyPassword(PW, 'scrypt$1$2$3$salt$short')).toBe(false);
  });

  it('gives each role the right permissions', () => {
    expect(can('owner', 'manage_team')).toBe(true);
    expect(can('admin', 'manage_team')).toBe(false);
    expect(can('admin', 'automate')).toBe(true);
    expect(can('staff', 'write')).toBe(true);
    expect(can('staff', 'delete')).toBe(false);
    expect(can('viewer', 'read')).toBe(true);
    expect(can('viewer', 'write')).toBe(false);
    const { kim } = team();
    expect(() => {
      requirePermission(kim, 'write');
    }).not.toThrow();
    expect(
      err(() => {
        requirePermission(kim, 'manage_team');
      }).message,
    ).toBe('Kim (staff) is not allowed to manage team');
  });

  it('sets up the first owner, then only owners manage the team', () => {
    const { ctx, sam, asSam, kim } = team();
    expect(sam).toMatchObject({ email: 'sam@bloom.example', role: 'owner', disabledAt: null });
    expect(
      err(() => createFirstOwner(ctx, { email: 'x@y.example', name: 'X', password: PW })).code,
    ).toBe('CONFLICT');
    const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
    expect(
      err(() => createUser(asKim, { email: 'z@y.example', name: 'Z', role: 'owner', password: PW }))
        .code,
    ).toBe('FORBIDDEN');
    expect(
      err(() =>
        updateUser({ ...ctx, actor: { kind: 'mcp', id: null, name: 'Claude' } }, kim.id, {
          role: 'owner',
        }),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      err(() =>
        createUser(asSam, { email: 'kim@bloom.example', name: 'K', role: 'staff', password: PW }),
      ).code,
    ).toBe('CONFLICT');
    const weak = err(() =>
      createUser(asSam, {
        email: 'w@y.example',
        name: 'W',
        role: 'staff',
        password: 'aaaaaaaaaaaa',
      }),
    );
    expect(weak.message).toContain('more different characters');
    expect(
      err(() =>
        createUser(asSam, { email: 'w@y.example', name: 'W', role: 'staff', password: 'short' }),
      ).message,
    ).toContain('at least 10');
    expect(listUsers(ctx).map((u) => u.name)).toEqual(['Kim', 'Sam']);
    expect(findUserByEmail(ctx, ' KIM@bloom.example ')?.id).toBe(kim.id);
    expect(findUserByEmail(ctx, 'nobody@x.example')).toBeNull();

    expect(updateUser(asSam, kim.id, { role: 'admin', name: 'Kim Lee' })).toMatchObject({
      role: 'admin',
      name: 'Kim Lee',
    });
    expect(updateUser(asSam, kim.id, {}).role).toBe('admin');
    // There is always an owner.
    expect(err(() => updateUser(asSam, sam.id, { role: 'admin' })).message).toContain(
      'at least one owner',
    );
    expect(err(() => setUserDisabled(asSam, sam.id, true)).message).toContain('last owner');
    updateUser(asSam, kim.id, { role: 'owner' });
    expect(updateUser(asSam, sam.id, { role: 'admin' }).role).toBe('admin');
    expect(err(() => getUser(ctx, 'nobody')).code).toBe('NOT_FOUND');

    const log = listAudit(ctx, { action: 'user.*' }).items.map((e) => [
      e.actorName,
      e.action,
      e.summary,
    ]);
    expect(log).toEqual([
      ['Sam', 'user.role_changed', 'Sam is now admin (was owner)'],
      ['Sam', 'user.role_changed', 'Kim Lee is now owner (was admin)'],
      ['Sam', 'user.role_changed', 'Kim Lee is now admin (was staff)'],
      ['Sam', 'user.created', 'Added Kim (kim@bloom.example) as staff'],
      [null, 'user.created', 'Added Sam (sam@bloom.example) as owner'],
    ]);
  });

  it('signs in, keeps sessions, locks after many wrong passwords and signs out', () => {
    const { ctx, asSam, kim } = team();
    const s = login(ctx, 'KIM@bloom.example', PW);
    expect(s.token).toHaveLength(43);
    expect(s.user.lastLoginAt).toBe(ctx.now().toISOString());
    expect(s.expiresAt).toBe('2026-12-17T00:00:00.000Z');
    expect(authenticateSession(ctx, s.token).id).toBe(kim.id);
    expect(err(() => authenticateSession(ctx, undefined)).code).toBe('UNAUTHORIZED');
    expect(err(() => authenticateSession(ctx, 'made-up')).code).toBe('UNAUTHORIZED');
    expect(err(() => login(ctx, 'kim@bloom.example', 'wrong password')).message).toBe(
      'Wrong email or password',
    );
    expect(err(() => login(ctx, 'ghost@bloom.example', PW)).code).toBe('UNAUTHORIZED');

    // Sessions end after 14 days, on sign-out, and when the login is turned off.
    ctx.advance(15 * 86_400_000);
    expect(err(() => authenticateSession(ctx, s.token)).code).toBe('UNAUTHORIZED');
    const s2 = login(ctx, 'kim@bloom.example', PW);
    logout(ctx, s2.token);
    expect(err(() => authenticateSession(ctx, s2.token)).code).toBe('UNAUTHORIZED');
    const s3 = login(ctx, 'kim@bloom.example', PW);
    setUserDisabled(asSam, kim.id, true);
    expect(err(() => authenticateSession(ctx, s3.token)).code).toBe('UNAUTHORIZED');
    expect(err(() => login(ctx, 'kim@bloom.example', PW)).code).toBe('UNAUTHORIZED');
    expect(setUserDisabled(asSam, kim.id, true).disabledAt).not.toBeNull();
    expect(setUserDisabled(asSam, kim.id, false).disabledAt).toBeNull();

    for (let i = 0; i < 10; i++) err(() => login(ctx, 'kim@bloom.example', `wrong ${String(i)}`));
    expect(err(() => login(ctx, 'kim@bloom.example', PW)).code).toBe('RATE_LIMITED');
    ctx.advance(16 * 60_000);
    expect(login(ctx, 'kim@bloom.example', PW).user.id).toBe(kim.id);
  });

  it('changes passwords: your own with the old one, or anyone as owner', () => {
    const { ctx, asSam, kim } = team();
    const asKim: Ctx = { ...ctx, actor: actorFor(kim) };
    const s = login(ctx, 'kim@bloom.example', PW);
    expect(
      err(() => {
        changePassword(asKim, kim.id, { newPassword: 'a brand new phrase' });
      }).code,
    ).toBe('FORBIDDEN');
    expect(
      err(() => {
        changePassword(asKim, kim.id, {
          newPassword: 'a brand new phrase',
          currentPassword: 'nope nope nope',
        });
      }).code,
    ).toBe('FORBIDDEN');
    changePassword(asKim, kim.id, { newPassword: 'a brand new phrase', currentPassword: PW });
    expect(err(() => authenticateSession(ctx, s.token)).code).toBe('UNAUTHORIZED');
    expect(login(ctx, 'kim@bloom.example', 'a brand new phrase').user.id).toBe(kim.id);
    changePassword(asSam, kim.id, { newPassword: 'owner reset phrase' });
    expect(login(ctx, 'kim@bloom.example', 'owner reset phrase').user.id).toBe(kim.id);
    expect(
      err(() => {
        changePassword(asKim, 'nobody', { newPassword: 'whatever it is' });
      }).code,
    ).toBe('NOT_FOUND');
    expect(
      err(() => {
        changePassword(asSam, kim.id, { newPassword: 'x' });
      }).code,
    ).toBe('VALIDATION');
  });
});

describe('the activity log', () => {
  it('records who did what, can be filtered and paged, and cannot be changed', () => {
    const ctx = makeCtx();
    audit(ctx, { action: 'settings.saved', summary: 'Saved settings' });
    ctx.advance(1000);
    const asApi: Ctx = { ...ctx, actor: { kind: 'api', id: 'key1', name: 'Website' } };
    audit(asApi, {
      action: 'contact.deleted',
      objectType: 'contact',
      objectId: 'c1',
      summary: 'x'.repeat(600),
      details: { why: 'asked' },
    });
    ctx.advance(1000);
    audit(asApi, {
      action: 'contact.merged',
      objectType: 'contact',
      objectId: 'c2',
      summary: 'Merged',
    });

    const all = listAudit(ctx);
    expect(all.items.map((e) => e.action)).toEqual([
      'contact.merged',
      'contact.deleted',
      'settings.saved',
    ]);
    expect(all.items[1]).toMatchObject({
      actorKind: 'api',
      actorName: 'Website',
      details: { why: 'asked' },
    });
    expect(all.items[1]?.summary).toHaveLength(500);
    expect(all.items[2]).toMatchObject({ actorKind: 'system', actorId: null });
    expect(listAudit(ctx, { actorKind: 'api' }).items).toHaveLength(2);
    expect(
      listAudit(ctx, { actorId: 'key1', objectType: 'contact', objectId: 'c1' }).items,
    ).toHaveLength(1);
    expect(listAudit(ctx, { action: 'contact.*' }).items).toHaveLength(2);
    expect(listAudit(ctx, { action: 'contact.merged' }).items).toHaveLength(1);
    expect(listAudit(ctx, { since: '2026-12-03T00:00:01Z' }).items).toHaveLength(2);
    const page1 = listAudit(ctx, { limit: 2 });
    expect(page1.nextCursor).not.toBeNull();
    const page2 = listAudit(ctx, { limit: 2, before: page1.nextCursor ?? '' });
    expect(page2).toEqual({ items: [all.items[2]], nextCursor: null });
    expect(listAudit(ctx, { before: 'unknown' }).items).toHaveLength(3);
    expect(err(() => listAudit(ctx, { limit: 0 })).code).toBe('VALIDATION');
    expect(() => ctx.db.prepare("UPDATE audit_log SET summary = 'x'").run()).toThrow(
      'cannot be changed',
    );
    expect(() => ctx.db.prepare('DELETE FROM audit_log').run()).toThrow('cannot be changed');
  });
});

describe('changes from outside AIs', () => {
  function setup() {
    const ctx = makeCtx();
    seedEvalWorkspace(ctx);
    const owner = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const asSam: Ctx = { ...ctx, actor: actorFor(owner) };
    const viewer = createUser(asSam, {
      email: 'v@bloom.example',
      name: 'Vi',
      role: 'viewer',
      password: PW,
    });
    const staff = createUser(asSam, {
      email: 's@bloom.example',
      name: 'Stu',
      role: 'staff',
      password: PW,
    });
    return { ctx, owner, viewer, staff, registry: builtInActions() };
  }

  it('queues a checked change until a person approves it', () => {
    const { ctx, owner, staff, registry } = setup();
    const before = listTasks(ctx, { status: 'open' }).items.length;
    const c = queueChange(ctx, registry, {
      tool: 'create_task',
      args: { title: 'Call Bo', contact: 'Bo Chen', priority: 'None' },
      requestedBy: 'Claude Desktop',
      user: staff,
    });
    expect(c).toMatchObject({
      status: 'waiting',
      summary: 'Create task “Call Bo” for Bo Chen (bo@chen.example)',
      args: { title: 'Call Bo', contact: 'Bo Chen' },
      userId: staff.id,
    });
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(before);
    expect(listPendingChanges(ctx, { status: 'waiting' }).items.map((x) => x.id)).toEqual([c.id]);

    const done = decideChange(ctx, registry, c.id, { approve: true, by: owner });
    expect(done).toMatchObject({ status: 'applied', decidedBy: owner.id });
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(before + 1);
    expect(
      err(() => decideChange(ctx, registry, c.id, { approve: true, by: owner })).message,
    ).toContain('already applied');
    expect(
      listAudit(ctx, { action: 'ai_change.*' }).items.map((e) => [e.action, e.actorName]),
    ).toEqual([
      ['ai_change.applied', 'Sam'],
      ['ai_change.requested', null],
    ]);

    const no = queueChange(ctx, registry, {
      tool: 'add_note',
      args: { contact: 'Ann Lee', text: 'Hi' },
      requestedBy: 'Codex',
    });
    expect(decideChange(ctx, registry, no.id, { approve: false, by: staff }).status).toBe(
      'declined',
    );
    expect(listPendingChanges(ctx, { limit: 1 }).nextCursor).not.toBeNull();
    expect(listPendingChanges(ctx).items).toHaveLength(2);
  });

  it('refuses what the person may not do, and marks changes that no longer work as failed', () => {
    const { ctx, owner, viewer, staff, registry } = setup();
    expect(
      err(() =>
        queueChange(ctx, registry, {
          tool: 'create_task',
          args: { title: 'X' },
          requestedBy: 'Claude',
          user: viewer,
        }),
      ).code,
    ).toBe('FORBIDDEN');
    expect(
      err(() =>
        queueChange(ctx, registry, { tool: 'get_contact', args: {}, requestedBy: 'Claude' }),
      ).code,
    ).toBe('VALIDATION');
    expect(
      err(() =>
        queueChange(ctx, registry, {
          tool: 'create_task',
          args: { nope: 1 },
          requestedBy: 'Claude',
        }),
      ).code,
    ).toBe('VALIDATION');
    const c = queueChange(ctx, registry, {
      tool: 'complete_task',
      args: { task: 'brochure' },
      requestedBy: 'Claude',
    });
    expect(err(() => decideChange(ctx, registry, c.id, { approve: true, by: viewer })).code).toBe(
      'FORBIDDEN',
    );
    // Someone ticks the task off by hand meanwhile.
    applyChanges({ ...ctx, actor: actorFor(staff) }, [
      { tool: 'complete_task', args: { task: 'brochure' } },
    ]);
    const failed = decideChange(ctx, registry, c.id, { approve: true, by: owner });
    expect(failed.status).toBe('failed');
    expect(failed.result).toContain('brochure');
    expect(getPendingChange(ctx, c.id).status).toBe('failed');
    expect(err(() => getPendingChange(ctx, 'nope')).code).toBe('NOT_FOUND');
    expect(listAudit(ctx, { action: 'ai_change.applied' }).items[0]).toMatchObject({
      actorName: 'Stu',
    });

    const tools = aiTools();
    const perm = (name: string) => {
      const t = tools.find((x) => x.name === name);
      if (t === undefined) throw new Error(name);
      return toolPermission(t);
    };
    expect([perm('get_contact'), perm('create_task')]).toEqual(['read', 'write']);
    expect(
      toolPermission({
        name: 'draft_workflow',
        kind: 'write',
        description: '',
        params: tools[0]?.params ?? ({} as never),
        run: () => null,
      }),
    ).toBe('automate');
  });
});

describe('security changes are logged', () => {
  it('logs API keys and settings changes', async () => {
    const { createApiKey, revokeApiKey } = await import('../src/security/apiKeys.js');
    const { saveSettings } = await import('../src/settings/settings.js');
    const ctx = makeCtx();
    const { apiKey } = createApiKey(ctx, { name: 'Website' });
    revokeApiKey(ctx, apiKey.id);
    revokeApiKey(ctx, apiKey.id);
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hi@bloom.example',
      postalAddress: '1 Market St',
    });
    expect(listAudit(ctx).items.map((e) => e.summary)).toEqual([
      'Changed settings: businessName, fromEmail, fromName, postalAddress',
      'Revoked API key “Website”',
      `Created API key “Website” (${apiKey.prefix}…)`,
    ]);
  });
});
