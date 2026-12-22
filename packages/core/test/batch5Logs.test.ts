import { describe, expect, it } from 'vitest';
import {
  deleteLogTarget,
  getLogTarget,
  hasLogTargets,
  listLogTargets,
  otlpBody,
  restartLogTarget,
  saveLogTarget,
  sendLogs,
  testLogTarget,
  type LogTargetInput,
} from '../src/events/logSending.js';
import { recordEvent } from '../src/events/events.js';
import { hmacSha256 } from '../src/security/secrets.js';
import { audit } from '../src/team/audit.js';
import { listNotifications } from '../src/team/notifications.js';
import { createFirstOwner, login } from '../src/team/users.js';
import { makeCtx, type TestCtx } from './helpers.js';

const TOOL: LogTargetInput = {
  name: 'Watch',
  kind: 'webhook',
  url: 'https://logs.example.com/in',
  topics: ['signins', 'problems', 'changes'],
  withNames: false,
};

/** The other side: keeps what it gets and answers with `status`. */
function tool() {
  const got: { url: string; headers: Record<string, string>; body: string }[] = [];
  const state = { status: 200 };
  const deps = {
    lookup: () => Promise.resolve(['93.184.216.34']),
    fetch: ((url: URL, init: RequestInit) => {
      got.push({
        url: String(url),
        headers: init.headers as Record<string, string>,
        body: init.body as string,
      });
      return Promise.resolve(new Response('ok', { status: state.status }));
    }) as unknown as typeof fetch,
  };
  const entries = (i = -1) =>
    (JSON.parse(got.at(i)?.body ?? '{}') as { entries: Record<string, unknown>[] }).entries;
  return { got, state, deps, entries };
}
const note = (ctx: TestCtx, summary: string, action = 'contact.changed') => {
  ctx.advance(1000);
  audit(ctx, { action, objectType: 'contact', objectId: ctx.newId(), summary });
};

