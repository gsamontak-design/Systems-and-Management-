import { useState } from 'react';
import { call } from '../api.js';
import { Card, ErrorNote, Field, useAction, useLoad } from '../ui.js';

/** A sentence becomes a landing page to read, change and publish yourself. */
export function PageFromWords({ onClose }: { onClose: () => void }) {
  const [wish, setWish] = useState('');
  const [formId, setFormId] = useState('');
  const [made, setMade] = useState<{
    page: { id: string; title: string };
    warnings: string[];
  } | null>(null);
  const forms = useLoad<{ id: string; name: string }[]>('forms');
  const { busy, error, run } = useAction();
  return (
    <Card title="Write a page with AI">
      {made === null ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              setMade(
                await call('pageFromWords', {
                  ask: { wish, ...(formId === '' ? {} : { formId }) },
                }),
              );
            });
          }}
        >
          <p className="muted">
            The AI on this computer writes the words. Prices come from your products. The page is a
            draft: nothing goes online until you publish it.
          </p>
          <Field label="What is the page for?">
            <textarea
              rows={3}
              required
              minLength={5}
              maxLength={1000}
              value={wish}
              placeholder="A page for our wedding flowers, for couples who want a free first talk."
              onChange={(e) => {
                setWish(e.target.value);
              }}
            />
          </Field>
          <Field label="Form on the page (optional)">
            <select
              value={formId}
              onChange={(e) => {
                setFormId(e.target.value);
              }}
            >
              <option value="">No form</option>
              {forms.data?.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </Field>
          <ErrorNote error={error ?? forms.error} />
          <div className="row">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Writing…' : 'Write the page'}
            </button>
            <button type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <p role="status">The page “{made.page.title}” is saved as a draft.</p>
          {made.warnings.map((w) => (
            <p key={w} role="alert">
              {w}
            </p>
          ))}
          <div className="row">
            <a className="button" href={`#/pages/${made.page.id}`}>
              Read and change it
            </a>
            <button type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </>
      )}
    </Card>
  );
}
