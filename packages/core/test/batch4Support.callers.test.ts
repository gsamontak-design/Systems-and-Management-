import { describe, expect, it } from 'vitest';
import {
  answerCallerCheck,
  askCallerQuestion,
  callerChecks,
  createContact,
  createTicket,
  eraseContact,
  exportContactData,
  mergeContacts,
  mergeTickets,
  saveSettings,
  sendCallerCode,
  setCallerQuestion,
  type OutgoingEmail,
  type OutgoingSms,
} from '../src/index.js';
import { makeCtx } from './helpers.js';

function setup() {
  const ctx = makeCtx();
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High St',
  });
  const mail: OutgoingEmail[] = [];
  const texts: OutgoingSms[] = [];
  const deps = {
    email: {
      send: (m: OutgoingEmail) => {
        mail.push(m);
        return Promise.resolve({ providerMessageId: 'm' });
      },
    },
    sms: {
      send: (m: OutgoingSms) => {
        texts.push(m);
        return Promise.resolve({ providerMessageId: 't' });
      },
    },
  };
  const ann = createContact(ctx, {
    firstName: 'Ann',
    email: 'ann@x.com',
    phone: '+44 7700 900111',
  });
  const codeIn = (text: string | undefined) => /\b\d{6}\b/.exec(text ?? '')?.[0] ?? '';
  const start = (method: 'email' | 'text', contactId = ann.id) =>
    sendCallerCode(ctx, { contactId, by: 'Sam', method }, deps);
  /** Everything in the database, to look for a secret in. */
  const everything = () =>
    (
      ctx.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%'")
        .pluck()
        .all() as string[]
    )
      .map((t) => JSON.stringify(ctx.db.prepare(`SELECT * FROM ${t}`).all()))
      .join();
  return { ctx, mail, texts, deps, ann, codeIn, start, everything };
}

