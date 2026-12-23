import { z } from 'zod';
import { documentFacts } from '../ai/documentFacts.js';
import type { Workspace } from '../config/workspace.js';
import { readRecordFile } from '../crm/files.js';
import { SamError } from '../errors.js';
import { readAnyDocument, type Readers } from '../service/readPictures.js';
import type { ActionContext, ActionRegistry } from './actions.js';
import { stepValues } from './values.js';
import { aiNeed, fieldKey, modelOrThrow, saveToField, type ModelSource } from './aiSteps.js';

/**
 * "Read a document": the local AI copies named facts out of a file on the contact (an invoice
 * number, a total, a date), for later steps to use. What a document says is data from anyone:
 * a fact only counts when it stands in the document word for word, the step has no tools, and
 * nothing in a document can change what the automation does by itself.
 */
export const NOT_FOUND = 'not found';

/**
 * The file that started the run, when it belongs to this contact, else their newest one: on
 * them, on their tickets or on deals where they are the main contact.
 */
function fileFor(ac: ActionContext): string | null {
  const started = stepValues(ac)['trigger.fileId'];
  return (
    (ac.ctx.db
      .prepare(
        `SELECT f.id FROM files f LEFT JOIN tickets t ON t.id = f.ticket_id
           LEFT JOIN deals d ON d.id = f.deal_id
         WHERE @contact IN (f.contact_id, t.contact_id, d.contact_id)
         ORDER BY f.id = @started DESC, f.created_at DESC, f.id DESC LIMIT 1`,
      )
      .pluck()
      .get({
        contact: ac.contactId,
        started: started ?? '',
      }) as string | undefined) ?? null
  );
}

export function registerReadDocument(
  registry: ActionRegistry,
  getModel: ModelSource,
  workspace: Workspace,
  readers: Readers,
): ActionRegistry {
  return registry
    .register({
      name: 'read_document',
      label: 'Read a document',
      description:
        'Reads the file that started the automation, or the contact’s newest file (a PDF, photo, Word, Excel or text file), and copies the facts you name, e.g. invoice number, total and date. Later steps use {{steps.<id>.<name>}}. A fact that is not in the document becomes “not found”, and {{steps.<id>.allFound}} says yes or no.',
      params: z
        .object({
          facts: z
            .array(
              z
                .object({
                  name: z
                    .string()
                    .regex(/^[a-z][a-zA-Z0-9_]{0,39}$/, 'like "invoiceNumber"')
                    .refine((n) => !['allFound', 'file'].includes(n), 'is used by SAM itself'),
                  description: z.string().trim().min(1).max(200).optional(),
                  saveTo: fieldKey,
                })
                .strict(),
            )
            .min(1)
            .max(12),
        })
        .strict(),
      run: async (ac, p) => {
        const model = modelOrThrow(ac.ctx, getModel);
        const id = fileFor(ac);
        const got: Record<string, string | null> = {};
        let name = NOT_FOUND;
        if (id !== null) {
          const { file, bytes } = readRecordFile(ac.ctx, workspace, id);
          name = file.name;
          let text: string;
          try {
            text = (await readAnyDocument(file.name, bytes, readers)).join('\n').trim();
          } catch (error) {
            // A file nobody can read holds no facts; anything else is tried again.
            if (!(error instanceof SamError)) throw error;
            text = '';
          }
          if (text !== '') Object.assign(got, await documentFacts(model, text, p.facts));
        }
        const out: Record<string, string> = {};
        for (const f of p.facts) {
          const value = got[f.name] ?? null;
          out[f.name] = value ?? NOT_FOUND;
          if (value !== null) saveToField(ac.ctx, ac.contactId, f.saveTo, value);
        }
        return {
          ...out,
          file: name,
          allFound: p.facts.every((f) => got[f.name] != null) ? 'yes' : 'no',
        };
      },
    })
    .addNeed(['read_document'], aiNeed(getModel));
}
