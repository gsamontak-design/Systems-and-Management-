import { fromBase64Url, hmacSha256Hex, openPortal, safeEqual, sha256Hex } from './crypto.js';
import { escapeHtml } from './html.js';
import type { SignEntry, SiteStore } from './store.js';

/** Must match SIGN_INFO in packages/core/src/service/signing.ts, as must this view. */
export const SIGN_INFO = 'sam-sign-v1';

export interface SignView {
  label: string;
  status: 'waiting' | 'signed' | 'declined' | 'cancelled';
  /** The mailbox codes go to, mostly hidden: "a***@bloom.example". */
  email: string;
  agreement: string;
  sha256: string;
  fileName: string;
  /** The PDF, in base64, while it waits. */
  document: string | null;
  code: { hash: string; sentAt: string; until: string } | null;
}

/** Wrong codes allowed before a new one must be asked for. */
export const MAX_CODE_TRIES = 5;

export interface SignPage {
  entry: SignEntry;
  view: SignView;
}

/** The document behind a signing link, if the link is genuine and still valid. */
export async function openSigning(
  store: SiteStore,
  token: string,
  now: Date,
): Promise<SignPage | null> {
  const entry = store.signEntry(await sha256Hex(token));
  if (entry === null || entry.expiresAt <= now.toISOString()) return null;
  const plain = await openPortal(token, entry, SIGN_INFO);
  return plain === null ? null : { entry, view: JSON.parse(plain) as SignView };
}

/** Whether this is the code that was emailed, and it still works. */
export async function codeFits(
  { entry, view }: SignPage,
  token: string,
  code: string,
  now: Date,
): Promise<boolean> {
  return (
    view.code !== null &&
    entry.tries < MAX_CODE_TRIES &&
    view.code.until > now.toISOString() &&
    // The twin of codeHash in packages/core/src/service/signing.ts.
    safeEqual(await hmacSha256Hex(token, code), view.code.hash)
  );
}

export const signDocument = (view: SignView): Uint8Array<ArrayBuffer> | null =>
  view.document === null
    ? null
    : (fromBase64Url(
        view.document.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
      ) as Uint8Array<ArrayBuffer> | null);

export const SIGN_GONE =
  '<h1>This link no longer works</h1><p>It has expired, was replaced or was copied wrongly. Reply to the email it came in to ask for a new one.</p>';

const DONE: Record<string, string> = {
  signed:
    '<h1>This document is signed</h1><p>A copy, with the certificate of the signature, comes by email.</p>',
  declined:
    '<h1>This document was declined</h1><p>Reply to the email it came in to talk about it.</p>',
  cancelled: '<h1>This document was withdrawn</h1><p>You don’t need to do anything.</p>',
};

/** What to show when there is nothing left to sign, or null while there is. */
export function finishedHtml({ entry, view }: SignPage): string | null {
  const status = view.status === 'waiting' ? entry.done : view.status;
  return status === null ? null : (DONE[status] ?? SIGN_GONE);
}

const INPUT = 'style="font:inherit;width:100%;padding:.4em;box-sizing:border-box"';
const QUIET = 'style="background:#fff;color:#222;border:1px solid #222"';

/**
 * Keeps the strokes drawn on the sheet in the hidden field as "x,y x,y;x,y", on a sheet of 600
 * by 200. Typing the name is always enough, so without scripts nothing is missing.
 */
