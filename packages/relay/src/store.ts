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

export const ITEM_KINDS = [
  'open',
  'click',
  'unsubscribe',
  'form',
  'hook',
  'sms',
  'chat',
  'survey',
  'kb',
  'booking',
  'quote',
  'view',
  'portal',
  'confirm',
] as const;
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
/** Website chats: how many may be open at once, how long they last and their size. */
export const MAX_CHATS = 5_000;
export const CHAT_DAYS = 30;
export const MAX_CHAT_MESSAGES = 200;

export interface HelpArticle {
  slug: string;
  title: string;
  category: string | null;
  html: string;
  text: string;
  updatedAt: string;
}

export interface BookingSlot {
  /** ISO time. */
  start: string;
  /** Labels made by the app in the business's time zone, e.g. "Tuesday 8 December", "09:30". */
  day: string;
  time: string;
}

export interface BookingPageData {
  slug: string;
  title: string;
  description: string | null;
  durationMinutes: number;
  location: string | null;
  slots: BookingSlot[];
}

export interface LandingPageData {
  slug: string;
  title: string;
  description: string | null;
  /** The button and link colour, e.g. "#1d4ed8". */
  accent: string;
  /** Made safe by the app; shown with no scripts allowed. */
  html: string;
}

/** One customer's portal page, encrypted with a key made from their link's secret. */
export interface PortalEntry {
  /** sha256 of the link's secret, in hex. */
  id: string;
  expiresAt: string;
  iv: string;
  ct: string;
}

export interface ChatReply {
  id: number;
  at: string;
  text: string;
}

export class SiteStore {
  constructor(private readonly sql: SqlLike) {
    sql.exec(`CREATE TABLE IF NOT EXISTS config (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, created_at TEXT NOT NULL, last_at TEXT NOT NULL, messages INTEGER NOT NULL DEFAULT 0)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS help (slug TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT, html TEXT NOT NULL, text TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS booking (slug TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS pages (slug TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS portal (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, iv TEXT NOT NULL, ct TEXT NOT NULL)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS chat_out (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL)`,
    );
  }

