/**
 * The small program that checks an export of AI receipts (receipts.ts) without SAM: a page
 * that opens in any browser and sends nothing anywhere. `check` is the whole of it.
 */
export const CHECKER_SCRIPT = `
async function check(file) {
  const text = new TextEncoder();
  const hex = async (s) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', typeof s === 'string' ? text.encode(s) : s))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (file.what !== 'SAM AI receipts' || !Array.isArray(file.lines)) return { ok: false, says: 'This is not a file of AI receipts.' };
  const seals = new Map(file.seals.map((s) => [s.seq, s]));
  let prev = file.before, next = file.lines.length === 0 ? 0 : file.lines[0].seq, signed = 0, hidden = 0;
  const keys = new Set();
  for (const l of file.lines) {
    const bad = (why) => ({ ok: false, says: 'Line ' + l.seq + ' ' + why });
    if (l.seq !== next) return bad('comes after a line that was taken out.');
    if (l.body === null) hidden++;
    else if ((await hex(l.body)) !== l.bodyHash) return bad('was changed.');
    if ((await hex([prev, l.seq, l.at, l.bodyHash].join('\\n'))) !== l.hash) return bad('does not fit the line before it: something was changed or taken out.');
    const s = seals.get(l.seq);
    if (s !== undefined) {
      const key = await crypto.subtle.importKey('spki', bytes(s.publicKey), { name: 'Ed25519' }, false, ['verify']);
      if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, bytes(s.signature), text.encode(['SAM AI receipts', l.seq, l.hash, s.at].join('\\n'))))) return bad('has a wrong signature.');
      signed = l.seq;
      keys.add((await hex(bytes(s.publicKey))).slice(0, 16));
    }
    prev = l.hash;
    next = l.seq + 1;
  }
  const last = file.lines.length === 0 ? 0 : file.lines[file.lines.length - 1].seq;
  if (signed === 0) return { ok: false, says: 'No line in this file is signed.' };
  return { ok: true, says: 'Nothing was changed or taken out up to line ' + signed + '.' + (signed < last ? ' The lines after it are not signed yet.' : '') + (hidden === 0 ? '' : ' ' + hidden + ' lines show only their fingerprint.') + ' Key: ' + [...keys].join(', ') + '. Ask the business to read you the key from its own screen.' };
}
`;

export const CHECKER_PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>Check AI receipts</title>
<style>body{font:17px system-ui;max-width:640px;margin:60px auto;padding:0 20px}#answer{font-weight:600;margin-top:24px}</style>
<h1>Check AI receipts</h1>
<p>Choose the file “receipts.json”. It is checked here, in your browser. Nothing is sent anywhere.</p>
<input type="file" id="file" accept=".json" aria-label="The file to check">
<p id="answer" role="status"></p>
<script>${CHECKER_SCRIPT}
document.getElementById('file').addEventListener('change', async (e) => {
  const answer = document.getElementById('answer');
  answer.textContent = 'Checking…';
  try {
    const r = await check(JSON.parse(await e.target.files[0].text()));
    answer.textContent = (r.ok ? '✓ ' : '✗ ') + r.says;
  } catch (error) {
    answer.textContent = error && error.name === 'NotSupportedError' ? 'This browser is too old to check signatures. Use a newer one.' : '✗ This file can’t be read.';
  }
});
</script>
</html>
`;
