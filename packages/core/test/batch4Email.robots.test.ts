import { describe, expect, it } from 'vitest';
import { sendEmail } from '../src/channels/email.js';
import { createTemplate } from '../src/channels/templates.js';
import { createContact } from '../src/crm/contacts.js';
import { recordTrackingHit } from '../src/inbound/inbound.js';
import { robotAgent } from '../src/inbound/robots.js';
import { emailResults } from '../src/insights/emailResults.js';
import { signTrackingToken } from '../src/security/tracking.js';
import { saveSettings } from '../src/settings/settings.js';
import { makeCtx } from './helpers.js';

const PERSON =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';

async function sent() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
  });
  const t = createTemplate(ctx, {
    name: 'Spring',
    subject: 'Spring',
    body: 'Hi',
    kind: 'transactional',
  });
  const c = createContact(ctx, { email: 'ann@mail.example' });
  const m = await sendEmail(
    ctx,
    { send: () => Promise.resolve({ providerMessageId: 'p' }) },
    { contactId: c.id, templateId: t.id },
  );
  const ids = { contactId: c.id, messageId: m.id };
  const open = (agent?: string | null) =>
    recordTrackingHit(ctx, signTrackingToken(ctx, { kind: 'open', ...ids }), undefined, agent);
  const click = (url: string, agent: string | null = PERSON) =>
    recordTrackingHit(
      ctx,
      signTrackingToken(ctx, { kind: 'click', ...ids, url }),
      undefined,
      agent,
    );
  const types = () =>
    ctx.db.prepare("SELECT type FROM events WHERE source = 'tracking' ORDER BY type").pluck().all();
  return { ctx, t, m, open, click, types };
}

describe('robot opens and clicks', () => {
  it('knows programs by what they call themselves, on this computer and on the relay alike', () => {
    const cases: [string | null | undefined, string | null][] = [
      ['Mozilla/5.0', 'privacy'],
      ['Barracuda Sentinel (EE)', 'scanner'],
      ['Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)', 'scanner'],
      ['curl/8.4', 'scanner'],
      [PERSON, null],
      [
        'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
        null,
      ],
      ['', null],
      [null, null],
      [undefined, null],
    ];
    for (const [ua, want] of cases) {
      expect(robotAgent(ua), String(ua)).toBe(want);
    }
  });

  it('leaves them out of the results, keeps the raw record and counts them apart', async () => {
    const s = await sent();
    s.ctx.advance(3_600_000);
    s.open('Mozilla/5.0');
    s.click('https://bloom.example/a', 'Mimecast');
    const r = emailResults(s.ctx, s.t.id);
    expect(r).toMatchObject({
      opened: 0,
      clicked: 0,
      links: [],
      robots: { opened: 1, clicked: 1 },
    });
    expect(s.types()).toEqual(['robot.email_clicked', 'robot.email_opened']);
    s.ctx.advance(60_000);
    s.open(PERSON);
    // A person opened it too, so it is no longer "only a program".
    expect(emailResults(s.ctx, s.t.id)).toMatchObject({
      opened: 1,
      robots: { opened: 0, clicked: 1 },
    });
  });

  it('counts a hit within seconds of sending as a program, and one later as a person', async () => {
    const s = await sent();
    s.ctx.advance(2_000);
    s.open(PERSON);
    expect(s.types()).toEqual(['robot.email_opened']);
    s.ctx.advance(10_000);
    s.open(PERSON);
    expect(s.types()).toEqual(['email.first_opened', 'email.opened', 'robot.email_opened']);
  });

  it('spots a program that opens every link at once, and takes back the first ones', async () => {
    const s = await sent();
    s.ctx.advance(3_600_000);
    const long = `https://bloom.example/${'x'.repeat(300)}`;
    s.click('https://bloom.example/a');
    s.click(long);
    expect(emailResults(s.ctx, s.t.id).clicked).toBe(1);
    s.click('https://bloom.example/c');
    expect(emailResults(s.ctx, s.t.id)).toMatchObject({ clicked: 0, robots: { clicked: 1 } });
    expect(s.types()).toEqual(Array(3).fill('robot.email_clicked'));
    // A person who comes back later counts.
    s.ctx.advance(3_600_000);
    s.click(long);
    expect(emailResults(s.ctx, s.t.id).clicked).toBe(1);
  });
});
