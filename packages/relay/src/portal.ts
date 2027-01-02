import { day, longDay } from './days.js';
import { waysHtml, type PayWay } from './documentPages.js';
import { escapeHtml } from './html.js';

/**
 * The customer portal's pages. Everything on them comes from one page's contents, which only
 * the secret in the customer's own link opens: a quote, file or step of someone else is simply
 * not in there. The shapes match PortalView in packages/core/src/service/portal.ts; an app
 * from before a part was added leaves it out.
 */
export interface PortalDocument {
  id: string;
  label: string;
  title: string;
  status: string;
  overdue?: boolean;
  total: string;
  owed?: string;
  when: string | null;
  url: string | null;
  lines: { name: string; about: string | null; quantity: string; price: string; amount: string }[];
  sums: [string, string][];
  facts: [string, string][];
  notes: string[];
  pay?: PayWay[];
}

export interface PortalView {
  /** "plan": the private link of one shared plan, and nothing else. */
  kind?: string;
  businessName: string;
  name: string;
  updatedAt: string;
  tickets: {
    number: number;
    subject: string;
    status: string;
    updatedAt: string;
    messages: { from: 'you' | 'team'; body: string; at: string }[];
  }[];
  quotes?: PortalDocument[];
  invoices?: PortalDocument[];
  files?: { id: string; name: string; sizeBytes: number; token: string; addedAt: string }[];
  uploads?: { id: string; name: string; status: string; at: string }[];
  plans?: {
    title: string;
    steps: { id: string; title: string; dueOn: string | null; who: string; done: boolean }[];
  }[];
  /** SAM from before these sends none. */
  bookings?: { title: string; when: string; where: string | null }[];
  /** Packs and memberships: what is left. */
  prepaid?: { name: string; left: string }[];
  /** What the business knows about them; only when it lets customers see that. */
  about?: {
    details: [string, string][];
    consents: [string, string][];
    messages: { from: string; text: string; at: string }[];
    ai: { on: string; what: string }[];
    letter: { title: string; parts: { kind?: string; text: string }[] };
  };
  shortened?: true;
}

const STATUS_WORDS: Record<string, string> = {
  new: 'Received',
  open: 'Being worked on',
  pending: 'Waiting for you',
  solved: 'Solved',
  closed: 'Closed',
};
const QUOTE_WORDS: Record<string, string> = {
  sent: 'Waiting for your answer',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'No longer valid',
};
const INVOICE_WORDS: Record<string, string> = { open: 'To pay', paid: 'Paid', void: 'Cancelled' };
const UPLOAD_WORDS: Record<string, string> = {
  waiting: 'on its way',
  ready: 'received',
  refused: 'could not be used. Please send a picture or PDF',
};

/** What they paid for ahead, and how much of it is left. */
function prepaid(view: PortalView): string {
  const rows = (view.prepaid ?? []).map(
    (p) => `<p><strong>${escapeHtml(p.name)}</strong><br>${escapeHtml(p.left)}</p>`,
  );
  return rows.length === 0 ? '' : `<section><h2>Your visits</h2>${rows.join('')}</section>`;
}

/** Their bookings to come; a web address (a video link) can be pressed. */
function bookings(view: PortalView): string {
  const rows = (view.bookings ?? []).map((b) => {
    const at = escapeHtml(b.where ?? '');
    const where = /^https:\/\/\S+$/.test(b.where ?? '')
      ? `<a href="${at}" rel="noreferrer">${at}</a>`
      : at;
    return `<p>${escapeHtml(b.title)}<br><span class="m">${escapeHtml(b.when)}</span>${where === '' ? '' : `<br>${where}`}</p>`;
  });
  return rows.length === 0 ? '' : `<section><h2>Your bookings</h2>${rows.join('')}</section>`;
}

const badge = (text: string, tone = '') => `<span class="s${tone}">${escapeHtml(text)}</span>`;

