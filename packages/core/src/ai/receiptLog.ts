import { AsyncLocalStorage } from 'node:async_hooks';
import { timestamp, type Ctx } from '../crm/context.js';
import { personName } from '../crm/personName.js';
import { randomToken, sha256 } from '../security/secrets.js';

/**
 * Writing the lines of the AI's sealed log (see receipts.ts). Apart from it, and with few
 * imports, because the activity log (team/audit.ts) writes here too.
 */
export interface ReceiptBody {
  kind: 'answer' | 'decision';
  /** What was being done, e.g. "ask" or "mailbox". */
  job: string;
  who: string | null;
  /** The model that answered. */
  model?: string;
  /** The fingerprint of everything the AI was given. */
  given?: string;
  /** The customers the AI read about: where its answer comes from. */
  about: { type: 'contact' | 'company'; id: string; name: string }[];
  /** What the AI answered, or what a person decided. */
  said: string;
  /** Makes the fingerprint of a short line impossible to guess back. */
  salt: string;
}
export interface Receipt {
  seq: number;
  at: string;
  /** The line as it was written, as JSON; null when its words were erased. */
  body: string | null;
  bodyHash: string;
  hash: string;
}

const MAX_SAID = 1000;
export const START = sha256('SAM AI receipts');
export const chained = (prev: string, seq: number, at: string, bodyHash: string) =>
  sha256([prev, seq, at, bodyHash].join('\n'));
/** What is being done, and by whom, so a receipt can say it. */
const work = new AsyncLocalStorage<{ job: string; who: string | null }>();
export const doing = <T>(job: string, who: string | null, run: () => T): T =>
  work.run({ job, who }, run);

/** The job and the person the work now belongs to. */
export const currentWork = () => work.getStore();

export const SELECT = 'SELECT seq, at, body, body_hash AS bodyHash, hash FROM ai_receipts';

export function addReceipt(ctx: Ctx, line: Omit<ReceiptBody, 'salt' | 'job' | 'who'>): void {
  const now = work.getStore();
  ctx.db.transaction(() => {
    const last = ctx.db.prepare(`${SELECT} ORDER BY seq DESC LIMIT 1`).get() as Receipt | undefined;
    const seq = (last?.seq ?? 0) + 1;
    const at = timestamp(ctx);
    const body = JSON.stringify({
      kind: line.kind,
      job: now?.job ?? 'by itself',
      who: ctx.actor?.name ?? now?.who ?? null,
      ...(line.model === undefined ? {} : { model: line.model }),
      ...(line.given === undefined ? {} : { given: line.given }),
      about: line.about,
      said: line.said.slice(0, MAX_SAID),
      salt: randomToken(),
    } satisfies ReceiptBody);
    const bodyHash = sha256(body);
    ctx.db
      .prepare('INSERT INTO ai_receipts (seq, at, body, body_hash, hash) VALUES (?, ?, ?, ?, ?)')
      .run(seq, at, body, bodyHash, chained(last?.hash ?? START, seq, at, bodyHash));
  })();
}

/** The contacts and companies a text names: by email, by id, or by full name. */
export function namedIn(ctx: Ctx, text: string): ReceiptBody['about'] {
  const some = (list: Iterable<string>) => JSON.stringify([...new Set(list)].slice(0, 400));
  const emails = some((text.match(/[^\s<>"'(),;:[\]]+@[^\s<>"'(),;:[\]]+\.\w+/g) ?? []).map((e) => e.toLowerCase())); // prettier-ignore
  const ids = some(text.match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g) ?? []);
  const words = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’&.-]*/gu) ?? [];
  const bare = words.map((w) => w.replace(/[.'’-]+$/, ''));
  const runs = new Set<string>();
  for (let i = 0; i < bare.length; i++) {
    for (const n of [1, 2, 3]) if (i + n <= bare.length) runs.add(bare.slice(i, i + n).join(' '));
  }
  const names = JSON.stringify([...runs]);
  const people = ctx.db
    .prepare(
      `SELECT id, first_name AS firstName, last_name AS lastName, email FROM contacts
       WHERE id IN (SELECT value FROM json_each(@ids)) OR lower(email) IN (SELECT value FROM json_each(@emails))
         OR (first_name <> '' AND last_name <> ''
           AND lower(first_name || ' ' || last_name) IN (SELECT value FROM json_each(@names)))
       LIMIT 20`,
    )
    .all({ ids, emails, names }) as {
    id: string;
    firstName: string | null;
    lastName: string | null;
    email: string | null;
  }[];
  const firms = ctx.db
    .prepare(
      `SELECT id, name FROM companies WHERE id IN (SELECT value FROM json_each(@ids))
         OR (length(name) >= 4 AND lower(name) IN (SELECT value FROM json_each(@names))) LIMIT 20`,
    )
    .all({ ids, names }) as { id: string; name: string }[];
  return [
    ...people.map((p) => ({ type: 'contact' as const, id: p.id, name: personName(p) })),
    ...firms.map((c) => ({ type: 'company' as const, id: c.id, name: c.name })),
  ];
}

/** An erased person's words go; the lines, and so the chain, stay. */
export function eraseFromReceipts(ctx: Ctx, needles: readonly string[]): void {
  const naming = ctx.db.prepare(
    'UPDATE ai_receipts SET body = NULL WHERE body IS NOT NULL AND instr(lower(body), lower(?)) > 0',
  );
  for (const n of needles) if (n !== '') naming.run(n);
}
