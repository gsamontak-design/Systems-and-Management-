import { useState } from 'react';
import { call, downloadFrom, when } from '../api.js';
import { ActionButton } from '../kit.js';
import { Badge, Card, ErrorNote, Field, Loading, useAction, useLoad } from '../ui.js';

type Can = (op: string) => boolean;
export type SignatureOwner = { quoteId: string } | { writtenContractId: string };

/** As core's SignatureRequest. */
interface SignatureRequest {
  id: string;
  label: string;
  documentName: string;
  email: string;
  status: 'waiting' | 'expired' | 'signed' | 'declined' | 'cancelled';
  sha256: string;
  expiresAt: string;
  createdAt: string;
  finishedAt: string | null;
  byName: string | null;
  codeSentAt: string | null;
  evidence: { name: string; email: string; method: 'typed' | 'drawn'; ip: string | null } | null;
}
interface SignatureCheck {
  result: 'ok' | 'changed' | 'unknown';
  documentOk: boolean;
}

const STATUS: Record<SignatureRequest['status'], { label: string; tone: string }> = {
  waiting: { label: 'Waiting for the customer', tone: 'plain' },
  expired: { label: 'Ran out of time', tone: 'warn' },
  signed: { label: 'Signed', tone: 'good' },
  declined: { label: 'Declined', tone: 'bad' },
  cancelled: { label: 'Withdrawn', tone: 'plain' },
};

const checkWords = (c: SignatureCheck) =>
  c.result === 'ok'
    ? 'Checked: the document and its signing record are exactly as they were when it was signed.'
    : !c.documentOk
      ? 'Warning: the document kept here is not the one that was signed.'
      : c.result === 'changed'
        ? 'Warning: the signing record was changed after it was signed.'
        : 'The document is the one that was signed. SAM can’t check its signing record, because the key that sealed it is not on this computer.';

/** What this signature is, and what it is not. */
export function SignatureKind() {
  return (
    <details>
      <summary>What kind of signature is this?</summary>
      <p className="muted small">
        It is an electronic signature. The customer types or draws their name, agrees to sign
        electronically, and enters a one-time code sent to their email. The certificate shows who
        signed, when, from where, and the fingerprint of the exact document.
      </p>
      <p className="muted small">
        It is not a “qualified” signature, which needs an identity check by an approved provider.
        Some documents and countries ask for that, or for ink on paper. SAM can’t tell you whether
        this signature is enough for yours. If it matters, ask a lawyer.
      </p>
    </details>
  );
}

function Request({
  r,
  can,
  changed,
}: {
  r: SignatureRequest;
  can: Can;
  changed: (note: string) => void;
}) {
  const [check, setCheck] = useState<string | null>(null);
  const file = (what: 'document' | 'certificate') =>
    downloadFrom(
      'signatureFile',
      { id: r.id, what },
      what === 'document' ? r.documentName : `${r.label} certificate.pdf`,
    );
  return (
    <li>
      <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].label}</Badge>{' '}
      {r.evidence === null ? (
        <>
          Sent to {r.email} on {when(r.createdAt)}
          {r.byName === null ? '' : ` by ${r.byName}`}.
          {r.status === 'waiting' ? ` Can be signed until ${when(r.expiresAt)}.` : ''}
        </>
      ) : (
        <>
          {r.evidence.name} ({r.evidence.email}) signed it on {when(r.finishedAt)}
          {r.evidence.method === 'drawn' ? ', drawn by hand' : ', by typing their name'}.
        </>
      )}
      <div className="row">
        <ActionButton label="Download document" run={() => file('document')} />
        {r.status === 'signed' ? (
          <>
            <ActionButton label="Download certificate" run={() => file('certificate')} />
            <ActionButton
              label="Check it is unchanged"
              run={async () => {
                setCheck(checkWords(await call<SignatureCheck>('checkSignature', { id: r.id })));
              }}
            />
          </>
        ) : null}
        {r.status === 'waiting' && can('cancelSignature') ? (
          <ActionButton
            label="Withdraw"
            confirm="Withdraw this? The customer can no longer sign it."
            run={() => call('cancelSignature', { id: r.id })}
            done={() => {
              changed('Withdrawn. The customer can no longer sign it.');
            }}
          />
        ) : null}
      </div>
      {check === null ? null : (
        <p role="status" className={check.startsWith('Warning') ? 'error' : 'good'}>
          {check}
        </p>
      )}
    </li>
  );
}

