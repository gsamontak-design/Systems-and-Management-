import type { Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { getRelayConnection, oldRelay } from '../relay/relay.js';
import { relayCan } from '../relay/relayCan.js';
import { sha256 } from '../security/secrets.js';
import { needSettings } from '../revenue/documents.js';
import { withdrawSettings, WITHDRAW_WORDS } from './withdrawButton.js';

const SENT = 'withdraw_button_sent';

/** Puts the page online, or takes it away. Sent again only when it changed. */
export async function publishWithdrawPage(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const s = withdrawSettings(ctx);
  const before = ctx.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').pluck().get(SENT);
  if (s.kinds.length === 0 && before === undefined) return;
  // The screen where this is switched on says that the relay is too old.
  if (!relayCan(ctx, 'withdraw')) return;
  const settings = needSettings(ctx);
  const page =
    s.kinds.length === 0
      ? null
      : {
          businessName: settings.businessName,
          email: settings.replyTo ?? settings.fromEmail,
          covers: s.kinds.map((k) => WITHDRAW_WORDS[k]),
          excluded: s.excluded,
        };
  const now = sha256(JSON.stringify([conn.siteId, page]));
  if (now === before) return;
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/withdraw`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ page }),
  });
  if (res.status === 404) throw oldRelay('the withdrawal button');
  if (!res.ok) {
    throw new SamError('CONFLICT', `The relay did not take the page: ${String(res.status)}`);
  }
  ctx.db
    .prepare(
      `INSERT INTO workspace_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(SENT, now);
}
