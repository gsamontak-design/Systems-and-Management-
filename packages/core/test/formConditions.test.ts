import { describe, expect, it } from 'vitest';
import {
  createForm,
  formEmbedHtml,
  getForm,
  setFormArchived,
  shownFields,
  submitForm,
  updateForm,
  type FormInput,
} from '../src/forms/forms.js';
import { popupSnippet, publishPopups } from '../src/forms/popups.js';
import { createLandingPage, renderLandingPage } from '../src/forms/pages.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { makeCtx } from './helpers.js';

const email = {
  key: 'email',
  label: 'Email',
  type: 'email',
  required: true,
  saveTo: 'email',
} as const;
const fields: FormInput['fields'] = [
  email,
  { key: 'topic', label: 'Topic', type: 'select', options: ['Wedding', 'Other "x"'] },
  {
    key: 'day',
    label: 'Which day?',
    type: 'text',
    required: true,
    showIf: { field: 'topic', is: 'Wedding' },
  },
  { key: 'visit', label: 'Visit us?', type: 'checkbox', showIf: { field: 'topic', is: 'Wedding' } },
  { key: 'why', label: 'Why not?', type: 'textarea', showIf: { field: 'visit', is: 'no' } },
];

function setup() {
  const ctx = makeCtx();
  createForm(ctx, { id: 'ask', name: 'Ask', fields });
  return ctx;
}
const answers = (e: { properties: Record<string, unknown> }) => e.properties.answers;

describe('questions that depend on answers', () => {
  it('shows a question only while its whole chain is shown', () => {
    const f = [
      { key: 'a' },
      { key: 'b', showIf: { field: 'a', is: 'yes' } },
      { key: 'c', showIf: { field: 'b', is: 'x' } },
    ];
    const with_ = (a: string) => [...shownFields(f, (k) => ({ a, b: 'x' })[k] ?? null)];
    expect(with_('yes')).toEqual(['a', 'b', 'c']);
    expect(with_('no')).toEqual(['a']);
  });

  it('requires shown questions, and drops answers to hidden ones', () => {
    const ctx = setup();
    const base = { email: 'ann@mail.example' };
    expect(() => submitForm(ctx, 'ask', { ...base, topic: 'Wedding' }, { key: '1' })).toThrow(
      'Which day? is required',
    );
    const other = submitForm(
      ctx,
      'ask',
      { ...base, topic: 'Other "x"', day: 'Friday', why: 'No car' },
      { key: '2' },
    );
    expect(answers(other)).toEqual({ topic: 'Other "x"' });
    const wedding = { ...base, topic: 'Wedding', day: 'Friday', why: 'No car' };
    expect(answers(submitForm(ctx, 'ask', wedding, { key: '3' }))).toEqual({
      topic: 'Wedding',
      day: 'Friday',
      why: 'No car',
    });
    expect(answers(submitForm(ctx, 'ask', { ...wedding, visit: 'yes' }, { key: '4' }))).toEqual({
      topic: 'Wedding',
      day: 'Friday',
      visit: true,
    });
  });

  it('refuses conditions that can never work', () => {
    const ctx = makeCtx();
    const make = (extra: FormInput['fields']) => () =>
      createForm(ctx, { id: 'x', name: 'X', fields: extra });
    const q = { key: 'q', label: 'Q', type: 'text' } as const;
    const box = { key: 'box', label: 'Box', type: 'checkbox' } as const;
    expect(make([email, { ...q, showIf: { field: 'box', is: 'yes' } }, box])).toThrow(
      'must depend on an earlier pick-list or tick box',
    );
    expect(make([email, { ...q, showIf: { field: 'email', is: 'yes' } }])).toThrow('earlier');
    expect(make([email, box, { ...q, showIf: { field: 'box', is: 'maybe' } }])).toThrow(
      'waits for "maybe"',
    );
    expect(make([box, { ...email, showIf: { field: 'box', is: 'yes' } }])).toThrow(
      'must always be shown',
    );
  });

  it('puts the conditions in the pasted code, with a script only when needed', () => {
    const ctx = setup();
    const html = formEmbedHtml(getForm(ctx, 'ask'), 'https://r.example');
    expect(html).toContain('<p data-sam-if="topic" data-sam-is="Wedding">');
    expect(html).toMatch(/name="day"[^>]* data-sam-required>/);
    expect(html).toContain('<script>');
    const page = createLandingPage(ctx, { title: 'P', blocks: [{ type: 'form', formId: 'ask' }] });
    const rendered = renderLandingPage(ctx, page, 'https://r.example');
    expect(rendered).toContain('data-sam-if');
    expect(rendered).not.toContain('<script');
    updateForm(ctx, 'ask', { fields: [email] });
    expect(formEmbedHtml(getForm(ctx, 'ask'), 'https://r.example')).not.toContain('<script');
  });
});

describe('website pop-ups', () => {
  const popup = { title: 'Wait!', when: 'scroll', amount: 50, againAfterDays: 14 } as const;

  it('keeps the settings with the form, and turns off again', () => {
    const ctx = setup();
    expect(getForm(ctx, 'ask').popup).toBeNull();
    expect(updateForm(ctx, 'ask', { popup }).popup).toEqual(popup);
    expect(updateForm(ctx, 'ask', { name: 'Ask us' }).popup).toEqual(popup);
    expect(() => updateForm(ctx, 'ask', { popup: { ...popup, amount: 101 } })).toThrow('percent');
    expect(updateForm(ctx, 'ask', { popup: null }).popup).toBeNull();
  });

  it('sends the ones that are on to the relay, without where answers are saved', async () => {
    const ctx = setup();
    await expect(publishPopups(ctx)).rejects.toThrow('not connected');
    expect(popupSnippet(ctx, 'ask')).toBeNull();
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_1234567890abcdef',
      pullKey: `samr_${'k'.repeat(43)}`,
    });
    expect(popupSnippet(ctx, 'ask')).toBe(
      '<script src="https://relay.example/s/site_1234567890abcdef/popup/ask.js" async></script>',
    );
    let status = 200;
    let sent = '';
    const fake = ((_url: string, init: RequestInit) => {
      sent = init.body as string;
      return Promise.resolve(
        new Response(status === 400 ? '{"error":{"message":"bad"}}' : 'x', { status }),
      );
    }) as unknown as typeof fetch;
    updateForm(ctx, 'ask', { popup });
    expect(await publishPopups(ctx, fake)).toEqual({ popups: 1 });
    expect(JSON.parse(sent)).toMatchObject({
      popups: [{ formId: 'ask', ...popup, fields: [{ key: 'email' }, {}, {}, {}, {}] }],
    });
    expect(sent).not.toContain('saveTo');
    status = 400;
    await expect(publishPopups(ctx, fake)).rejects.toThrow('did not take the pop-ups: bad');
    status = 404;
    await expect(publishPopups(ctx, fake)).rejects.toThrow('did not take the pop-ups: 404');
    // A relay from before pop-ups is fine as long as there are none.
    setFormArchived(ctx, 'ask', true);
    expect(await publishPopups(ctx, fake)).toEqual({ popups: 0 });
  });
});
