import { hmacSha256Hex, randomToken } from './crypto.js';
import type { PopupData } from './popup.js';
import { visitorNetwork } from './visitorNetwork.js';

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
  'quote_open',
  'view',
  'portal',
  'confirm',
  'document',
  'visit',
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
  /** Places left at this time, for a class. */
  left?: number;
}

export interface BookingPageData {
  slug: string;
  title: string;
  description: string | null;
  durationMinutes: number;
  location: string | null;
  slots: BookingSlot[];
  /** Bookings each day still takes, by its label, when the page has a daily limit. */
  dayLeft?: Record<string, number>;
}

/** A form that closes: after some more entries, at a time, or already. */
export interface FormStateData {
  id: string;
  left: number | null;
  closesAt: string | null;
  message: string;
}

/**
 * How often one visitor may do each thing in an hour. Far more than a person needs (an office
 * shares one address), far less than a program wants.
 */
export const VISITOR_LIMITS = { form: 20, chat: 60, booking: 10, visit: 300 } as const;

export interface LandingPageData {
  slug: string;
  title: string;
  description: string | null;
  /** The button and link colour, e.g. "#1d4ed8". */
  accent: string;
  /** Made safe by the app; shown with no scripts of its own allowed. */
  html: string;
  /** A second version, shown to half of the visitors while a page test runs. */
  test?: { id: string; title: string; html: string };
}

/** One customer's portal page, encrypted with a key made from their link's secret. */
export interface PortalEntry {
  /** sha256 of the link's secret, in hex. */
  id: string;
  expiresAt: string;
  iv: string;
  ct: string;
}

export const SERVICE_STATES = ['working', 'slow', 'down', 'maintenance'] as const;

/** The public status page, exactly as the app published it. */
export interface StatusPageData {
  title: string;
  updatedAt: string;
  services: {
    name: string;
    description: string | null;
    state: (typeof SERVICE_STATES)[number];
  }[];
  incidents: {
    title: string;
    service: string | null;
    startedAt: string;
    resolvedAt: string | null;
    updates: { message: string; at: string }[];
  }[];
}