const invoiceBadge = (d: PortalDocument) =>
  d.status === 'open' && d.overdue === true
    ? badge('Overdue', ' late')
    : badge(INVOICE_WORDS[d.status] ?? d.status);

/** Only a real web address may be a button. */
const button = (url: string | null, text: string) =>
  url?.startsWith('https://') === true
    ? `<a class="b" href="${escapeHtml(url)}" rel="noreferrer">${text}</a>`
    : '';

const actions = (d: PortalDocument, kind: 'quote' | 'invoice') =>
  kind === 'quote'
    ? d.status === 'sent'
      ? button(d.url, 'Accept or decline')
      : ''
    : d.status === 'open'
      ? button(
          d.url,
          `Pay ${escapeHtml(d.owed ?? d.total)}${(d.pay ?? []).length > 0 ? ' by card' : ''}`,
        ) ||
        (d.pay === undefined || d.pay.length === 0
          ? '<span class="m">To pay, use the details in the invoice or ask us.</span>'
          : '<span class="m">The ways to pay are on the invoice.</span>')
      : '';

function documents(
  token: string,
  title: string,
  list: PortalDocument[] | undefined,
  kind: 'quote' | 'invoice',
): string {
  if (list === undefined || list.length === 0) return '';
  const rows = list
    .map(
      (d) =>
        `<li><strong>${escapeHtml(d.label)}</strong>${kind === 'quote' ? ` ${escapeHtml(d.title)}` : ''} ` +
        `<strong>${escapeHtml(d.total)}</strong> ${kind === 'quote' ? badge(QUOTE_WORDS[d.status] ?? d.status) : invoiceBadge(d)}` +
        (d.when === null ? '' : ` <span class="m">${escapeHtml(d.when)}</span>`) +
        `<p class="row"><a href="${token}/doc/${escapeHtml(d.id)}">Open ${escapeHtml(d.label)}</a> ${actions(d, kind)}</p></li>`,
    )
    .join('');
  const paying =
    kind === 'invoice' && list.some((d) => d.status === 'open')
      ? '<p class="m">A payment can take a few minutes to show here. Please don’t pay twice.</p>'
      : '';
  return `<section><h2>${title}</h2><ul>${rows}</ul>${paying}</section>`;
}

const kb = (bytes: number) =>
  bytes < 1024 * 1024
    ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function files(token: string, view: PortalView): string {
  if (view.files === undefined) return '';
  const shared = view.files
    .map(
      (f) =>
        `<li><a href="${token}/file/${escapeHtml(f.id)}">${escapeHtml(f.name)}</a> <span class="m">${kb(f.sizeBytes)}, added ${escapeHtml(longDay(f.addedAt))}</span></li>`,
    )
    .join('');
  const sent = (view.uploads ?? [])
    .map(
      (u) =>
        `<li>${escapeHtml(u.name)} <span class="m">sent ${escapeHtml(longDay(u.at))}, ${escapeHtml(UPLOAD_WORDS[u.status] ?? u.status)}</span></li>`,
    )
    .join('');
  const about = view.tickets
    .map((t) => `<option value="${String(t.number)}">${escapeHtml(t.subject)}</option>`)
    .join('');
  return (
    `<section><h2>Files</h2>` +
    (shared === '' ? '<p>We have not shared any files with you yet.</p>' : `<ul>${shared}</ul>`) +
    (sent === '' ? '' : `<h3>Files you sent</h3><ul>${sent}</ul>`) +
    `<h3>Send us a file</h3><form method="post" enctype="multipart/form-data" action="${token}/file">` +
    `<label>A picture or PDF, up to 5 MB<input type="file" name="file" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf" required></label>` +
    (about === ''
      ? ''
      : `<label>What it is about<select name="ticket"><option value="">Nothing in particular</option>${about}</select></label>`) +
    `<button type="submit">Send file</button></form></section>`
  );
}

