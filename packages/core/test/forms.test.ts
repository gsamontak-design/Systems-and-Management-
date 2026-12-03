import { describe, expect, it } from 'vitest';
import { getSubscription } from '../src/channels/consent.js';
import { createContact, findContactByEmail, getContact } from '../src/crm/contacts.js';
import { defineCustomField } from '../src/crm/customFields.js';
import { isSamError, type SamError } from '../src/errors.js';
import { contactTimeline } from '../src/events/events.js';
import {
  createForm,
  findForm,
  formEmbedHtml,
  getForm,
  listForms,
  setFormArchived,
  submitForm,
  updateForm,
  type FormInput,
} from '../src/forms/forms.js';
import { receiveFormSubmission } from '../src/inbound/inbound.js';
import { makeCtx, type TestCtx } from './helpers.js';

function err(fn: () => unknown): SamError {
  try {
    fn();
  } catch (e) {
    if (isSamError(e)) return e;
    throw e;
  }
  throw new Error('expected a SamError');
}

const demo: FormInput = {
  id: 'demo',
  name: 'Book a demo',
  fields: [
    { key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' },
    { key: 'first', label: 'First name', type: 'text', saveTo: 'firstName' },
    { key: 'phone', label: 'Phone', type: 'phone', saveTo: 'phone' },
    {
      key: 'team',
      label: 'Team size',
      type: 'select',
      options: ['1-5', '6-20', '20+'],
      required: true,
    },
    { key: 'shoes', label: 'Shoe size', type: 'number', saveTo: 'custom.shoe_size' },
    { key: 'when', label: 'Best day', type: 'date' },
    { key: 'agree', label: 'I run a shop', type: 'checkbox' },
    { key: 'msg', label: 'Anything else? <b>', type: 'textarea' },
  ],
  consentLabel: 'Yes, send me tips by email',
};

function setup(): TestCtx {
  const ctx = makeCtx();
  defineCustomField(ctx, {
    objectType: 'contact',
    key: 'shoe_size',
    label: 'Shoe size',
    type: 'number',
  });
  createForm(ctx, demo);
  return ctx;
}

describe('building forms', () => {
  it('creates, lists, changes and switches off forms', () => {
    const ctx = setup();
    const f = getForm(ctx, 'demo');
    expect(f).toMatchObject({ name: 'Book a demo', submitLabel: 'Send', archivedAt: null });
    expect(f.thankYou).toContain('Thank you');
    createForm(ctx, {
      id: 'a-news',
      name: 'Newsletter',
      fields: [{ key: 'email', label: 'Email', type: 'email', required: true, saveTo: 'email' }],
      submitLabel: 'Join',
    });
    expect(listForms(ctx).map((x) => x.id)).toEqual(['demo', 'a-news']);
    ctx.advance(1000);
    const u = updateForm(ctx, 'demo', { name: 'Get a demo', thankYou: 'Talk soon!' });
    expect(u).toMatchObject({ id: 'demo', name: 'Get a demo', thankYou: 'Talk soon!' });
    expect(u.consentLabel).toBe(demo.consentLabel);
    expect(updateForm(ctx, 'a-news', { name: 'News' }).consentLabel).toBeNull();
    setFormArchived(ctx, 'a-news', true);
    expect(listForms(ctx).map((x) => x.id)).toEqual(['demo']);
    expect(listForms(ctx, { includeArchived: true })).toHaveLength(2);
    expect(setFormArchived(ctx, 'a-news', false).archivedAt).toBeNull();
    expect(findForm(ctx, 'nope')).toBeNull();
    expect(err(() => getForm(ctx, 'nope')).code).toBe('NOT_FOUND');
    expect(err(() => createForm(ctx, demo)).code).toBe('CONFLICT');
  });

  it('explains every problem with a form', () => {
    const ctx = makeCtx();
    const bad = err(() =>
      createForm(ctx, {
        id: 'bad',
        name: 'Bad',
        fields: [
          { key: 'a', label: 'A', type: 'text', saveTo: 'email' },
          { key: 'a', label: 'A2', type: 'select' },
          { key: 'b', label: 'B', type: 'text', options: ['x'], saveTo: 'firstName' },
          { key: 'c', label: 'C', type: 'text', saveTo: 'firstName' },
          { key: 'd', label: 'D', type: 'text', saveTo: 'custom.nope' },
        ],
      }),
    );
    expect(bad.message).toContain('field "a" is used twice');
    expect(bad.message).toContain('field "a" needs options');
    expect(bad.message).toContain('field "b" has options but isn\'t a pick-list');
    expect(bad.message).toContain('two fields save to firstName');
    expect(bad.message).toContain("saves to email but isn't an email field");
    expect(bad.message).toContain('unknown custom field nope');
    expect(bad.message).toContain('exactly one required email field');
    expect(err(() => createForm(ctx, { ...demo, id: 'Bad Id!' })).code).toBe('VALIDATION');
  });

  it('makes safe HTML to paste on a website', () => {
    const ctx = setup();
    const html = formEmbedHtml(getForm(ctx, 'demo'), 'https://relay.example/s/site123/');
    expect(html).toContain('action="https://relay.example/s/site123/f/demo"');
    expect(html).toContain(
      '<input type="email" id="sam-demo-email" name="email" maxlength="500" required>',
    );
    expect(html).toContain('<select id="sam-demo-team" name="team" required>');
    expect(html).toContain('<option value="6-20">6-20</option>');
    expect(html).toContain('<input type="checkbox" id="sam-demo-agree" name="agree" value="yes">');
    expect(html).toContain('<textarea id="sam-demo-msg" name="msg"');
    expect(html).toContain('Anything else? &lt;b&gt;');
    expect(html).toContain('name="_consent"');
    expect(html).toContain('name="_hp"');
    expect(html).toContain('<button type="submit">Send</button>');
  });
});

describe('answering forms', () => {
  const answer = {
    email: ' Zed@Mail.example ',
    first: 'Zed',
    phone: '+44 20 7946 0000',
    team: '6-20',
    shoes: '42',
    when: '2026-12-10',
    agree: 'yes',
    msg: 'Hello',
    _consent: 'yes',
    unknown: 'ignored',
  };

  it('creates the contact with their details, consent and answers', () => {
    const ctx = setup();
    const e = submitForm(ctx, 'demo', answer, { key: 'k1', at: new Date('2026-12-02T10:00:00Z') });
    const zed = findContactByEmail(ctx, 'zed@mail.example');
    expect(zed).toMatchObject({
      firstName: 'Zed',
      phone: '+442079460000',
      source: 'form:demo',
      custom: { shoe_size: 42 },
    });
    expect(e).toMatchObject({
      type: 'form.submitted',
      contactId: zed?.id,
      occurredAt: '2026-12-02T10:00:00.000Z',
      properties: {
        form: 'demo',
        formName: 'Book a demo',
        consent: true,
        answers: { team: '6-20', when: '2026-12-10', agree: true, msg: 'Hello' },
      },
    });
    expect(getSubscription(ctx, zed?.id ?? '', 'email')).toMatchObject({
      status: 'subscribed',
      basis: 'consent',
      source: 'form:demo',
    });
    // The same answer delivered twice is saved once.
    expect(submitForm(ctx, 'demo', answer, { key: 'k1' }).id).toBe(e.id);
  });

  it('never overwrites what the business already knows', () => {
    const ctx = setup();
    const known = createContact(ctx, {
      email: 'zed@mail.example',
      firstName: 'Zedekiah',
      custom: { shoe_size: 40 },
    });
    submitForm(ctx, 'demo', { ...answer, _consent: '' }, { key: 'k2' });
    const after = getContact(ctx, known.id);
    expect(after).toMatchObject({
      firstName: 'Zedekiah',
      phone: '+442079460000',
      custom: { shoe_size: 40 },
    });
    expect(getSubscription(ctx, known.id, 'email')).toBeNull();
  });

  it('keeps details that do not fit with the answers', () => {
    const ctx = setup();
    const e = submitForm(
      ctx,
      'demo',
      { email: 'a@mail.example', team: '1-5', phone: 'call me' },
      { key: 'k3' },
    );
    expect(e.properties.answers).toMatchObject({ phone: 'call me' });
    expect(findContactByEmail(ctx, 'a@mail.example')?.phone).toBeNull();
  });

  it('refuses answers that break the form, listing what is wrong', () => {
    const ctx = setup();
    const e = err(() =>
      submitForm(
        ctx,
        'demo',
        { email: 'nope', team: 'huge', shoes: 'big', when: 'soon' },
        { key: 'k4' },
      ),
    );
    expect(e.message).toContain('Email is not an email address');
    expect(e.message).toContain('Team size is not one of the choices');
    expect(e.message).toContain('Shoe size is not a number');
    expect(e.message).toContain('Best day is not a date');
    expect(err(() => submitForm(ctx, 'demo', { team: '1-5' }, { key: 'k5' })).message).toContain(
      'Email is required',
    );
    setFormArchived(ctx, 'demo', true);
    expect(err(() => submitForm(ctx, 'demo', answer, { key: 'k6' })).message).toContain(
      'switched off',
    );
  });

  it('is used for entries that arrive through the relay', () => {
    const ctx = setup();
    const e = receiveFormSubmission(ctx, { formId: 'demo', fields: answer, key: 'relay:1' });
    expect(e.properties.formName).toBe('Book a demo');
    const other = receiveFormSubmission(ctx, {
      formId: 'hand-made',
      fields: { email: 'b@mail.example' },
      key: 'relay:2',
      at: new Date('2026-12-02T00:00:00Z'),
    });
    expect(other.properties).toEqual({ form: 'hand-made', answers: {} });
    const zed = findContactByEmail(ctx, 'zed@mail.example');
    expect(contactTimeline(ctx, zed?.id ?? '').items.map((x) => x.type)).toContain(
      'form.submitted',
    );
  });
});
