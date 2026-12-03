/**
 * Storage for one client's site, inside its own Durable Object (SQLite). Holds the site's
 * settings and a queue ("inbox") of things that happened, which the client's app collects.
 */
export type SqlValue = string | number | null;

/** The part of Cloudflare's `ctx.storage.sql` the relay uses. */
export interface SqlLike {
  exec: (query: string, ...bindings: SqlValue[]) => { toArray: () => Record<string, SqlValue>[] };
}

export interface SiteConfig {
  siteId: string;
  businessName: string;
  /** The client's tracking key, to check opens, clicks and unsubscribes are genuine. */
  trackingKey: string;
  /** sha256 of the key the client's app uses to collect its inbox. */
  pullKeyHash: string;
  /** The client's public key; form entries and webhooks are sealed to it. */
  publicKey: { x: string; y: string };
  createdAt: string;
}

export const ITEM_KINDS = ['open', 'click', 'unsubscribe', 'form', 'hook', 'sms'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface InboxItem {
  id: number;
  at: string;
  kind: ItemKind;
  data: string;
}

/** Most items one site may have waiting. Opens and clicks stop being queued earlier. */
export const MAX_ITEMS = 50_000;
export const MAX_TRACKING_ITEMS = 40_000;

export class SiteStore {
  constructor(private readonly sql: SqlLike) {
    sql.exec(`CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)`,
    );
  }

  getConfig(): SiteConfig | null {
    const row = this.sql.exec(`SELECT v FROM config WHERE k = 'site'`).toArray()[0];
    return row === undefined ? null : (JSON.parse(String(row.v)) as SiteConfig);
  }

  setConfig(config: SiteConfig): void {
    this.sql.exec(
      `INSERT INTO config (k, v) VALUES ('site', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      JSON.stringify(config),
    );
  }

  count(): number {
    return Number(this.sql.exec('SELECT count(*) AS n FROM inbox').toArray()[0]?.n ?? 0);
  }

  /** Queues an item. Returns false when the inbox is full (the client hasn't collected it). */
  push(kind: ItemKind, data: string, at: string): boolean {
    const n = this.count();
    const limit = kind === 'open' || kind === 'click' ? MAX_TRACKING_ITEMS : MAX_ITEMS;
    if (n >= limit) return false;
    this.sql.exec('INSERT INTO inbox (at, kind, data) VALUES (?, ?, ?)', at, kind, data);
    return true;
  }

  list(after: number, limit: number): InboxItem[] {
    return this.sql
      .exec('SELECT id, at, kind, data FROM inbox WHERE id > ? ORDER BY id LIMIT ?', after, limit)
      .toArray()
      .map((r) => ({
        id: Number(r.id),
        at: String(r.at),
        kind: String(r.kind) as ItemKind,
        data: String(r.data),
      }));
  }

  /** Forgets everything up to and including `upTo`, once the client has saved it. */
  ack(upTo: number): void {
    this.sql.exec('DELETE FROM inbox WHERE id <= ?', upTo);
  }
}
