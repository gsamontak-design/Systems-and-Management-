import { describe, expect, it } from 'vitest';
import {
  createSnippet,
  deleteSnippet,
  fillSnippet,
  getSnippet,
  listSnippets,
  updateSnippet,
} from '../src/channels/snippets.js';
import { createContact } from '../src/crm/contacts.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

describe('snippets', () => {
  it('saves bits of text and fills them in for a person', () => {
    const ctx = makeCtx();
    const s = createSnippet(ctx, {
      shortcut: ' Hours ',
      body: 'Hi {{firstName|there}}, {{business.name}} is open 9 to 5.',
    });
    expect(s.shortcut).toBe('hours');
    expect(() => createSnippet(ctx, { shortcut: 'hours', body: 'x' })).toThrow('already a snippet');
    expect(() => createSnippet(ctx, { shortcut: 'no spaces', body: 'x' })).toThrow('dashes');
    expect(fillSnippet(ctx, 'hours')).toBe('Hi there,  is open 9 to 5.');
    saveSettings(ctx, {
      businessName: 'Bloom',
      fromName: 'Bloom',
      fromEmail: 'hello@bloom.example',
      postalAddress: '1 Market St',
    });
    const ann = createContact(ctx, { email: 'ann@mail.example', firstName: 'Ann' });
    expect(fillSnippet(ctx, s.id, ann.id)).toBe('Hi Ann, Bloom is open 9 to 5.');
    expect(fillSnippet(ctx, 'hours', null)).toBe('Hi there, Bloom is open 9 to 5.');
    const two = createSnippet(ctx, { shortcut: 'thanks', body: 'Thank you!' });
    expect(() => updateSnippet(ctx, two.id, { shortcut: 'hours', body: 'x' })).toThrow('already');
    expect(updateSnippet(ctx, two.id, { shortcut: 'ty', body: 'Thanks!' }).shortcut).toBe('ty');
    expect(listSnippets(ctx).map((x) => x.shortcut)).toEqual(['hours', 'ty']);
    deleteSnippet(ctx, 'ty');
    expect(() => getSnippet(ctx, 'ty')).toThrow('not found');
  });
});