  /** Replaces the whole help centre with what the app published. */
  replaceHelp(title: string, articles: HelpArticle[]): void {
    this.sql.exec('DELETE FROM help');
    for (const a of articles) {
      this.sql.exec(
        'INSERT INTO help (slug, title, category, html, text, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        a.slug,
        a.title,
        a.category,
        a.html,
        a.text,
        a.updatedAt,
      );
    }
    this.sql.exec(
      `INSERT INTO config (k, v) VALUES ('help_title', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      title,
    );
  }

  /** Replaces every customer portal page with what the app published. */
  replacePortal(entries: PortalEntry[]): void {
    this.sql.exec('DELETE FROM portal');
    for (const e of entries) {
      this.sql.exec(
        'INSERT INTO portal (id, expires_at, iv, ct) VALUES (?, ?, ?, ?)',
        e.id,
        e.expiresAt,
        e.iv,
        e.ct,
      );
    }
  }

  portalEntry(id: string): PortalEntry | null {
    const r = this.sql
      .exec('SELECT id, expires_at, iv, ct FROM portal WHERE id = ?', id)
      .toArray()[0];
    return r === undefined
      ? null
      : { id: String(r.id), expiresAt: String(r.expires_at), iv: String(r.iv), ct: String(r.ct) };
  }

  /** Replaces all landing pages with what the app published. */
  replacePages(pages: LandingPageData[]): void {
    this.sql.exec('DELETE FROM pages');
    for (const p of pages) {
      this.sql.exec('INSERT INTO pages (slug, data) VALUES (?, ?)', p.slug, JSON.stringify(p));
    }
  }

  landingPage(slug: string): LandingPageData | null {
    const row = this.sql.exec('SELECT data FROM pages WHERE slug = ?', slug).toArray()[0];
    return row === undefined ? null : (JSON.parse(String(row.data)) as LandingPageData);
  }

  /** Replaces all booking pages with what the app published. */
  replaceBooking(timeZone: string, pages: BookingPageData[]): void {
    this.sql.exec('DELETE FROM booking');
    for (const p of pages) {
      this.sql.exec('INSERT INTO booking (slug, data) VALUES (?, ?)', p.slug, JSON.stringify(p));
    }
    this.sql.exec(
      `INSERT INTO config (k, v) VALUES ('booking_zone', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
      timeZone,
    );
  }

  bookingPage(slug: string): { page: BookingPageData; timeZone: string } | null {
    const row = this.sql.exec('SELECT data FROM booking WHERE slug = ?', slug).toArray()[0];
    if (row === undefined) return null;
    const zone = this.sql.exec(`SELECT v FROM config WHERE k = 'booking_zone'`).toArray()[0];
    return {
      page: JSON.parse(String(row.data)) as BookingPageData,
      timeZone: zone === undefined ? 'UTC' : String(zone.v),
    };
  }

  /** Takes a free time so nobody else can book it before the app publishes again. */
  takeSlot(slug: string, start: string): boolean {
    const found = this.bookingPage(slug);
    if (found === null) return false;
    const slots = found.page.slots.filter((s) => s.start !== start);
    if (slots.length === found.page.slots.length) return false;
    this.sql.exec(
      'UPDATE booking SET data = ? WHERE slug = ?',
      JSON.stringify({ ...found.page, slots }),
      slug,
    );
    return true;
  }

  helpTitle(): string | null {
    const row = this.sql.exec(`SELECT v FROM config WHERE k = 'help_title'`).toArray()[0];
    return row === undefined ? null : String(row.v);
  }

  helpArticles(): HelpArticle[] {
    return this.sql
      .exec(
        "SELECT slug, title, category, html, text, updated_at FROM help ORDER BY coalesce(category, ''), title",
      )
      .toArray()
      .map((r) => ({
        slug: String(r.slug),
        title: String(r.title),
        category: r.category === null ? null : String(r.category),
        html: String(r.html),
        text: String(r.text),
        updatedAt: String(r.updated_at),
      }));
  }

  /** Starts a chat, after forgetting chats nobody has used for a month. False when full. */
  createChat(id: string, secretHash: string, at: string): boolean {
    const cutoff = new Date(Date.parse(at) - CHAT_DAYS * 86_400_000).toISOString();
    this.sql.exec(
      'DELETE FROM chat_out WHERE chat_id IN (SELECT id FROM chats WHERE last_at < ?)',
      cutoff,
    );
    this.sql.exec('DELETE FROM chats WHERE last_at < ?', cutoff);
    const n = Number(this.sql.exec('SELECT count(*) AS n FROM chats').toArray()[0]?.n ?? 0);
    if (n >= MAX_CHATS) return false;
    this.sql.exec(
      'INSERT INTO chats (id, secret_hash, created_at, last_at) VALUES (?, ?, ?, ?)',
      id,
      secretHash,
      at,
      at,
    );
    return true;
  }

  getChat(id: string): { secretHash: string; messages: number } | null {
    const row = this.sql
      .exec('SELECT secret_hash, messages FROM chats WHERE id = ?', id)
      .toArray()[0];
    return row === undefined
      ? null
      : { secretHash: String(row.secret_hash), messages: Number(row.messages) };
  }

  /** Counts a message in the chat (either way) and keeps the chat alive. */
  touchChat(id: string, at: string): void {
    this.sql.exec('UPDATE chats SET last_at = ?, messages = messages + 1 WHERE id = ?', at, id);
  }

  addReply(chatId: string, text: string, at: string): number {
    this.sql.exec('INSERT INTO chat_out (chat_id, at, text) VALUES (?, ?, ?)', chatId, at, text);
    this.touchChat(chatId, at);
    return Number(this.sql.exec('SELECT last_insert_rowid() AS id').toArray()[0]?.id ?? 0);
  }

  replies(chatId: string, after: number): ChatReply[] {
    return this.sql
      .exec(
        'SELECT id, at, text FROM chat_out WHERE chat_id = ? AND id > ? ORDER BY id LIMIT 100',
        chatId,
        after,
      )
      .toArray()
      .map((r) => ({ id: Number(r.id), at: String(r.at), text: String(r.text) }));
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
    const limit =
      kind === 'open' || kind === 'click' || kind === 'view' ? MAX_TRACKING_ITEMS : MAX_ITEMS;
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
