import { describe, expect, it } from 'vitest';
import { initWorkspace } from '../src/config/workspace.js';
import { registerEmailActions } from '../src/channels/actions.js';
import type { OutgoingEmail } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { listFiles } from '../src/crm/files.js';
import { saveSettings } from '../src/settings/settings.js';
import { builtInActions } from '../src/workflows/actions.js';
import { aiReviewSteps } from '../src/workflows/aiReview.js';
import { drain, enrollContact, getEnrollment } from '../src/workflows/engine.js';
import {
  deletePdfLayout,
  listPdfLayouts,
  previewPdfLayout,
  registerMakePdf,
  savePdfLayout,
} from '../src/workflows/pdfLayouts.js';
import { exportWorkflow } from '../src/workflows/share.js';
import { createWorkflow, deleteWorkflow, setWorkflowStatus } from '../src/workflows/store.js';
import { makeCtx, tempDir } from './helpers.js';

const LETTER = {
  name: 'Welcome letter',
  heading: 'Welcome, {{firstName}}',
  body: '# Next\nWe call you.\n{{steps.write.text}}',
  footer: 'Thank you',
};

function setup() {
  const ctx = makeCtx();
  const workspace = initWorkspace(tempDir('pdf'), { name: 'Bloom' });
  const sent: OutgoingEmail[] = [];
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Sam',
    fromEmail: 'sam@bloom.example',
    postalAddress: '1 High Street',
  });
  const registry = registerMakePdf(builtInActions(), workspace);
  registerEmailActions(
    registry,
    {
      send: (m) => {
        sent.push(m);
        return Promise.resolve({ providerMessageId: 'x' });
      },
    },
    workspace,
  );
  const layout = savePdfLayout(ctx, LETTER);
  const ivy = createContact(ctx, { firstName: 'Ivy', email: 'ivy@mail.example' });
  return { ctx, registry, sent, layout, ivy };
}

describe('PDF layouts', () => {
  it('fills one in, keeps it with the contact and attaches it to the email', async () => {
    const { ctx, registry, sent, layout, ivy } = setup();
    const t = createTemplate(ctx, {
      name: 'Hello',
      subject: 'Hello',
      body: 'Your letter is attached.',
      kind: 'transactional',
    });
    const definition = {
      trigger: { type: 'event' as const, eventType: 'file.added' },
      entry: 'pdf',
      reenroll: { after: { minutes: 1 } },
      nodes: [
        {
          id: 'pdf',
          type: 'action' as const,
          action: 'make_pdf',
          params: { layoutId: layout.id, fileName: 'Letter for {{firstName}}' },
          next: 'mail',
        },
        {
          id: 'mail',
          type: 'action' as const,
          action: 'send_email',
          params: { templateId: t.id, attachPdfs: true },
          next: null,
        },
      ],
    };
    const wf = createWorkflow(ctx, registry, { name: 'Letters', definition });
    setWorkflowStatus(ctx, registry, wf.id, 'active');
    const run = enrollContact(ctx, wf.id, ivy.id);
    await drain(ctx, registry);
    ctx.advance(60_000);
    // Its own file doesn't start it again.
    await drain(ctx, registry);
    expect(getEnrollment(ctx, run.id).status).toBe('completed');
    expect(listFiles(ctx, 'contact', ivy.id).map((f) => f.name)).toEqual(['Letter for Ivy.pdf']);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.attachments?.map((a) => a.filename)).toEqual(['Letter for Ivy.pdf']);
    expect(sent[0]?.attachments?.[0]?.content.subarray(0, 5).toString()).toBe('%PDF-');
    expect(exportWorkflow(ctx, registry, wf.id).uses).toContainEqual({
      id: layout.id,
      kind: 'PDF layout',
      name: 'Welcome letter',
    });
    expect(() => {
      deletePdfLayout(ctx, layout.id);
    }).toThrow(/“Letters” uses/);
    deleteWorkflow(ctx, wf.id);
    deletePdfLayout(ctx, layout.id);
    expect(listPdfLayouts(ctx)).toEqual([]);
  });

  it('has a person read a PDF with words the AI wrote before it is emailed', () => {
    const { ctx, layout } = setup();
    const t = createTemplate(ctx, {
      name: 'Hello',
      subject: 'Hello',
      body: 'Hi',
      kind: 'transactional',
    });
    const nodes = (attachPdfs: boolean) => ({
      trigger: { type: 'manual' },
      entry: 'write',
      nodes: [
        { id: 'write', type: 'action', action: 'ai_write', params: { goal: 'x' }, next: 'pdf' },
        {
          id: 'pdf',
          type: 'action',
          action: 'make_pdf',
          params: { layoutId: layout.id },
          next: 'mail',
        },
        {
          id: 'mail',
          type: 'action',
          action: 'send_email',
          params: { templateId: t.id, attachPdfs },
          next: null,
        },
      ],
    });
    expect(aiReviewSteps(ctx, nodes(true))).toEqual([{ nodeId: 'mail', waits: true }]);
    expect(aiReviewSteps(ctx, nodes(false))).toEqual([]);
    ctx.db.prepare('DELETE FROM pdf_layouts').run();
    expect(aiReviewSteps(ctx, nodes(true))).toEqual([]);
  });

  it('changes, previews and refuses what does not work', () => {
    const { ctx, registry, layout } = setup();
    expect(savePdfLayout(ctx, { ...LETTER, heading: 'Hi' }, layout.id).heading).toBe('Hi');
    expect(() => savePdfLayout(ctx, LETTER)).toThrow(/already/);
    expect(() => savePdfLayout(ctx, { ...LETTER, name: 'B', body: '' })).toThrow();
    expect(() => savePdfLayout(ctx, LETTER, 'gone')).toThrow();
    const long = previewPdfLayout(ctx, { ...LETTER, body: 'A line\n'.repeat(120) });
    expect(long.bytes.toString('latin1').match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
    expect(() =>
      createWorkflow(ctx, registry, {
        name: 'Bad',
        definition: {
          trigger: { type: 'manual' },
          entry: 'a',
          nodes: [
            { id: 'a', type: 'action', action: 'make_pdf', params: { layoutId: 'x' }, next: null },
          ],
        },
      }),
    ).toThrow(/layout is gone/);
  });
});
