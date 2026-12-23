import { describe, expect, it } from 'vitest';
import { parseEmail, writeEmail } from '../src/emailBlocks.js';
import { flipsColours, inboxDocument, type InboxView } from '../src/inboxPreview.js';
import { readPersonal, writePersonal } from '../src/personalLink.js';

describe('designer: saved blocks, suggestions and personal links', () => {
  it('reads and writes them as the sender does', () => {
    const body = [
      '%? on=L1\n:: saved b-1',
      '% align=center\n:: suggested 3 [See it](https://bloom.example)',
      ':: suggested 1',
      '>> [Mine]({{custom.page}})',
      '>> [Mine]({{custom.page | https://bloom.example/all}})',
      '>> [Hi](https://bloom.example/?for={{firstName | you}})',
    ].join('\n\n');
    const blocks = parseEmail(body);
    expect(blocks.map((b) => b.type)).toEqual([
      'saved',
      'suggested',
      'suggested',
      'button',
      'button',
      'button',
    ]);
    expect(writeEmail(blocks)).toBe(body);
    expect(writeEmail([{ type: 'saved', id: '' }])).toBe('');
    expect(writeEmail([{ type: 'suggested', count: 2, label: 'x', url: 'https://' }])).toBe(
      ':: suggested 2',
    );
    expect(parseEmail('>> [x]({{a}} b)')[0]?.type).toBe('text');
  });

  it('takes a personal address apart and puts it back', () => {
    for (const url of ['{{custom.page}}', '{{custom.page | https://x.example}}'])
      expect(writePersonal(readPersonal(url) ?? { field: '', other: '' })).toBe(url);
    expect(readPersonal('https://x.example/{{custom.page}}')).toBeNull();
    expect(writePersonal({ field: 'custom.a', other: 'https://x.example/ }}|(' })).toBe(
      '{{custom.a | https://x.example/}}',
    );
  });
});

describe('inbox preview', () => {
  const email =
    '<!doctype html><html><body><a style="border-radius:8px;color:red;max-width:200px" href="https://x.example/u/tok">Go</a><img src="data:x" alt="Tulips"><img src="y" alt=""></body></html>';
  const view: InboxView = { app: 'gmail', phone: false, dark: false, pictures: true };
  it('leads nowhere, and changes what each app changes', () => {
    const gmail = inboxDocument(email, view);
    expect(gmail).not.toContain('x.example');
    expect(gmail).toContain('border-radius:8px');
    expect(gmail).toContain('alt="Tulips"');
    const outlook = inboxDocument(email, { ...view, app: 'outlook', pictures: false });
    expect(outlook).toContain('style="color:red;"');
    expect(outlook).not.toContain('<img');
    expect(outlook).toContain('>Tulips</span>');
    expect(outlook).toContain('Picture without a description');
    expect(inboxDocument(email, { ...view, app: 'outlook', phone: true })).toContain('radius');
  });

  it('flips colours in the dark, but not for Gmail in a browser', () => {
    const dark = { ...view, dark: true };
    expect(flipsColours(dark)).toBe(false);
    expect(flipsColours({ ...dark, phone: true })).toBe(true);
    expect(inboxDocument(email, { ...dark, app: 'outlook' })).toContain('invert(1)');
    expect(flipsColours(view)).toBe(false);
  });
});
