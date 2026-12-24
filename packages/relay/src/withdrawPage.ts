import { escapeHtml } from './html.js';

/**
 * "Withdraw from contract here": two steps, no login, and nothing asked but the name, the
 * contract and an email address for the receipt. The shape matches
 * packages/core/src/service/withdrawals.ts.
 */
export interface WithdrawInfo {
  businessName: string;
  email: string;
  /** What the button is for, in the owner's words, such as "Bookings". */
  covers: string[];
  excluded: string;
}
export interface Withdrawal {
  id: string;
  name: string;
  reference: string;
  email: string;
}

export const WITHDRAW_TITLE = 'Withdraw from contract';
const MAX = { name: 200, reference: 300, email: 254 };

export function isWithdrawInfo(v: unknown): v is WithdrawInfo {
  const x = v as Record<string, unknown> | null;
  const text = (t: unknown, most: number) => typeof t === 'string' && t.length <= most;
  return (
    typeof x === 'object' &&
    x !== null &&
    text(x.businessName, 300) &&
    text(x.email, 254) &&
    text(x.excluded, 2000) &&
    Array.isArray(x.covers) &&
    x.covers.length <= 10 &&
    x.covers.every((c) => text(c, 200))
  );
}

/** What was typed, tidied, or what is wrong with it. */
export function readWithdrawal(f: Record<string, string>): Withdrawal | { problem: string } {
  const tidy = (t: string | undefined) => (t ?? '').replace(/\s+/g, ' ').trim();
  const w = { name: tidy(f.name), reference: tidy(f.reference), email: tidy(f.email) };
  if (w.name === '' || w.name.length > MAX.name) return { problem: 'Please fill in your name.' };
  if (w.reference === '' || w.reference.length > MAX.reference) {
    return { problem: 'Please say which contract, booking or order it is.' };
  }
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(w.email) || w.email.length > MAX.email) {
    return { problem: 'Please check your email address: the receipt goes there.' };
  }
  const id = /^[0-9a-f-]{36}$/.test(f.id ?? '') ? (f.id ?? '') : crypto.randomUUID();
  return { id, ...w };
}

const input = (name: keyof typeof MAX, label: string, value: string, more: string) =>
  `<p><label>${label}<br><input name="${name}" required maxlength="${String(MAX[name])}" value="${escapeHtml(value)}" ${more}></label></p>`;

export function withdrawForm(
  i: WithdrawInfo,
  f: Record<string, string>,
  problem: string | null,
): string {
  return (
    `<p>${escapeHtml(i.businessName)}</p><h1>Withdraw from contract here</h1>` +
    `<p>You bought something from us online and want to withdraw? Tell us here. You don’t have to give a reason.</p>` +
    (i.covers.length === 0 ? '' : `<p>For: ${escapeHtml(i.covers.join(', '))}.</p>`) +
    (i.excluded === ''
      ? ''
      : `<p>We say there is no right to withdraw from: ${escapeHtml(i.excluded)}. You can still send this if you see it differently.</p>`) +
    (problem === null ? '' : `<p role="alert"><strong>${escapeHtml(problem)}</strong></p>`) +
    `<form method="post" action="withdraw">` +
    input('name', 'Your name', f.name ?? '', 'autocomplete="name"') +
    input('reference', 'Which contract: the booking, order or invoice number', f.reference ?? '', 'autocomplete="off"') +
    input('email', 'Your email address, for the receipt', f.email ?? '', 'type="email" autocomplete="email"') +
    `<p><button type="submit">Continue</button></p></form>` +
    `<p class="m">Nothing is sent yet. You confirm on the next page.</p>`
  ); // prettier-ignore
}

const statement = (i: WithdrawInfo, w: Withdrawal) =>
  `<dl><dt>To</dt><dd>${escapeHtml(i.businessName)}</dd><dt>Statement</dt><dd>I withdraw from this contract.</dd>` +
  `<dt>Contract</dt><dd>${escapeHtml(w.reference)}</dd><dt>Name</dt><dd>${escapeHtml(w.name)}</dd>` +
  `<dt>Email for the receipt</dt><dd>${escapeHtml(w.email)}</dd></dl>`;

export function withdrawConfirm(i: WithdrawInfo, w: Withdrawal): string {
  const hidden = Object.entries<string>({ ...w })
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
    .join('');
  return (
    `<h1>Is this right?</h1>${statement(i, w)}` +
    `<form method="post" action="withdraw">${hidden}<input type="hidden" name="step" value="confirm">` +
    `<p><button type="submit">Confirm withdrawal</button></p></form>` +
    `<form method="get" action="withdraw"><input type="hidden" name="ref" value="${escapeHtml(w.reference)}"><p><button type="submit">Change it</button></p></form>`
  );
}

export function withdrawReceipt(i: WithdrawInfo, w: Withdrawal, at: string): string {
  return (
    `<h1>Your withdrawal is received</h1><p>Received on <strong>${escapeHtml(at)}</strong>. Receipt ${escapeHtml(w.id.slice(0, 8).toUpperCase())}.</p>` +
    statement(i, w) +
    `<p><strong>Save or print this page now: it is your receipt.</strong> We also send it to ${escapeHtml(w.email)}. ` +
    `If that email has not come by tomorrow, write to ${escapeHtml(i.email)}.</p>`
  );
}

export const withdrawTrouble = (i: WithdrawInfo | null): string =>
  `<h1>This did not get through</h1><p>Your withdrawal was <strong>not</strong> received here. Please try again in an hour${
    i === null ? '' : `, or send it to ${escapeHtml(i.email)} now`
  }.</p>`;
