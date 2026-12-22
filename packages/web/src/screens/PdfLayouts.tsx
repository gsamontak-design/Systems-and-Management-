import { useState } from 'react';
import { call, downloadFrom } from '../api.js';
import { ActionButton, SpecForm, type FieldSpec, type FormValues } from '../kit.js';
import { Card, Empty, ErrorNote, Field, Header, Loading, useLoad } from '../ui.js';
import { AutomationTabs } from './AutomationData.js';

interface Layout {
  id: string;
  name: string;
  heading: string;
  body: string;
  footer: string;
}

const FIELDS: FieldSpec[] = [
  { key: 'name', label: 'Layout name', required: true, placeholder: 'Welcome letter' },
  { key: 'heading', label: 'Heading', required: true, placeholder: 'Welcome, {{firstName}}' },
  {
    key: 'body',
    label: 'Text',
    type: 'textarea',
    required: true,
    wide: true,
    placeholder: 'Dear {{firstName}},\n\n# What happens next\nWe will call you this week.',
  },
  { key: 'footer', label: 'Small text at the bottom of each page' },
];

/** The owner's own PDF layouts, for the "Make a PDF" step. */
export function PdfLayouts({ can }: { can: (op: string) => boolean }) {
  const list = useLoad<Layout[]>('pdfLayouts');
  const [editing, setEditing] = useState<Layout | 'new' | null>(null);
  const old = editing === 'new' || editing === null ? null : editing;
  const close = () => {
    setEditing(null);
  };
  return (
    <>
      <Header title="PDF layouts">
        {can('savePdfLayout') ? (
          <button
            type="button"
            className="primary"
            onClick={() => {
              setEditing('new');
            }}
          >
            New PDF layout
          </button>
        ) : null}
      </Header>
      <AutomationTabs current="pdf-layouts" can={can} />
      <p className="muted">
        Your own letters and certificates. The step “Make a PDF” fills one in for a customer and
        keeps it with their files. Your business name and address, and who it is for, go at the top.
      </p>
      {editing === null ? null : (
        <Card title={old === null ? 'New PDF layout' : `Change “${old.name}”`}>
          <p className="muted small">
            Use {'{{firstName}}'}, {'{{custom.…}}'} and the other tags automations know. Start a
            line with # for a heading.
          </p>
          <SpecForm
            key={old?.id ?? 'new'}
            specs={FIELDS}
            initial={old === null ? {} : (({ id: _id, ...rest }) => rest)(old)}
            submit="Save layout"
            onCancel={close}
            onSubmit={async (v) => {
              await call('savePdfLayout', { ...(old === null ? {} : { id: old.id }), layout: v });
              close();
              list.reload();
            }}
          >
            {(v: FormValues) => (
              <ActionButton
                label="See how it looks"
                run={() =>
                  downloadFrom('previewPdfLayout', { layout: v }, `${String(v.name ?? '')}.pdf`)
                }
              />
            )}
          </SpecForm>
        </Card>
      )}
      <ErrorNote error={list.error} />
      {list.data === null ? (
        <Loading what="layouts" />
      ) : list.data.length === 0 ? (
        <Empty>No PDF layouts yet.</Empty>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Layout</th>
              <th>Heading</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((l) => (
              <tr key={l.id}>
                <td>{l.name}</td>
                <td>{l.heading}</td>
                <td>
                  {can('savePdfLayout') ? (
                    <div className="row">
                      <button
                        type="button"
                        aria-label={`Change ${l.name}`}
                        onClick={() => {
                          setEditing(l);
                        }}
                      >
                        Change
                      </button>
                      <ActionButton
                        label={`Delete ${l.name}`}
                        confirm={`Delete the layout “${l.name}”? PDFs already made stay.`}
                        run={() => call('deletePdfLayout', { id: l.id })}
                        done={list.reload}
                      />
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** The settings of the step "Make a PDF". */
export function PdfStepFields({
  params,
  disabled,
  onChange,
}: {
  params: Record<string, unknown>;
  disabled: boolean;
  onChange: (params: Record<string, unknown>) => void;
}) {
  const list = useLoad<Layout[]>('pdfLayouts');
  const layoutId = typeof params.layoutId === 'string' ? params.layoutId : '';
  const { fileName, ...rest } = params;
  return (
    <>
      <Field label="PDF layout *">
        <select
          disabled={disabled}
          value={layoutId}
          onChange={(e) => {
            onChange({ ...params, layoutId: e.target.value });
          }}
        >
          <option value="">Choose a layout</option>
          {(list.data ?? []).map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </Field>
      <p className="muted small">
        Make and change them under <a href="#/pdf-layouts">PDF layouts</a>.
      </p>
      <Field label="Name of the file (empty: the layout's name)">
        <input
          disabled={disabled}
          maxLength={150}
          value={typeof fileName === 'string' ? fileName : ''}
          onChange={(e) => {
            onChange(e.target.value === '' ? rest : { ...rest, fileName: e.target.value });
          }}
        />
      </Field>
      <ErrorNote error={list.error} />
    </>
  );
}