function plans(token: string, view: PortalView): string {
  return (view.plans ?? [])
    .map((p) => {
      const steps = p.steps
        .map((s) => {
          const who = s.who === 'buyer' ? 'You' : view.businessName;
          return (
            `<li><strong${s.done ? ' class="done"' : ''}>${escapeHtml(s.title)}</strong> ${s.done ? badge('Done') : ''}` +
            `<br><span class="m">${escapeHtml(who)}${s.dueOn === null ? '' : `, by ${escapeHtml(longDay(s.dueOn))}`}</span>` +
            (s.who === 'buyer'
              ? `<form method="post" action="${token}/step"><input type="hidden" name="step" value="${escapeHtml(s.id)}">` +
                `<button type="submit" class="q" name="done" value="${s.done ? 'no' : 'yes'}" aria-label="${s.done ? 'Not done after all' : 'Mark as done'}: ${escapeHtml(s.title)}">${s.done ? 'Not done after all' : 'Mark as done'}</button></form>`
              : '') +
            `</li>`
          );
        })
        .join('');
      const done = p.steps.filter((s) => s.done).length;
      return `<section><h2>${escapeHtml(p.title)}</h2><p class="m">${String(done)} of ${String(p.steps.length)} steps done</p>${steps === '' ? '' : `<ul>${steps}</ul>`}</section>`;
    })
    .join('');
}

/** What is known about them, and how to have it corrected, removed or sent. */
function about(token: string, view: PortalView): string {
  const a = view.about;
  if (a === undefined) return '';
  const facts = (rows: [string, string][]) =>
    `<dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>`;
  const who = (from: string) =>
    from === 'you' ? 'You' : `${escapeHtml(view.businessName)}${from === 'ai' ? ' (AI)' : ''}`;
  const messages = a.messages
    .map(
      (m) =>
        `<div class="msg${m.from === 'you' ? '' : ' team'}"><span class="m">${who(m.from)}, ${escapeHtml(day(m.at))}</span>\n${escapeHtml(m.text)}</div>`,
    )
    .join('');
  const letter = a.letter.parts
    .map((p) =>
      p.kind === 'heading'
        ? `<h3>${escapeHtml(p.text)}</h3>`
        : `<p${p.kind === 'note' ? ' class="m"' : ''}>${escapeHtml(p.text)}</p>`,
    )
    .join('');
  return (
    `<section><h2>What we know about you</h2>${facts(a.details)}` +
    `<h3>What you agreed to</h3>${facts(a.consents)}` +
    `<h3>When our AI read about you</h3>` +
    (a.ai.length === 0
      ? '<p>It has not.</p>'
      : `<ul>${a.ai.map((l) => `<li>${escapeHtml(l.on)}: ${escapeHtml(l.what)}</li>`).join('')}</ul>`) +
    (messages === ''
      ? ''
      : `<details><summary>What we wrote to each other</summary>${messages}</details>`) +
    `<details><summary>${escapeHtml(a.letter.title)}</summary>${letter}</details>` +
    // Goes the same way as any other request, so it reaches the team as one.
    `<h3>Ask us to change this</h3><form method="post" action="${token}/new">` +
    `<label>What should we do?<select name="subject"><option>Please correct what you know about me</option>` +
    `<option>Please remove what you know about me</option><option>Please send me a copy of what you know about me</option></select></label>` +
    `<label>Tell us more<textarea name="text" rows="3" maxlength="5000" required></textarea></label>` +
    `<button type="submit">Send this</button></form></section>`
  );
}

