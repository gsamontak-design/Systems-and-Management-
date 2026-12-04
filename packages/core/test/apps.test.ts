import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { builtInActions } from '../src/workflows/actions.js';
import {
  appConnections,
  linesToFields,
  registerAppActions,
  removeAppConnection,
  saveAppConnection,
  sendAppMessage,
} from '../src/workflows/apps.js';
import { makeCtx } from './helpers.js';

interface Sent {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function fakeFetch(answer: { status?: number; text?: string } = {}) {
  const sent: Sent[] = [];
  const doFetch = ((url: string | URL, init?: RequestInit) => {
    sent.push({
      url: String(url),
      body: JSON.parse(init?.body as string) as unknown,
      headers: init?.headers as Record<string, string>,
    });
    return Promise.resolve(new Response(answer.text ?? 'ok', { status: answer.status ?? 200 }));
  }) as typeof fetch;
  return { sent, doFetch };
}

const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';
const NOTION_ID = '0123456789abcdef0123456789abcdef';

function setup(answer: { status?: number; text?: string } = {}) {
  const ctx = makeCtx();
  const f = fakeFetch(answer);
  const registry = registerAppActions(builtInActions(), { fetch: f.doFetch });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const run = async (name: string, params: Record<string, unknown>) => {
    const action = registry.get(name);
    if (action === undefined) throw new Error(name);
    return action.run(
      {
        ctx,
        contactId: ann.id,
        workflowId: 'w',
        enrollmentId: 'e',
        stepKey: 'k',
        values: { firstName: 'Ann', 'steps.s.summary': 'Wants roses' },
      },
      action.params.parse(params),
    );
  };
  return { ctx, run, ...f };
}

describe('apps that automations send to', () => {
  it('connects apps, checks their links, and never shows secrets', () => {
    const { ctx } = setup();
    expect(appConnections(ctx).map((a) => [a.app, a.connected])).toEqual([
      ['slack', false],
      ['teams', false],
      ['discord', false],
      ['sheets', false],
      ['notion', false],
      ['airtable', false],
    ]);
    for (const [app, settings] of [
      ['slack', { webhookUrl: 'https://evil.example/hooks.slack.com' }],
      ['slack', { webhookUrl: 'http://hooks.slack.com/x' }],
      ['slack', { webhookUrl: 'https://user@hooks.slack.com/x' }],
      ['slack', { webhookUrl: 'not a link' }],
      ['discord', { webhookUrl: 'https://discord.com/channels/1' }],
      ['teams', { webhookUrl: 'https://teams.example/x' }],
      ['sheets', { webAppUrl: 'https://docs.google.com/x' }],
      ['notion', { token: 'nope', databaseId: NOTION_ID }],
      ['airtable', { token: 'pat123', baseId: 'app1', table: 'Leads' }],
      ['myspace', {}],
    ] as const) {
      expect(() => {
        saveAppConnection(ctx, app, settings);
      }).toThrow();
    }
    saveAppConnection(ctx, 'notion', {
      token: `ntn_${'a'.repeat(30)}`,
      databaseId: '01234567-89ab-cdef-0123-456789abcdef',
    });
    saveAppConnection(ctx, 'teams', {
      webhookUrl: 'https://prod-01.westus.logic.azure.com/workflows/1',
    });
    const notion = appConnections(ctx).find((a) => a.app === 'notion');
    expect(notion).toMatchObject({
      connected: true,
      shown: { databaseId: NOTION_ID, titleProperty: 'Name' },
    });
    expect(JSON.stringify(appConnections(ctx))).not.toContain('ntn_');
    removeAppConnection(ctx, 'notion');
    expect(appConnections(ctx).find((a) => a.app === 'notion')?.connected).toBe(false);
  });

  it('posts to Slack, Teams and Discord, filling in values from the run', async () => {
    const { ctx, run, sent } = setup();
    await expect(run('slack_message', { message: 'Hi' })).rejects.toThrow('Connect Slack');
    saveAppConnection(ctx, 'slack', { webhookUrl: SLACK });
    saveAppConnection(ctx, 'discord', {
      webhookUrl: 'https://discord.com/api/webhooks/1/abc',
    });
    saveAppConnection(ctx, 'teams', { webhookUrl: 'https://x.webhook.office.com/webhookb2/1' });
    expect(
      await run('slack_message', { message: 'New lead {{firstName}}: {{steps.s.summary}}' }),
    ).toEqual({ posted: true });
    await run('discord_message', { message: 'Hey {{firstName}}' });
    await run('teams_message', { message: 'Hello' });
    expect(sent.map((s) => [s.url, s.body])).toEqual([
      [SLACK, { text: 'New lead Ann: Wants roses' }],
      ['https://discord.com/api/webhooks/1/abc', { content: 'Hey Ann' }],
      [
        'https://x.webhook.office.com/webhookb2/1',
        expect.objectContaining({ text: 'Hello', type: 'message' }),
      ],
    ]);
    await expect(sendAppMessage(ctx, 'notion', 'x')).rejects.toThrow();
  });

  it('adds rows to Sheets, pages to Notion and records to Airtable', async () => {
    const { ctx, run, sent } = setup({
      text: '{"url":"https://notion.so/p1","records":[{"id":"rec1"}]}',
    });
    saveAppConnection(ctx, 'sheets', { webAppUrl: 'https://script.google.com/macros/s/X/exec' });
    saveAppConnection(ctx, 'notion', {
      token: `ntn_${'a'.repeat(30)}`,
      databaseId: NOTION_ID,
      titleProperty: 'Lead',
    });
    saveAppConnection(ctx, 'airtable', {
      token: `pat${'b'.repeat(30)}`,
      baseId: 'appABCDEFGHIJ12',
      table: 'New leads',
    });
    expect(await run('sheets_add_row', { values: ['{{firstName}}', 'roses'] })).toEqual({
      row: 'Ann | roses',
    });
    expect(
      await run('notion_add_page', { title: 'Enquiry from {{firstName}}', text: 'Wants roses' }),
    ).toEqual({ title: 'Enquiry from Ann', url: 'https://notion.so/p1' });
    await run('notion_add_page', { title: 'No text' });
    expect(
      await run('airtable_add_record', {
        fields: ['Name: {{firstName}}', 'no colon', 'Note: a:b'],
      }),
    ).toEqual({ recordId: 'rec1', fields: { Name: 'Ann', Note: 'a:b' } });
    await expect(run('airtable_add_record', { fields: ['nothing here'] })).rejects.toThrow(
      'Column: value',
    );
    expect(sent[0]).toMatchObject({ body: { values: ['Ann', 'roses'] } });
    expect(sent[1]).toMatchObject({
      url: 'https://api.notion.com/v1/pages',
      headers: { 'Notion-Version': '2022-06-28' },
      body: {
        parent: { database_id: NOTION_ID },
        properties: { Lead: { title: [{ text: { content: 'Enquiry from Ann' } }] } },
      },
    });
    expect(sent[1]?.headers.Authorization).toMatch(/^Bearer ntn_/);
    expect(sent[2]?.body).not.toHaveProperty('children');
    expect(sent[3]).toMatchObject({
      url: 'https://api.airtable.com/v0/appABCDEFGHIJ12/New%20leads',
      body: { records: [{ fields: { Name: 'Ann', Note: 'a:b' } }], typecast: true },
    });
  });

  it('retries when an app says no, and copes with answers that are not JSON', async () => {
    const bad = setup({ status: 404, text: 'no_service' });
    saveAppConnection(bad.ctx, 'slack', { webhookUrl: SLACK });
    await expect(bad.run('slack_message', { message: 'x' })).rejects.toThrow(
      'Slack answered 404: no_service',
    );
    const odd = setup({ text: 'not json' });
    saveAppConnection(odd.ctx, 'notion', { token: `ntn_${'a'.repeat(30)}`, databaseId: NOTION_ID });
    expect(await odd.run('notion_add_page', { title: 'T' })).toEqual({ title: 'T' });
    saveAppConnection(odd.ctx, 'airtable', {
      token: `pat${'b'.repeat(30)}`,
      baseId: 'appABCDEFGHIJ12',
      table: 'T',
    });
    expect(await odd.run('airtable_add_record', { fields: ['A: 1'] })).toEqual({
      fields: { A: '1' },
    });
    expect(linesToFields([': x', 'B :  2 '])).toEqual({ B: '2' });
  });
});
