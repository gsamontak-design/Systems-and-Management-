import { escapeHtml } from './html.js';

/**
 * The page of one job for a helper from outside the business: what, where, what they get, and
 * yes, no or done. The shape matches packages/core/src/service/jobHelpers.ts.
 */
export interface HelperView {
  business: string;
  title: string;
  when: string;
  address: string | null;
  details: string | null;
  customer: string | null;
  phone: string | null;
  pay: string;
  status: 'asked' | 'accepted';
  checks: { text: string; required: boolean; needs: 'photo' | 'reading' | null }[];
}

export const HELPER_PHOTOS = ['photo1', 'photo2', 'photo3'];

const line = (label: string, html: string) =>
  `<p><span style="color:#666">${label}</span><br>${html}</p>`;

export function helperHtml(v: HelperView, notice = ''): string {
  const text = (t: string) => escapeHtml(t).replaceAll('\n', '<br>');
  const about =
    `<p style="color:#666">${escapeHtml(v.business)}</p><h1>${escapeHtml(v.title)}</h1>` +
    (notice === '' ? '' : `<p role="alert"><strong>${escapeHtml(notice)}</strong></p>`) +
    line('When', escapeHtml(v.when)) +
    (v.address === null
      ? ''
      : line(
          'Where',
          `<a href="https://www.google.com/maps/search/?api=1&amp;query=${encodeURIComponent(v.address)}" rel="noreferrer">${text(v.address)}</a>`,
        )) + // prettier-ignore
    (v.customer === null
      ? ''
      : line(
          'Customer',
          escapeHtml(v.customer) +
            (v.phone === null
              ? ''
              : `, <a href="tel:${escapeHtml(v.phone.replace(/[^+\d]/g, ''))}">${escapeHtml(v.phone)}</a>`),
        )) + // prettier-ignore
    (v.details === null ? '' : line('What to do', text(v.details))) +
    line('You get', `<strong>${escapeHtml(v.pay)}</strong>`);
  const note = (label: string) =>
    `<p><label>${label}<br><textarea name="note" maxlength="5000" rows="4" style="font:inherit;width:100%;box-sizing:border-box"></textarea></label></p>`;
  if (v.status === 'asked') {
    return (
      about +
      `<form method="post"><h2>Can you do it?</h2>${note('Anything to say? (optional)')}` +
      `<p><button type="submit" name="do" value="accept">Yes, I’ll do it</button> ` +
      `<button type="submit" name="do" value="decline" style="background:#fff;color:#222;border:1px solid #222">No</button></p></form>`
    );
  }
  const checks = v.checks
    .map(
      (c, i) =>
        `<p><label><input type="checkbox" name="check${String(i)}" value="1"> ${escapeHtml(c.text)}${c.needs === 'photo' ? ' (add a photo below)' : ''}${c.required ? '' : ' (optional)'}</label>` +
        (c.needs === 'reading'
          ? `<br><input name="reading${String(i)}" maxlength="200" aria-label="${escapeHtml(c.text)}: what you read off" placeholder="What you read off" style="font:inherit">`
          : '') +
        '</p>',
    )
    .join('');
  return (
    about +
    `<form method="post" enctype="multipart/form-data"><h2>When it is done</h2>${checks}${note('What did you do?')}` +
    HELPER_PHOTOS.map(
      (k, i) =>
        `<p><label>Photo ${String(i + 1)} (optional)<br><input type="file" name="${k}" accept="image/*"></label></p>`,
    ).join('') +
    `<p><button type="submit" name="do" value="finish">The job is done</button></p></form>`
  );
}

/** What was ticked and read off. */
export const helperChecks = (v: HelperView, f: Record<string, string>) =>
  v.checks.flatMap((_, i) =>
    f[`check${String(i)}`] === '1'
      ? [{ index: i, reading: (f[`reading${String(i)}`] ?? '').trim().slice(0, 200) }]
      : [],
  );
