import { describe, expect, it } from 'vitest';
import { composeEmail, sendEmail } from '../src/channels/email.js';
import { subscribe } from '../src/channels/consent.js';
import {
  bodyFor,
  conditionWords,
  createTemplate,
  deleteTemplate,
  renderBody,
} from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import {
  addToList,
  createHandPickedList,
  createSegment,
  deleteSegment,
} from '../src/crm/segments.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 Market St',
  });
  const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
  const bo = createContact(ctx, { email: 'bo@mail.example', firstName: 'Bo' });
  for (const c of [ann, bo])
    subscribe(ctx, c.id, { channel: 'email', basis: 'consent', source: 'form' });
  const vip = createHandPickedList(ctx, { name: 'VIP' });
  addToList(ctx, { id: vip.id, contactIds: [ann.id] });
  return { ctx, ann, bo, vip };
}

describe('blocks for some people only', () => {
  it('gives each contact their own blocks, in HTML and text', () => {
    const { ctx, ann, bo, vip } = setup();
    const t = createTemplate(ctx, {
      name: 'Spring',
      subject: 'Spring',
      body: `Hi {{firstName}}\n\n%? on=${vip.id}\n% align=center\nA gift for you\n\n%? not=${vip.id}\nJoin our VIPs`,
    });
    const forAnn = composeEmail(ctx, t.id, ann.id, 'm1');
    expect(forAnn.html).toContain('<div style="text-align:center"><p>A gift for you</p></div>');
    expect(forAnn.text).toContain('Hi Ann\n\nA gift for you');
    expect(forAnn.html + forAnn.text).not.toMatch(/Join our VIPs|%\?/);
    const forBo = composeEmail(ctx, t.id, bo.id, 'm2');
    expect(forBo.text).toContain('Hi Bo\n\nJoin our VIPs');
    expect(forBo.html).not.toContain('A gift for you');
  });

  it('hides blocks whose list is gone, and says so in the preview', () => {
    const { ctx, ann, vip } = setup();
    const body = `Hi\n\n%? on=GONE\nOne\n\n%? not=GONE\nTwo\n\n%? on=${vip.id}\nThree`;
    expect(bodyFor(ctx, body, ann.id)).toBe('Hi\n\nThree');
    const words = (c: { listId: string; on: boolean }) => conditionWords(ctx, c);
    const { html, text } = renderBody(body, undefined, { condition: words });
    expect(html).toContain('Hidden for everyone: its list was deleted');
    expect(html).toContain('Only for people on “VIP”');
    expect(words({ listId: vip.id, on: false })).toBe('Only for people not on “VIP”');
    expect(text).toBe('Hi\n\nOne\n\nTwo\n\nThree');
    expect(renderBody(body).html).not.toContain('Only for');
  });

  it('sends nothing to someone for whom no block is left', async () => {
    const { ctx, bo, vip } = setup();
    const t = createTemplate(ctx, {
      name: 'VIP only',
      subject: 'Hi',
      body: `%% bg=#ffffff\n\n%? on=${vip.id}\nSecret`,
    });
    const mail = { send: () => Promise.reject(new Error('must not send')) };
    expect(await sendEmail(ctx, mail, { contactId: bo.id, templateId: t.id })).toMatchObject({
      status: 'suppressed',
      statusReason: 'every part of it is for other people',
    });
  });

  it('keeps a list that an email uses', () => {
    const { ctx } = setup();
    const list = createSegment(ctx, {
      name: 'Leads',
      filter: { field: 'lifecycleStage', op: 'eq', value: 'lead' },
    });
    const t = createTemplate(ctx, {
      name: 'News',
      subject: 'Hi',
      body: `Hi\n\n%? not=${list.id}\nMore`,
    });
    expect(() => {
      deleteSegment(ctx, list.id);
    }).toThrow('The email "News" shows a block to this list');
    deleteTemplate(ctx, t.id);
    deleteSegment(ctx, list.id);
  });
});
