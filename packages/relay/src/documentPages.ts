import { escapeHtml } from './html.js';

/**
 * "Is this really from you?" and the page to pay an invoice on. Everything shown comes from a
 * sealed page that only the document's own code or link opens. The shapes match
 * packages/core/src/revenue/documentPages.ts.
 */
export interface CheckPage {
  businessName: string;
  kind: string;
  label: string;
  date: string;
  amount: string;
  state: string;
  owed: string | null;
  account: string | null;
  contact: string[];
}
export interface PayWay {
  title: string;
  facts: [string, string][];
  note: string;
  codeHint: string | null;
  url: string | null;
  squares: string[] | null;
}
export interface InvoicePayPage {
  businessName: string;
  label: string;
  state: string;
  owed: string;
  due: string | null;
  ways: PayWay[];
  cardUrl: string | null;
}

/** The code to scan, drawn here from its squares: no other service sees it. */
export function codeSvg(squares: string[], label: string): string {
  const size = squares.length + 8;
  const path = squares
    .flatMap((row, y) =>
      [...row.matchAll(/1+/g)].map(
        (m) =>
          `M${String(m.index + 4)} ${String(y + 4)}h${String(m[0].length)}v1h-${String(m[0].length)}z`,
      ),
    )
    .join('');
  return (
    `<svg role="img" aria-label="${escapeHtml(label)}" width="230" height="230" viewBox="0 0 ${String(size)} ${String(size)}" shape-rendering="crispEdges">` +
    `<rect width="${String(size)}" height="${String(size)}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
  );
}

const link = (url: string | null, text: string) =>
  url?.startsWith('https://') === true
    ? `<p><a class="b" href="${escapeHtml(url)}" rel="noreferrer">${escapeHtml(text)}</a></p>`
    : '';

export const waysHtml = (ways: PayWay[]): string =>
  ways
    .map(
      (w) =>
        `<section><h2>${escapeHtml(w.title)}</h2><p>${escapeHtml(w.note)}</p>` +
        `<dl>${w.facts.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>` +
        (w.squares === null
          ? ''
          : `<p>${codeSvg(w.squares, w.codeHint ?? 'Code to scan')}<br><span class="m">${escapeHtml(w.codeHint ?? '')}</span></p>`) +
        link(w.url, `Pay with ${w.title}`) +
        `</section>`,
    )
    .join('');

const STATES: Record<string, string> = {
  open: 'Open',
  paid: 'Paid',
  cancelled: 'Cancelled',
  accepted: 'Accepted',
  declined: 'Declined',
  expired: 'No longer valid',
};

export function payHtml(p: InvoicePayPage): string {
  const head = `<p>${escapeHtml(p.businessName)}</p><h1>Invoice ${escapeHtml(p.label)}</h1>`;
  if (p.state !== 'open') {
    return `${head}<p><strong>${p.state === 'paid' ? 'This invoice is paid. Thank you.' : 'This invoice was cancelled.'}</strong> There is nothing to pay.</p>`;
  }
  const ways = waysHtml(p.ways) + link(p.cardUrl, 'Pay by card');
  return (
    `${head}<p>To pay: <strong>${escapeHtml(p.owed)}</strong>${p.due === null ? '' : `, by ${escapeHtml(p.due)}`}</p>` +
    (ways === '' ? '<p>To pay, use the details in the invoice or ask us.</p>' : ways) +
    `<p class="m">A bank transfer shows here after we have seen it arrive, which can take some days. Please don’t pay twice.</p>`
  );
}

/** The box to type a code in, with what is known about the last one typed. */
export function checkHtml(action: string, found: CheckPage | null, asked: boolean): string {
  const form =
    `<form method="post" action="${escapeHtml(action)}"><p><label>The code on the invoice or quote<br>` +
    `<input name="code" required maxlength="40" autocomplete="off" autocapitalize="characters" spellcheck="false"></label></p>` +
    `<p><button type="submit">Check it</button></p></form>`;
  if (found === null) {
    return asked
      ? `<h1>We can’t confirm this</h1><p>We don’t know this code. It may be typed wrongly, or the document may be old. ` +
          `It can also mean that the document is not from us.</p><p><strong>Please don’t pay before you have asked us.</strong> ` +
          `Use a phone number or address you already had, not one from the document.</p>${form}`
      : `<h1>Is this really from us?</h1><p>Type the code printed on the invoice or quote.</p>${form}`;
  }
  const rows: [string, string | null][] = [
    ['From', found.businessName],
    [found.kind === 'quote' ? 'Quote' : 'Invoice', found.label],
    ['Date', found.date],
    ['Amount', found.amount],
    ['State', STATES[found.state] ?? found.state],
    ['Still to pay', found.owed],
    ['Account to pay to ends in', found.account],
  ];
  return (
    `<h1>Yes, this is from us</h1><p>Compare this with the document you have.</p>` +
    `<dl>${rows.map(([k, v]) => (v === null ? '' : `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`)).join('')}</dl>` +
    `<p><strong>Is anything different, such as the amount or the account? Then don’t pay, and ask us first.</strong> ` +
    `Use a phone number or address you already had, not one from the document. These are ours:</p>` +
    `<ul>${found.contact.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>`
  );
}