/** Sending one document to sign, and what came of it. */
export function SignatureCard({
  of,
  open,
  blocked = null,
  can,
  changed,
}: {
  of: SignatureOwner;
  /** Whether it can still be sent. */
  open: boolean;
  /** What to do first, or null when it is ready to go. */
  blocked?: string | null;
  can: Can;
  /** Says what happened; the page shows it. */
  changed: (note: string) => void;
}) {
  const list = useLoad<{ requests: SignatureRequest[]; ready: boolean }>(
    can('signatures') ? 'signatures' : null,
    { ...of },
  );
  if (!can('signatures')) return null;
  const requests = list.data?.requests ?? [];
  if (!open && requests.length === 0) return null;
  const after = (text: string) => {
    list.reload();
    changed(text);
  };
  return (
    <Card title="Sign online">
      {open ? (
        <p className="muted">
          Your customer gets an email with a link. They read the document, confirm a code sent to
          their email, and sign. The codes are sent by this computer, so leave SAM running.
        </p>
      ) : null}
      <ErrorNote error={list.error} />
      {list.data === null && list.error === null ? <Loading what="signatures" /> : null}
      {open && can('sendToSign') && list.data !== null ? (
        !list.data.ready ? (
          <p>
            To use this, connect the website relay first, under <a href="#/settings">Settings</a>.
          </p>
        ) : blocked !== null ? (
          <p>{blocked}</p>
        ) : (
          <ActionButton
            label={requests.length === 0 ? 'Send to sign' : 'Send to sign again'}
            primary
            run={() => call('sendToSign', { ...of })}
            done={() => {
              after('Sent. You are told when they sign.');
            }}
          />
        )
      ) : null}
      <ul className="list">
        {requests.map((r) => (
          <Request key={r.id} r={r} can={can} changed={after} />
        ))}
      </ul>
      <SignatureKind />
    </Card>
  );
}

/** Is this file one that was signed with SAM? Only its fingerprint is looked up. */
export function CheckSignedFile() {
  const [answer, setAnswer] = useState<{ good: boolean; text: string } | null>(null);
  const { busy, error, run } = useAction();
  return (
    <Card title="Check a signed file">
      <p className="muted">
        Choose a PDF someone sent you, to see whether it is exactly what was signed.
      </p>
      <Field label="Signed PDF">
        <input
          type="file"
          accept="application/pdf"
          disabled={busy}
          onChange={(e) => {
            const file = e.target.files?.[0];
            setAnswer(null);
            if (file === undefined) return;
            void run(async () => {
              // Browsers only offer this on a safe address, such as SAM on this computer.
              if (!window.isSecureContext) {
                throw new Error('Open SAM on the computer it runs on to check a file.');
              }
              const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
              const fingerprint = [...new Uint8Array(hash)]
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('');
              const found = await call<{
                request: SignatureRequest;
                check: SignatureCheck;
              } | null>('findSigned', { fingerprint });
              setAnswer(
                found === null
                  ? {
                      good: false,
                      text: 'No match. This is not a file that was signed here, or it was changed since.',
                    }
                  : {
                      good: found.check.result !== 'changed' && found.check.documentOk,
                      text: `This is ${found.request.label}, signed by ${
                        found.request.evidence?.name ?? 'the customer'
                      } on ${when(found.request.finishedAt)}. ${checkWords(found.check)}`,
                    },
              );
            });
          }}
        />
      </Field>
      <ErrorNote error={error} />
      {answer === null ? null : (
        <p role="status" className={answer.good ? 'good' : 'error'}>
          {answer.text}
        </p>
      )}
    </Card>
  );
}
