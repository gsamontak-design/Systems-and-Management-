import { collectSealedFile } from '../channels/chatFiles.js';
import type { Workspace } from '../config/workspace.js';
import { createTask } from '../crm/activities.js';
import type { Ctx } from '../crm/context.js';
import { attachFile } from '../crm/files.js';
import { recordEvent } from '../events/events.js';
import { SamError } from '../errors.js';
import { getRelayConnection } from '../relay/relay.js';
import { findForm } from './forms.js';

interface Row {
  id: string;
  form_id: string;
  field_key: string;
  relay_id: string;
  name: string;
  status: 'waiting' | 'dropped';
  contact_id: string | null;
}

/**
 * Collects files sent with forms from the relay, which then forgets them, and saves each one on
 * the person who sent it. "form.file" then starts automations, so a step can read the document.
 */
export async function collectFormFiles(
  ctx: Ctx,
  workspace: Workspace,
  fetchImpl: typeof fetch = fetch,
): Promise<{ saved: number; refused: number }> {
  const result = { saved: 0, refused: 0 };
  const conn = getRelayConnection(ctx);
  if (conn === null) return result;
  const rows = ctx.db
    .prepare(
      "SELECT * FROM form_files WHERE status IN ('waiting', 'dropped') ORDER BY created_at, id",
    )
    .all() as Row[];
  for (const w of rows) {
    const path = `/portal/uploads/${w.relay_id}`;
    const contactId = w.contact_id;
    if (w.status === 'dropped' || contactId === null) {
      const res = await fetchImpl(`${conn.url}/v1/sites/${conn.siteId}${path}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${conn.pullKey}` },
      });
      if (!res.ok) throw new SamError('CONFLICT', `The relay answered ${String(res.status)}`);
      ctx.db.prepare('DELETE FROM form_files WHERE id = ?').run(w.id);
      continue;
    }
    const form = findForm(ctx, w.form_id);
    const good = await collectSealedFile(
      ctx,
      path,
      (name, bytes) => {
        const file = attachFile(ctx, workspace, {
          recordType: 'contact',
          recordId: contactId,
          name,
          data: bytes.toString('base64'),
        });
        ctx.db
          .prepare(
            "UPDATE form_files SET status = 'ready', name = ?, size_bytes = ?, file_id = ? WHERE id = ?",
          )
          .run(file.name, file.sizeBytes, file.id, w.id);
        recordEvent(ctx, {
          type: 'form.file',
          contactId,
          source: 'api',
          properties: {
            fileId: file.id,
            name: file.name,
            form: w.form_id,
            formName: form?.name ?? w.form_id,
            question: form?.fields.find((f) => f.key === w.field_key)?.label ?? w.field_key,
          },
          idempotencyKey: `form-file:${w.relay_id}`,
        });
      },
      fetchImpl,
    );
    if (good) {
      result.saved++;
      continue;
    }
    result.refused++;
    ctx.db.prepare("UPDATE form_files SET status = 'refused' WHERE id = ?").run(w.id);
    createTask(ctx, {
      title: `Ask again for the file “${w.name}”`,
      details: `It came with the form “${form?.name ?? w.form_id}”, but it could not be collected: it was gone or not a picture or PDF.`,
      contactId,
    });
  }
  return result;
}
