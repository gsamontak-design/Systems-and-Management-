import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { readSecret } from '../src/security/secretBox.js';
import { builtInActions } from '../src/workflows/actions.js';
import { addAppAccount, listAppAccounts, removeAppAccount } from '../src/workflows/appAccounts.js';
import { registerAppActions, saveAppConnection } from '../src/workflows/apps.js';
import { drain, enrollContact, enrollmentSteps, getEnrollment } from '../src/workflows/engine.js';
import { accountKey } from '../src/workflows/loginRule.js';
import { createWorkflow, deleteWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx } from './helpers.js';

const hook = (n: string) => `https://hooks.slack.com/services/${n}`;

function setup() {
  const ctx = makeCtx();
  const reached: string[] = [];
  const registry = registerAppActions(builtInActions(), {
    fetch: (url) => {
      reached.push(url as string);
      return Promise.resolve(new Response('ok'));
    },
  });
  saveAppConnection(ctx, 'slack', { webhookUrl: hook('first') });
  const leeds = addAppAccount(ctx, {
    app: 'slack',
    name: 'Leeds',
    settings: { webhookUrl: hook('leeds') },
  });
  const make = (login: unknown) =>
    createWorkflow(ctx, registry, {
      name: `Tell ${ctx.newId()}`,
      definition: {
        trigger: { type: 'manual' },
        entry: 'a',
        nodes: [
          {
            id: 'a',
            type: 'action',
            action: 'slack_message',
            params: { message: 'New', ...(login === undefined ? {} : { login }) },
            next: null,
          },
        ],
      },
    });
  const run = async (wfId: string, lastName: string) => {
    setWorkflowStatus(ctx, registry, wfId, 'active');
    const c = createContact(ctx, { firstName: 'A', lastName });
    const e = enrollContact(ctx, wfId, c.id);
    for (let i = 0; i < 4; i++) {
      await drain(ctx, registry);
      ctx.advance(3_600_000);
    }
    return {
      status: getEnrollment(ctx, e.id).status,
      error: enrollmentSteps(ctx, e.id).at(-1)?.detail.error,
    };
  };
  return { ctx, reached, leeds, make, run };
}

describe('choosing the account by rule', () => {
  it('sends with the account that fits, and stops when none does', async () => {
    const { reached, leeds, make, run } = setup();
    const rules = [{ op: 'equals', compare: 'Leeds', account: leeds.id }];
    const strict = make({ value: '{{lastName}}', rules });
    expect(await run(strict.id, 'leeds')).toMatchObject({ status: 'completed' });
    expect(reached).toEqual([hook('leeds')]);
    expect(await run(strict.id, 'York')).toEqual({
      status: 'failed',
      error: 'No account is chosen for “York”, so nothing was sent',
    });
    expect(reached).toHaveLength(1);
    const loose = make({ value: '{{lastName}}', rules, otherwise: 'main' });
    expect(await run(loose.id, 'York')).toMatchObject({ status: 'completed' });
    // Without a rule nothing changes: the first account.
    expect(await run(make(undefined).id, 'York')).toMatchObject({ status: 'completed' });
    expect(reached.slice(1)).toEqual([hook('first'), hook('first')]);
  });

  it('never falls back when an account or its key is gone', async () => {
    const { ctx, reached, leeds, make, run } = setup();
    const login = {
      value: 'x',
      rules: [{ op: 'not_empty', account: leeds.id }],
      otherwise: 'main',
    };
    const wf = make(login);
    expect(() => {
      removeAppAccount(ctx, leeds.id);
    }).toThrow(/uses this account/);
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(accountKey('slack', leeds.id));
    expect(listAppAccounts(ctx)).toMatchObject([{ name: 'Leeds', connected: false }]);
    expect((await run(wf.id, 'a')).error).toContain("can't be used now");
    ctx.db.prepare('DELETE FROM app_accounts').run();
    expect(() => make(login)).toThrow(/no longer connected/);
    const e = createContact(ctx, { firstName: 'B' });
    enrollContact(ctx, wf.id, e.id);
    expect(reached).toEqual([]);
  });

  it('keeps keys out of every answer and forgets them on removal', () => {
    const { ctx, leeds, make } = setup();
    expect(JSON.stringify(listAppAccounts(ctx))).not.toContain('hooks.slack.com');
    expect(readSecret(ctx, accountKey('slack', leeds.id))).toContain('leeds');
    expect(() =>
      addAppAccount(ctx, { app: 'slack', name: 'LEEDS', settings: { webhookUrl: hook('x') } }),
    ).toThrow(/already/);
    expect(() =>
      addAppAccount(ctx, { app: 'slack', name: 'Bad', settings: { webhookUrl: 'https://a.test' } }),
    ).toThrow();
    const wf = make({ value: 'x', rules: [{ op: 'not_empty', account: leeds.id }] });
    deleteWorkflow(ctx, wf.id);
    removeAppAccount(ctx, leeds.id);
    expect(readSecret(ctx, accountKey('slack', leeds.id))).toBeNull();
    expect(() => {
      removeAppAccount(ctx, leeds.id);
    }).toThrow();
  });
});
