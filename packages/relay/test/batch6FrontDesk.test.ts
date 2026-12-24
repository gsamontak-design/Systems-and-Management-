import { afterEach, expect, it, vi } from 'vitest';
import {
  aiFacts,
  closeAiDoor,
  createBookingPage,
  createProduct,
  publishBookingPages,
  readLikeAnAssistant,
  updateBookingPage,
} from '@sam/core';
import { atTheDoor } from './aiDoor.helpers.js';

afterEach(() => {
  vi.useRealTimers();
});

const PAGE = {
  title: 'Wedding </script> talk',
  description: 'About your flowers',
  durationMinutes: 30,
  availability: { days: [0, 1, 2, 3, 4, 5, 6], start: '09:00', end: '17:00' },
};
interface Data {
  '@type': string;
  telephone?: string;
  makesOffer?: unknown;
  potentialAction?: unknown;
}
const dataIn = (html: string) => {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
  expect(blocks).toHaveLength(1);
  return JSON.parse(blocks[0]?.[1] ?? '') as Data;
};

it('says on the booking page what can be booked and where, for programs and without scripts', async () => {
  const t = await atTheDoor({ facts: false });
  const p = createBookingPage(t.ctx, PAGE);
  await publishBookingPages(t.ctx, t.fetchImpl);
  const address = `${t.base}/book/${p.slug}`;
  const html = await (await t.fetchImpl(`${address}?from=an-ad`)).text();
  const data = dataIn(html);
  expect(data).toMatchObject({
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    makesOffer: {
      '@type': 'Offer',
      url: address,
      itemOffered: { '@type': 'Service', name: PAGE.title, description: 'About your flowers' },
    },
    potentialAction: {
      '@type': 'ReserveAction',
      target: { '@type': 'EntryPoint', urlTemplate: address },
    },
  });
  expect(html).toMatch(/value="[^"]+Z" required> 09:00/);
  // What the owner does not share is not there; once shared, it is.
  expect(data.telephone).toBeUndefined();
  await t.open({ facts: true });
  const open = dataIn(await (await t.fetchImpl(address)).text());
  expect(open.telephone).toBe('020 1234');
  expect(open.makesOffer).toMatchObject({ url: address });
});

it('puts where to book on the facts page, only when assistants may ask for a booking', async () => {
  const t = await atTheDoor();
  const p = createBookingPage(t.ctx, { ...PAGE, title: 'Wedding talk' });
  createProduct(t.ctx, { name: 'Vase', unitPrice: 5, currency: 'GBP' });
  await t.open();
  const html = await (await t.fetchImpl(`${t.base}/facts`)).text();
  const address = `${t.base}/book/${p.slug}`;
  expect(html).toContain(`<li>Wedding talk, 30 minutes: <a href="${address}">${address}</a></li>`);
  expect(dataIn(html)).toMatchObject({
    makesOffer: [{ '@type': 'Offer', itemOffered: { '@type': 'Service', name: 'Wedding talk' } }],
    potentialAction: [{ '@type': 'ReserveAction', target: { urlTemplate: address } }],
  });
  await t.open({ booking: false });
  expect(aiFacts(t.ctx).jsonLd).not.toHaveProperty('potentialAction');
  expect(aiFacts(t.ctx).text).not.toContain('Book a time');
});

it('reads the pages as an assistant would, and says what is and is not there', async () => {
  const t = await atTheDoor();
  const p = createBookingPage(t.ctx, { ...PAGE, title: 'Wedding talk' });
  const read = async (fetchImpl = t.fetchImpl) => {
    const r = await readLikeAnAssistant(t.ctx, fetchImpl);
    return r.pages.map((x) => x.points.map((y) => `${y.ok ? 'yes' : 'no'}: ${y.says}`));
  };
  // Not at the relay yet: the page does not open.
  expect((await read())[1]).toEqual([
    'no: The page did not open, so an assistant cannot read it either.',
  ]);
  await publishBookingPages(t.ctx, t.fetchImpl);
  await t.open();
  const [facts, booking] = await read();
  expect(facts).toContain('yes: It says where to book.');
  expect(booking).toEqual([
    'yes: Nothing on the page asks search engines or assistants to stay away.',
    expect.stringMatching(/^yes: \d+ free times are readable as plain text/),
    'yes: It says what can be booked, and where, in a form programs understand.',
  ]);

  // A relay from before this, a page that hides, damaged data, and one that is down.
  const says =
    (body: string): typeof fetch =>
    () =>
      Promise.resolve(new Response(body));
  const old = await read(says('<input type="radio" name="start"><h1>Book</h1>'));
  expect(old[0]).toContain('no: It has no business data for programs.');
  expect(old[1]?.[1]).toContain('1 free time is readable');
  expect(old[1]?.[2]).toContain('Update your online relay');
  const hides = await read(
    says('<meta name="robots" content="noindex"><script type="application/ld+json">{oops</script>'),
  );
  expect(hides[1]?.[0]).toBe('no: The page asks search engines to leave it out.');
  expect(hides[1]?.[1]).toBe('no: It shows no free times right now.');
  expect((await read(() => Promise.reject(new Error('down'))))[0]?.[0]).toContain('did not open');

  updateBookingPage(t.ctx, p.id, { active: false });
  closeAiDoor(t.ctx);
  const shut = await readLikeAnAssistant(t.ctx, t.fetchImpl);
  expect(shut.pages).toHaveLength(1);
  expect(shut.pages[0]?.points[0]?.says).toContain('It is closed.');
  expect(shut.hidden).toContain('Your customers, and who booked what');
});
