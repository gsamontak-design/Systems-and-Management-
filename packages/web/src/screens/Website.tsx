import { useState } from 'react';
import { call, when } from '../api.js';
import { CopyBox, SpecForm } from '../kit.js';
import { Badge, Card, Empty, ErrorNote, Field, Header, Loading, useLoad } from '../ui.js';
import { OnWebsiteCard } from './CompanyFacts.js';
import { MarketingTabs } from './Marketing.js';
import { ReviewAnswers } from './ReviewAnswers.js';

type Can = (op: string) => boolean;

interface Tracking {
  code: string | null;
  codeOwnBanner: string | null;
  lastVisit: { url: string; at: string } | null;
  visits: number;
}

/** One line of code for the business's own website, and whether it works. */
export function WebsiteVisits({ can }: { can: Can }) {
  const data = useLoad<Tracking>('websiteTracking');
  const [own, setOwn] = useState(false);
  const t = data.data;
  return (
    <>
      <Header title="Website visits" />
      <MarketingTabs current="website" can={can} />
      <ErrorNote error={data.error} />
      {t === null ? (
        <Loading what="website visits" />
      ) : (
        <>
          <Card title="Put it on your website">
            <p className="muted">
              Paste this once, on every page of your website (most website builders have a box for
              “code in the header or footer”). You then see which pages a customer looked at.
            </p>
            {t.code === null || t.codeOwnBanner === null ? (
              <p>
                Connect the website relay under <a href="#/settings">Settings</a> to get the code.
              </p>
            ) : (
              <>
                <Field label="How visitors say yes">
                  <select
                    value={own ? 'own' : 'sam'}
                    onChange={(e) => {
                      setOwn(e.target.value === 'own');
                    }}
                  >
                    <option value="sam">SAM asks them with a small bar</option>
                    <option value="own">My website already has a cookie banner</option>
                  </select>
                </Field>
                <CopyBox label="Your code" value={own ? t.codeOwnBanner : t.code} />
                {own ? (
                  <p className="muted">
                    Ask whoever looks after your cookie banner to run samTracking(true) when a
                    visitor agrees, and samTracking(false) when they don’t. Until then nothing is
                    recorded.
                  </p>
                ) : null}
              </>
            )}
          </Card>
          <Card title="Is it working?">
            {t.lastVisit === null ? (
              <p role="status">
                <Badge>not seen yet</Badge> Open your website, say yes to the question, wait a
                minute, then check again here.
              </p>
            ) : (
              <p role="status">
                <Badge tone="good">working</Badge> Last visit {when(t.lastVisit.at)}, to{' '}
                {t.lastVisit.url}. {t.visits === 1 ? '1 visit' : `${String(t.visits)} visits`} in
                the last 7 days.
              </p>
            )}
            <button type="button" onClick={data.reload}>
              Check again
            </button>
          </Card>
          {can('companiesOnWebsite') ? <OnWebsiteCard /> : null}
          <Card title="Your visitors’ privacy">
            <ul>
              <li>Nothing is recorded until a visitor says yes.</li>
              <li>
                Visitors whose browser says “do not track” are never asked and never recorded.
              </li>
              <li>
                A visitor stays a nameless number until they send one of your forms. Their visits
                then show on their contact page.
              </li>
            </ul>
          </Card>
        </>
      )}
    </>
  );
}

interface ReviewSettings {
  on: boolean;
  url: string;
  after: 'job' | 'ticket' | 'survey' | 'visit';
  waitDays: number;
}
interface Asked {
  id: string;
  contactId: string | null;
  to: string;
  status: string;
  reason: string | null;
  at: string;
}

/** Asks every customer for a review, with the same link for all of them. */
export function Reviews({ can }: { can: Can }) {
  const data = useLoad<{ settings: ReviewSettings | null; asked: Asked[] }>('reviewRequests');
  const [saved, setSaved] = useState(false);
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="reviews" />;
  const { settings, asked } = data.data;
  return (
    <>
      <Header title="Reviews" />
      <MarketingTabs current="reviews" can={can} />
      <Card title="Ask for reviews">
        <p>
          {settings?.on === true ? <Badge tone="good">on</Badge> : <Badge>off</Badge>} SAM emails
          customers a link to your review page, at most once every six months.
        </p>
        <p className="muted">
          Everyone gets the same email and the same link, happy or not. Google does not allow asking
          only happy customers, or holding back bad reviews, and can remove your reviews if you do.
          So SAM has no setting for that.
        </p>
        {can('saveReviewSettings') ? (
          <SpecForm
            key={JSON.stringify(settings)}
            specs={[
              { key: 'on', label: 'Ask customers for a review', type: 'checkbox' },
              {
                key: 'url',
                label: 'Address of your review page',
                type: 'url',
                required: true,
                placeholder: 'https://g.page/r/your-business/review',
                wide: true,
              },
              {
                key: 'after',
                label: 'When to ask',
                type: 'select',
                required: true,
                wide: true,
                options: [
                  { value: 'job', label: 'After a finished job (a project marked done)' },
                  { value: 'visit', label: 'After a finished visit' },
                  { value: 'ticket', label: 'After a solved support ticket' },
                  { value: 'survey', label: 'After they answer a survey, whatever the score' },
                ],
              },
              { key: 'waitDays', label: 'Days to wait first', type: 'number', required: true },
            ]}
            initial={{
              on: settings?.on ?? true,
              url: settings?.url ?? '',
              after: settings?.after ?? 'job',
              waitDays: String(settings?.waitDays ?? 1),
            }}
            submit="Save"
            onSubmit={async (v) => {
              await call('saveReviewSettings', { settings: { ...v, on: v.on === true } });
              setSaved(true);
              data.reload();
            }}
          />
        ) : null}
        {saved ? <p role="status">Saved. Only what is finished from now on counts.</p> : null}
      </Card>
      {can('reviews') ? <ReviewAnswers can={can} /> : null}
      <Card title="Who was asked">
        {asked.length === 0 ? (
          <Empty>Nobody yet.</Empty>
        ) : (
          <table className="table">
            <tbody>
              {asked.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.contactId === null ? a.to : <a href={`#/contacts/${a.contactId}`}>{a.to}</a>}
                  </td>
                  <td>{when(a.at)}</td>
                  <td>
                    {a.status === 'sent' ? (
                      <Badge tone="good">asked</Badge>
                    ) : (
                      <span>Not sent: {a.reason ?? 'it is on its way'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
