/** A made-up internet for the company tests: registers and websites that answer from memory. */
export const LEI = '5493001KJTIIGC8Y1R12';

export const houseCompany = (over: Record<string, unknown> = {}) => ({
  company_name: 'ROSE BAKERY LTD',
  company_number: '01234567',
  company_status: 'active',
  sic_codes: ['10710'],
  registered_office_address: {
    premises: '4',
    address_line_1: 'Mill Lane',
    locality: 'Leeds',
    region: 'West Yorkshire',
    postal_code: 'LS1 4AB',
    country: 'England',
  },
  ...over,
});

export const leiRecord = (name: string, over: Record<string, unknown> = {}, id = LEI) => ({
  id,
  attributes: {
    entity: {
      legalName: { name },
      legalAddress: {
        addressLines: ['4 Mill Lane'],
        city: 'Leeds',
        country: 'GB',
        postalCode: 'LS1 4AB',
      },
      registeredAs: '01234567',
      status: 'ACTIVE',
      category: 'GENERAL',
      ...over,
    },
  },
});

export const ROSE_HOME = `<html><head><title>Rose Bakery</title>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
 {"@type":"Bakery","legalName":"Rose Bakery Ltd","telephone":"+44 113 496 0000",
  "address":{"@type":"PostalAddress","streetAddress":"4 Mill Lane","addressLocality":"Leeds","postalCode":"LS1 4AB","addressCountry":"GB"},
  "founder":{"@type":"Person","name":"Rosie Private","email":"rosie@rosebakery.test"}},
 {"@type":"Person","name":"Rosie Private","telephone":"+44 7700 900123","email":"info@private.test"}]}</script></head>
<body><h1>Rose Bakery</h1><p>We bake sourdough bread for cafés in Leeds.</p>
<p>Fresh bread is delivered before 7 every morning.</p>
<a href="/contact">Contact</a><a href="/team">Team</a><a href="https://elsewhere.test/contact">Friends</a>
<a href="mailto:rosie@rosebakery.test">Rosie</a></body></html>`;
export const ROSE_CONTACT = `<html><head><title>Contact</title></head><body>
<p>Write to info@rosebakery.test or rosie@rosebakery.test, or to design@webagency.test.</p>
<p>We are open on every working day.</p></body></html>`;

type Answer = string | number | object | (() => string | number | object);
/** `pages` says what each address answers: a text, a status number or JSON. */
export function fakeNet(pages: Record<string, Answer>) {
  const asked: { url: string; headers: Headers }[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push({ url: url.href, headers: new Headers(init?.headers) });
    const at = pages[url.href] ?? pages[`${url.origin}${url.pathname}`];
    const a = typeof at === 'function' ? (at as () => string | number | object)() : at;
    if (a === undefined) return Promise.resolve(new Response('', { status: 404 }));
    if (typeof a === 'number') return Promise.resolve(new Response('', { status: a }));
    if (typeof a === 'string') {
      return Promise.resolve(new Response(a, { headers: { 'content-type': 'text/html' } }));
    }
    return Promise.resolve(Response.json(a));
  }) as typeof fetch;
  return {
    asked,
    pages,
    deps: {
      fetch: fetchImpl,
      lookup: () => Promise.resolve(['93.184.216.34']),
      wait: () => Promise.resolve(),
    },
  };
}
export const HOUSE = 'https://api.company-information.service.gov.uk';
export const GLEIF = 'https://api.gleif.org/api/v1/lei-records';
export const HOUSE_KEY = 'test-key-for-companies-house';
