import { expect, it } from 'vitest';
import { createContact, createPortalLink, portalView } from '@sam/core';
import { portalHtml, type PortalView } from '../src/portal.js';
import { makeCtx } from '../../core/test/helpers.js';

it('shows bookings to come with a link that can be pressed, and copes with a SAM without them', () => {
  const ctx = makeCtx();
  const c = createContact(ctx, { firstName: 'Ann', email: 'ann@x.example' });
  createPortalLink(ctx, c.id);
  const { bookings: none, ...old } = portalView(ctx, c.id) as PortalView;
  expect(none).toEqual([]);
  expect(portalHtml('t', old)).not.toContain('Your bookings');
  const html = portalHtml('t', {
    ...old,
    bookings: [
      { title: 'Call <1>', when: 'Mon 10:00', where: 'https://meet.google.com/abc' },
      { title: 'Visit', when: 'Tue', where: 'javascript:alert(1)' },
      { title: 'Chat', when: 'Wed', where: null },
    ],
  });
  expect(html).toContain('<a href="https://meet.google.com/abc" rel="noreferrer">');
  expect(html).toContain('Call &lt;1&gt;');
  expect(html).not.toContain('href="javascript');
});
