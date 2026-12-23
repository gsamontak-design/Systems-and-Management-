import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { listForms } from './forms.js';
import { formState } from './heldEntries.js';

/**
 * Website pop-ups: a form with pop-up settings can also appear over the business's own
 * website, through one script tag served by the relay (relay/src/popup.ts). The relay gets
 * the questions, never HTML; answers arrive like any other answer to the form.
 */
export function popupSnippet(ctx: Ctx, formId: string): string | null {
  const conn = getRelayConnection(ctx);
  return conn === null
    ? null
    : `<script src="${relayPublicBaseUrl(conn)}/popup/${formId}.js" async></script>`;
}

/** Sends every pop-up that is on to the relay, replacing what was there. */
export async function publishPopups(
  ctx: Ctx,
  fetchImpl: typeof fetch = fetch,
): Promise<{ popups: number }> {
  const conn = getRelayConnection(ctx);
  if (conn === null) throw new SamError('VALIDATION', 'The relay is not connected yet');
  const popups = listForms(ctx).flatMap((f) =>
    f.popup === null || formState(ctx, f).closed
      ? []
      : [
          {
            formId: f.id,
            ...f.popup,
            fields: f.fields.map(({ saveTo: _private, ...field }) => field),
            consentLabel: f.consentLabel,
            submitLabel: f.submitLabel,
            thankYou: f.thankYou,
          },
        ],
  );
  const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}/popups`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${conn.pullKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ popups }),
  });
  // A relay from before pop-ups doesn't know this address; that only matters if there are any.
  if (!res.ok && !(res.status === 404 && popups.length === 0)) {
    const detail = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new SamError(
      'CONFLICT',
      `The relay did not take the pop-ups: ${detail?.error?.message ?? String(res.status)}`,
    );
  }
  return { popups: popups.length };
}