/** A Durable Object keeps at most 2 MB in one value, so files are stored in pieces. */
const PIECE_BYTES = 1024 * 1024;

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
    sql.exec(`CREATE TABLE IF NOT EXISTS popups (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS portal (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, iv TEXT NOT NULL, ct TEXT NOT NULL)`,
    );
    // Quotes whose customer picks what to include, encrypted the same way.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, iv TEXT NOT NULL, ct TEXT NOT NULL)`,
    );
    // Shared files, encrypted with a key made from the link's secret; id is that secret's sha256.
    sql.exec(
      `CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, expires_at TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 0)`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS document_parts (id TEXT NOT NULL, n INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (id, n))`,
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS form_states (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    // Hashed visitors and what they did this hour (see allowVisitor).
    sql.exec(`CREATE TABLE IF NOT EXISTS visitors (id TEXT PRIMARY KEY, n INTEGER NOT NULL)`);
    sql.exec(
      `CREATE TABLE IF NOT EXISTS chat_out (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL)`,
    );
  }

  /**
   * Counts something a visitor does; false when they did it too often this hour. The address
   * is never stored: only a keyed hash of it, with a random key that is thrown away, together
   * with the counts, when the hour is over.
   */
  async allowVisitor(ip: string | null, what: keyof typeof VISITOR_LIMITS, now: Date) {
    if (ip === null || ip.trim() === '') return true;
    const hour = now.toISOString().slice(0, 13);
    const read = () =>
      this.sql.exec("SELECT v FROM config WHERE k = 'visitor_salt'").toArray()[0]?.v;
    let saved = String(read() ?? '');
    if (!saved.startsWith(`${hour} `)) {
      saved = `${hour} ${randomToken()}`;
      this.sql.exec('DELETE FROM visitors');
      this.sql.exec(
        "INSERT INTO config (k, v) VALUES ('visitor_salt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        saved,
      );
    }
    const id = `${what}:${await hmacSha256Hex(saved, visitorNetwork(ip))}`;
    this.sql.exec(
      'INSERT INTO visitors (id, n) VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1',
      id,
    );
    const n = Number(this.sql.exec('SELECT n FROM visitors WHERE id = ?', id).toArray()[0]?.n);
    return n <= VISITOR_LIMITS[what];
  }

  /** Throws the hashed visitors away once their hour is over, also when nobody comes by. */
  forgetVisitors(now: Date): void {
    const salt = this.sql.exec("SELECT v FROM config WHERE k = 'visitor_salt'").toArray()[0]?.v;
    if (salt === undefined || String(salt).startsWith(`${now.toISOString().slice(0, 13)} `)) return;
    this.sql.exec('DELETE FROM visitors');
    this.sql.exec("DELETE FROM config WHERE k = 'visitor_salt'");
  }

  /** Replaces the list of forms that close with what the app published. */
  replaceForms(forms: FormStateData[]): void {
    this.sql.exec('DELETE FROM form_states');
    for (const f of forms) {
      this.sql.exec('INSERT INTO form_states (id, data) VALUES (?, ?)', f.id, JSON.stringify(f));
    }
  }

  private formState(id: string): FormStateData | null {
    const row = this.sql.exec('SELECT data FROM form_states WHERE id = ?', id).toArray()[0];
    return row === undefined ? null : (JSON.parse(String(row.data)) as FormStateData);
  }

  /** The closing message when the form is closed, else null. */
  formClosed(id: string, now: Date): string | null {
    const f = this.formState(id);
    if (f === null) return null;
    const over = f.closesAt !== null && f.closesAt <= now.toISOString();
    return over || f.left === 0 ? f.message : null;
  }

  /** Counts an entry, so the form closes by itself before the app publishes again. */
  countEntry(id: string): void {
    const f = this.formState(id);
    if (f?.left == null) return;
    this.sql.exec(
      'UPDATE form_states SET data = ? WHERE id = ?',
      JSON.stringify({ ...f, left: Math.max(0, f.left - 1) }),
      id,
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

  /** Replaces every customer portal page (or quote page) with what the app published. */
  replacePortal(entries: PortalEntry[], table: 'portal' | 'quotes' = 'portal'): void {
    this.sql.exec(`DELETE FROM ${table}`);
    for (const e of entries) {
      this.sql.exec(
        `INSERT INTO ${table} (id, expires_at, iv, ct) VALUES (?, ?, ?, ?)`,
        e.id,
        e.expiresAt,
        e.iv,
        e.ct,
      );
    }
  }

  portalEntry(id: string, table: 'portal' | 'quotes' = 'portal'): PortalEntry | null {
    const r = this.sql
      .exec(`SELECT id, expires_at, iv, ct FROM ${table} WHERE id = ?`, id)
      .toArray()[0];
    return r === undefined
      ? null
      : { id: String(r.id), expiresAt: String(r.expires_at), iv: String(r.iv), ct: String(r.ct) };
  }

  /** Replaces the status page; null takes it down. */
  replaceStatus(page: StatusPageData | null): void {
    this.sql.exec("DELETE FROM config WHERE k = 'status_page'");
    if (page !== null) {
      this.sql.exec("INSERT INTO config (k, v) VALUES ('status_page', ?)", JSON.stringify(page));
    }
  }

  statusPage(): StatusPageData | null {
    const row = this.sql.exec("SELECT v FROM config WHERE k = 'status_page'").toArray()[0];
    return row === undefined ? null : (JSON.parse(String(row.v)) as StatusPageData);
  }

  /** Keeps only these shared files. Returns the ids whose contents are still needed. */
  keepDocuments(links: { id: string; expiresAt: string }[]): string[] {
    const wanted = new Set(links.map((l) => l.id));
    for (const { id } of this.sql.exec('SELECT id FROM documents').toArray()) {
      if (wanted.has(String(id))) continue;
      this.sql.exec('DELETE FROM document_parts WHERE id = ?', String(id));
      this.sql.exec('DELETE FROM documents WHERE id = ?', String(id));
    }
    for (const l of links) {
      this.sql.exec(
        'INSERT INTO documents (id, expires_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET expires_at = excluded.expires_at',
        l.id,
        l.expiresAt,
      );
    }
    return this.sql
      .exec('SELECT id FROM documents WHERE ready = 0 ORDER BY id')
      .toArray()
      .map((r) => String(r.id));
  }

  /** Saves a shared file's (encrypted) contents. False if its link isn't on. */
  saveDocument(id: string, bytes: ArrayBuffer): boolean {
    if (this.document(id) === null) return false;
    this.sql.exec('DELETE FROM document_parts WHERE id = ?', id);
    for (let n = 0; n * PIECE_BYTES < bytes.byteLength; n++) {
      // The storage also takes and returns blobs as ArrayBuffers; only this table has them.
      const part = bytes.slice(n * PIECE_BYTES, (n + 1) * PIECE_BYTES) as unknown as SqlValue;
      this.sql.exec('INSERT INTO document_parts (id, n, bytes) VALUES (?, ?, ?)', id, n, part);
    }
    this.sql.exec('UPDATE documents SET ready = 1 WHERE id = ?', id);
    return true;
  }

  document(id: string): { expiresAt: string; ready: boolean } | null {
    const row = this.sql
      .exec('SELECT expires_at, ready FROM documents WHERE id = ?', id)
      .toArray()[0];
    return row === undefined
      ? null
      : { expiresAt: String(row.expires_at), ready: Number(row.ready) === 1 };
  }

  documentBytes(id: string): Uint8Array<ArrayBuffer> {
    const parts = this.sql
      .exec('SELECT bytes FROM document_parts WHERE id = ? ORDER BY n', id)
      .toArray()
      .map((r) => new Uint8Array(r.bytes as unknown as ArrayBuffer));
    const all = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.byteLength;
    }
    return all;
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

  /** Replaces all website pop-ups with what the app published. */
  replacePopups(popups: PopupData[]): void {
    this.sql.exec('DELETE FROM popups');
    for (const p of popups) {
      this.sql.exec('INSERT INTO popups (id, data) VALUES (?, ?)', p.formId, JSON.stringify(p));
    }
  }

  popup(formId: string): PopupData | null {
    const row = this.sql.exec('SELECT data FROM popups WHERE id = ?', formId).toArray()[0];
    return row === undefined ? null : (JSON.parse(String(row.data)) as PopupData);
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

  /**
   * Takes a free time (or one place in a class) so nobody else can book it before the app
   * publishes again. A day that then has all its bookings closes.
   */
  takeSlot(slug: string, start: string): boolean {
    const found = this.bookingPage(slug);
    if (found === null) return false;
    const taken = found.page.slots.find((s) => s.start === start);
    if (taken === undefined) return false;
    const dayLeft = { ...found.page.dayLeft };
    const today = dayLeft[taken.day];
    if (today !== undefined) dayLeft[taken.day] = today - 1;
    const left = (taken.left ?? 1) - 1;
    const slots = found.page.slots
      .filter((s) => (s !== taken || left > 0) && (dayLeft[s.day] ?? 1) > 0)
      .map((s) => (s === taken ? { ...s, left } : s));
    this.sql.exec(
      'UPDATE booking SET data = ? WHERE slug = ?',
      JSON.stringify({
        ...found.page,
        slots,
        ...(found.page.dayLeft === undefined ? {} : { dayLeft }),
      }),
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
      kind === 'open' ||
      kind === 'click' ||
      kind === 'view' ||
      kind === 'quote_open' ||
      kind === 'document' ||
      kind === 'visit'
        ? MAX_TRACKING_ITEMS
        : MAX_ITEMS;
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
