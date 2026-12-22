import type { PortalEntry, SqlLike } from './store.js';

/** The front door for AI assistants, as the app published it. */
export const AI_RULES = ['facts', 'booking', 'quote', 'lookup', 'support'] as const;
export type AiRule = (typeof AI_RULES)[number];

export interface AiFactsData {
  name: string;
  about: string;
  sections: { title: string; lines: string[] }[];
  text: string;
  jsonLd: Record<string, unknown>;
}
export interface AiDoorData {
  on: boolean;
  can: Record<AiRule, boolean>;
  /** Most requests all assistants together may make in a day. */
  perDay: number;
  facts: AiFactsData | null;
}

export interface AiVisit {
  day: string;
  assistant: string;
  action: string;
  n: number;
}

/** Days the counts stay here; the app has long collected them by then. */
const KEEP_DAYS = 14;
/** Different names counted in a day; anyone can make names up, so the rest go together. */
const MAX_NAMES = 50;
const OTHERS = 'Others';
/** Answers waiting for an assistant to fetch them. */
const MAX_ANSWERS = 1000;

/** What the relay keeps for AI assistants: the rules, counts by day and encrypted answers. */
export class AiStore {
  constructor(private readonly sql: SqlLike) {
    sql.exec(`CREATE TABLE IF NOT EXISTS ai_door (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ai_visits (day TEXT NOT NULL, assistant TEXT NOT NULL, action TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, assistant, action))`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ai_answers (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, iv TEXT NOT NULL, ct TEXT NOT NULL)`,
    );
  }

  private read(key: string): string | null {
    const row = this.sql.exec('SELECT v FROM ai_door WHERE k = ?', key).toArray()[0];
    return row === undefined ? null : String(row.v);
  }
  private write(key: string, value: string): void {
    this.sql.exec(
      'INSERT INTO ai_door (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      key,
      value,
    );
  }

  /** The door while it is open, else null. */
  open(): AiDoorData | null {
    const saved = this.read('door');
    const door = saved === null ? null : (JSON.parse(saved) as AiDoorData);
    return door?.on === true ? door : null;
  }

  /** Saves the door. Closing it also throws away every answer still waiting. */
  save(door: AiDoorData): void {
    this.write('door', JSON.stringify(door));
    if (!door.on) this.sql.exec('DELETE FROM ai_answers');
  }

  /** Counts one more request today; false once the day is full. */
  takeAsk(perDay: number, now: Date): boolean {
    const day = now.toISOString().slice(0, 10);
    const [on, n] = (this.read('asked') ?? '').split(' ');
    const asked = on === day ? Number(n) : 0;
    if (asked >= perDay) return false;
    this.write('asked', `${day} ${String(asked + 1)}`);
    return true;
  }

  count(assistant: string, action: string, now: Date): void {
    const day = now.toISOString().slice(0, 10);
    const names = this.sql
      .exec('SELECT DISTINCT assistant FROM ai_visits WHERE day = ?', day)
      .toArray()
      .map((r) => String(r.assistant));
    const name = names.includes(assistant) || names.length < MAX_NAMES ? assistant : OTHERS;
    this.sql.exec(
      `INSERT INTO ai_visits (day, assistant, action, n) VALUES (?, ?, ?, 1)
       ON CONFLICT (day, assistant, action) DO UPDATE SET n = n + 1`,
      day,
      name,
      action,
    );
  }

  visits(now: Date): AiVisit[] {
    const since = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    this.sql.exec('DELETE FROM ai_visits WHERE day < ?', since);
    return this.sql
      .exec('SELECT day, assistant, action, n FROM ai_visits ORDER BY day, assistant, action')
      .toArray()
      .map((r) => ({
        day: String(r.day),
        assistant: String(r.assistant),
        action: String(r.action),
        n: Number(r.n),
      }));
  }

  saveAnswer(e: PortalEntry, now: Date): void {
    this.sql.exec('DELETE FROM ai_answers WHERE expires_at <= ?', now.toISOString());
    this.sql.exec(
      `INSERT INTO ai_answers (id, expires_at, iv, ct) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE
       SET expires_at = excluded.expires_at, iv = excluded.iv, ct = excluded.ct`,
      e.id,
      e.expiresAt,
      e.iv,
      e.ct,
    );
    this.sql.exec(
      `DELETE FROM ai_answers WHERE id NOT IN (SELECT id FROM ai_answers ORDER BY expires_at DESC LIMIT ${String(MAX_ANSWERS)})`,
    );
  }

  answer(id: string, now: Date): PortalEntry | null {
    const r = this.sql
      .exec(
        'SELECT id, expires_at, iv, ct FROM ai_answers WHERE id = ? AND expires_at > ?',
        id,
        now.toISOString(),
      )
      .toArray()[0];
    return r === undefined
      ? null
      : { id: String(r.id), expiresAt: String(r.expires_at), iv: String(r.iv), ct: String(r.ct) };
  }

  dropAnswer(id: string): void {
    this.sql.exec('DELETE FROM ai_answers WHERE id = ?', id);
  }
}