describe('checking who is calling', () => {
  it('emails a code that nobody on the team can look up, and passes when it is read out', async () => {
    const { ctx, mail, ann, codeIn, start, everything } = setup();
    const check = await start('email');
    const code = codeIn(mail[0]?.text);
    expect(mail[0]?.to).toBe('ann@x.com');
    expect(code).toMatch(/^\d{6}$/);
    expect(JSON.stringify(check)).not.toContain(code);
    expect(everything()).not.toContain(`is ${code}`);
    const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
    expect(answerCallerCheck(ctx, check.id, spaced)).toMatchObject({ status: 'passed', by: 'Sam' });
    expect(ctx.db.prepare('SELECT code_hash FROM caller_checks').pluck().get()).toBeNull();
    expect(() => answerCallerCheck(ctx, check.id, code)).toThrow('This check is over');
    expect(callerChecks(ctx, ann.id).checks).toHaveLength(1);
  });

  it('texts a code without keeping its words', async () => {
    const { ctx, texts, codeIn, start, everything } = setup();
    const check = await start('text');
    const code = codeIn(texts[0]?.text);
    expect(everything()).not.toContain(code);
    expect(answerCallerCheck(ctx, check.id, code).status).toBe('passed');
  });

  it('fails after three wrong tries, and after ten minutes', async () => {
    const { ctx, mail, ann, codeIn, start } = setup();
    const one = await start('email');
    expect(answerCallerCheck(ctx, one.id, 'no')).toMatchObject({ status: 'waiting', triesLeft: 2 });
    answerCallerCheck(ctx, one.id, 'no');
    expect(answerCallerCheck(ctx, one.id, 'no').status).toBe('failed');
    expect(() => answerCallerCheck(ctx, one.id, codeIn(mail[0]?.text))).toThrow('over');
    const two = await start('email');
    ctx.advance(10 * 60_000);
    expect(callerChecks(ctx, ann.id).checks[0]?.status).toBe('failed');
    expect(() => answerCallerCheck(ctx, two.id, codeIn(mail[1]?.text))).toThrow('over');
    expect(() => answerCallerCheck(ctx, 'none', 'x')).toThrow('was not found');
  });

  it('allows five checks an hour, and only the newest code works', async () => {
    const { ctx, mail, codeIn, start } = setup();
    const first = await start('email');
    for (let i = 0; i < 4; i++) await start('email');
    expect(() => answerCallerCheck(ctx, first.id, codeIn(mail[0]?.text))).toThrow('over');
    await expect(start('text')).rejects.toThrow('5 times in the last hour');
    ctx.advance(3_600_001);
    await expect(start('text')).resolves.toMatchObject({ status: 'waiting' });
  });

  it('asks the question the customer chose, and never gives the answer', () => {
    const { ctx, ann, everything } = setup();
    const ask = () => askCallerQuestion(ctx, { contactId: ann.id, by: 'Sam' });
    expect(ask).toThrow('has not chosen a question');
    const set = (question: string, secretAnswer: string) =>
      setCallerQuestion(ctx, ann.id, { question, secretAnswer });
    expect(() => set('First pet?', 'ab')).toThrow('at least 3');
    expect(() => set('My pet Rex is called?', 'rex')).toThrow('gives its own answer away');
    expect(set('First pet?', 'Mr. Tibbles').question).toBe('First pet?');
    expect(everything().toLowerCase()).not.toContain('tibbles');
    expect(answerCallerCheck(ctx, ask().id, 'mr tibbles').status).toBe('passed');
    // Works the next time too.
    expect(answerCallerCheck(ctx, ask().id, 'MR TIBBLES!').status).toBe('passed');
    expect(setCallerQuestion(ctx, ann.id, null).question).toBeNull();
  });

  it('says plainly why a code can not go out, and does not count it', async () => {
    const { ctx, ann, deps, start } = setup();
    const bare = createContact(ctx, { firstName: 'Bo' });
    await expect(start('email', bare.id)).rejects.toThrow('No email address');
    await expect(start('text', bare.id)).rejects.toThrow('No phone number');
    const input = { contactId: ann.id, by: 'Sam' };
    await expect(sendCallerCode(ctx, { ...input, method: 'email' }, {})).rejects.toThrow('Connect');
    await expect(sendCallerCode(ctx, { ...input, method: 'text' }, {})).rejects.toThrow('Connect');
    deps.sms.send = () => Promise.reject(new Error('no signal'));
    await expect(start('text')).rejects.toThrow('could not be sent: no signal');
    expect(callerChecks(ctx, ann.id).checks).toEqual([]);
    ctx.db.prepare('UPDATE contacts SET archived_at = ? WHERE id = ?').run('2026-01-01', ann.id);
    await expect(start('text')).rejects.toThrow("Can't text this contact");
  });

  it('moves with merges, comes in the privacy copy without hashes, and goes when erased', async () => {
    const { ctx, deps, ann } = setup();
    const bo = createContact(ctx, { firstName: 'Bo', email: 'bo@x.com' });
    const main = createTicket(ctx, { subject: 'a', channel: 'phone', contactId: ann.id });
    const dup = createTicket(ctx, { subject: 'b', channel: 'phone', contactId: ann.id });
    await sendCallerCode(
      ctx,
      { contactId: ann.id, ticketId: dup.id, by: 'Sam', method: 'email' },
      deps,
    );
    setCallerQuestion(ctx, ann.id, { question: 'Pet?', secretAnswer: 'Rex' });
    mergeTickets(ctx, main.id, dup.id);
    expect(callerChecks(ctx, ann.id).checks[0]?.ticketId).toBe(main.id);
    mergeContacts(ctx, bo.id, ann.id);
    expect(callerChecks(ctx, bo.id)).toMatchObject({ question: 'Pet?' });
    const copy = exportContactData(ctx, bo.id);
    expect(copy.callerChecks).toHaveLength(1);
    expect(copy.securityQuestion).toMatchObject({ question: 'Pet?' });
    expect(JSON.stringify(copy)).not.toContain('scrypt');
    eraseContact(ctx, bo.id, 'bo@x.com');
    expect(ctx.db.prepare('SELECT count(*) FROM caller_checks').pluck().get()).toBe(0);
    expect(ctx.db.prepare('SELECT count(*) FROM caller_questions').pluck().get()).toBe(0);
  });
});