/** The whole page (what goes in its body), for a link that was opened. */
export function portalHtml(token: string, view: PortalView): string {
  const updated = `<p class="m">${escapeHtml(view.businessName)}. Last updated ${escapeHtml(day(view.updatedAt))}. ${view.kind === 'plan' ? 'Changes' : 'New answers'} appear here within a few minutes.</p>`;
  if (view.kind === 'plan') return `<h1>A plan we share</h1>${updated}${plans(token, view)}`;
  const tickets = view.tickets
    .map(
      (t) =>
        `<section><h2>${escapeHtml(t.subject)} <span class="m">#${String(t.number)}</span></h2>` +
        `<p>${badge(STATUS_WORDS[t.status] ?? t.status)} <span class="m">updated ${escapeHtml(day(t.updatedAt))}</span></p>` +
        t.messages
          .map(
            (m) =>
              `<div class="msg${m.from === 'team' ? ' team' : ''}"><span class="m">${m.from === 'team' ? escapeHtml(view.businessName) : 'You'}, ${escapeHtml(day(m.at))}</span>\n${escapeHtml(m.body)}</div>`,
          )
          .join('') +
        `<form method="post" action="${token}/reply"><input type="hidden" name="ticket" value="${String(t.number)}">` +
        `<label>Write a reply<textarea name="text" rows="3" maxlength="5000" required></textarea></label><button type="submit">Send reply</button></form></section>`,
    )
    .join('');
  const money =
    documents(token, 'Your invoices', view.invoices, 'invoice') +
    documents(token, 'Your quotes', view.quotes, 'quote');
  return (
    `<h1>Hi${view.name === '' ? '' : ` ${escapeHtml(view.name)}`}, here are your requests${money === '' ? '' : ', quotes and invoices'}</h1>` +
    updated +
    (view.shortened === true
      ? '<p class="m">Some older things are not shown here. Ask us if you miss something.</p>'
      : '') +
    bookings(view) +
    prepaid(view) +
    plans(token, view) +
    money +
    files(token, view) +
    (tickets === '' ? '<p>You have no requests yet.</p>' : tickets) +
    about(token, view) +
    `<section><h2>Ask something new</h2><form method="post" action="${token}/new">` +
    `<label>Subject<input name="subject" maxlength="300" required></label>` +
    `<label>Your message<textarea name="text" rows="4" maxlength="5000" required></textarea></label>` +
    `<button type="submit">Send</button></form></section>`
  );
}

/** One of the page's own quotes or invoices, or null when it has no such one. */
export function documentHtml(
  token: string,
  view: PortalView,
  id: string,
): { title: string; html: string } | null {
  const quote = view.quotes?.find((d) => d.id === id);
  const d = quote ?? view.invoices?.find((x) => x.id === id);
  if (d === undefined) return null;
  const kind = quote === undefined ? 'invoice' : 'quote';
  const cell = (t: string) => `<td>${escapeHtml(t)}</td>`;
  const status = kind === 'quote' ? badge(QUOTE_WORDS[d.status] ?? d.status) : invoiceBadge(d);
  return {
    title: `${d.label} from ${view.businessName}`,
    html:
      `<p class="np"><a href="../../${token}">Back to your page</a></p>` +
      `<h1>${kind === 'quote' ? 'Quote' : 'Invoice'} ${escapeHtml(d.label)}</h1><p>${escapeHtml(view.businessName)}${kind === 'quote' ? `, ${escapeHtml(d.title)}` : ''}</p><p>${status}</p>` +
      `<dl>${d.facts.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>` +
      `<div class="wide"><table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Amount</th></tr></thead><tbody>` +
      d.lines
        .map(
          (l) =>
            `<tr><td>${escapeHtml(l.name)}${l.about === null ? '' : `<br><span class="m">${escapeHtml(l.about)}</span>`}</td>${cell(l.quantity)}${cell(l.price)}${cell(l.amount)}</tr>`,
        )
        .join('') +
      `</tbody><tfoot>${d.sums.map(([k, v]) => `<tr><th colspan="3">${escapeHtml(k)}</th>${cell(v)}</tr>`).join('')}</tfoot></table></div>` +
      d.notes.map((n) => `<p class="note">${escapeHtml(n)}</p>`).join('') +
      waysHtml(d.pay ?? []) +
      `<p class="np row">${actions(d, kind)}</p><p class="np m">To keep a copy, use Print in your browser and choose “Save as PDF”.</p>`,
  };
}