describe('sending SAM’s log', () => {
  it('sends what is new, signed, without naming anyone', async () => {
    const ctx = makeCtx();
    createFirstOwner(ctx, {
      email: 'ann@x.example',
      name: 'Ann',
      password: 'correct horse battery',
    });
    note(ctx, 'Before');
    const t = saveLogTarget(ctx, TOOL);
    expect(hasLogTargets(ctx)).toBe(true);
    note(ctx, 'Changed Bo Berg');
    expect(() => login(ctx, 'bo@secret.example', 'wrong password')).toThrow('Wrong');
    ctx.advance(1000);
    recordEvent(ctx, {
      ...{ type: 'workflow.failed', anonymousId: 'x', source: 'workflow' },
      properties: { workflowId: 'w', error: 'Bo has no email' },
    });
    recordEvent(ctx, { type: 'shop.visit', anonymousId: 'x', source: 'api' });
    const { deps, got, entries } = tool();
    expect(await sendLogs(ctx, deps)).toBe(4);
    const [post] = got;
    expect(post?.headers['X-SAM-Signature']).toBe(
      `sha256=${hmacSha256(t.secret ?? '', `${post?.headers['X-SAM-Timestamp'] ?? ''}.${post?.body ?? ''}`)}`,
    );
    expect(post?.body).not.toMatch(/Bo|secret\.example|Before/);
    expect(entries().map((e) => [e.action, e.topic, e.level])).toEqual([
      ['log_target.saved', 'changes', 'info'],
      ['contact.changed', 'changes', 'info'],
      ['login.failed', 'signins', 'warning'],
      ['workflow.failed', 'problems', 'error'],
    ]);
    // Nothing new: nothing is sent.
    expect(await sendLogs(ctx, deps)).toBe(0);
    expect(got).toHaveLength(1);
    expect(getLogTarget(ctx, t.id)).toMatchObject({ sentCount: 4, failuresInRow: 0 });
  });

  it('sends only the chosen topics, and names when asked to', async () => {
    const ctx = makeCtx();
    saveLogTarget(ctx, { ...TOOL, topics: ['problems'], withNames: true });
    note(ctx, 'Changed Bo');
    recordEvent(ctx, {
      ...{ type: 'workflow.failed', anonymousId: 'x', source: 'workflow' },
      properties: { workflowId: ctx.newId(), error: 'Bo has no email' },
    });
    const { deps, entries } = tool();
    await sendLogs(ctx, deps);
    expect(entries()).toEqual([
      expect.objectContaining({ topic: 'problems', text: 'Bo has no email' }),
    ]);
  });

  it('speaks OpenTelemetry with the tool’s own sign-in', async () => {
    const ctx = makeCtx();
    const t = saveLogTarget(ctx, {
      ...TOOL,
      kind: 'otlp',
      authorization: 'Bearer abc',
      withNames: true,
    });
    expect(t).toMatchObject({ secret: null, hasSignIn: true });
    const { deps, got } = tool();
    await sendLogs(ctx, deps);
    expect(got[0]?.headers.Authorization).toBe('Bearer abc');
    const body = JSON.parse(got[0]?.body ?? '{}') as {
      resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[];
    };
    expect(body.resourceLogs[0]?.scopeLogs[0]?.logRecords[0]).toMatchObject({
      timeUnixNano: String(Date.parse('2026-12-03T00:00:00Z') * 1e6),
      severityNumber: 9,
      severityText: 'INFO',
      body: { stringValue: 'Started sending SAM’s log to logs.example.com' },
    });
    expect(otlpBody([], ctx.now())).toContain('"logRecords":[]');
    // Kept while the address stays; a new address never gets the old tool's sign-in.
    const input: LogTargetInput = { ...TOOL, kind: 'otlp' };
    expect(saveLogTarget(ctx, input, t.id).hasSignIn).toBe(true);
    expect(saveLogTarget(ctx, { ...input, url: 'https://b.example/x' }, t.id).hasSignIn).toBe(
      false,
    );
    await sendLogs(ctx, deps);
    expect(got.at(-1)?.headers.Authorization).toBeUndefined();
    saveLogTarget(ctx, { ...input, url: 'https://b.example/x', authorization: 'k' }, t.id);
    expect(
      saveLogTarget(ctx, { ...input, url: 'https://b.example/x', authorization: '' }, t.id)
        .hasSignIn,
    ).toBe(false);
    const w = saveLogTarget(ctx, { ...TOOL, url: 'https://b.example/x' }, t.id);
    expect(w.secret).toMatch(/^whsec_/);
  });

  it('tries again later without losing anything, then stops and tells the team', async () => {
    const ctx = makeCtx();
    const owner = createFirstOwner(ctx, {
      ...{ email: 'ann@x.example', name: 'Ann', password: 'correct horse battery' },
    });
    const t = saveLogTarget(ctx, TOOL);
    const { deps, got, state, entries } = tool();
    state.status = 503;
    expect(await sendLogs(ctx, deps)).toBe(0);
    expect(getLogTarget(ctx, t.id).lastError).toBe('logs.example.com answered 503');
    expect(await sendLogs(ctx, deps)).toBe(0);
    expect(got).toHaveLength(1);
    for (let i = 1; i < 16; i += 1) {
      ctx.advance(121 * 60_000);
      await sendLogs(ctx, deps);
    }
    expect(got).toHaveLength(16);
    expect(getLogTarget(ctx, t.id).stoppedReason).toMatch(/16 failed tries/);
    expect(hasLogTargets(ctx)).toBe(false);
    expect(listNotifications(ctx, owner.id).items[0]?.text).toContain('“Watch” stopped');
    ctx.advance(9e8);
    await sendLogs(ctx, deps);
    expect(got).toHaveLength(16);
    state.status = 202;
    note(ctx, 'Later');
    expect(restartLogTarget(ctx, t.id).stoppedAt).toBeNull();
    expect(await sendLogs(ctx, deps)).toBe(2);
    expect(entries().map((e) => e.action)).toEqual(['log_target.saved', 'contact.changed']);
  });

  it('catches up in batches', async () => {
    const ctx = makeCtx();
    saveLogTarget(ctx, TOOL);
    for (let i = 0; i < 450; i += 1) note(ctx, 'x');
    const { deps, got } = tool();
    expect(await sendLogs(ctx, deps)).toBe(451);
    expect(got).toHaveLength(3);
  });

  it('tests, removes, and refuses what is not right', async () => {
    const ctx = makeCtx();
    const t = saveLogTarget(ctx, TOOL);
    const { deps, state, entries } = tool();
    expect(await testLogTarget(ctx, t.id, deps)).toEqual({ ok: true, error: null });
    expect(entries()[0]).toMatchObject({ action: 'log_target.test' });
    state.status = 401;
    expect(await testLogTarget(ctx, t.id, deps)).toMatchObject({ ok: false });
    const inside = { ...deps, lookup: () => Promise.resolve(['192.168.1.4']) };
    expect((await testLogTarget(ctx, t.id, inside)).error).toMatch(/not a public/);
    ctx.db.prepare("DELETE FROM workspace_meta WHERE key LIKE 'app:log-sending:%'").run();
    expect((await testLogTarget(ctx, t.id, deps)).error).toMatch(/signing/);
    expect(() => saveLogTarget(ctx, { ...TOOL, url: 'http://x.example' })).toThrow(/https/);
    expect(() => saveLogTarget(ctx, { ...TOOL, topics: [] })).toThrow(/at least one/);
    expect(deleteLogTarget(ctx, t.id)).toEqual({ deleted: true });
    expect(listLogTargets(ctx)).toEqual([]);
    expect(() => getLogTarget(ctx, t.id)).toThrow(/not found/);
  });
});
