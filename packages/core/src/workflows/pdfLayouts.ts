import { z } from 'zod';
import type { Workspace } from '../config/workspace.js';
import { fillFields, TEMPLATE_TAG } from '../channels/templates.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { attachFile } from '../crm/files.js';
import { notFound, parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { BOTTOM, LEFT, letterhead, pageNumbers, RIGHT } from '../revenue/documentPdf.js';
import { drawPdf, PdfWriter, printable, wrapText } from '../revenue/pdf.js';
import { getSettings } from '../settings/settings.js';
import type { ActionRegistry } from './actions.js';
import { liveDefinitions } from './uses.js';
import { stepValues } from './values.js';

/**
 * The owner's own page layouts, filled in by the "Make a PDF" step: your business at the top,
 * who it is for, then a heading, the text and a small footer. A line that starts with "# " is
 * a heading. {{tags}} work as in the other steps.
 */
export interface PdfLayout {
  id: string;
  name: string;
  heading: string;
  body: string;
  footer: string;
}

const layoutSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    heading: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(20_000),
    footer: z.string().trim().max(200).default(''),
  })
  .strict();

const SELECT = 'SELECT id, name, heading, body, footer FROM pdf_layouts';

export const listPdfLayouts = (ctx: Ctx): PdfLayout[] =>
  ctx.db.prepare(`${SELECT} ORDER BY name`).all() as PdfLayout[];

export function getPdfLayout(ctx: Ctx, id: string): PdfLayout {
  const row = ctx.db.prepare(`${SELECT} WHERE id = ?`).get(id) as PdfLayout | undefined;
  if (row === undefined) throw notFound('PDF layout', id);
  return row;
}

/** Adds a layout, or changes the one with this id. */
export function savePdfLayout(ctx: Ctx, input: unknown, id?: string): PdfLayout {
  const v = parseInput(layoutSchema, input, 'PDF layout');
  if (id !== undefined) getPdfLayout(ctx, id);
  if (
    ctx.db.prepare('SELECT 1 FROM pdf_layouts WHERE name = ? AND id <> ?').get(v.name, id ?? '')
  ) {
    throw new SamError('CONFLICT', `There is already a PDF layout called “${v.name}”`);
  }
  const row = { ...v, id: id ?? ctx.newId(), at: timestamp(ctx) };
  ctx.db
    .prepare(
      `INSERT INTO pdf_layouts (id, name, heading, body, footer, created_at, updated_at)
       VALUES (@id, @name, @heading, @body, @footer, @at, @at)
       ON CONFLICT (id) DO UPDATE SET name = @name, heading = @heading, body = @body,
         footer = @footer, updated_at = @at`,
    )
    .run(row);
  return getPdfLayout(ctx, row.id);
}

export function deletePdfLayout(ctx: Ctx, id: string): void {
  const layout = getPdfLayout(ctx, id);
  const user = liveDefinitions(ctx).find((w) => JSON.stringify(w.definition).includes(id));
  if (user !== undefined) {
    throw new SamError('CONFLICT', `“${user.name}” uses “${layout.name}”. Change that first`);
  }
  ctx.db.prepare('DELETE FROM pdf_layouts WHERE id = ?').run(id);
}

/** The words of a layout, filled in. */
export function fillLayout(
  layout: Pick<PdfLayout, 'heading' | 'body' | 'footer'>,
  values: Record<string, string>,
): Pick<PdfLayout, 'heading' | 'body' | 'footer'> {
  const fill = (text: string) => fillFields(text, values);
  return { heading: fill(layout.heading), body: fill(layout.body), footer: fill(layout.footer) };
}

function draw(
  ctx: Ctx,
  filled: Pick<PdfLayout, 'heading' | 'body' | 'footer'>,
  contactId: string | null,
): Buffer {
  return drawPdf(() => {
    const pdf = new PdfWriter();
    const show = (s: string) => printable(s, 'the PDF');
    pdf.addPage();
    let y = letterhead(ctx, pdf, { kind: '', label: '', facts: [], contactId, companyId: null });
    const write = (text: string, size: number, bold: boolean) => {
      for (const line of wrapText(show(text), RIGHT - LEFT, size, bold)) {
        if (y > BOTTOM) {
          pdf.addPage();
          y = 64;
        }
        pdf.text(line, LEFT, y, { size, bold, within: RIGHT - LEFT });
        y += size * 1.4;
      }
    };
    write(filled.heading, 16, true);
    y += 8;
    for (const line of filled.body.split(/\r?\n/)) {
      if (line.startsWith('# ')) {
        y += 6;
        write(line.slice(2), 12, true);
      } else write(line, 10.5, false);
    }
    pageNumbers(pdf, show(filled.footer.replace(/\s+/g, ' ').slice(0, 100)));
    return pdf.finish(show(filled.heading));
  });
}

/** How a layout looks, with each tag's name where its value will go. Nothing is saved. */
export function previewPdfLayout(ctx: Ctx, input: unknown): { name: string; bytes: Buffer } {
  const v = parseInput(layoutSchema, input, 'PDF layout');
  const named = (text: string) => text.replace(TEMPLATE_TAG, (_m, tag: string) => `[${tag}]`);
  const words = { heading: named(v.heading), body: named(v.body), footer: named(v.footer) };
  return { name: `${v.name}.pdf`, bytes: draw(ctx, words, null) };
}

/** The files the "Make a PDF" steps of this run made, for the email that goes with them. */
export function pdfsOfRun(ctx: Ctx, enrollmentId: string): string[] {
  return ctx.db
    .prepare(
      `SELECT json_extract(detail, '$.fileId') FROM enrollment_steps
       WHERE enrollment_id = ? AND outcome = 'done'
         AND json_extract(detail, '$.action') = 'make_pdf' ORDER BY id`,
    )
    .pluck()
    .all(enrollmentId) as string[];
}

/** Adds "Make a PDF": fills in a layout and keeps the file with the contact. */
export function registerMakePdf(registry: ActionRegistry, workspace: Workspace): ActionRegistry {
  return registry.register({
    name: 'make_pdf',
    label: 'Make a PDF',
    description:
      'Fill in one of your PDF layouts for the contact and keep the file with them. A “Send email” step after it can attach it.',
    params: z
      .object({
        layoutId: z.string().min(1),
        fileName: z.string().trim().min(1).max(150).optional(),
      })
      .strict(),
    check: (ctx, p) =>
      ctx.db.prepare('SELECT 1 FROM pdf_layouts WHERE id = ?').get(p.layoutId) === undefined
        ? 'its PDF layout is gone. Choose another one'
        : null,
    needs: (ctx) => (getSettings(ctx) === null ? 'Add your business details in Settings' : null),
    // shortcut: a crash between saving the file and noting the step makes it twice; keep the
    // step's key with the file if that is ever seen.
    run: (ac, p) => {
      const layout = getPdfLayout(ac.ctx, p.layoutId);
      const values = stepValues(ac);
      const bytes = draw(ac.ctx, fillLayout(layout, values), ac.contactId);
      const name = fillFields(p.fileName ?? layout.name, values).trim() || layout.name;
      const file = attachFile(ac.ctx, workspace, {
        recordType: 'contact',
        recordId: ac.contactId,
        name: /\.pdf$/i.test(name) ? name : `${name}.pdf`,
        data: bytes.toString('base64'),
      });
      return { fileId: file.id, name: file.name };
    },
  });
}
