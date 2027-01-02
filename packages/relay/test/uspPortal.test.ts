import { expect, it } from 'vitest';
import { portalHtml, type PortalView } from '../src/portal.js';

const view: PortalView = { businessName: 'Bloom', name: 'Ann', updatedAt: '2026-12-03T00:00:00.000Z', tickets: [] }; // prettier-ignore

it('shows what is known about the customer, and sends a fix as a request', () => {
  expect(portalHtml('t', view)).not.toContain('What we know about you');
  const about = {
    details: [['Name', 'Ann <b>'] as [string, string]],
    consents: [['News by email', 'You get news']] as [string, string][],
    messages: ['you', 'team', 'ai'].map((from) => ({ from, text: `by ${from}`, at: view.updatedAt })),
    ai: [] as { on: string; what: string }[],
    letter: { title: 'How we use AI', parts: [{ text: 'Plain' }, { kind: 'heading', text: 'Where' }, { kind: 'note', text: 'Version 1' }] },
  }; // prettier-ignore
  const html = portalHtml('t', { ...view, about });
  for (const s of ['Ann &lt;b&gt;', 'It has not.', 'Bloom (AI)', '<h3>Where</h3>', 'Version 1']) expect(html).toContain(s); // prettier-ignore
  expect(html).toMatch(/action="t\/new">.*<select name="subject"><option>Please correct/);
  const read = { ...about, messages: [], ai: [{ on: '3 Dec 2026', what: 'Our AI read' }] };
  expect(portalHtml('t', { ...view, about: read })).toContain('3 Dec 2026: Our AI read');
});
