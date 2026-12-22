/**
 * The examples on the guide page inside SAM. They are run, in this order, by
 * test/publicApi.test.ts, so what the page shows is what works. A word like CONTACT_ID stands
 * for the id an earlier example answered with.
 */
export interface Example {
  title: string;
  text: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: Record<string, unknown>;
  /** Sent as the Idempotency-Key. */
  repeat?: string;
  /** The word later examples use for this answer's id. */
  id?: string;
}

export const EXAMPLES: Example[] = [
  {
    title: 'Add a contact',
    text: 'The answer is the new contact. Keep its id: other requests ask for it.',
    ...{ method: 'POST', path: '/v1/contacts', id: 'CONTACT_ID' },
    body: { firstName: 'Ann', lastName: 'Lee', email: 'ann@example.com' },
  },
  {
    title: 'Find contacts',
    text: 'Lists come in pages. When “next” is not empty, ask again with after= and that value.',
    ...{ method: 'GET', path: '/v1/contacts?search=ann&limit=20' },
  },
  {
    title: 'Change a contact',
    text: 'Send only what changes. Everything else stays as it is.',
    ...{ method: 'PATCH', path: '/v1/contacts/CONTACT_ID' },
    body: { phone: '+1 415 555 0123' },
  },
  {
    title: 'Add a deal',
    text: 'It starts at the first stage of your first pipeline, unless you name another.',
    ...{ method: 'POST', path: '/v1/deals', id: 'DEAL_ID' },
    body: { name: 'Garden plan', amount: 1200, contactId: 'CONTACT_ID' },
  },
  {
    title: 'Add a task, safely',
    text: 'Give a change a name of your own with Idempotency-Key. If the connection drops and you send it again within 24 hours, SAM repeats its first answer and adds nothing twice.',
    ...{ method: 'POST', path: '/v1/tasks', repeat: 'call-ann-1' },
    body: { title: 'Call Ann about the garden', dealId: 'DEAL_ID' },
  },
  {
    title: 'See what is not paid yet',
    text: 'Money is in cents, so 12050 is 120.50.',
    ...{ method: 'GET', path: '/v1/invoices?overdue=true' },
  },
  {
    title: 'Do anything else',
    text: 'Every other thing the screens can do has a name of its own. The full list is in the API file above.',
    ...{ method: 'POST', path: '/v1/actions/search' },
    body: { text: 'garden' },
  },
];