const DRAW = `(function () {
  var c = document.getElementById('sheet'), f = document.getElementById('drawn'), g = c.getContext('2d');
  var strokes = f.value ? f.value.split(';').map(function (s) { return s.split(' '); }) : [], now = null;
  document.getElementById('draw').hidden = false;
  function show() {
    g.clearRect(0, 0, 600, 200); g.lineWidth = 3; g.lineCap = g.lineJoin = 'round';
    strokes.forEach(function (s) {
      g.beginPath();
      s.forEach(function (p, i) { var q = p.split(','); if (i === 0) g.moveTo(+q[0], +q[1]); g.lineTo(+q[0], +q[1]); });
      g.stroke();
    });
    f.value = strokes.map(function (s) { return s.join(' '); }).join(';');
  }
  function at(e) {
    var r = c.getBoundingClientRect();
    function on(v, max) { return Math.max(0, Math.min(max, Math.round(v))); }
    return on((e.clientX - r.left) * 600 / r.width, 599) + ',' + on((e.clientY - r.top) * 200 / r.height, 199);
  }
  c.addEventListener('pointerdown', function (e) { e.preventDefault(); c.setPointerCapture(e.pointerId); now = [at(e)]; strokes.push(now); show(); });
  c.addEventListener('pointermove', function (e) { if (now && f.value.length < 19000) { var p = at(e); if (p !== now[now.length - 1]) { now.push(p); show(); } } });
  ['pointerup', 'pointercancel'].forEach(function (n) { c.addEventListener(n, function () { now = null; }); });
  document.getElementById('wipe').addEventListener('click', function () { strokes = []; show(); });
  show();
})();`;

/** The signing page: read, ask for a code, sign or decline. */
export function signHtml(
  { view }: SignPage,
  o: {
    business: string;
    token: string;
    nonce: string;
    notice?: string;
    name?: string;
    drawn?: string;
    note?: string;
  },
): string {
  const business = escapeHtml(o.business);
  return (
    `<p style="color:#666">${business}</p><h1>Read and sign</h1><p><strong>${escapeHtml(view.label)}</strong></p>` +
    (o.notice === undefined ? '' : `<p role="alert"><strong>${escapeHtml(o.notice)}</strong></p>`) +
    `<h2>1. Read the document</h2><p><a href="${escapeHtml(o.token)}/document" target="_blank" rel="noopener">Open ${escapeHtml(view.fileName)}</a></p>` +
    `<form method="post"><h2>2. Get your code</h2>` +
    `<p>To check that it is you, we email a one-time code to ${escapeHtml(view.email)}. ${business}’s own computer sends it, so it can take a few minutes, or longer when that computer is off.</p>` +
    `<p><button type="submit" name="do" value="code" formnovalidate ${QUIET}>Email me a code</button></p>` +
    `<h2>3. Sign</h2>` +
    `<p><label>The 6-digit code from the email<br><input type="text" name="code" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" required ${INPUT}></label></p>` +
    `<p><label>Type your full name to sign<br><input type="text" name="name" value="${escapeHtml(o.name ?? '')}" maxlength="200" autocomplete="name" required ${INPUT}></label></p>` +
    `<div id="draw" hidden><p style="margin-bottom:.3em">Draw your signature too, if you like</p>` +
    `<canvas id="sheet" width="600" height="200" role="img" aria-label="A place to draw your signature with a mouse or finger. You can leave it empty." style="width:100%;border:1px solid #bbb;border-radius:8px;touch-action:none;display:block"></canvas>` +
    `<p style="margin-top:.4em"><button type="button" id="wipe" ${QUIET}>Clear the drawing</button></p></div>` +
    `<input type="hidden" id="drawn" name="drawn" value="${escapeHtml(o.drawn ?? '')}">` +
    `<p><label><input type="checkbox" name="agreed" value="yes" required> ${escapeHtml(view.agreement)}</label></p>` +
    `<p><button type="submit" name="do" value="sign">Sign</button></p>` +
    `<p style="color:#666;font-size:15px">This is a simple electronic signature with a check of your email address, not a qualified one. We keep your name, the time, your internet (IP) address and the name of your browser with it, as proof. If you are not sure it is enough for this document, ask for advice first.</p>` +
    `<details><summary>I don’t want to sign</summary>` +
    `<p><label>Why not? (optional)<br><textarea name="note" maxlength="2000" rows="3" ${INPUT}>${escapeHtml(o.note ?? '')}</textarea></label></p>` +
    `<p><button type="submit" name="do" value="decline" formnovalidate ${QUIET}>Decline to sign</button></p></details></form>` +
    `<p style="color:#666;font-size:13px;overflow-wrap:anywhere">Fingerprint of the document (SHA-256): ${escapeHtml(view.sha256)}</p>` +
    `<script nonce="${o.nonce}">${DRAW}</script>`
  );
}
