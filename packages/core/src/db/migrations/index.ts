import type { Migration } from '../migrate.js';

/**
 * SAM's schema history. Never edit a migration after it ships: add a new one instead.
 * The checksum check refuses to open a database whose history doesn't match.
 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: 'workspace_meta',
    up: `CREATE TABLE workspace_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;`,
    down: 'DROP TABLE workspace_meta;',
  },
  {
    version: 2,
    name: 'crm_contacts_companies',
    up: `
      CREATE TABLE companies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        domain TEXT UNIQUE,
        industry TEXT,
        custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;

      CREATE TABLE contacts (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE,
        first_name TEXT,
        last_name TEXT,
        phone TEXT,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        lifecycle_stage TEXT NOT NULL DEFAULT 'subscriber' CHECK (lifecycle_stage IN (
          'subscriber', 'lead', 'marketing_qualified', 'sales_qualified',
          'opportunity', 'customer', 'evangelist', 'other')),
        source TEXT,
        custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        CHECK (coalesce(email, phone, first_name, last_name) IS NOT NULL)
      ) STRICT;
      CREATE INDEX contacts_company ON contacts(company_id);
      CREATE INDEX contacts_phone ON contacts(phone);
      CREATE INDEX contacts_lifecycle ON contacts(lifecycle_stage);

      CREATE TABLE custom_field_defs (
        id TEXT PRIMARY KEY,
        object_type TEXT NOT NULL CHECK (object_type IN ('contact', 'company', 'deal')),
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean', 'date', 'select')),
        options TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(options)),
        required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
        created_at TEXT NOT NULL,
        UNIQUE (object_type, key)
      ) STRICT;
    `,
    down: `
      DROP TABLE custom_field_defs;
      DROP TABLE contacts;
      DROP TABLE companies;
    `,
  },
  {
    version: 3,
    name: 'crm_pipelines_deals',
    up: `
      CREATE TABLE pipelines (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        created_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;

      CREATE TABLE pipeline_stages (
        id TEXT PRIMARY KEY,
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        position INTEGER NOT NULL CHECK (position >= 0),
        probability REAL NOT NULL CHECK (probability >= 0 AND probability <= 1),
        outcome TEXT NOT NULL CHECK (outcome IN ('open', 'won', 'lost')),
        UNIQUE (pipeline_id, position),
        UNIQUE (pipeline_id, name)
      ) STRICT;

      CREATE TABLE deals (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        pipeline_id TEXT NOT NULL REFERENCES pipelines(id),
        stage_id TEXT NOT NULL REFERENCES pipeline_stages(id),
        amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 0),
        currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        close_date TEXT,
        custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT,
        archived_at TEXT
      ) STRICT;
      CREATE INDEX deals_pipeline_stage ON deals(pipeline_id, stage_id);
      CREATE INDEX deals_contact ON deals(contact_id);
      CREATE INDEX deals_company ON deals(company_id);

      CREATE TRIGGER deals_stage_in_pipeline_insert BEFORE INSERT ON deals
      WHEN (SELECT pipeline_id FROM pipeline_stages WHERE id = NEW.stage_id) IS NOT NEW.pipeline_id
      BEGIN SELECT RAISE(ABORT, 'deal stage does not belong to its pipeline'); END;

      CREATE TRIGGER deals_stage_in_pipeline_update BEFORE UPDATE OF stage_id, pipeline_id ON deals
      WHEN (SELECT pipeline_id FROM pipeline_stages WHERE id = NEW.stage_id) IS NOT NEW.pipeline_id
      BEGIN SELECT RAISE(ABORT, 'deal stage does not belong to its pipeline'); END;

      CREATE TABLE deal_stage_history (
        id TEXT PRIMARY KEY,
        deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
        from_stage_id TEXT REFERENCES pipeline_stages(id),
        to_stage_id TEXT NOT NULL REFERENCES pipeline_stages(id),
        changed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX deal_stage_history_deal ON deal_stage_history(deal_id, id);
    `,
    down: `
      DROP TABLE deal_stage_history;
      DROP TRIGGER deals_stage_in_pipeline_update;
      DROP TRIGGER deals_stage_in_pipeline_insert;
      DROP TABLE deals;
      DROP TABLE pipeline_stages;
      DROP TABLE pipelines;
    `,
  },
  {
    version: 4,
    name: 'crm_contact_merges',
    up: `
      CREATE TABLE contact_merges (
        id TEXT PRIMARY KEY,
        primary_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        merged_id TEXT NOT NULL,
        merged_snapshot TEXT NOT NULL CHECK (json_valid(merged_snapshot)),
        merged_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX contact_merges_primary ON contact_merges(primary_id);
      CREATE INDEX contact_merges_merged ON contact_merges(merged_id);
    `,
    down: 'DROP TABLE contact_merges;',
  },
  {
    version: 5,
    name: 'crm_segments',
    up: `
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        filter TEXT NOT NULL CHECK (json_valid(filter)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: 'DROP TABLE segments;',
  },
  {
    version: 6,
    name: 'events_timeline',
    up: `
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        anonymous_id TEXT,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('system', 'api', 'tracking', 'workflow', 'import', 'user')),
        properties TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(properties)),
        idempotency_key TEXT UNIQUE,
        CHECK (coalesce(contact_id, anonymous_id, company_id, deal_id) IS NOT NULL)
      ) STRICT;
      CREATE INDEX events_contact_time ON events(contact_id, occurred_at, id);
      CREATE INDEX events_company_time ON events(company_id, occurred_at, id);
      CREATE INDEX events_deal_time ON events(deal_id, occurred_at, id);
      CREATE INDEX events_anonymous ON events(anonymous_id);
      CREATE INDEX events_type_time ON events(type, occurred_at);

      -- Events are a permanent record: only who they belong to may change
      -- (when an anonymous visitor is identified or contacts are merged).
      CREATE TRIGGER events_append_only BEFORE UPDATE ON events
      WHEN NEW.id IS NOT OLD.id OR NEW.type IS NOT OLD.type
        OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR NEW.source IS NOT OLD.source OR NEW.properties IS NOT OLD.properties
        OR NEW.idempotency_key IS NOT OLD.idempotency_key
      BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

      -- Deleting a company or deal removes events that belonged only to it; events that
      -- also belong to someone else stay, with the link cleared.
      CREATE TRIGGER events_company_delete BEFORE DELETE ON companies BEGIN
        DELETE FROM events WHERE company_id = OLD.id
          AND contact_id IS NULL AND anonymous_id IS NULL AND deal_id IS NULL;
      END;
      CREATE TRIGGER events_deal_delete BEFORE DELETE ON deals BEGIN
        DELETE FROM events WHERE deal_id = OLD.id
          AND contact_id IS NULL AND anonymous_id IS NULL AND company_id IS NULL;
      END;

      CREATE TABLE identities (
        anonymous_id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        identified_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX identities_contact ON identities(contact_id);
    `,
    down: `
      DROP TABLE identities;
      DROP TRIGGER events_deal_delete;
      DROP TRIGGER events_company_delete;
      DROP TRIGGER events_append_only;
      DROP TABLE events;
    `,
  },
  {
    version: 7,
    name: 'api_keys_and_inbound_webhooks',
    up: `
      CREATE TABLE api_keys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;

      CREATE TABLE inbound_webhooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        event_type TEXT NOT NULL,
        secret TEXT NOT NULL,
        created_at TEXT NOT NULL,
        disabled_at TEXT
      ) STRICT;
    `,
    down: `
      DROP TABLE inbound_webhooks;
      DROP TABLE api_keys;
    `,
  },
  {
    version: 8,
    name: 'workflows',
    up: `
      CREATE TABLE workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'paused')),
        current_version INTEGER NOT NULL CHECK (current_version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE workflow_versions (
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK (version >= 1),
        definition TEXT NOT NULL CHECK (json_valid(definition)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, version)
      ) STRICT;

      CREATE TABLE enrollments (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('active', 'completed', 'exited', 'failed')),
        node_id TEXT,
        wake_at TEXT,
        waiting_for TEXT,
        wait_since TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        trigger_event_id TEXT,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (workflow_id, version) REFERENCES workflow_versions(workflow_id, version)
      ) STRICT;
      CREATE UNIQUE INDEX enrollments_one_active ON enrollments(workflow_id, contact_id)
        WHERE status = 'active';
      CREATE INDEX enrollments_due ON enrollments(status, wake_at);
      CREATE INDEX enrollments_contact ON enrollments(contact_id, status);

      CREATE TABLE enrollment_steps (
        id TEXT PRIMARY KEY,
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        node_id TEXT,
        outcome TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
        at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX enrollment_steps_enrollment ON enrollment_steps(enrollment_id, id);
    `,
    down: `
      DROP TABLE enrollment_steps;
      DROP TABLE enrollments;
      DROP TABLE workflow_versions;
      DROP TABLE workflows;
    `,
  },
  {
    version: 9,
    name: 'email_channel_and_consent',
    up: `
      CREATE TABLE subscriptions (
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        status TEXT NOT NULL CHECK (status IN ('subscribed', 'unsubscribed')),
        basis TEXT NOT NULL CHECK (basis IN ('consent', 'legitimate_interest', 'contract', 'withdrawn')),
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, channel)
      ) STRICT;

      -- Kept by address (not contact) so it survives deleting or re-importing the contact.
      CREATE TABLE suppressions (
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        address TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('unsubscribed', 'hard_bounce', 'complaint', 'manual')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (channel, address)
      ) STRICT;

      CREATE TABLE email_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('marketing', 'transactional')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        template_id TEXT REFERENCES email_templates(id) ON DELETE SET NULL,
        to_address TEXT NOT NULL,
        subject TEXT,
        status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed', 'suppressed')),
        status_reason TEXT,
        provider_message_id TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL,
        sent_at TEXT
      ) STRICT;
      CREATE INDEX messages_contact ON messages(contact_id, id);
    `,
    down: `
      DROP TABLE messages;
      DROP TABLE email_templates;
      DROP TABLE suppressions;
      DROP TABLE subscriptions;
    `,
  },
  {
    version: 10,
    name: 'tasks_and_notes',
    up: `
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        details TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'done')),
        priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
        due_at TEXT,
        remind_at TEXT,
        reminded_at TEXT,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT
      ) STRICT;
      CREATE INDEX tasks_open_due ON tasks(status, due_at);
      CREATE INDEX tasks_remind ON tasks(remind_at) WHERE reminded_at IS NULL AND status = 'open';
      CREATE INDEX tasks_contact ON tasks(contact_id);
      CREATE INDEX tasks_company ON tasks(company_id);
      CREATE INDEX tasks_deal ON tasks(deal_id);

      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL CHECK (length(trim(body)) > 0),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (contact_id IS NOT NULL OR company_id IS NOT NULL OR deal_id IS NOT NULL)
      ) STRICT;
      CREATE INDEX notes_contact ON notes(contact_id, id);
      CREATE INDEX notes_company ON notes(company_id, id);
      CREATE INDEX notes_deal ON notes(deal_id, id);
    `,
    down: `
      DROP TABLE notes;
      DROP TABLE tasks;
    `,
  },
  {
    version: 11,
    name: 'forms',
    up: `
      CREATE TABLE forms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        definition TEXT NOT NULL CHECK (json_valid(definition)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;
    `,
    down: `
      DROP TABLE forms;
    `,
  },
  {
    version: 12,
    name: 'website_chat',
    up: `
      CREATE TABLE chats (
        id TEXT PRIMARY KEY,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        visitor_email TEXT,
        visitor_name TEXT,
        page TEXT,
        status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
        unread INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_message_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX chats_status_last ON chats(status, last_message_at);
      CREATE INDEX chats_contact ON chats(contact_id);

      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        text TEXT NOT NULL CHECK (length(trim(text)) > 0),
        status TEXT NOT NULL CHECK (status IN ('received', 'pending', 'sent', 'failed')),
        status_reason TEXT,
        idempotency_key TEXT UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX chat_messages_chat ON chat_messages(chat_id, created_at, id);
      CREATE INDEX chat_messages_pending ON chat_messages(status) WHERE status = 'pending';
    `,
    down: `
      DROP TABLE chat_messages;
      DROP TABLE chats;
    `,
  },
  {
    version: 13,
    name: 'service_tickets',
    up: `
      CREATE TABLE tickets (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        subject TEXT NOT NULL CHECK (length(trim(subject)) > 0),
        status TEXT NOT NULL CHECK (status IN ('new', 'open', 'pending', 'solved', 'closed')),
        priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        channel TEXT NOT NULL CHECK (channel IN ('email', 'chat', 'sms', 'form', 'phone', 'manual')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        assignee TEXT,
        tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
        source_ref TEXT UNIQUE,
        first_response_due_at TEXT,
        resolution_due_at TEXT,
        first_responded_at TEXT,
        first_response_breached_at TEXT,
        resolution_breached_at TEXT,
        pending_since TEXT,
        solved_at TEXT,
        closed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX tickets_status ON tickets(status, resolution_due_at);
      CREATE INDEX tickets_contact ON tickets(contact_id);
      CREATE INDEX tickets_assignee ON tickets(assignee, status);

      CREATE TABLE ticket_messages (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('customer', 'reply', 'note')),
        author TEXT,
        body TEXT NOT NULL CHECK (length(trim(body)) > 0),
        external_id TEXT UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ticket_messages_ticket ON ticket_messages(ticket_id, created_at);

      ALTER TABLE messages ADD COLUMN ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL;
    `,
    down: `
      ALTER TABLE messages DROP COLUMN ticket_id;
      DROP TABLE ticket_messages;
      DROP TABLE tickets;
    `,
  },
  {
    version: 14,
    name: 'surveys',
    up: `
      CREATE TABLE survey_responses (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        survey TEXT NOT NULL CHECK (survey IN ('csat', 'nps')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 10),
        comment TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX survey_responses_time ON survey_responses(survey, created_at);
    `,
    down: `
      DROP TABLE survey_responses;
    `,
  },
  {
    version: 15,
    name: 'knowledge_base',
    up: `
      CREATE TABLE kb_articles (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        body TEXT NOT NULL,
        category TEXT,
        tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
        status TEXT NOT NULL CHECK (status IN ('draft', 'published')),
        helpful_yes INTEGER NOT NULL DEFAULT 0,
        helpful_no INTEGER NOT NULL DEFAULT 0,
        views INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        published_at TEXT
      ) STRICT;
      CREATE INDEX kb_articles_status ON kb_articles(status, category);

      -- Full-text search over titles and bodies (stemmed, so "refunds" finds "refund").
      CREATE VIRTUAL TABLE kb_fts USING fts5(
        title, body, content='kb_articles', content_rowid='rowid', tokenize='porter unicode61'
      );
      CREATE TRIGGER kb_ai AFTER INSERT ON kb_articles BEGIN
        INSERT INTO kb_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
      CREATE TRIGGER kb_ad AFTER DELETE ON kb_articles BEGIN
        INSERT INTO kb_fts(kb_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
      END;
      CREATE TRIGGER kb_au AFTER UPDATE OF title, body ON kb_articles BEGIN
        INSERT INTO kb_fts(kb_fts, rowid, title, body) VALUES ('delete', old.rowid, old.title, old.body);
        INSERT INTO kb_fts(rowid, title, body) VALUES (new.rowid, new.title, new.body);
      END;
    `,
    down: `
      DROP TRIGGER kb_au;
      DROP TRIGGER kb_ad;
      DROP TRIGGER kb_ai;
      DROP TABLE kb_fts;
      DROP TABLE kb_articles;
    `,
  },
  {
    version: 16,
    name: 'booking_links',
    up: `
      CREATE TABLE booking_pages (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        description TEXT,
        duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 5 AND 480),
        buffer_minutes INTEGER NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 240),
        notice_minutes INTEGER NOT NULL DEFAULT 240 CHECK (notice_minutes >= 0),
        days_ahead INTEGER NOT NULL DEFAULT 30 CHECK (days_ahead BETWEEN 1 AND 365),
        availability TEXT CHECK (availability IS NULL OR json_valid(availability)),
        location TEXT,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE bookings (
        id TEXT PRIMARY KEY,
        page_id TEXT REFERENCES booking_pages(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        note TEXT,
        location TEXT,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL CHECK (ends_at > starts_at),
        buffer_minutes INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
        clash INTEGER NOT NULL DEFAULT 0 CHECK (clash IN (0, 1)),
        -- Each change raises the sequence; the customer is emailed until notified catches up.
        sequence INTEGER NOT NULL DEFAULT 0,
        notified_sequence INTEGER NOT NULL DEFAULT -1,
        notify_error TEXT,
        source_ref TEXT UNIQUE,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX bookings_time ON bookings(status, starts_at);
      CREATE INDEX bookings_contact ON bookings(contact_id);

      -- Busy times copied from the business's own calendars (Google, Outlook, iCloud).
      CREATE TABLE calendar_busy (
        id INTEGER PRIMARY KEY,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX calendar_busy_time ON calendar_busy(starts_at);
    `,
    down: `
      DROP TABLE calendar_busy;
      DROP TABLE bookings;
      DROP TABLE booking_pages;
    `,
  },
  {
    version: 17,
    name: 'revenue',
    up: `
      CREATE TABLE products (
        id TEXT PRIMARY KEY,
        sku TEXT UNIQUE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        description TEXT,
        unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
        currency TEXT NOT NULL,
        -- Tax in basis points: 2000 = 20%.
        tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE quotes (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'accepted', 'declined', 'expired')),
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        currency TEXT NOT NULL,
        valid_until TEXT,
        notes TEXT,
        subtotal_cents INTEGER NOT NULL DEFAULT 0,
        discount_cents INTEGER NOT NULL DEFAULT 0,
        tax_cents INTEGER NOT NULL DEFAULT 0,
        total_cents INTEGER NOT NULL DEFAULT 0,
        sent_at TEXT,
        decided_at TEXT,
        decided_by TEXT,
        decision_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX quotes_contact ON quotes(contact_id);
      CREATE INDEX quotes_deal ON quotes(deal_id);

      CREATE TABLE invoices (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('draft', 'open', 'paid', 'void')),
        quote_id TEXT UNIQUE REFERENCES quotes(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        currency TEXT NOT NULL,
        issue_date TEXT,
        due_days INTEGER NOT NULL DEFAULT 14 CHECK (due_days BETWEEN 0 AND 365),
        due_date TEXT,
        notes TEXT,
        subtotal_cents INTEGER NOT NULL DEFAULT 0,
        discount_cents INTEGER NOT NULL DEFAULT 0,
        tax_cents INTEGER NOT NULL DEFAULT 0,
        total_cents INTEGER NOT NULL DEFAULT 0,
        paid_cents INTEGER NOT NULL DEFAULT 0,
        paid_at TEXT,
        overdue_at TEXT,
        voided_at TEXT,
        payment_link_id TEXT,
        payment_link_url TEXT,
        sent_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX invoices_status ON invoices(status, due_date);
      CREATE INDEX invoices_contact ON invoices(contact_id);

      CREATE TABLE line_items (
        id TEXT PRIMARY KEY,
        quote_id TEXT REFERENCES quotes(id) ON DELETE CASCADE,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        description TEXT,
        quantity REAL NOT NULL CHECK (quantity > 0),
        unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
        discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp BETWEEN 0 AND 10000),
        tax_rate_bp INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
        -- After discount, before tax.
        net_cents INTEGER NOT NULL,
        tax_cents INTEGER NOT NULL,
        CHECK ((quote_id IS NULL) != (invoice_id IS NULL))
      ) STRICT;
      CREATE INDEX line_items_quote ON line_items(quote_id, position);
      CREATE INDEX line_items_invoice ON line_items(invoice_id, position);

      CREATE TABLE payments (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        method TEXT NOT NULL CHECK (method IN ('stripe', 'bank_transfer', 'cash', 'card', 'other')),
        reference TEXT UNIQUE,
        paid_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX payments_invoice ON payments(invoice_id);
    `,
    down: `
      DROP TABLE payments;
      DROP TABLE line_items;
      DROP TABLE invoices;
      DROP TABLE quotes;
      DROP TABLE products;
    `,
  },
  {
    version: 18,
    name: 'recurring_invoices',
    up: `
      CREATE TABLE recurring_invoices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'cancelled', 'ended')),
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        currency TEXT NOT NULL,
        -- The line inputs, priced again from the products each time it bills.
        lines TEXT NOT NULL,
        unit TEXT NOT NULL CHECK (unit IN ('week', 'month', 'year')),
        every INTEGER NOT NULL CHECK (every BETWEEN 1 AND 52),
        anchor_date TEXT NOT NULL,
        -- Which period bills next (0 = the first, on anchor_date).
        next_period INTEGER NOT NULL DEFAULT 0,
        next_date TEXT,
        end_date TEXT,
        due_days INTEGER NOT NULL CHECK (due_days BETWEEN 0 AND 365),
        auto_send INTEGER NOT NULL CHECK (auto_send IN (0, 1)),
        notes TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX recurring_invoices_due ON recurring_invoices(status, next_date);
      CREATE INDEX recurring_invoices_contact ON recurring_invoices(contact_id);
      ALTER TABLE invoices ADD COLUMN subscription_id TEXT;
      ALTER TABLE invoices ADD COLUMN period TEXT;
      CREATE UNIQUE INDEX invoices_subscription_period ON invoices(subscription_id, period)
        WHERE subscription_id IS NOT NULL;
    `,
    down: `
      DROP INDEX invoices_subscription_period;
      ALTER TABLE invoices DROP COLUMN period;
      ALTER TABLE invoices DROP COLUMN subscription_id;
      DROP TABLE recurring_invoices;
    `,
  },
  {
    version: 19,
    name: 'landing_pages',
    up: `
      CREATE TABLE landing_pages (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT,
        blocks TEXT NOT NULL,
        accent TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0 CHECK (published IN (0, 1)),
        published_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      -- Visits per page, day and campaign (from the link's utm_ tags).
      CREATE TABLE landing_page_views (
        slug TEXT NOT NULL,
        day TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        medium TEXT NOT NULL DEFAULT '',
        campaign TEXT NOT NULL DEFAULT '',
        views INTEGER NOT NULL,
        PRIMARY KEY (slug, day, source, medium, campaign)
      ) STRICT;
    `,
    down: `
      DROP TABLE landing_page_views;
      DROP TABLE landing_pages;
    `,
  },
  {
    version: 20,
    name: 'customer_portal',
    up: `
      -- Private links customers use to see their support requests. The token stays on this
      -- computer; the relay only keeps its hash and an encrypted copy of what the link shows.
      CREATE TABLE portal_links (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX portal_links_contact ON portal_links(contact_id);
    `,
    down: `
      DROP TABLE portal_links;
    `,
  },
  {
    version: 21,
    name: 'insights',
    up: `
      -- Lead scoring: points for what a contact does (events) and who they are (filters).
      CREATE TABLE score_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        kind TEXT NOT NULL CHECK (kind IN ('event', 'fit')),
        event_type TEXT,
        match TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(match)),
        filter TEXT CHECK (filter IS NULL OR json_valid(filter)),
        points INTEGER NOT NULL CHECK (points BETWEEN -100 AND 100 AND points <> 0),
        within_days INTEGER CHECK (within_days IS NULL OR within_days BETWEEN 1 AND 3650),
        max_times INTEGER NOT NULL DEFAULT 1 CHECK (max_times BETWEEN 1 AND 100),
        created_at TEXT NOT NULL,
        CHECK ((kind = 'event') = (event_type IS NOT NULL)),
        CHECK ((kind = 'fit') = (filter IS NOT NULL))
      ) STRICT;

      CREATE TABLE contact_scores (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
        score INTEGER NOT NULL,
        breakdown TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(breakdown)),
        computed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX contact_scores_score ON contact_scores(score);

      -- Saved reports and the dashboards that show them.
      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        definition TEXT NOT NULL CHECK (json_valid(definition)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE dashboards (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        report_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(report_ids)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- Custom objects: the business's own kinds of record (pets, vehicles, properties...).
      CREATE TABLE custom_objects (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        plural TEXT NOT NULL,
        fields TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(fields)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE custom_records (
        id TEXT PRIMARY KEY,
        object_id TEXT NOT NULL REFERENCES custom_objects(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        data TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;
      CREATE INDEX custom_records_object ON custom_records(object_id, name);
      CREATE INDEX custom_records_contact ON custom_records(contact_id);
    `,
    down: `
      DROP TABLE custom_records;
      DROP TABLE custom_objects;
      DROP TABLE dashboards;
      DROP TABLE reports;
      DROP TABLE contact_scores;
      DROP TABLE score_rules;
    `,
  },
  {
    version: 22,
    name: 'team',
    up: `
      -- The people who use SAM, what each may do, and a record of who did what.
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'staff', 'viewer')),
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_login_at TEXT,
        disabled_at TEXT
      ) STRICT;

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX sessions_user ON sessions(user_id);

      CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user', 'assistant', 'mcp', 'api', 'workflow', 'system')),
        actor_id TEXT,
        actor_name TEXT,
        action TEXT NOT NULL,
        object_type TEXT,
        object_id TEXT,
        summary TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details))
      ) STRICT;
      CREATE INDEX audit_log_at ON audit_log(at, id);
      CREATE INDEX audit_log_object ON audit_log(object_type, object_id);
      CREATE INDEX audit_log_actor ON audit_log(actor_id, at);

      -- The record of who did what can only grow.
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;
      CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;

      -- Changes asked for by an outside AI (Claude or Codex through MCP), waiting for a person.
      CREATE TABLE pending_changes (
        id TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        args TEXT NOT NULL CHECK (json_valid(args)),
        summary TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'applied', 'declined', 'failed')),
        result TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL
      ) STRICT;
      CREATE INDEX pending_changes_status ON pending_changes(status, created_at);
    `,
    down: `
      DROP TABLE pending_changes;
      DROP TABLE audit_log;
      DROP TABLE sessions;
      DROP TABLE users;
    `,
  },
  {
    version: 23,
    name: 'owners',
    up: `
      -- Who on the team looks after each contact, company and deal.
      ALTER TABLE contacts ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE companies ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE deals ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      CREATE INDEX contacts_owner ON contacts(owner_id);
      CREATE INDEX companies_owner ON companies(owner_id);
      CREATE INDEX deals_owner ON deals(owner_id);
    `,
    down: `
      DROP INDEX deals_owner;
      DROP INDEX companies_owner;
      DROP INDEX contacts_owner;
      ALTER TABLE deals DROP COLUMN owner_id;
      ALTER TABLE companies DROP COLUMN owner_id;
      ALTER TABLE contacts DROP COLUMN owner_id;
    `,
  },
  {
    version: 24,
    name: 'email_variants',
    up: `
      -- The subject line tried, when an email is sent with another subject (A/B tests).
      ALTER TABLE messages ADD COLUMN variant TEXT;
    `,
    down: `
      ALTER TABLE messages DROP COLUMN variant;
    `,
  },
  {
    version: 25,
    name: 'email_topics',
    up: `
      -- Kinds of marketing email people can choose between (newsletter, offers, events...).
      CREATE TABLE email_topics (
        key TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      -- The topics a contact turned off on their email preferences page.
      CREATE TABLE topic_optouts (
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        topic_key TEXT NOT NULL REFERENCES email_topics(key) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, topic_key)
      ) STRICT;
      ALTER TABLE email_templates ADD COLUMN topic TEXT REFERENCES email_topics(key) ON DELETE SET NULL;
    `,
    down: `
      ALTER TABLE email_templates DROP COLUMN topic;
      DROP TABLE topic_optouts;
      DROP TABLE email_topics;
    `,
  },
  {
    version: 26,
    name: 'social_posts',
    up: `
      -- Social media posts planned on the marketing calendar (posted by a person).
      CREATE TABLE social_posts (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        text TEXT NOT NULL,
        link TEXT,
        planned_for TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('planned', 'posted')),
        posted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX social_posts_when ON social_posts(planned_for);
    `,
    down: `
      DROP TABLE social_posts;
    `,
  },
  {
    version: 27,
    name: 'tracking_links',
    up: `
      -- Links tagged with a campaign (utm_ tags), so visits and sign-ups can be traced back.
      CREATE TABLE tracking_links (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        source TEXT NOT NULL,
        medium TEXT NOT NULL,
        campaign TEXT NOT NULL,
        content TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE tracking_links;
    `,
  },
  {
    version: 28,
    name: 'campaigns',
    up: `
      -- Marketing campaigns: a tag (the utm_campaign of its links), a cost, dates, and the
      -- automations and email sends that belong to it.
      CREATE TABLE campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        tag TEXT NOT NULL UNIQUE,
        cost_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
        starts_on TEXT,
        ends_on TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE campaign_workflows (
        campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        PRIMARY KEY (campaign_id, workflow_id)
      ) STRICT;
    `,
    down: `
      DROP TABLE campaign_workflows;
      DROP TABLE campaigns;
    `,
  },
  {
    version: 29,
    name: 'playbooks',
    up: `
      -- Call scripts (playbooks): questions to ask on a call, whose answers go on the contact.
      CREATE TABLE playbooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT,
        questions TEXT NOT NULL CHECK (json_valid(questions)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE playbooks;
    `,
  },
  {
    version: 30,
    name: 'snippets',
    up: `
      -- Saved bits of text the team drops into answers, texts and chats.
      CREATE TABLE snippets (
        id TEXT PRIMARY KEY,
        shortcut TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE snippets;
    `,
  },
  {
    version: 31,
    name: 'booking_hosts',
    up: `
      -- Team members who take a booking page's bookings, in turn, and who took each one.
      ALTER TABLE booking_pages ADD COLUMN host_ids TEXT CHECK (host_ids IS NULL OR json_valid(host_ids));
      ALTER TABLE bookings ADD COLUMN host_id TEXT;
    `,
    down: `
      ALTER TABLE bookings DROP COLUMN host_id;
      ALTER TABLE booking_pages DROP COLUMN host_ids;
    `,
  },
  {
    version: 32,
    name: 'repeating_tasks',
    up: `
      -- A task that comes back: when done, the next one is made (once) with a later due date.
      ALTER TABLE tasks ADD COLUMN repeat TEXT CHECK (repeat IS NULL OR repeat IN ('day', 'week', 'month'));
      ALTER TABLE tasks ADD COLUMN repeated_to TEXT;
    `,
    down: `
      ALTER TABLE tasks DROP COLUMN repeated_to;
      ALTER TABLE tasks DROP COLUMN repeat;
    `,
  },
  {
    version: 33,
    name: 'company_parents',
    up: `
      -- A company can belong to a parent company (a group and its branches).
      ALTER TABLE companies ADD COLUMN parent_id TEXT;
      CREATE INDEX companies_parent ON companies(parent_id);
    `,
    down: `
      DROP INDEX companies_parent;
      ALTER TABLE companies DROP COLUMN parent_id;
    `,
  },
  {
    version: 34,
    name: 'deal_reasons',
    up: `
      -- Why a deal was won or lost (cleared when the deal is reopened).
      ALTER TABLE deals ADD COLUMN reason TEXT;
    `,
    down: `
      ALTER TABLE deals DROP COLUMN reason;
    `,
  },
  {
    version: 35,
    name: 'deal_contacts',
    up: `
      -- More people on a deal, each with a role. deals.contact_id stays the main contact.
      CREATE TABLE deal_contacts (
        deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('decision_maker', 'champion', 'influencer', 'user', 'billing', 'other')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (deal_id, contact_id)
      ) STRICT;
      CREATE INDEX deal_contacts_contact ON deal_contacts(contact_id);
    `,
    down: `
      DROP TABLE deal_contacts;
    `,
  },
  {
    version: 36,
    name: 'events_erasure',
    up: `
      -- Events stay a permanent record. The one other change allowed is erasing a person
      -- (privacy law): the details become exactly {"erased":true}, the link to the person is
      -- cleared, and an erased event can never be linked to anyone again. Type, time and links
      -- to deals and companies stay, so counts and reports still add up.
      DROP TRIGGER events_append_only;
      CREATE TRIGGER events_append_only BEFORE UPDATE ON events
      WHEN NEW.id IS NOT OLD.id OR NEW.type IS NOT OLD.type
        OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR NEW.source IS NOT OLD.source OR NEW.idempotency_key IS NOT OLD.idempotency_key
        OR (OLD.properties = '{"erased":true}' AND NEW.contact_id IS NOT NULL)
        OR (NEW.properties IS NOT OLD.properties AND NOT (
          NEW.properties = '{"erased":true}' AND NEW.contact_id IS NULL
          AND (NEW.anonymous_id IS NULL OR NEW.anonymous_id = 'erased')))
      BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    `,
    down: `
      DROP TRIGGER events_append_only;
      CREATE TRIGGER events_append_only BEFORE UPDATE ON events
      WHEN NEW.id IS NOT OLD.id OR NEW.type IS NOT OLD.type
        OR NEW.occurred_at IS NOT OLD.occurred_at OR NEW.recorded_at IS NOT OLD.recorded_at
        OR NEW.source IS NOT OLD.source OR NEW.properties IS NOT OLD.properties
        OR NEW.idempotency_key IS NOT OLD.idempotency_key
      BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    `,
  },
  {
    version: 37,
    name: 'files',
    up: `
      -- Files attached to a contact, company, deal or ticket. The bytes are in the workspace's
      -- files folder under stored_as (a random name); name is the safe name people see.
      CREATE TABLE files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        stored_as TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE CASCADE,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
        uploaded_by TEXT,
        created_at TEXT NOT NULL,
        CHECK ((contact_id IS NOT NULL) + (company_id IS NOT NULL) + (deal_id IS NOT NULL)
          + (ticket_id IS NOT NULL) = 1)
      ) STRICT;
      CREATE INDEX files_contact ON files(contact_id);
      CREATE INDEX files_company ON files(company_id);
      CREATE INDEX files_deal ON files(deal_id);
      CREATE INDEX files_ticket ON files(ticket_id);
    `,
    down: `
      DROP TABLE files;
    `,
  },
  {
    version: 38,
    name: 'ticket_merges',
    up: `
      -- A duplicate ticket merged into another: closed, pointing at the ticket that carries on.
      ALTER TABLE tickets ADD COLUMN merged_into TEXT REFERENCES tickets(id) ON DELETE SET NULL;
    `,
    down: `
      ALTER TABLE tickets DROP COLUMN merged_into;
    `,
  },
  {
    version: 39,
    name: 'opt_in_requests',
    up: `
      -- Double opt-in: someone ticked "send me emails" on a form that asks them to confirm.
      -- They are subscribed only when they click the link in the confirmation email.
      CREATE TABLE opt_in_requests (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        form_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        sent_at TEXT,
        send_error TEXT,
        confirmed_at TEXT
      ) STRICT;
      CREATE INDEX opt_in_requests_unsent ON opt_in_requests(created_at) WHERE sent_at IS NULL;
      CREATE INDEX opt_in_requests_contact ON opt_in_requests(contact_id);
    `,
    down: `
      DROP TABLE opt_in_requests;
    `,
  },
  {
    version: 40,
    name: 'audit_erasure',
    up: `
      -- The activity log still only grows. The one change allowed is erasing a person (privacy
      -- law): an entry's details may become exactly {"erased":true}; who, what, when and the
      -- summary stay as they were.
      DROP TRIGGER audit_log_no_update;
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
      WHEN NEW.id IS NOT OLD.id OR NEW.at IS NOT OLD.at OR NEW.actor_kind IS NOT OLD.actor_kind
        OR NEW.actor_id IS NOT OLD.actor_id OR NEW.actor_name IS NOT OLD.actor_name
        OR NEW.action IS NOT OLD.action OR NEW.object_type IS NOT OLD.object_type
        OR NEW.object_id IS NOT OLD.object_id OR NEW.summary IS NOT OLD.summary
        OR NEW.details IS NOT '{"erased":true}'
      BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;
    `,
    down: `
      DROP TRIGGER audit_log_no_update;
      CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'the activity log cannot be changed'); END;
    `,
  },
  {
    version: 41,
    name: 'two_step_sign_in',
    up: `
      -- Two-step sign-in with an authenticator app. The secret is set when setting up starts;
      -- two_step_on_at is set once a first code confirms it. The last code's 30-second step
      -- stops the same code being used twice. Recovery codes are kept only as hashes (JSON).
      ALTER TABLE users ADD COLUMN two_step_secret TEXT;
      ALTER TABLE users ADD COLUMN two_step_on_at TEXT;
      ALTER TABLE users ADD COLUMN two_step_used_step INTEGER;
      ALTER TABLE users ADD COLUMN two_step_recovery TEXT CHECK (two_step_recovery IS NULL OR json_valid(two_step_recovery));
    `,
    down: `
      ALTER TABLE users DROP COLUMN two_step_recovery;
      ALTER TABLE users DROP COLUMN two_step_used_step;
      ALTER TABLE users DROP COLUMN two_step_on_at;
      ALTER TABLE users DROP COLUMN two_step_secret;
    `,
  },
  {
    version: 42,
    name: 'outgoing_webhooks',
    up: `
      -- Outgoing webhooks: SAM posts matching events to another app's address, signed with
      -- the hook's secret. Each try is one row in the delivery log (the last 100 are kept).
      -- The log keeps only the answer's status code, never the body sent or received.
      CREATE TABLE outgoing_webhooks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        url TEXT NOT NULL,
        events TEXT NOT NULL CHECK (json_valid(events)),
        secret TEXT NOT NULL,
        failures_in_row INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        disabled_at TEXT,
        disabled_reason TEXT
      ) STRICT;
      CREATE TABLE webhook_deliveries (
        id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES outgoing_webhooks(id) ON DELETE CASCADE,
        event_id TEXT,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'cancelled')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        response_status INTEGER,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX webhook_deliveries_due ON webhook_deliveries(status, next_attempt_at);
      CREATE INDEX webhook_deliveries_hook ON webhook_deliveries(webhook_id, id);
    `,
    down: `
      DROP TABLE webhook_deliveries;
      DROP TABLE outgoing_webhooks;
    `,
  },
  {
    version: 43,
    name: 'exchange_rates',
    up: `
      -- Dated exchange rates, Salesforce style: how many of \`currency\` make one unit of the
      -- business's home currency, from \`day\` until the next rate. Money stays stored in each
      -- record's own currency; reports convert with the rate in effect on the record's date.
      CREATE TABLE exchange_rates (
        currency TEXT NOT NULL CHECK (length(currency) = 3 AND currency = upper(currency)),
        day TEXT NOT NULL,
        rate REAL NOT NULL CHECK (rate > 0),
        source TEXT NOT NULL CHECK (source IN ('manual', 'fetched')),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (currency, day)
      ) STRICT;
    `,
    down: 'DROP TABLE exchange_rates;',
  },
  {
    version: 44,
    name: 'equipment',
    up: `
      -- Equipment a customer has (like Halo's assets): a laptop, a server, a software licence.
      -- renews_on is when its warranty or licence runs out. A ticket can be about one item.
      CREATE TABLE assets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        kind TEXT NOT NULL DEFAULT 'other',
        serial TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'in_repair', 'retired')),
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        purchased_on TEXT,
        renews_on TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX assets_company ON assets(company_id);
      CREATE INDEX assets_contact ON assets(contact_id);
      CREATE INDEX assets_renews ON assets(renews_on);
      ALTER TABLE tickets ADD COLUMN asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL;
      CREATE INDEX tickets_asset ON tickets(asset_id);
    `,
    down: `
      DROP INDEX tickets_asset;
      ALTER TABLE tickets DROP COLUMN asset_id;
      DROP TABLE assets;
    `,
  },
  {
    version: 45,
    name: 'time_tracking',
    up: `
      -- Time worked for customers (on a ticket, a deal or just a company). Billable time is
      -- drawn from the company's prepaid hours first (oldest block first); what is left is
      -- billed once: invoice_id is set when it goes on an invoice, and it can't change after.
      CREATE TABLE time_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        minutes INTEGER NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
        note TEXT,
        billable INTEGER NOT NULL CHECK (billable IN (0, 1)),
        work_date TEXT NOT NULL,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX time_entries_user_date ON time_entries(user_id, work_date);
      CREATE INDEX time_entries_company ON time_entries(company_id, work_date);
      CREATE INDEX time_entries_ticket ON time_entries(ticket_id);
      CREATE INDEX time_entries_deal ON time_entries(deal_id);
      CREATE INDEX time_entries_invoice ON time_entries(invoice_id);
      -- Prepaid support hours a company bought.
      CREATE TABLE hour_blocks (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        minutes INTEGER NOT NULL CHECK (minutes > 0),
        starts_on TEXT NOT NULL,
        expires_on TEXT CHECK (expires_on IS NULL OR expires_on >= starts_on),
        note TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX hour_blocks_company ON hour_blocks(company_id, starts_on);
      -- How many minutes of each time entry came out of which block.
      CREATE TABLE hour_block_uses (
        block_id TEXT NOT NULL REFERENCES hour_blocks(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        minutes INTEGER NOT NULL CHECK (minutes > 0),
        PRIMARY KEY (block_id, entry_id)
      ) STRICT;
      CREATE INDEX hour_block_uses_entry ON hour_block_uses(entry_id);
    `,
    down: `
      DROP TABLE hour_block_uses;
      DROP TABLE hour_blocks;
      DROP TABLE time_entries;
    `,
  },
  {
    version: 46,
    name: 'record_changes',
    up: `
      -- Field history for contacts, companies and deals: one row per field that changed, with
      -- the old and new value as JSON. changed_by is a user id, or 'ai', 'automation',
      -- 'import' or 'system'; changed_by_name keeps the name shown at the time.
      CREATE TABLE record_changes (
        id TEXT PRIMARY KEY,
        record_type TEXT NOT NULL CHECK (record_type IN ('contact', 'company', 'deal')),
        record_id TEXT NOT NULL,
        field TEXT NOT NULL,
        old_value TEXT CHECK (old_value IS NULL OR json_valid(old_value)),
        new_value TEXT CHECK (new_value IS NULL OR json_valid(new_value)),
        changed_by TEXT NOT NULL,
        changed_by_name TEXT,
        changed_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX record_changes_record ON record_changes(record_type, record_id, id);
    `,
    down: `
      DROP TABLE record_changes;
    `,
  },
  {
    version: 47,
    name: 'quote_approvals',
    up: `
      -- Discount approvals: when the workspace rule says a quote needs a manager's yes, it
      -- can't be sent until approved. Changing the lines clears the approval.
      ALTER TABLE quotes ADD COLUMN approval_status TEXT
        CHECK (approval_status IS NULL OR approval_status IN ('pending', 'approved', 'rejected'));
      ALTER TABLE quotes ADD COLUMN approval_requested_by TEXT;
      ALTER TABLE quotes ADD COLUMN approval_requested_at TEXT;
      ALTER TABLE quotes ADD COLUMN approval_decided_by TEXT;
      ALTER TABLE quotes ADD COLUMN approval_decided_at TEXT;
      ALTER TABLE quotes ADD COLUMN approval_note TEXT;
    `,
    down: `
      ALTER TABLE quotes DROP COLUMN approval_note;
      ALTER TABLE quotes DROP COLUMN approval_decided_at;
      ALTER TABLE quotes DROP COLUMN approval_decided_by;
      ALTER TABLE quotes DROP COLUMN approval_requested_at;
      ALTER TABLE quotes DROP COLUMN approval_requested_by;
      ALTER TABLE quotes DROP COLUMN approval_status;
    `,
  },
  {
    version: 48,
    name: 'email_pictures',
    up: `
      -- Pictures added in the email designer. Sent emails carry them as inline attachments,
      -- so they show without SAM having a public address.
      CREATE TABLE email_pictures (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
        data BLOB NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
    down: `
      DROP TABLE email_pictures;
    `,
  },
  {
    version: 49,
    name: 'sales_goals_lists_views',
    up: `
      -- Monthly sales goals in the home currency; user_id NULL is the whole team's goal.
      CREATE TABLE sales_goals (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        month TEXT NOT NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX sales_goals_one ON sales_goals(coalesce(user_id, ''), month);
      -- Hand-picked lists: a segment whose filter is {"inList": "<its own id>"}.
      CREATE TABLE segment_members (
        segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        added_at TEXT NOT NULL,
        PRIMARY KEY (segment_id, contact_id)
      ) STRICT;
      CREATE INDEX segment_members_contact ON segment_members(contact_id);
      -- Saved views of a screen's list. user_id NULL is shared with the team.
      CREATE TABLE saved_views (
        id TEXT PRIMARY KEY,
        screen TEXT NOT NULL CHECK (screen IN ('deals', 'tickets')),
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        settings TEXT NOT NULL CHECK (json_valid(settings)),
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      ) STRICT;
      -- A calculated field: a number field whose value comes from this formula.
      ALTER TABLE custom_field_defs ADD COLUMN formula TEXT;
    `,
    down: `
      ALTER TABLE custom_field_defs DROP COLUMN formula;
      DROP TABLE saved_views;
      DROP TABLE segment_members;
      DROP TABLE sales_goals;
    `,
  },
  {
    version: 50,
    name: 'projects',
    up: `
      -- A job for a customer, made of tasks.
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        details TEXT,
        status TEXT NOT NULL CHECK (status IN ('planned', 'active', 'on_hold', 'done')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        starts_on TEXT,
        due_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        done_at TEXT
      ) STRICT;
      CREATE INDEX projects_status ON projects(status, due_on);
      ALTER TABLE tasks ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
      CREATE INDEX tasks_project ON tasks(project_id);
    `,
    down: `
      DROP INDEX tasks_project;
      ALTER TABLE tasks DROP COLUMN project_id;
      DROP TABLE projects;
    `,
  },
  {
    version: 51,
    name: 'ticket_templates_repeats_links',
    up: `
      CREATE TABLE ticket_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        subject TEXT NOT NULL,
        body TEXT,
        priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
        assignee TEXT,
        tags TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
        steps TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      -- Checklist steps on one ticket.
      CREATE TABLE ticket_steps (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        text TEXT NOT NULL CHECK (length(trim(text)) > 0),
        position INTEGER NOT NULL,
        done_at TEXT,
        done_by TEXT
      ) STRICT;
      CREATE INDEX ticket_steps_ticket ON ticket_steps(ticket_id, position);
      -- Tickets that open themselves on a schedule, from a template.
      CREATE TABLE recurring_tickets (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL REFERENCES ticket_templates(id) ON DELETE CASCADE,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        every TEXT NOT NULL CHECK (every IN ('week', 'month', 'quarter', 'year')),
        anchor_day INTEGER NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
        next_on TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX recurring_tickets_due ON recurring_tickets(paused, next_on);
      -- The main problem this ticket is one report of.
      ALTER TABLE tickets ADD COLUMN problem_id TEXT REFERENCES tickets(id) ON DELETE SET NULL;
      CREATE INDEX tickets_problem ON tickets(problem_id);
    `,
    down: `
      DROP INDEX tickets_problem;
      ALTER TABLE tickets DROP COLUMN problem_id;
      DROP TABLE recurring_tickets;
      DROP TABLE ticket_steps;
      DROP TABLE ticket_templates;
    `,
  },
  {
    version: 52,
    name: 'step_items',
    up: `
      -- "Repeat for each item": which items a step has finished, so a retry carries on
      -- where it stopped instead of doing them twice.
      CREATE TABLE step_items (
        enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        item_index INTEGER NOT NULL,
        done_at TEXT NOT NULL,
        PRIMARY KEY (enrollment_id, node_id, item_index)
      ) STRICT;
    `,
    down: `
      DROP TABLE step_items;
    `,
  },
  {
    version: 53,
    name: 'marketing_extras',
    up: `
      -- An admin's yes before marketing emails are sent and landing pages go live.
      ALTER TABLE email_templates ADD COLUMN approval_status TEXT CHECK (approval_status IN ('pending', 'approved', 'rejected'));
      ALTER TABLE email_templates ADD COLUMN approval_requested_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE email_templates ADD COLUMN approval_requested_at TEXT;
      ALTER TABLE email_templates ADD COLUMN approval_decided_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE email_templates ADD COLUMN approval_decided_at TEXT;
      ALTER TABLE email_templates ADD COLUMN approval_note TEXT;
      ALTER TABLE landing_pages ADD COLUMN approval_status TEXT CHECK (approval_status IN ('pending', 'approved', 'rejected'));
      ALTER TABLE landing_pages ADD COLUMN approval_requested_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE landing_pages ADD COLUMN approval_requested_at TEXT;
      ALTER TABLE landing_pages ADD COLUMN approval_decided_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE landing_pages ADD COLUMN approval_decided_at TEXT;
      ALTER TABLE landing_pages ADD COLUMN approval_note TEXT;
      -- Other subject lines an admin sent this email with, as a JSON list.
      ALTER TABLE email_templates ADD COLUMN approved_subjects TEXT;
      -- The page as it was approved (JSON). It stays live while newer edits wait for a yes.
      ALTER TABLE landing_pages ADD COLUMN approved_content TEXT;

      -- A second version of a landing page, shown to half of its visitors.
      CREATE TABLE page_tests (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES landing_pages(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        blocks TEXT NOT NULL,
        views_a INTEGER NOT NULL DEFAULT 0,
        views_b INTEGER NOT NULL DEFAULT 0,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        kept TEXT CHECK (kept IN ('a', 'b'))
      ) STRICT;
      CREATE UNIQUE INDEX page_tests_running ON page_tests(page_id) WHERE ended_at IS NULL;

      -- Events people sign up for ("events" is the timeline, so these are gatherings).
      CREATE TABLE gatherings (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        starts_at TEXT NOT NULL,
        ends_at TEXT,
        place TEXT,
        online_url TEXT,
        places INTEGER CHECK (places > 0),
        details TEXT,
        form_id TEXT REFERENCES forms(id) ON DELETE SET NULL,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX gatherings_form ON gatherings(form_id) WHERE form_id IS NOT NULL;
      CREATE TABLE gathering_guests (
        gathering_id TEXT NOT NULL REFERENCES gatherings(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('invited', 'coming', 'waiting', 'came', 'missed')),
        added_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (gathering_id, contact_id)
      ) STRICT;
      CREATE INDEX gathering_guests_contact ON gathering_guests(contact_id);
    `,
    down: `
      DROP TABLE gathering_guests;
      DROP TABLE gatherings;
      DROP TABLE page_tests;
      ALTER TABLE landing_pages DROP COLUMN approved_content;
      ALTER TABLE email_templates DROP COLUMN approved_subjects;
      ALTER TABLE landing_pages DROP COLUMN approval_note;
      ALTER TABLE landing_pages DROP COLUMN approval_decided_at;
      ALTER TABLE landing_pages DROP COLUMN approval_decided_by;
      ALTER TABLE landing_pages DROP COLUMN approval_requested_at;
      ALTER TABLE landing_pages DROP COLUMN approval_requested_by;
      ALTER TABLE landing_pages DROP COLUMN approval_status;
      ALTER TABLE email_templates DROP COLUMN approval_note;
      ALTER TABLE email_templates DROP COLUMN approval_decided_at;
      ALTER TABLE email_templates DROP COLUMN approval_decided_by;
      ALTER TABLE email_templates DROP COLUMN approval_requested_at;
      ALTER TABLE email_templates DROP COLUMN approval_requested_by;
      ALTER TABLE email_templates DROP COLUMN approval_status;
    `,
  },
  {
    version: 54,
    name: 'sales_extras',
    up: `
      -- Where a company or person is, and how big a company is (territories match on these).
      ALTER TABLE companies ADD COLUMN country TEXT;
      ALTER TABLE companies ADD COLUMN region TEXT;
      ALTER TABLE companies ADD COLUMN postcode TEXT;
      ALTER TABLE companies ADD COLUMN employees INTEGER CHECK (employees >= 0);
      ALTER TABLE contacts ADD COLUMN country TEXT;
      ALTER TABLE contacts ADD COLUMN region TEXT;
      ALTER TABLE contacts ADD COLUMN postcode TEXT;

      -- Named lists of prices; a company can have one. Each price counts from a quantity up.
      CREATE TABLE price_lists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        currency TEXT NOT NULL CHECK (length(currency) = 3),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE price_list_prices (
        list_id TEXT NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        min_quantity REAL NOT NULL CHECK (min_quantity >= 0),
        unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
        PRIMARY KEY (list_id, product_id, min_quantity)
      ) STRICT;
      CREATE INDEX price_list_prices_product ON price_list_prices(product_id);
      ALTER TABLE companies ADD COLUMN price_list_id TEXT REFERENCES price_lists(id) ON DELETE SET NULL;
      CREATE INDEX companies_price_list ON companies(price_list_id);

      -- Credit notes never change after they are made, so the lines are kept as JSON.
      CREATE TABLE credit_notes (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        invoice_id TEXT NOT NULL REFERENCES invoices(id),
        reason TEXT,
        currency TEXT NOT NULL,
        issue_date TEXT NOT NULL,
        lines TEXT NOT NULL CHECK (json_valid(lines)),
        subtotal_cents INTEGER NOT NULL,
        discount_cents INTEGER NOT NULL,
        tax_cents INTEGER NOT NULL,
        total_cents INTEGER NOT NULL CHECK (total_cents > 0),
        -- The part that was already paid, so it is due back to the customer.
        refund_cents INTEGER NOT NULL CHECK (refund_cents >= 0),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX credit_notes_invoice ON credit_notes(invoice_id);
      -- The sum of an invoice's credit notes, kept like paid_cents.
      ALTER TABLE invoices ADD COLUMN credited_cents INTEGER NOT NULL DEFAULT 0 CHECK (credited_cents >= 0);

      -- What a customer ordered by accepting a quote, delivered and invoiced in parts.
      CREATE TABLE sales_orders (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        currency TEXT NOT NULL,
        notes TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX sales_orders_contact ON sales_orders(contact_id);
      CREATE INDEX sales_orders_company ON sales_orders(company_id);
      CREATE INDEX sales_orders_deal ON sales_orders(deal_id);
      CREATE TABLE sales_order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        description TEXT,
        quantity REAL NOT NULL CHECK (quantity > 0),
        delivered REAL NOT NULL DEFAULT 0 CHECK (delivered >= 0 AND delivered <= quantity),
        unit_price_cents INTEGER NOT NULL,
        discount_bp INTEGER NOT NULL,
        tax_rate_bp INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX sales_order_lines_order ON sales_order_lines(order_id, position);
      -- How much of each order line is on which invoice. Deleting a draft frees it again.
      CREATE TABLE order_line_invoices (
        order_line_id TEXT NOT NULL REFERENCES sales_order_lines(id) ON DELETE CASCADE,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        quantity REAL NOT NULL CHECK (quantity > 0),
        PRIMARY KEY (order_line_id, invoice_id)
      ) STRICT;
      CREATE INDEX order_line_invoices_invoice ON order_line_invoices(invoice_id);

      -- Who shares the credit for a deal. No rows: all of it goes to the owner.
      CREATE TABLE deal_splits (
        deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id),
        percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 100),
        PRIMARY KEY (deal_id, user_id)
      ) STRICT;

      -- Who looks after which customers; the first one that fits wins.
      CREATE TABLE territories (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        position INTEGER NOT NULL,
        owner_id TEXT NOT NULL REFERENCES users(id),
        rules TEXT NOT NULL CHECK (json_valid(rules)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE territories;
      DROP TABLE deal_splits;
      DROP TABLE order_line_invoices;
      DROP TABLE sales_order_lines;
      DROP TABLE sales_orders;
      ALTER TABLE invoices DROP COLUMN credited_cents;
      DROP TABLE credit_notes;
      DROP INDEX companies_price_list;
      ALTER TABLE companies DROP COLUMN price_list_id;
      DROP TABLE price_list_prices;
      DROP TABLE price_lists;
      ALTER TABLE contacts DROP COLUMN postcode;
      ALTER TABLE contacts DROP COLUMN region;
      ALTER TABLE contacts DROP COLUMN country;
      ALTER TABLE companies DROP COLUMN employees;
      ALTER TABLE companies DROP COLUMN postcode;
      ALTER TABLE companies DROP COLUMN region;
      ALTER TABLE companies DROP COLUMN country;
    `,
  },
  {
    version: 55,
    name: 'service_extras',
    up: `
      -- Service contracts: support a customer has paid for, per month, quarter, year or in all.
      CREATE TABLE service_contracts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        -- Who it covers: one person, or everyone at the company. Kept even if the person is erased.
        covers TEXT NOT NULL CHECK (covers IN ('person', 'company')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        starts_on TEXT NOT NULL,
        ends_on TEXT,
        unit TEXT NOT NULL CHECK (unit IN ('hours', 'tickets')),
        -- Minutes for an hours contract, else a number of tickets.
        included INTEGER NOT NULL CHECK (included > 0),
        period TEXT NOT NULL CHECK (period IN ('month', 'quarter', 'year', 'whole')),
        recurring_invoice_id TEXT REFERENCES recurring_invoices(id) ON DELETE SET NULL,
        product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX service_contracts_company ON service_contracts(company_id);
      CREATE INDEX service_contracts_contact ON service_contracts(contact_id);
      -- Minutes of logged time a contract pays for (like hour_block_uses).
      CREATE TABLE contract_uses (
        contract_id TEXT NOT NULL REFERENCES service_contracts(id) ON DELETE CASCADE,
        entry_id TEXT NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
        minutes INTEGER NOT NULL CHECK (minutes > 0),
        PRIMARY KEY (contract_id, entry_id)
      ) STRICT;
      CREATE INDEX contract_uses_entry ON contract_uses(entry_id);

      CREATE TABLE suppliers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        email TEXT,
        phone TEXT,
        website TEXT,
        notes TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      ALTER TABLE products ADD COLUMN stock_tracked INTEGER NOT NULL DEFAULT 0 CHECK (stock_tracked IN (0, 1));
      ALTER TABLE products ADD COLUMN stock_low_level INTEGER CHECK (stock_low_level >= 0);
      CREATE TABLE purchase_orders (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        supplier_id TEXT NOT NULL REFERENCES suppliers(id),
        status TEXT NOT NULL CHECK (status IN ('draft', 'ordered', 'part_received', 'received', 'cancelled')),
        currency TEXT NOT NULL,
        expected_on TEXT,
        notes TEXT,
        ordered_at TEXT,
        received_at TEXT,
        cancelled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE purchase_order_lines (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        received INTEGER NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND quantity),
        unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0)
      ) STRICT;
      CREATE INDEX purchase_order_lines_order ON purchase_order_lines(order_id, position);
      -- Stock on hand is the sum of these; nothing else changes it.
      CREATE TABLE stock_movements (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        quantity INTEGER NOT NULL CHECK (quantity <> 0),
        reason TEXT NOT NULL CHECK (reason IN ('received', 'sold', 'returned', 'damaged', 'used', 'counted')),
        note TEXT,
        order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        by_name TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX stock_movements_product ON stock_movements(product_id, created_at);

      CREATE TABLE change_requests (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        reason TEXT NOT NULL,
        risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
        starts_at TEXT,
        ends_at TEXT,
        undo_plan TEXT,
        status TEXT NOT NULL CHECK (status IN ('draft', 'pending', 'approved', 'rejected', 'done', 'failed')),
        requested_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        requested_at TEXT,
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_at TEXT,
        decision_note TEXT,
        outcome_note TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE change_request_tickets (
        change_id TEXT NOT NULL REFERENCES change_requests(id) ON DELETE CASCADE,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        PRIMARY KEY (change_id, ticket_id)
      ) STRICT;
      CREATE INDEX change_request_tickets_ticket ON change_request_tickets(ticket_id);

      -- The public status page: everything in these three tables may be published.
      CREATE TABLE status_services (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        description TEXT,
        state TEXT NOT NULL CHECK (state IN ('working', 'slow', 'down', 'maintenance')),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE status_incidents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        -- Null: it is about everything.
        service_id TEXT REFERENCES status_services(id) ON DELETE CASCADE,
        started_at TEXT NOT NULL,
        resolved_at TEXT
      ) STRICT;
      CREATE TABLE status_updates (
        id TEXT PRIMARY KEY,
        incident_id TEXT NOT NULL REFERENCES status_incidents(id) ON DELETE CASCADE,
        message TEXT NOT NULL CHECK (length(trim(message)) > 0),
        posted_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX status_updates_incident ON status_updates(incident_id, posted_at);

      CREATE TABLE expenses (
        id TEXT PRIMARY KEY,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        currency TEXT NOT NULL,
        spent_on TEXT NOT NULL,
        category TEXT NOT NULL CHECK (length(trim(category)) > 0),
        supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        note TEXT,
        billable INTEGER NOT NULL CHECK (billable IN (0, 1)),
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX expenses_spent ON expenses(spent_on);
      CREATE INDEX expenses_project ON expenses(project_id);
      CREATE INDEX expenses_company ON expenses(company_id);

      -- Private links to a file, and each time someone opened it.
      CREATE TABLE file_links (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        turned_off_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX file_links_file ON file_links(file_id);
      CREATE TABLE file_link_opens (
        -- The relay's item key, so collecting the same open twice counts it once.
        key TEXT PRIMARY KEY,
        link_id TEXT NOT NULL REFERENCES file_links(id) ON DELETE CASCADE,
        opened_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX file_link_opens_link ON file_link_opens(link_id, opened_at);
    `,
    down: `
      DROP TABLE file_link_opens;
      DROP TABLE file_links;
      DROP TABLE expenses;
      DROP TABLE status_updates;
      DROP TABLE status_incidents;
      DROP TABLE status_services;
      DROP TABLE change_request_tickets;
      DROP TABLE change_requests;
      DROP TABLE stock_movements;
      DROP TABLE purchase_order_lines;
      DROP TABLE purchase_orders;
      ALTER TABLE products DROP COLUMN stock_low_level;
      ALTER TABLE products DROP COLUMN stock_tracked;
      DROP TABLE suppliers;
      DROP TABLE contract_uses;
      DROP TABLE service_contracts;
    `,
  },
  {
    version: 56,
    name: 'automation_extras',
    up: `
      -- Small tables the user makes, which automation steps look things up in. "vals" holds
      -- a row's cells by column key.
      CREATE TABLE lookup_tables (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        columns TEXT NOT NULL CHECK (json_valid(columns)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE lookup_rows (
        id TEXT PRIMARY KEY,
        table_id TEXT NOT NULL REFERENCES lookup_tables(id) ON DELETE CASCADE,
        vals TEXT NOT NULL CHECK (json_valid(vals)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX lookup_rows_table ON lookup_rows(table_id, id);

      -- Texts used in many places as {{shared.<name>}} and changed in one.
      CREATE TABLE shared_values (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- RSS and Atom feeds that start automations: how the last check went, and every item
      -- seen, so each one starts the automation once. "due" items have not started it yet.
      CREATE TABLE feed_checks (
        workflow_id TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        ready INTEGER NOT NULL CHECK (ready IN (0, 1)),
        error TEXT
      ) STRICT;
      CREATE TABLE feed_items (
        id INTEGER PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES feed_checks(workflow_id) ON DELETE CASCADE,
        item_key TEXT NOT NULL,
        due INTEGER NOT NULL CHECK (due IN (0, 1)),
        item TEXT NOT NULL CHECK (json_valid(item)),
        seen_at TEXT NOT NULL,
        UNIQUE (workflow_id, item_key)
      ) STRICT;
      CREATE INDEX feed_items_due ON feed_items(workflow_id, id) WHERE due = 1;

      -- Files the AI can answer from, cut into passages that are searched like help articles.
      CREATE TABLE knowledge_files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        audience TEXT NOT NULL CHECK (audience IN ('team', 'customers')),
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE knowledge_passages (
        id INTEGER PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES knowledge_files(id) ON DELETE CASCADE,
        body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX knowledge_passages_file ON knowledge_passages(file_id);
      CREATE VIRTUAL TABLE knowledge_fts USING fts5(
        body, content='knowledge_passages', content_rowid='id', tokenize='porter unicode61'
      );
      CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge_passages BEGIN
        INSERT INTO knowledge_fts(rowid, body) VALUES (new.id, new.body);
      END;
      CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge_passages BEGIN
        INSERT INTO knowledge_fts(knowledge_fts, rowid, body) VALUES ('delete', old.id, old.body);
      END;
    `,
    down: `
      DROP TRIGGER knowledge_ad;
      DROP TRIGGER knowledge_ai;
      DROP TABLE knowledge_fts;
      DROP TABLE knowledge_passages;
      DROP TABLE knowledge_files;
      DROP TABLE feed_items;
      DROP TABLE feed_checks;
      DROP TABLE shared_values;
      DROP TABLE lookup_rows;
      DROP TABLE lookup_tables;
    `,
  },
  {
    version: 57,
    name: 'email_extras',
    up: `
      -- A person's other email addresses; the main one stays in contacts.email. No address is
      -- on two people (contacts.ts checks both tables). "marketing" marks the one that gets
      -- marketing email instead of the main address.
      CREATE TABLE contact_emails (
        address TEXT PRIMARY KEY CHECK (address = lower(trim(address)) AND address <> ''),
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        label TEXT NOT NULL CHECK (label IN ('work', 'home', 'other')),
        marketing INTEGER NOT NULL DEFAULT 0 CHECK (marketing IN (0, 1)),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX contact_emails_contact ON contact_emails(contact_id);
      CREATE UNIQUE INDEX contact_emails_marketing ON contact_emails(contact_id) WHERE marketing = 1;
      -- What kind of address the main one is.
      ALTER TABLE contacts ADD COLUMN email_label TEXT CHECK (email_label IN ('work', 'home', 'other'));

      -- Who else got a one-to-one email (lists of addresses), and the names of its files.
      ALTER TABLE messages ADD COLUMN cc TEXT CHECK (json_valid(cc));
      ALTER TABLE messages ADD COLUMN bcc TEXT CHECK (json_valid(bcc));
      ALTER TABLE messages ADD COLUMN attachments TEXT CHECK (json_valid(attachments));

      -- Files that go with every send of an email. The bytes are in the workspace's files folder.
      CREATE TABLE template_files (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL REFERENCES email_templates(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        stored_as TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX template_files_template ON template_files(template_id);

      -- Each team member's own ending for the emails they send to one person.
      ALTER TABLE users ADD COLUMN email_signature TEXT;

      -- The address typed on the form, which is the one that must confirm.
      ALTER TABLE opt_in_requests ADD COLUMN email TEXT;
    `,
    down: `
      ALTER TABLE opt_in_requests DROP COLUMN email;
      ALTER TABLE users DROP COLUMN email_signature;
      DROP TABLE template_files;
      ALTER TABLE messages DROP COLUMN attachments;
      ALTER TABLE messages DROP COLUMN bcc;
      ALTER TABLE messages DROP COLUMN cc;
      ALTER TABLE contacts DROP COLUMN email_label;
      DROP TABLE contact_emails;
    `,
  },
  {
    version: 58,
    name: 'data_care',
    up: `
      -- Which AI made the record (and who approved it), or NULL when people made it.
      ALTER TABLE contacts ADD COLUMN made_by_ai TEXT;
      ALTER TABLE companies ADD COLUMN made_by_ai TEXT;
      ALTER TABLE deals ADD COLUMN made_by_ai TEXT;
      ALTER TABLE tasks ADD COLUMN made_by_ai TEXT;
      ALTER TABLE tickets ADD COLUMN made_by_ai TEXT;
      ALTER TABLE contacts ADD COLUMN labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels));
      ALTER TABLE companies ADD COLUMN labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels));
      ALTER TABLE deals ADD COLUMN labels TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(labels));
      -- "What did the AI change in this period" for the undo screen.
      CREATE INDEX record_changes_by ON record_changes(changed_by, changed_at);
      -- What the AI made before now is known from the activity log and the approved changes.
      CREATE TEMP TABLE ai_made AS
        SELECT json_extract(details, '$.tool') AS tool, json_extract(details, '$.result') AS id
          FROM audit_log WHERE action = 'ai_change.applied'
        UNION
        SELECT tool, json_extract(result, '$') FROM pending_changes
          WHERE status = 'applied' AND json_valid(result);
      UPDATE contacts SET made_by_ai = 'AI'
        WHERE source = 'assistant' OR id IN (SELECT id FROM ai_made WHERE tool = 'create_contact');
      UPDATE deals SET made_by_ai = 'AI' WHERE id IN (SELECT id FROM ai_made WHERE tool = 'create_deal');
      UPDATE tasks SET made_by_ai = 'AI' WHERE id IN (SELECT id FROM ai_made WHERE tool = 'create_task');
      UPDATE tickets SET made_by_ai = 'AI'
        WHERE id IN (SELECT id FROM ai_made WHERE tool = 'create_ticket');
      DROP TABLE ai_made;
    `,
    down: `
      DROP INDEX record_changes_by;
      ALTER TABLE deals DROP COLUMN labels;
      ALTER TABLE companies DROP COLUMN labels;
      ALTER TABLE contacts DROP COLUMN labels;
      ALTER TABLE tickets DROP COLUMN made_by_ai;
      ALTER TABLE tasks DROP COLUMN made_by_ai;
      ALTER TABLE deals DROP COLUMN made_by_ai;
      ALTER TABLE companies DROP COLUMN made_by_ai;
      ALTER TABLE contacts DROP COLUMN made_by_ai;
    `,
  },
  {
    version: 59,
    name: 'money_extras',
    up: `
      -- What a product costs to buy, in the product's own currency; null means not known.
      ALTER TABLE products ADD COLUMN cost_cents INTEGER CHECK (cost_cents >= 0);
      -- The buying cost when an invoice was issued, in the invoice's currency.
      CREATE TABLE invoice_costs (
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        unit_cost_cents INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
        PRIMARY KEY (invoice_id, product_id)
      ) STRICT;

      -- Set when issuing, voiding or crediting an invoice moved the stock.
      ALTER TABLE stock_movements ADD COLUMN invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL;
      CREATE INDEX stock_movements_invoice ON stock_movements(invoice_id);
      ALTER TABLE credit_notes ADD COLUMN restocked INTEGER NOT NULL DEFAULT 0 CHECK (restocked IN (0, 1));

      -- Quote lines the customer picks: extras, and "choose one" groups (packages).
      ALTER TABLE line_items ADD COLUMN optional INTEGER NOT NULL DEFAULT 0 CHECK (optional IN (0, 1));
      ALTER TABLE line_items ADD COLUMN picked INTEGER NOT NULL DEFAULT 1 CHECK (picked IN (0, 1));
      ALTER TABLE line_items ADD COLUMN choice_group TEXT;
      -- The first time the customer opened the quote's page.
      ALTER TABLE quotes ADD COLUMN opened_at TEXT;

      CREATE TABLE quote_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        title TEXT NOT NULL,
        currency TEXT NOT NULL,
        valid_days INTEGER NOT NULL CHECK (valid_days BETWEEN 0 AND 365),
        notes TEXT,
        lines TEXT NOT NULL CHECK (json_valid(lines)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- A quote or an order invoiced in stages, such as 30% now and 70% on completion.
      CREATE TABLE payment_stages (
        id TEXT PRIMARY KEY,
        quote_id TEXT REFERENCES quotes(id) ON DELETE CASCADE,
        order_id TEXT REFERENCES sales_orders(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        share_bp INTEGER NOT NULL CHECK (share_bp BETWEEN 1 AND 10000),
        invoice_id TEXT UNIQUE REFERENCES invoices(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        CHECK ((quote_id IS NULL) <> (order_id IS NULL))
      ) STRICT;
      CREATE INDEX payment_stages_quote ON payment_stages(quote_id, position);
      CREATE INDEX payment_stages_order ON payment_stages(order_id, position);

      -- One row for each overdue period that was charged for, so it is never charged twice.
      CREATE TABLE late_fees (
        id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        period INTEGER NOT NULL CHECK (period >= 0),
        charge_invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        created_at TEXT NOT NULL,
        UNIQUE (invoice_id, period)
      ) STRICT;
      CREATE INDEX late_fees_charge ON late_fees(charge_invoice_id);

      -- The next deal SAM makes by itself: after a deal is won, or before a contract ends.
      CREATE TABLE deal_renewals (
        id TEXT PRIMARY KEY,
        deal_id TEXT UNIQUE REFERENCES deals(id) ON DELETE CASCADE,
        contract_id TEXT UNIQUE REFERENCES service_contracts(id) ON DELETE CASCADE,
        months INTEGER CHECK (months BETWEEN 1 AND 120),
        on_date TEXT,
        days_before INTEGER CHECK (days_before BETWEEN 0 AND 365),
        -- The date it was last made for, and the deal that came of it.
        made_for TEXT,
        made_deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (
          (deal_id IS NOT NULL AND contract_id IS NULL AND days_before IS NULL
            AND (months IS NULL) <> (on_date IS NULL))
          OR (contract_id IS NOT NULL AND deal_id IS NULL AND days_before IS NOT NULL
            AND months IS NULL AND on_date IS NULL)
        )
      ) STRICT;

      -- Money sent back to a card through Stripe. The id is Stripe's idempotency key.
      CREATE TABLE refunds (
        id TEXT PRIMARY KEY,
        payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        status TEXT NOT NULL CHECK (status IN ('sending', 'done', 'failed')),
        stripe_id TEXT UNIQUE,
        reason TEXT,
        problem TEXT,
        by_name TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX refunds_payment ON refunds(payment_id);
      -- Only one at a time, so two clicks can't both go out.
      CREATE UNIQUE INDEX refunds_sending ON refunds(payment_id) WHERE status = 'sending';
    `,
    down: `
      DROP TABLE refunds;
      DROP TABLE deal_renewals;
      DROP TABLE late_fees;
      DROP TABLE payment_stages;
      DROP TABLE quote_templates;
      ALTER TABLE quotes DROP COLUMN opened_at;
      ALTER TABLE line_items DROP COLUMN choice_group;
      ALTER TABLE line_items DROP COLUMN picked;
      ALTER TABLE line_items DROP COLUMN optional;
      ALTER TABLE credit_notes DROP COLUMN restocked;
      DROP INDEX stock_movements_invoice;
      ALTER TABLE stock_movements DROP COLUMN invoice_id;
      DROP TABLE invoice_costs;
      ALTER TABLE products DROP COLUMN cost_cents;
    `,
  },
  {
    version: 60,
    name: 'forms_and_bookings_extras',
    up: `
      -- Email addresses and whole domains whose form entries wait for a person.
      CREATE TABLE blocked_senders (
        address TEXT PRIMARY KEY CHECK (address = lower(trim(address)) AND address <> ''),
        created_at TEXT NOT NULL
      ) STRICT;
      -- Form entries that did not go straight in: nothing sent to the business is dropped, a
      -- person adds each one or throws it away. Once decided, the answers are cleared.
      CREATE TABLE held_entries (
        id TEXT PRIMARY KEY,
        form_id TEXT NOT NULL,
        email TEXT,
        reason TEXT NOT NULL CHECK (reason IN ('blocked', 'closed', 'too_fast', 'incomplete')),
        detail TEXT,
        fields TEXT NOT NULL CHECK (json_valid(fields)),
        source_key TEXT NOT NULL UNIQUE,
        received_at TEXT NOT NULL,
        decision TEXT CHECK (decision IN ('added', 'thrown_away')),
        decided_at TEXT,
        CHECK ((decision IS NULL) = (decided_at IS NULL))
      ) STRICT;
      CREATE INDEX held_entries_waiting ON held_entries(received_at) WHERE decision IS NULL;
      -- Most bookings a day, places in one time (a class), and when and how to remind people.
      ALTER TABLE booking_pages ADD COLUMN daily_limit INTEGER CHECK (daily_limit IS NULL OR daily_limit BETWEEN 1 AND 500);
      ALTER TABLE booking_pages ADD COLUMN capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 500);
      ALTER TABLE booking_pages ADD COLUMN remind_minutes INTEGER CHECK (remind_minutes IS NULL OR remind_minutes BETWEEN 15 AND 20160);
      ALTER TABLE booking_pages ADD COLUMN remind_by TEXT NOT NULL DEFAULT 'email' CHECK (remind_by IN ('email', 'text', 'both'));
      -- The start time the person was last reminded of, so a moved booking is reminded again.
      ALTER TABLE bookings ADD COLUMN reminded_start TEXT;
      ALTER TABLE bookings ADD COLUMN remind_error TEXT;
    `,
    down: `
      ALTER TABLE bookings DROP COLUMN remind_error;
      ALTER TABLE bookings DROP COLUMN reminded_start;
      ALTER TABLE booking_pages DROP COLUMN remind_by;
      ALTER TABLE booking_pages DROP COLUMN remind_minutes;
      ALTER TABLE booking_pages DROP COLUMN capacity;
      ALTER TABLE booking_pages DROP COLUMN daily_limit;
      DROP TABLE held_entries;
      DROP TABLE blocked_senders;
    `,
  },
  {
    version: 61,
    name: 'work_and_reports_extras',
    up: `
      -- Each person's own time zone, and when they are away and who covers for them.
      ALTER TABLE users ADD COLUMN timezone TEXT;
      ALTER TABLE users ADD COLUMN away_from TEXT;
      ALTER TABLE users ADD COLUMN away_until TEXT;
      ALTER TABLE users ADD COLUMN stand_in_id TEXT REFERENCES users(id) ON DELETE SET NULL;

      -- Tasks: who does it, what kind it is, own fields, smaller steps, and what it waits for.
      ALTER TABLE tasks ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE tasks ADD COLUMN type TEXT;
      ALTER TABLE tasks ADD COLUMN custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom));
      ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id) ON DELETE CASCADE;
      CREATE INDEX tasks_parent ON tasks(parent_id);
      CREATE TABLE task_waits (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        waits_for_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        PRIMARY KEY (task_id, waits_for_id),
        CHECK (task_id <> waits_for_id)
      ) STRICT;
      CREATE INDEX task_waits_for ON task_waits(waits_for_id);
      CREATE TABLE project_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        tasks TEXT NOT NULL CHECK (json_valid(tasks)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- Own fields on more kinds of record.
      ALTER TABLE tickets ADD COLUMN custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom));
      ALTER TABLE quotes ADD COLUMN custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom));
      ALTER TABLE invoices ADD COLUMN custom TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(custom));
      CREATE TEMP TABLE field_defs_copy AS SELECT * FROM custom_field_defs;
      DROP TABLE custom_field_defs;
      CREATE TABLE custom_field_defs (
        id TEXT PRIMARY KEY,
        object_type TEXT NOT NULL CHECK (object_type IN (
          'contact', 'company', 'deal', 'task', 'activity', 'ticket', 'quote', 'invoice'
        )),
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean', 'date', 'select')),
        options TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(options)),
        required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
        created_at TEXT NOT NULL,
        formula TEXT,
        UNIQUE (object_type, key)
      ) STRICT;
      INSERT INTO custom_field_defs
        (id, object_type, key, label, type, options, required, created_at, formula)
        SELECT id, object_type, key, label, type, options, required, created_at, formula
        FROM field_defs_copy;
      DROP TABLE field_defs_copy;

      ALTER TABLE deals ADD COLUMN competitor TEXT;
      -- Monthly goals that are a number of things done, not money.
      CREATE TABLE activity_goals (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        month TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('calls', 'meetings', 'tickets')),
        target INTEGER NOT NULL CHECK (target > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX activity_goals_one
        ON activity_goals(coalesce(user_id, ''), month, kind);
      -- Saved reports that are emailed to the team on a schedule.
      CREATE TABLE report_schedules (
        id TEXT PRIMARY KEY,
        report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
        every TEXT NOT NULL CHECK (every IN ('day', 'week', 'month')),
        weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
        day_of_month INTEGER NOT NULL CHECK (day_of_month BETWEEN 1 AND 28),
        at TEXT NOT NULL,
        user_ids TEXT NOT NULL CHECK (json_valid(user_ids)),
        since TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX report_schedules_report ON report_schedules(report_id);
    `,
    down: `
      DROP TABLE report_schedules;
      DROP TABLE activity_goals;
      ALTER TABLE deals DROP COLUMN competitor;
      CREATE TEMP TABLE field_defs_copy AS SELECT * FROM custom_field_defs
        WHERE object_type IN ('contact', 'company', 'deal');
      DROP TABLE custom_field_defs;
      CREATE TABLE custom_field_defs (
        id TEXT PRIMARY KEY,
        object_type TEXT NOT NULL CHECK (object_type IN ('contact', 'company', 'deal')),
        key TEXT NOT NULL,
        label TEXT NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('text', 'number', 'boolean', 'date', 'select')),
        options TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(options)),
        required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
        created_at TEXT NOT NULL,
        UNIQUE (object_type, key)
      ) STRICT;
      ALTER TABLE custom_field_defs ADD COLUMN formula TEXT;
      INSERT INTO custom_field_defs
        (id, object_type, key, label, type, options, required, created_at, formula)
        SELECT id, object_type, key, label, type, options, required, created_at, formula
        FROM field_defs_copy;
      DROP TABLE field_defs_copy;
      ALTER TABLE invoices DROP COLUMN custom;
      ALTER TABLE quotes DROP COLUMN custom;
      ALTER TABLE tickets DROP COLUMN custom;
      DROP TABLE project_templates;
      DROP TABLE task_waits;
      DROP INDEX tasks_parent;
      ALTER TABLE tasks DROP COLUMN parent_id;
      ALTER TABLE tasks DROP COLUMN custom;
      ALTER TABLE tasks DROP COLUMN type;
      ALTER TABLE tasks DROP COLUMN owner_id;
      ALTER TABLE users DROP COLUMN stand_in_id;
      ALTER TABLE users DROP COLUMN away_until;
      ALTER TABLE users DROP COLUMN away_from;
      ALTER TABLE users DROP COLUMN timezone;
    `,
  },
  {
    version: 62,
    name: 'agents',
    up: `
      CREATE TABLE ai_agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        goal TEXT NOT NULL CHECK (length(trim(goal)) > 0),
        tools TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(tools)),
        helpers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(helpers)),
        memory TEXT NOT NULL DEFAULT '',
        max_rounds INTEGER NOT NULL CHECK (max_rounds BETWEEN 1 AND 30),
        max_changes INTEGER NOT NULL CHECK (max_changes BETWEEN 0 AND 50),
        max_minutes INTEGER NOT NULL CHECK (max_minutes BETWEEN 1 AND 60),
        max_records INTEGER NOT NULL CHECK (max_records BETWEEN 1 AND 50),
        schedule TEXT CHECK (schedule IS NULL OR json_valid(schedule)),
        next_run_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ai_agent_runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
        parent_id TEXT REFERENCES ai_agent_runs(id) ON DELETE CASCADE,
        started_by TEXT NOT NULL
          CHECK (started_by IN ('person', 'schedule', 'automation', 'agent')),
        started_by_name TEXT,
        -- The automation step that waits for this run, so the step never starts it twice.
        for_step TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('running', 'done', 'stopped', 'failed')),
        answer TEXT,
        steps TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(steps)),
        started_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX ai_agent_runs_agent ON ai_agent_runs(agent_id, started_at);
      CREATE INDEX ai_agent_runs_parent ON ai_agent_runs(parent_id);
      CREATE UNIQUE INDEX ai_agent_runs_one ON ai_agent_runs(agent_id) WHERE status = 'running';
      CREATE TABLE ai_skills (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        use_when TEXT NOT NULL,
        instructions TEXT NOT NULL CHECK (length(trim(instructions)) > 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ai_tool_rules (
        tool TEXT PRIMARY KEY,
        rule TEXT NOT NULL CHECK (rule IN ('ask', 'allow', 'never')),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE connected_apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        command TEXT,
        args TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(args)),
        url TEXT,
        checked_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        CHECK ((command IS NULL) <> (url IS NULL))
      ) STRICT;
      CREATE TABLE connected_app_tools (
        app_id TEXT NOT NULL REFERENCES connected_apps(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        parameters TEXT NOT NULL CHECK (json_valid(parameters)),
        only_reads INTEGER NOT NULL CHECK (only_reads IN (0, 1)),
        PRIMARY KEY (app_id, name)
      ) STRICT;
    `,
    down: `
      DROP TABLE connected_app_tools;
      DROP TABLE connected_apps;
      DROP TABLE ai_tool_rules;
      DROP TABLE ai_skills;
      DROP TABLE ai_agent_runs;
      DROP TABLE ai_agents;
    `,
  },
  {
    version: 63,
    name: 'ai_chat',
    up: `
      -- Who asked the AI what, and what it answered. Kept only for the time the owner picked.
      CREATE TABLE ai_questions (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        user_name TEXT NOT NULL,
        question TEXT NOT NULL,
        -- Empty when the AI could not answer; "problem" then says why.
        answer TEXT NOT NULL,
        problem TEXT,
        -- What it did, in plain words, with how long each part took.
        work TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(work)),
        -- The changes it prepared, in words (made only if someone then pressed Do it).
        changes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(changes)),
        took_ms INTEGER NOT NULL CHECK (took_ms >= 0),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ai_questions_at ON ai_questions(created_at, id);

      -- The owner's own test questions for the AI, with how the last run went.
      CREATE TABLE ai_tests (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL CHECK (length(trim(question)) > 0),
        expects TEXT NOT NULL CHECK (json_valid(expects)),
        created_at TEXT NOT NULL,
        last_run_at TEXT,
        last_passed INTEGER CHECK (last_passed IN (0, 1)),
        last_missing TEXT CHECK (json_valid(last_missing)),
        last_answer TEXT,
        last_ms INTEGER
      ) STRICT;

      -- Facts and preferences the AI is told each time. Only a person saves one.
      CREATE TABLE ai_memories (
        id TEXT PRIMARY KEY,
        text TEXT NOT NULL UNIQUE CHECK (length(trim(text)) > 0),
        suggested INTEGER NOT NULL DEFAULT 0 CHECK (suggested IN (0, 1)),
        saved_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE ai_memories;
      DROP TABLE ai_tests;
      DROP TABLE ai_questions;
    `,
  },
  {
    version: 64,
    name: 'ai_answers',
    up: `
      -- What a visitor writes in, and the secret that opens files sent to them.
      ALTER TABLE chats ADD COLUMN language TEXT;
      ALTER TABLE chats ADD COLUMN secret TEXT;
      -- From here on a person answers and the AI stays quiet.
      ALTER TABLE chats ADD COLUMN handed_over_at TEXT;
      ALTER TABLE chats ADD COLUMN handed_over_why TEXT
        CHECK (handed_over_why IN ('visitor', 'team', 'ai'));
      -- The message in the team's language, when the visitor writes in another one.
      ALTER TABLE chat_messages ADD COLUMN team_text TEXT;

      CREATE TABLE chat_files (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
        -- Where a visitor's file waits on the relay.
        relay_id TEXT,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
        stored_as TEXT,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'refused')),
        created_at TEXT NOT NULL,
        CHECK ((status = 'ready') = (stored_as IS NOT NULL))
      ) STRICT;
      CREATE INDEX chat_files_waiting ON chat_files(status) WHERE status = 'waiting';

      -- One row for each question the AI looked at.
      CREATE TABLE ai_answers (
        id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL UNIQUE REFERENCES chat_messages(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        answer TEXT,
        team_answer TEXT,
        sources TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources)),
        status TEXT NOT NULL
          CHECK (status IN ('waiting', 'suggested', 'sent', 'dismissed', 'no_article', 'skipped')),
        result TEXT CHECK (result IN ('solved', 'handed_over', 'wrong')),
        reply_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        CHECK (status NOT IN ('suggested', 'sent') OR answer IS NOT NULL)
      ) STRICT;
      CREATE INDEX ai_answers_chat ON ai_answers(chat_id, created_at);
      CREATE INDEX ai_answers_status ON ai_answers(status, created_at);

      -- One help article in other languages.
      CREATE TABLE article_versions (
        article_id TEXT NOT NULL REFERENCES kb_articles(id) ON DELETE CASCADE,
        language TEXT NOT NULL,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        body TEXT NOT NULL,
        -- The article as it was when this version was written; it is out of date once they differ.
        written_for TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (article_id, language)
      ) STRICT;

      -- Every word in the articles and files, to put right what someone mistyped.
      CREATE VIRTUAL TABLE kb_words USING fts5vocab('kb_fts', 'row');
      CREATE VIRTUAL TABLE knowledge_words USING fts5vocab('knowledge_fts', 'row');
    `,
    down: `
      DROP TABLE knowledge_words;
      DROP TABLE kb_words;
      DROP TABLE article_versions;
      DROP TABLE ai_answers;
      DROP TABLE chat_files;
      ALTER TABLE chat_messages DROP COLUMN team_text;
      ALTER TABLE chats DROP COLUMN handed_over_why;
      ALTER TABLE chats DROP COLUMN handed_over_at;
      ALTER TABLE chats DROP COLUMN secret;
      ALTER TABLE chats DROP COLUMN language;
    `,
  },
  {
    version: 65,
    name: 'safety',
    up: `
      -- What each role may do and see. Owners and admins always see everything, so they have
      -- no row. The rows "staff" and "viewer" are SAM's own roles; the rest are the business's.
      CREATE TABLE roles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        permissions TEXT NOT NULL CHECK (json_valid(permissions)),
        sees TEXT NOT NULL DEFAULT 'all' CHECK (sees IN ('own', 'team', 'all')),
        hidden_fields TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(hidden_fields)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES
        ('staff', 'Staff', '["read","write"]', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z'),
        ('viewer', 'Viewer', '["read"]', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z');

      -- Someone with a role of the business's own keeps role = 'viewer', the least there is, so
      -- anything that only knows SAM's own roles gives them too little, never too much.
      ALTER TABLE users ADD COLUMN custom_role_id TEXT REFERENCES roles(id);
      -- Set for one person, it wins over their role's.
      ALTER TABLE users ADD COLUMN sees TEXT CHECK (sees IN ('own', 'team', 'all'));
      ALTER TABLE users ADD COLUMN team TEXT CHECK (length(trim(team)) > 0);

      -- Outside AI apps (Claude, Codex): each has its own key, for one person, that can be stopped.
      CREATE TABLE ai_connections (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX ai_connections_user ON ai_connections(user_id);

      CREATE TABLE passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        credential_id TEXT NOT NULL UNIQUE,
        public_key TEXT NOT NULL CHECK (json_valid(public_key)),
        sign_count INTEGER NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
        created_at TEXT NOT NULL,
        last_used_at TEXT
      ) STRICT;
      CREATE INDEX passkeys_user ON passkeys(user_id);
    `,
    down: `
      DROP TABLE passkeys;
      DROP TABLE ai_connections;
      ALTER TABLE users DROP COLUMN team;
      ALTER TABLE users DROP COLUMN sees;
      ALTER TABLE users DROP COLUMN custom_role_id;
      DROP TABLE roles;
    `,
  },
  {
    version: 66,
    name: 'start_help',
    up: `
      -- Records SAM made up for "See SAM with sample data", so exactly these can be removed.
      CREATE TABLE sample_records (
        kind TEXT NOT NULL CHECK (kind IN (
          'contact', 'company', 'deal', 'task', 'ticket', 'quote', 'invoice', 'product')),
        record_id TEXT NOT NULL,
        PRIMARY KEY (kind, record_id)
      ) STRICT;
      CREATE INDEX sample_records_id ON sample_records (record_id);

      -- "What to do next" on Home: what each person dismissed (no date) or put off (until then).
      CREATE TABLE set_aside_actions (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action_key TEXT NOT NULL,
        until TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, action_key)
      ) STRICT;
    `,
    down: `
      DROP TABLE set_aside_actions;
      DROP TABLE sample_records;
    `,
  },
  {
    version: 67,
    name: 'team_inbox',
    up: `
      -- About each connected mailbox. How to sign in to it is a secret (see secretBox.ts):
      -- "main" is the first one ("mailbox_account"), the others are "mailbox_account:<id>".
      CREATE TABLE mailboxes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        -- Whose email it sends; empty for one of the business or a brand.
        user_id TEXT UNIQUE REFERENCES users(id) ON DELETE SET NULL,
        from_name TEXT,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        -- Email with contacts from this moment on is saved; empty while saving is off.
        save_from TEXT,
        -- When saving was turned on: older email starts as read and done.
        saving_since TEXT,
        created_at TEXT NOT NULL,
        CHECK ((save_from IS NULL) = (saving_since IS NULL))
      ) STRICT;
      CREATE UNIQUE INDEX mailboxes_default ON mailboxes(is_default) WHERE is_default = 1;

      CREATE TABLE mail_conversations (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        -- Where it arrived, so answers leave from there. The mailbox may be gone.
        mailbox_id TEXT,
        subject TEXT NOT NULL,
        assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'done')),
        unread INTEGER NOT NULL DEFAULT 0 CHECK (unread >= 0),
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        last_message_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX mail_conversations_contact ON mail_conversations(contact_id);
      CREATE INDEX mail_conversations_ticket ON mail_conversations(ticket_id);
      CREATE INDEX mail_conversations_list ON mail_conversations(status, last_message_at);

      CREATE TABLE mail_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES mail_conversations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('in', 'out', 'note')),
        -- The Message-ID header: the same email read twice is saved once.
        message_id TEXT UNIQUE,
        -- The emails it answers (In-Reply-To and References).
        refs TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(refs)),
        from_address TEXT NOT NULL,
        to_addresses TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(to_addresses)),
        cc TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(cc)),
        body TEXT NOT NULL,
        -- Names only: the files stay in the mailbox.
        attachments TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachments)),
        -- Who on the team wrote or logged it.
        author TEXT,
        problem TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX mail_messages_conversation ON mail_messages(conversation_id, created_at);

      -- Emails someone sent in to be logged that a person has to look at first.
      CREATE TABLE mail_held (
        id TEXT PRIMARY KEY,
        message_id TEXT UNIQUE,
        reason TEXT NOT NULL CHECK (reason IN ('not_checked', 'no_contact')),
        sender TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('in', 'out')),
        contact_address TEXT,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      -- A sequence started in a colleague's name, and who gets a copy of its emails.
      ALTER TABLE enrollments ADD COLUMN send_as TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE enrollments ADD COLUMN cc TEXT CHECK (json_valid(cc));
    `,
    down: `
      ALTER TABLE enrollments DROP COLUMN cc;
      ALTER TABLE enrollments DROP COLUMN send_as;
      DROP TABLE mail_held;
      DROP TABLE mail_messages;
      DROP TABLE mail_conversations;
      DROP TABLE mailboxes;
    `,
  },
  {
    version: 68,
    name: 'calls_notes',
    up: `
      -- What was said in a call, a meeting or on a visit, as text. The text is written down on
      -- this computer, or typed in.
      CREATE TABLE call_notes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('call', 'meeting', 'visit')),
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        transcript TEXT,
        summary TEXT,
        warning TEXT,
        language TEXT,
        happened_at TEXT NOT NULL,
        event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX call_notes_contact ON call_notes(contact_id);
      CREATE INDEX call_notes_company ON call_notes(company_id);
      CREATE INDEX call_notes_deal ON call_notes(deal_id);

      -- The recording, until it is written down, or for as long as the person keeps it.
      CREATE TABLE call_sounds (
        note_id TEXT PRIMARY KEY REFERENCES call_notes(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        stored_as TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        keep INTEGER NOT NULL CHECK (keep IN (0, 1))
      ) STRICT;

      -- Where a waiting change came from: the call, the email or the check, and the sentence.
      CREATE TABLE ai_suggestions (
        change_id TEXT PRIMARY KEY REFERENCES pending_changes(id) ON DELETE CASCADE,
        origin TEXT NOT NULL CHECK (origin IN ('call', 'email', 'quality', 'progress')),
        note_id TEXT REFERENCES call_notes(id) ON DELETE CASCADE,
        event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE CASCADE,
        field TEXT,
        value TEXT,
        sentence TEXT
      ) STRICT;
      CREATE INDEX ai_suggestions_note ON ai_suggestions(note_id);
      CREATE INDEX ai_suggestions_contact ON ai_suggestions(contact_id);
      CREATE INDEX ai_suggestions_company ON ai_suggestions(company_id);
      CREATE INDEX ai_suggestions_deal ON ai_suggestions(deal_id);

      -- When a deal is ready for a stage, in the owner's own words.
      CREATE TABLE deal_progress_rules (
        stage_id TEXT PRIMARY KEY REFERENCES pipeline_stages(id) ON DELETE CASCADE,
        when_text TEXT NOT NULL CHECK (length(trim(when_text)) > 0),
        automatic INTEGER NOT NULL DEFAULT 0 CHECK (automatic IN (0, 1)),
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE deal_progress_rules;
      DROP TABLE ai_suggestions;
      DROP TABLE call_sounds;
      DROP TABLE call_notes;
    `,
  },
  {
    version: 69,
    name: 'signing_contracts',
    up: `
      -- Written contracts: standard clauses, templates, and one contract with its versions.
      CREATE TABLE contract_clauses (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL COLLATE NOCASE UNIQUE,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE contract_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE,
        sections TEXT NOT NULL CHECK (json_valid(sections)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE written_contracts (
        id TEXT PRIMARY KEY,
        number INTEGER NOT NULL UNIQUE,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'signed', 'declined')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL,
        quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
        -- The support contract it is the paper for; its renewal rule then covers this one too.
        service_contract_id TEXT REFERENCES service_contracts(id) ON DELETE SET NULL,
        version INTEGER NOT NULL CHECK (version >= 1),
        sections TEXT NOT NULL CHECK (json_valid(sections)),
        starts_on TEXT,
        ends_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_written_contracts_contact ON written_contracts (contact_id);
      CREATE INDEX idx_written_contracts_company ON written_contracts (company_id);
      CREATE INDEX idx_written_contracts_deal ON written_contracts (deal_id);
      CREATE TRIGGER written_contracts_signed BEFORE UPDATE OF title, sections, version, status
        ON written_contracts WHEN OLD.status = 'signed'
        BEGIN SELECT RAISE(ABORT, 'a signed contract can not change'); END;
      CREATE TABLE written_contract_versions (
        id TEXT PRIMARY KEY,
        written_contract_id TEXT NOT NULL REFERENCES written_contracts(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        sections TEXT NOT NULL CHECK (json_valid(sections)),
        by_name TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (written_contract_id, version)
      ) STRICT;

      -- One document sent to one person to sign. The document never changes after it is made,
      -- and nothing about it changes once it is signed.
      CREATE TABLE signature_requests (
        id TEXT PRIMARY KEY,
        quote_id TEXT REFERENCES quotes(id) ON DELETE CASCADE,
        written_contract_id TEXT REFERENCES written_contracts(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        label TEXT NOT NULL,
        document BLOB NOT NULL,
        document_name TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        token TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'signed', 'declined', 'cancelled')),
        expires_at TEXT NOT NULL,
        -- The one-time code to their email: asked for on the page, then made and sent here.
        code_asked_at TEXT,
        code_hash TEXT,
        code_sent_at TEXT,
        codes_sent INTEGER NOT NULL DEFAULT 0,
        -- Which state of its page the relay has.
        published TEXT,
        by_name TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence)),
        certificate BLOB,
        seal TEXT,
        copy_sent_at TEXT,
        CHECK ((quote_id IS NULL) <> (written_contract_id IS NULL)),
        CHECK ((status = 'signed') = (seal IS NOT NULL))
      ) STRICT;
      CREATE INDEX idx_signature_requests_quote ON signature_requests (quote_id);
      CREATE INDEX idx_signature_requests_contract ON signature_requests (written_contract_id);
      CREATE INDEX idx_signature_requests_contact ON signature_requests (contact_id);
      CREATE TRIGGER signature_requests_document BEFORE UPDATE OF
        document, document_name, sha256, label, email, created_at ON signature_requests
        BEGIN SELECT RAISE(ABORT, 'a document sent for signature can not change'); END;
      CREATE TRIGGER signature_requests_signed BEFORE UPDATE OF
        status, finished_at, evidence, certificate, seal ON signature_requests
        WHEN OLD.status = 'signed'
        BEGIN SELECT RAISE(ABORT, 'a signed document can not change'); END;

      CREATE TABLE commission_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        -- For one person, for everyone with a role, or (neither) for everyone.
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        role_id TEXT,
        product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
        basis TEXT NOT NULL CHECK (basis IN ('won_deals', 'paid_invoices')),
        rate_bp INTEGER CHECK (rate_bp BETWEEN 0 AND 10000),
        fixed_cents INTEGER CHECK (fixed_cents >= 0),
        -- Higher rates from an amount sold in a month: [{"fromCents":..,"rateBp":..}]
        tiers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tiers)),
        starts_on TEXT NOT NULL,
        ends_on TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (user_id IS NULL OR role_id IS NULL),
        CHECK ((rate_bp IS NULL) <> (fixed_cents IS NULL))
      ) STRICT;
    `,
    down: `
      DROP TABLE commission_rules;
      DROP TABLE signature_requests;
      DROP TABLE written_contract_versions;
      DROP TABLE written_contracts;
      DROP TABLE contract_templates;
      DROP TABLE contract_clauses;
    `,
  },
  {
    version: 70,
    name: 'portal_files',
    up: `
      -- What the pay link asks for, so an old link for another amount is never offered.
      ALTER TABLE invoices ADD COLUMN payment_link_cents INTEGER;

      -- Files the team shares with a customer in their portal. The token encrypts the copy
      -- on the relay. Shared with one person: the file also has to be on them or their ticket.
      CREATE TABLE portal_shares (
        file_id TEXT PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE,
        shared_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX portal_shares_contact ON portal_shares(contact_id);

      -- Files customers send from their portal: waiting on the relay, then saved or refused.
      CREATE TABLE portal_uploads (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        relay_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
        status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'refused')),
        file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX portal_uploads_contact ON portal_uploads(contact_id);
      CREATE INDEX portal_uploads_status ON portal_uploads(status);

      -- A deal's plan, shared with the buyer: in their portal, by a private link, or neither.
      CREATE TABLE deal_plans (
        deal_id TEXT PRIMARY KEY REFERENCES deals(id) ON DELETE CASCADE,
        -- What the buyer sees it is called; the deal's own name stays inside SAM.
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        in_portal INTEGER NOT NULL DEFAULT 0 CHECK (in_portal IN (0, 1)),
        token TEXT UNIQUE,
        token_hash TEXT UNIQUE,
        expires_at TEXT,
        updated_at TEXT NOT NULL,
        CHECK ((token IS NULL) = (token_hash IS NULL) AND (token IS NULL) = (expires_at IS NULL))
      ) STRICT;
      CREATE TABLE deal_plan_steps (
        id TEXT PRIMARY KEY,
        deal_id TEXT NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        due_on TEXT,
        who TEXT NOT NULL CHECK (who IN ('us', 'buyer')),
        done_at TEXT,
        done_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX deal_plan_steps_deal ON deal_plan_steps(deal_id);

      -- The photo or PDF an expense was read from, with what an expense has no place for.
      CREATE TABLE expense_receipts (
        expense_id TEXT PRIMARY KEY REFERENCES expenses(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        stored_as TEXT NOT NULL UNIQUE,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        sha256 TEXT NOT NULL,
        shop TEXT,
        tax_cents INTEGER CHECK (tax_cents >= 0),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX expense_receipts_sha ON expense_receipts(sha256);
    `,
    down: `
      DROP TABLE expense_receipts;
      DROP TABLE deal_plan_steps;
      DROP TABLE deal_plans;
      DROP TABLE portal_uploads;
      DROP TABLE portal_shares;
      ALTER TABLE invoices DROP COLUMN payment_link_cents;
    `,
  },
  {
    version: 71,
    name: 'record_links',
    up: `
      -- What two people are to each other. from_label is what the first one is to the second
      -- ("Parent"), to_label the other way round ("Child"); alike for spouse or friend.
      CREATE TABLE contact_link_kinds (
        id TEXT PRIMARY KEY,
        from_label TEXT NOT NULL CHECK (from_label <> ''),
        to_label TEXT NOT NULL CHECK (to_label <> ''),
        position INTEGER NOT NULL,
        built_in INTEGER NOT NULL DEFAULT 0 CHECK (built_in IN (0, 1))
      ) STRICT;
      INSERT INTO contact_link_kinds (id, from_label, to_label, position, built_in) VALUES
        ('spouse', 'Spouse', 'Spouse', 1, 1),
        ('partner', 'Partner', 'Partner', 2, 1),
        ('parent', 'Parent', 'Child', 3, 1),
        ('sibling', 'Brother or sister', 'Brother or sister', 4, 1),
        ('referral', 'Referred by', 'Referred', 5, 1),
        ('works_with', 'Works with', 'Works with', 6, 1);

      CREATE TABLE contact_links (
        id TEXT PRIMARY KEY,
        kind_id TEXT NOT NULL REFERENCES contact_link_kinds(id),
        from_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        CHECK (from_id <> to_id),
        UNIQUE (from_id, to_id, kind_id)
      ) STRICT;
      CREATE INDEX contact_links_to ON contact_links(to_id);
      CREATE INDEX contact_links_kind ON contact_links(kind_id);

      -- Links between the business's own kinds of record, named from both sides.
      CREATE TABLE custom_relations (
        id TEXT PRIMARY KEY,
        from_object_id TEXT NOT NULL REFERENCES custom_objects(id) ON DELETE CASCADE,
        to_object_id TEXT NOT NULL REFERENCES custom_objects(id) ON DELETE CASCADE,
        from_label TEXT NOT NULL CHECK (from_label <> ''),
        to_label TEXT NOT NULL CHECK (to_label <> ''),
        -- 0: a record links to one other at most; 1: to any number.
        many INTEGER NOT NULL CHECK (many IN (0, 1)),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX custom_relations_from ON custom_relations(from_object_id);
      CREATE INDEX custom_relations_to ON custom_relations(to_object_id);
      CREATE TABLE custom_record_links (
        relation_id TEXT NOT NULL REFERENCES custom_relations(id) ON DELETE CASCADE,
        from_id TEXT NOT NULL REFERENCES custom_records(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES custom_records(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        CHECK (from_id <> to_id),
        PRIMARY KEY (relation_id, from_id, to_id)
      ) STRICT;
      CREATE INDEX custom_record_links_from ON custom_record_links(from_id);
      CREATE INDEX custom_record_links_to ON custom_record_links(to_id);

      -- Where a person or company is on the map. looked_up is the address it was found by.
      CREATE TABLE map_places (
        id TEXT PRIMARY KEY,
        contact_id TEXT UNIQUE REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
        lat REAL NOT NULL CHECK (lat BETWEEN -90 AND 90),
        lng REAL NOT NULL CHECK (lng BETWEEN -180 AND 180),
        source TEXT NOT NULL CHECK (source IN ('typed', 'import', 'lookup')),
        looked_up TEXT,
        updated_at TEXT NOT NULL,
        CHECK ((contact_id IS NULL) <> (company_id IS NULL))
      ) STRICT;
      -- Each address is asked once; no answer (null) is remembered too.
      CREATE TABLE address_lookups (
        address TEXT PRIMARY KEY,
        lat REAL,
        lng REAL,
        asked_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE address_lookups;
      DROP TABLE map_places;
      DROP TABLE custom_record_links;
      DROP TABLE custom_relations;
      DROP TABLE contact_links;
      DROP TABLE contact_link_kinds;
    `,
  },
  {
    version: 72,
    name: 'email_marketing',
    up: `
      -- One set of folders for emails, forms and pages.
      CREATE TABLE marketing_folders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        created_at TEXT NOT NULL
      ) STRICT;
      ALTER TABLE email_templates ADD COLUMN folder_id TEXT REFERENCES marketing_folders(id) ON DELETE SET NULL;
      ALTER TABLE forms ADD COLUMN folder_id TEXT REFERENCES marketing_folders(id) ON DELETE SET NULL;
      ALTER TABLE landing_pages ADD COLUMN folder_id TEXT REFERENCES marketing_folders(id) ON DELETE SET NULL;
      -- Pieces of an email written once and used in many.
      CREATE TABLE email_saved_blocks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      -- The deal whose details an email used (the ticket has its own column already).
      ALTER TABLE messages ADD COLUMN deal_id TEXT REFERENCES deals(id) ON DELETE SET NULL;
    `,
    down: `
      ALTER TABLE messages DROP COLUMN deal_id;
      DROP TABLE email_saved_blocks;
      ALTER TABLE landing_pages DROP COLUMN folder_id;
      ALTER TABLE forms DROP COLUMN folder_id;
      ALTER TABLE email_templates DROP COLUMN folder_id;
      DROP TABLE marketing_folders;
    `,
  },
  {
    version: 73,
    name: 'texts_rewards_reports',
    up: `
      -- WhatsApp gets its own permission: agreeing to texts is not agreeing to WhatsApp.
      ALTER TABLE subscriptions RENAME TO old_subscriptions;
      CREATE TABLE subscriptions (
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
        status TEXT NOT NULL CHECK (status IN ('subscribed', 'unsubscribed')),
        basis TEXT NOT NULL CHECK (basis IN ('consent', 'legitimate_interest', 'contract', 'withdrawn')),
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, channel)
      ) STRICT;
      INSERT INTO subscriptions SELECT * FROM old_subscriptions;
      DROP TABLE old_subscriptions;
      ALTER TABLE suppressions RENAME TO old_suppressions;
      -- Kept by address (not contact) so it survives deleting or re-importing the contact.
      CREATE TABLE suppressions (
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
        address TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('unsubscribed', 'hard_bounce', 'complaint', 'manual')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (channel, address)
      ) STRICT;
      INSERT INTO suppressions SELECT * FROM old_suppressions;
      DROP TABLE old_suppressions;

      -- How a text went, and what became of it (asked from the provider).
      ALTER TABLE messages ADD COLUMN via TEXT CHECK (via IN ('sms', 'whatsapp'));
      ALTER TABLE messages ADD COLUMN delivery TEXT CHECK (delivery IN ('delivered', 'undelivered'));
      ALTER TABLE messages ADD COLUMN delivery_checked_at TEXT;

      CREATE TABLE text_campaigns (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (name <> ''),
        via TEXT NOT NULL CHECK (via IN ('sms', 'whatsapp')),
        -- What is sent; for WhatsApp the words of the approved template.
        body TEXT NOT NULL,
        -- The WhatsApp template as it was when chosen, and what goes in its gaps.
        template TEXT CHECK (json_valid(template)),
        segment_id TEXT REFERENCES segments(id) ON DELETE SET NULL,
        min_age INTEGER CHECK (min_age BETWEEN 13 AND 99),
        -- It asks people whether they are that age, instead of only writing to who said so.
        asks_age INTEGER NOT NULL DEFAULT 0 CHECK (asks_age IN (0, 1) AND (asks_age = 0 OR min_age IS NOT NULL)),
        status TEXT NOT NULL CHECK (status IN ('draft', 'sending', 'paused', 'stopped', 'done')),
        problem TEXT,
        created_by TEXT,
        started_by TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      ) STRICT;
      CREATE TABLE text_campaign_people (
        campaign_id TEXT NOT NULL REFERENCES text_campaigns(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'sent', 'skipped', 'failed')),
        reason TEXT,
        done_at TEXT,
        PRIMARY KEY (campaign_id, contact_id)
      ) STRICT;
      CREATE INDEX text_campaign_people_contact ON text_campaign_people(contact_id);
      CREATE INDEX text_campaign_people_message ON text_campaign_people(message_id);

      -- Texts are in the team inbox too: one conversation for each person and channel.
      ALTER TABLE mail_conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'email'
        CHECK (channel IN ('email', 'sms', 'whatsapp'));
      -- Texts from numbers that belong to no contact, until someone says who it is.
      CREATE TABLE text_held (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        phone TEXT NOT NULL,
        via TEXT NOT NULL CHECK (via IN ('sms', 'whatsapp')),
        body TEXT NOT NULL,
        media TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(media)),
        received_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE text_files (
        id TEXT PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES mail_messages(id) ON DELETE CASCADE,
        -- Where the provider keeps a received picture, until it is collected.
        media_url TEXT,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
        stored_as TEXT UNIQUE,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'ready', 'refused')),
        created_at TEXT NOT NULL,
        CHECK ((status = 'ready') = (stored_as IS NOT NULL))
      ) STRICT;
      CREATE INDEX text_files_message ON text_files(message_id);

      -- What someone said about their age, in their own words. birth_date only if the business
      -- chose to keep it.
      CREATE TABLE age_checks (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
        min_age INTEGER NOT NULL CHECK (min_age BETWEEN 13 AND 99),
        status TEXT NOT NULL CHECK (status IN ('asked', 'confirmed', 'refused')),
        asked_at TEXT,
        answered_at TEXT,
        words TEXT,
        how TEXT CHECK (how IN ('text', 'team')),
        recorded_by TEXT,
        birth_date TEXT,
        CHECK ((status = 'asked') = (answered_at IS NULL))
      ) STRICT;

      -- Who brings customers in, and what they get for it.
      CREATE TABLE referral_partners (
        id TEXT PRIMARY KEY,
        contact_id TEXT UNIQUE REFERENCES contacts(id) ON DELETE SET NULL,
        code TEXT NOT NULL UNIQUE CHECK (code <> ''),
        reward TEXT NOT NULL CHECK (reward IN ('percent', 'fixed')),
        -- Percent in hundredths of a percent, or an amount in cents.
        value INTEGER NOT NULL CHECK (value > 0 AND (reward = 'fixed' OR value <= 10000)),
        every_sale INTEGER NOT NULL DEFAULT 0 CHECK (every_sale IN (0, 1)),
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        CHECK (reward = 'percent' OR every_sale = 0)
      ) STRICT;
      -- A person is brought in once, by one partner, on the terms of that day.
      CREATE TABLE referrals (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL UNIQUE REFERENCES contacts(id) ON DELETE CASCADE,
        partner_id TEXT NOT NULL REFERENCES referral_partners(id) ON DELETE CASCADE,
        reward TEXT NOT NULL CHECK (reward IN ('percent', 'fixed')),
        value INTEGER NOT NULL CHECK (value > 0),
        every_sale INTEGER NOT NULL CHECK (every_sale IN (0, 1)),
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX referrals_partner ON referrals(partner_id);
      -- Every change of what a partner is owed; the sum is the balance.
      CREATE TABLE referral_rewards (
        id TEXT PRIMARY KEY,
        partner_id TEXT NOT NULL REFERENCES referral_partners(id) ON DELETE CASCADE,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('earned', 'taken_back', 'paid_out')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
        -- What the customer had paid when it was earned.
        base_cents INTEGER,
        currency TEXT NOT NULL,
        note TEXT,
        recorded_by TEXT,
        created_at TEXT NOT NULL,
        CHECK ((kind = 'earned') = (amount_cents > 0))
      ) STRICT;
      CREATE INDEX referral_rewards_partner ON referral_rewards(partner_id);
      CREATE INDEX referral_rewards_invoice ON referral_rewards(invoice_id);

      -- Every change of someone's points; the sum is the balance.
      CREATE TABLE loyalty_points (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        kind TEXT NOT NULL CHECK (kind IN ('earned', 'taken_back', 'spent', 'returned', 'expired', 'adjusted')),
        points INTEGER NOT NULL CHECK (points <> 0),
        base_cents INTEGER,
        -- The discount that points paid for.
        credit_note_id TEXT REFERENCES credit_notes(id) ON DELETE SET NULL,
        note TEXT,
        recorded_by TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX loyalty_points_contact ON loyalty_points(contact_id, created_at);
      CREATE INDEX loyalty_points_invoice ON loyalty_points(invoice_id);

      -- Days on which a number was unusual, so nobody is told twice.
      CREATE TABLE number_alerts (
        metric TEXT NOT NULL,
        day TEXT NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('up', 'down')),
        value REAL NOT NULL,
        usual REAL NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (metric, day)
      ) STRICT;
    `,
    down: `
      DROP TABLE number_alerts;
      DROP TABLE loyalty_points;
      DROP TABLE referral_rewards;
      DROP TABLE referrals;
      DROP TABLE referral_partners;
      DROP TABLE age_checks;
      DROP TABLE text_files;
      DROP TABLE text_held;
      DELETE FROM mail_conversations WHERE channel <> 'email';
      ALTER TABLE mail_conversations DROP COLUMN channel;
      DROP TABLE text_campaign_people;
      DROP TABLE text_campaigns;
      ALTER TABLE messages DROP COLUMN delivery_checked_at;
      ALTER TABLE messages DROP COLUMN delivery;
      ALTER TABLE messages DROP COLUMN via;
      DELETE FROM subscriptions WHERE channel = 'whatsapp';
      DELETE FROM suppressions WHERE channel = 'whatsapp';
      ALTER TABLE subscriptions RENAME TO old_subscriptions;
      CREATE TABLE subscriptions (
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        status TEXT NOT NULL CHECK (status IN ('subscribed', 'unsubscribed')),
        basis TEXT NOT NULL CHECK (basis IN ('consent', 'legitimate_interest', 'contract', 'withdrawn')),
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (contact_id, channel)
      ) STRICT;
      INSERT INTO subscriptions SELECT * FROM old_subscriptions;
      DROP TABLE old_subscriptions;
      ALTER TABLE suppressions RENAME TO old_suppressions;
      -- Kept by address (not contact) so it survives deleting or re-importing the contact.
      CREATE TABLE suppressions (
        channel TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
        address TEXT NOT NULL,
        reason TEXT NOT NULL CHECK (reason IN ('unsubscribed', 'hard_bounce', 'complaint', 'manual')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (channel, address)
      ) STRICT;
      INSERT INTO suppressions SELECT * FROM old_suppressions;
      DROP TABLE old_suppressions;
    `,
  },
  {
    version: 74,
    name: 'forms_payments',
    up: `
      -- Files people sent with a website form: held with an entry a person must look at, then
      -- waiting on the relay, then saved or refused. "dropped": the relay still has to forget it.
      CREATE TABLE form_files (
        id TEXT PRIMARY KEY,
        form_id TEXT NOT NULL,
        field_key TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        relay_id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
        status TEXT NOT NULL CHECK (status IN ('held', 'waiting', 'ready', 'refused', 'dropped')),
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        CHECK ((contact_id IS NULL) = (status IN ('held', 'dropped')))
      ) STRICT;
      CREATE INDEX form_files_contact ON form_files(contact_id);
      CREATE INDEX form_files_entry ON form_files(entry_key);

      -- A customer's agreement that a repeat invoice is paid from their saved card. Stripe keeps
      -- the card; here are only the words they agreed to, when, the most it may be, and Stripe's
      -- ids. card_label is like "Visa ending 4242".
      CREATE TABLE card_agreements (
        id TEXT PRIMARY KEY,
        recurring_id TEXT NOT NULL REFERENCES recurring_invoices(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('asked', 'active', 'stopped')),
        consent TEXT NOT NULL CHECK (length(trim(consent)) > 0),
        max_cents INTEGER NOT NULL CHECK (max_cents > 0),
        currency TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        session_id TEXT UNIQUE,
        payment_method TEXT,
        card_label TEXT,
        asked_at TEXT NOT NULL,
        agreed_at TEXT,
        stopped_at TEXT,
        stopped_by TEXT CHECK (stopped_by IN ('customer', 'team', 'new card', 'no answer', 'finished')),
        CHECK (status <> 'active' OR (agreed_at IS NOT NULL AND payment_method IS NOT NULL)),
        CHECK ((status = 'stopped') = (stopped_at IS NOT NULL AND stopped_by IS NOT NULL))
      ) STRICT;
      CREATE UNIQUE INDEX card_agreements_open ON card_agreements(recurring_id, status)
        WHERE status <> 'stopped';
      CREATE INDEX card_agreements_contact ON card_agreements(contact_id);
      -- What was agreed never changes afterwards.
      CREATE TRIGGER card_agreements_words BEFORE UPDATE OF consent, max_cents, currency
        ON card_agreements BEGIN SELECT RAISE(ABORT, 'an agreement can not change'); END;
      -- One try to charge an invoice. Saved before Stripe is asked, so it can never go out twice.
      CREATE TABLE card_charges (
        id TEXT PRIMARY KEY,
        agreement_id TEXT NOT NULL REFERENCES card_agreements(id) ON DELETE CASCADE,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        status TEXT NOT NULL CHECK (status IN ('sending', 'paid', 'failed')),
        problem TEXT,
        told_customer_at TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX card_charges_once ON card_charges(invoice_id) WHERE status <> 'failed';
      CREATE INDEX card_charges_agreement ON card_charges(agreement_id);
      -- What a form, an event or a booking page asks people to pay online.
      CREATE TABLE online_prices (
        id TEXT PRIMARY KEY,
        form_id TEXT UNIQUE REFERENCES forms(id) ON DELETE CASCADE,
        page_id TEXT UNIQUE REFERENCES booking_pages(id) ON DELETE CASCADE,
        gathering_id TEXT UNIQUE REFERENCES gatherings(id) ON DELETE CASCADE,
        cents INTEGER NOT NULL CHECK (cents > 0),
        currency TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((form_id IS NOT NULL) + (page_id IS NOT NULL) + (gathering_id IS NOT NULL) = 1)
      ) STRICT;
      -- Stripe's page for a price. price_id has no link: money on an old page still counts.
      CREATE TABLE pay_links (
        link_id TEXT PRIMARY KEY,
        price_id TEXT NOT NULL,
        url TEXT NOT NULL CHECK (url LIKE 'https://%'),
        cents INTEGER NOT NULL CHECK (cents > 0),
        currency TEXT NOT NULL,
        checked_at TEXT,
        retired_at TEXT,
        closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0, 1)),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX pay_links_open ON pay_links(price_id) WHERE retired_at IS NULL;
      -- Who was asked to pay what. ref is in the address of the page they pay on.
      CREATE TABLE online_payments (
        id TEXT PRIMARY KEY,
        ref TEXT NOT NULL UNIQUE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        price_id TEXT,
        form_id TEXT REFERENCES forms(id) ON DELETE SET NULL,
        gathering_id TEXT REFERENCES gatherings(id) ON DELETE SET NULL,
        booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL,
        what TEXT NOT NULL,
        cents INTEGER NOT NULL CHECK (cents > 0),
        currency TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'paid', 'released', 'dropped')),
        email_at TEXT,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        paid_at TEXT,
        CHECK ((status = 'paid') = (paid_at IS NOT NULL))
      ) STRICT;
      CREATE INDEX online_payments_contact ON online_payments(contact_id);
      CREATE INDEX online_payments_form ON online_payments(form_id);
      CREATE INDEX online_payments_gathering ON online_payments(gathering_id);
      CREATE INDEX online_payments_booking ON online_payments(booking_id);
      CREATE INDEX online_payments_invoice ON online_payments(invoice_id);
      -- Every payment Stripe told about, so none is counted twice. Says nothing about who paid.
      CREATE TABLE pay_sessions (
        session_id TEXT PRIMARY KEY,
        ref TEXT,
        cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        paid_at TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('new', 'done'))
      ) STRICT;
      -- Surveys with the business's own questions. last_question: numbers never used again.
      CREATE TABLE own_surveys (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        intro TEXT,
        thank_you TEXT NOT NULL,
        questions TEXT NOT NULL CHECK (json_valid(questions)),
        last_question INTEGER NOT NULL,
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      -- contact_id is empty for the open link. source_ref: the personal link, or the relay's item.
      CREATE TABLE own_survey_answers (
        id TEXT PRIMARY KEY,
        survey_id TEXT NOT NULL REFERENCES own_surveys(id) ON DELETE CASCADE,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        source_ref TEXT NOT NULL UNIQUE,
        answers TEXT NOT NULL CHECK (json_valid(answers)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX own_survey_answers_survey ON own_survey_answers(survey_id, updated_at);
      CREATE INDEX own_survey_answers_contact ON own_survey_answers(contact_id);
      -- Looking through the business's own website: the newest reports.
      CREATE TABLE site_checks (
        id TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        report TEXT NOT NULL CHECK (json_valid(report)),
        created_at TEXT NOT NULL
      ) STRICT;
      -- What customers might ask an AI service, and what it answered when someone here asked.
      CREATE TABLE ai_search_questions (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL CHECK (length(trim(question)) > 0),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE ai_search_answers (
        id TEXT PRIMARY KEY,
        question_id TEXT NOT NULL REFERENCES ai_search_questions(id) ON DELETE CASCADE,
        service TEXT NOT NULL CHECK (length(trim(service)) > 0),
        asked_on TEXT NOT NULL,
        named INTEGER NOT NULL CHECK (named IN (0, 1)),
        linked INTEGER NOT NULL CHECK (linked IN (0, 1)),
        others TEXT,
        note TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ai_search_answers_question ON ai_search_answers(question_id, asked_on);
      -- Rooms and equipment that bookings need, and what each booking page takes of them.
      CREATE TABLE booking_resources (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        quantity INTEGER NOT NULL CHECK (quantity >= 0),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE booking_page_resources (
        page_id TEXT NOT NULL REFERENCES booking_pages(id) ON DELETE CASCADE,
        resource_id TEXT NOT NULL REFERENCES booking_resources(id),
        amount INTEGER NOT NULL CHECK (amount > 0),
        per TEXT NOT NULL CHECK (per IN ('time', 'person')),
        PRIMARY KEY (page_id, resource_id)
      ) STRICT;
      CREATE INDEX booking_page_resources_resource ON booking_page_resources(resource_id);
      -- What an e-invoice says about a customer, kept for their next invoice.
      CREATE TABLE e_invoice_buyers (
        id TEXT PRIMARY KEY,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        vat_id TEXT,
        registration_id TEXT,
        street TEXT NOT NULL,
        city TEXT NOT NULL,
        postcode TEXT NOT NULL,
        country TEXT NOT NULL CHECK (length(country) = 2),
        reference TEXT,
        updated_at TEXT NOT NULL,
        CHECK ((company_id IS NULL) <> (contact_id IS NULL))
      ) STRICT;
      CREATE INDEX e_invoice_buyers_company ON e_invoice_buyers(company_id);
      CREATE INDEX e_invoice_buyers_contact ON e_invoice_buyers(contact_id);
      -- Cards Stripe still has to forget, after a customer stopped or was erased.
      CREATE TABLE cards_to_forget (payment_method TEXT PRIMARY KEY) STRICT;
    `,
    down: `
      DROP TABLE cards_to_forget;
      DROP TABLE e_invoice_buyers;
      DROP TABLE booking_page_resources;
      DROP TABLE booking_resources;
      DROP TABLE ai_search_answers;
      DROP TABLE ai_search_questions;
      DROP TABLE site_checks;
      DROP TABLE own_survey_answers;
      DROP TABLE own_surveys;
      DROP TABLE pay_sessions;
      DROP TABLE online_payments;
      DROP TABLE pay_links;
      DROP TABLE online_prices;
      DROP TABLE card_charges;
      DROP TABLE card_agreements;
      DROP TABLE form_files;
    `,
  },
  {
    version: 75,
    name: 'support_field_work',
    up: `
      -- Kinds of ticket. fields: [{"field": "custom.room", "required": true}], the ticket
      -- fields this kind asks for, in order.
      CREATE TABLE ticket_types (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        fields TEXT NOT NULL CHECK (json_valid(fields)),
        created_at TEXT NOT NULL
      ) STRICT;
      ALTER TABLE tickets ADD COLUMN type_id TEXT REFERENCES ticket_types(id) ON DELETE SET NULL;
      CREATE INDEX tickets_type ON tickets(type_id);
      -- "When the room is a kitchen, add these steps": what makes a ticket's plan adapt.
      CREATE TABLE ticket_plan_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) > 0),
        conditions TEXT NOT NULL CHECK (json_valid(conditions)),
        steps TEXT NOT NULL CHECK (json_valid(steps)),
        created_at TEXT NOT NULL
      ) STRICT;
      -- The rules that fit a ticket now, so a step someone removed is not added again.
      CREATE TABLE ticket_plan_on (
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        rule_id TEXT NOT NULL REFERENCES ticket_plan_rules(id) ON DELETE CASCADE,
        PRIMARY KEY (ticket_id, rule_id)
      ) STRICT;
      CREATE INDEX ticket_plan_on_rule ON ticket_plan_on(rule_id);
      ALTER TABLE ticket_steps ADD COLUMN rule_id TEXT
        REFERENCES ticket_plan_rules(id) ON DELETE SET NULL;
      -- What the AI thinks of the customer's last message: a hint for people, never a trigger.
      CREATE TABLE ticket_hints (
        ticket_id TEXT PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        mood TEXT NOT NULL CHECK (mood IN ('calm', 'worried', 'upset', 'angry')),
        intent TEXT NOT NULL
          CHECK (intent IN ('question', 'problem', 'complaint', 'cancel', 'buy', 'thanks', 'other')),
        -- Someone said it was wrong.
        dismissed INTEGER NOT NULL DEFAULT 0 CHECK (dismissed IN (0, 1)),
        made_at TEXT NOT NULL
      ) STRICT;
      -- A major problem: one main ticket with one lead, and a review once it is over.
      CREATE TABLE major_problems (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
        lead_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        -- Where its public updates go, once there is one.
        incident_id TEXT REFERENCES status_incidents(id) ON DELETE SET NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        cause TEXT,
        went_well TEXT,
        change_next TEXT,
        reviewed_at TEXT,
        reviewed_by TEXT
      ) STRICT;
      -- A question only the customer can answer. The answer is kept as a salted hash only.
      CREATE TABLE caller_questions (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL UNIQUE REFERENCES contacts(id) ON DELETE CASCADE,
        question TEXT NOT NULL CHECK (length(trim(question)) > 0),
        answer_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      -- Each time someone checked who is calling. code_hash goes once the check is over.
      CREATE TABLE caller_checks (
        id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        user_name TEXT,
        method TEXT NOT NULL CHECK (method IN ('email', 'text', 'question')),
        code_hash TEXT,
        tries INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
        status TEXT NOT NULL CHECK (status IN ('waiting', 'passed', 'failed')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        finished_at TEXT
      ) STRICT;
      CREATE INDEX caller_checks_contact ON caller_checks(contact_id, created_at);
      -- Work at the customer's place: who goes, when, in what order, what was done.
      CREATE TABLE field_jobs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL CHECK (length(trim(title)) > 0),
        details TEXT,
        address TEXT,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
        -- The booking it was made from; each makes one visit.
        booking_id TEXT UNIQUE REFERENCES bookings(id) ON DELETE SET NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        day TEXT NOT NULL,
        -- A time agreed with the customer, like 09:30, where the business is.
        at_time TEXT,
        minutes INTEGER NOT NULL CHECK (minutes > 0),
        position INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('planned', 'done', 'cancelled')),
        work_done TEXT,
        signed_name TEXT,
        -- Strokes "x,y x,y;..." on a sheet of 600 by 200, as in signature requests.
        signed_drawing TEXT,
        signed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        done_at TEXT
      ) STRICT;
      CREATE INDEX field_jobs_day ON field_jobs(day, user_id);
      CREATE INDEX field_jobs_contact ON field_jobs(contact_id);
      CREATE INDEX field_jobs_company ON field_jobs(company_id);
      CREATE INDEX field_jobs_ticket ON field_jobs(ticket_id);
      -- Photos taken there. The file itself is on the visit's ticket or customer.
      CREATE TABLE field_job_photos (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES field_jobs(id) ON DELETE CASCADE,
        file_id TEXT NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX field_job_photos_job ON field_job_photos(job_id);
      -- The distance behind a mileage expense, with the rate as it was that day.
      CREATE TABLE mileage_claims (
        expense_id TEXT PRIMARY KEY REFERENCES expenses(id) ON DELETE CASCADE,
        -- Tenths of a mile or kilometre, and thousandths of the currency for each one.
        distance_tenths INTEGER NOT NULL CHECK (distance_tenths > 0),
        unit TEXT NOT NULL CHECK (unit IN ('mile', 'km')),
        rate_thousandths INTEGER NOT NULL CHECK (rate_thousandths > 0),
        from_place TEXT NOT NULL,
        to_place TEXT NOT NULL,
        user_name TEXT
      ) STRICT;
      -- When work on a task starts, for its bar on a project's timeline.
      ALTER TABLE tasks ADD COLUMN starts_on TEXT;
    `,
    down: `
      ALTER TABLE tasks DROP COLUMN starts_on;
      DROP TABLE mileage_claims;
      DROP TABLE field_job_photos;
      DROP TABLE field_jobs;
      DROP TABLE caller_checks;
      DROP TABLE caller_questions;
      DROP TABLE major_problems;
      DROP TABLE ticket_hints;
      ALTER TABLE ticket_steps DROP COLUMN rule_id;
      DROP TABLE ticket_plan_on;
      DROP TABLE ticket_plan_rules;
      DROP INDEX tickets_type;
      ALTER TABLE tickets DROP COLUMN type_id;
      DROP TABLE ticket_types;
    `,
  },
  {
    version: 76,
    name: 'automation_stock',
    up: `
      -- Who made each version of an automation, and the version that runs while a newer one
      -- waits for a colleague's look (null: the newest one runs).
      ALTER TABLE workflow_versions ADD COLUMN made_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE workflows ADD COLUMN live_version INTEGER;
      CREATE TABLE workflow_checks (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'approved', 'declined')),
        note TEXT,
        asked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        asked_at TEXT NOT NULL,
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_at TEXT,
        answer TEXT,
        UNIQUE (workflow_id, version),
        FOREIGN KEY (workflow_id, version) REFERENCES workflow_versions(workflow_id, version) ON DELETE CASCADE
      ) STRICT;

      -- The business's own PDF layouts, filled in by an automation.
      CREATE TABLE pdf_layouts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        heading TEXT NOT NULL,
        body TEXT NOT NULL,
        footer TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- More accounts of one app. The secret of each is kept apart, with the other secrets.
      CREATE TABLE app_accounts (
        id TEXT PRIMARY KEY,
        app TEXT NOT NULL,
        name TEXT NOT NULL COLLATE NOCASE CHECK (length(trim(name)) > 0),
        created_at TEXT NOT NULL,
        UNIQUE (app, name)
      ) STRICT;

      -- Discord channels SAM reads, and which contact each person there is.
      CREATE TABLE discord_channels (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        last_message_id TEXT,
        checked_at TEXT,
        problem TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE discord_people (
        discord_id TEXT PRIMARY KEY,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX discord_people_contact ON discord_people(contact_id);

      -- Connections that stay open while another app pushes messages.
      CREATE TABLE live_links (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        url TEXT NOT NULL,
        email_field TEXT NOT NULL,
        per_minute INTEGER NOT NULL CHECK (per_minute BETWEEN 1 AND 60),
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        used INTEGER NOT NULL DEFAULT 0,
        nobody INTEGER NOT NULL DEFAULT 0,
        dropped INTEGER NOT NULL DEFAULT 0,
        connected_at TEXT,
        last_message_at TEXT,
        problem TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      -- Where stock is. What was counted before is all in the first place.
      CREATE TABLE stock_places (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) > 0),
        archived_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO stock_places (id, name, created_at)
        VALUES ('main', 'Main place', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

      DROP INDEX stock_movements_product;
      DROP INDEX stock_movements_invoice;
      ALTER TABLE stock_movements RENAME TO stock_movements_before;
      CREATE TABLE stock_movements (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        place_id TEXT NOT NULL REFERENCES stock_places(id),
        quantity INTEGER NOT NULL CHECK (quantity <> 0),
        reason TEXT NOT NULL CHECK (reason IN ('received', 'sold', 'returned', 'damaged', 'used', 'counted', 'moved')),
        note TEXT,
        order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        by_name TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO stock_movements (id, product_id, place_id, quantity, reason, note, order_id, invoice_id, by_name, created_at)
        SELECT id, product_id, 'main', quantity, reason, note, order_id, invoice_id, by_name, created_at
        FROM stock_movements_before;
      DROP TABLE stock_movements_before;
      CREATE INDEX stock_movements_product ON stock_movements(product_id, created_at);
      CREATE INDEX stock_movements_invoice ON stock_movements(invoice_id);
      CREATE INDEX stock_movements_place ON stock_movements(place_id, product_id);
      -- Where an order's goods go, and where an invoice takes from; null is the main place.
      ALTER TABLE purchase_orders ADD COLUMN place_id TEXT REFERENCES stock_places(id);
      ALTER TABLE invoices ADD COLUMN stock_place_id TEXT REFERENCES stock_places(id);

      ALTER TABLE products ADD COLUMN barcode TEXT;
      CREATE UNIQUE INDEX products_barcode ON products(barcode);
    `,
    down: `
      DROP INDEX products_barcode;
      ALTER TABLE products DROP COLUMN barcode;
      ALTER TABLE invoices DROP COLUMN stock_place_id;
      ALTER TABLE purchase_orders DROP COLUMN place_id;

      -- A move takes from one place what it adds to another, so totals stay the same without them.
      DROP INDEX stock_movements_place;
      DROP INDEX stock_movements_product;
      DROP INDEX stock_movements_invoice;
      ALTER TABLE stock_movements RENAME TO stock_movements_after;
      CREATE TABLE stock_movements (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        quantity INTEGER NOT NULL CHECK (quantity <> 0),
        reason TEXT NOT NULL CHECK (reason IN ('received', 'sold', 'returned', 'damaged', 'used', 'counted')),
        note TEXT,
        order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        by_name TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      ALTER TABLE stock_movements ADD COLUMN invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL;
      INSERT INTO stock_movements (id, product_id, quantity, reason, note, order_id, by_name, created_at, invoice_id)
        SELECT id, product_id, quantity, reason, note, order_id, by_name, created_at, invoice_id
        FROM stock_movements_after WHERE reason <> 'moved';
      DROP TABLE stock_movements_after;
      CREATE INDEX stock_movements_product ON stock_movements(product_id, created_at);
      CREATE INDEX stock_movements_invoice ON stock_movements(invoice_id);
      DROP TABLE stock_places;

      DROP TABLE live_links;
      DROP TABLE discord_people;
      DROP TABLE discord_channels;
      DROP TABLE app_accounts;
      DROP TABLE pdf_layouts;
      DROP TABLE workflow_checks;
      -- An automation whose newest version nobody checked goes on running the checked one.
      UPDATE workflows SET current_version = live_version WHERE live_version IS NOT NULL;
      ALTER TABLE workflows DROP COLUMN live_version;
      ALTER TABLE workflow_versions DROP COLUMN made_by;
    `,
  },
  {
    version: 77,
    name: 'shops_moving_in',
    up: `
      -- Online shops whose orders come in. The keys are kept apart, with the other secrets.
      CREATE TABLE shops (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('shopify', 'woocommerce', 'etsy')),
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        address TEXT NOT NULL UNIQUE,
        -- Everything changed in the shop before this moment is here; null until all of it came in.
        synced_to TEXT,
        checked_at TEXT,
        problem TEXT,
        -- The email about a basket left behind; null is off.
        basket_template_id TEXT REFERENCES email_templates(id) ON DELETE SET NULL,
        basket_hours INTEGER NOT NULL DEFAULT 4 CHECK (basket_hours BETWEEN 1 AND 72),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE shop_orders (
        id TEXT PRIMARY KEY,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        number TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        currency TEXT NOT NULL,
        total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
        -- What the shop really got for it, and what went back out of that.
        paid_cents INTEGER NOT NULL CHECK (paid_cents >= 0),
        refunded_cents INTEGER NOT NULL CHECK (refunded_cents >= 0),
        cancelled INTEGER NOT NULL CHECK (cancelled IN (0, 1)),
        -- [{"name", "quantity"}]
        items TEXT NOT NULL,
        ordered_at TEXT NOT NULL,
        -- When the money came; null while nothing was paid.
        paid_at TEXT,
        UNIQUE (shop_id, external_id)
      ) STRICT;
      CREATE INDEX shop_orders_contact ON shop_orders(contact_id, ordered_at);
      CREATE INDEX shop_orders_paid ON shop_orders(paid_at);
      CREATE TABLE shop_products (
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        -- 1 when it was added for the shop, so the shop's name and price are followed.
        made_here INTEGER NOT NULL CHECK (made_here IN (0, 1)),
        PRIMARY KEY (shop_id, external_id)
      ) STRICT;
      CREATE INDEX shop_products_product ON shop_products(product_id);
      CREATE TABLE shop_baskets (
        id TEXT PRIMARY KEY,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        external_id TEXT NOT NULL,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        currency TEXT NOT NULL,
        total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
        items TEXT NOT NULL,
        url TEXT NOT NULL,
        left_at TEXT NOT NULL,
        bought INTEGER NOT NULL DEFAULT 0 CHECK (bought IN (0, 1)),
        emailed_at TEXT,
        UNIQUE (shop_id, external_id)
      ) STRICT;
      CREATE INDEX shop_baskets_contact ON shop_baskets(contact_id);

      -- Moving in from another program: each time, and what it made or filled in.
      CREATE TABLE moves (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (source IN ('hubspot', 'mailchimp', 'salesforce')),
        by_name TEXT,
        report TEXT NOT NULL,
        made_at TEXT NOT NULL,
        undone_at TEXT
      ) STRICT;
      CREATE TABLE move_records (
        move_id TEXT NOT NULL REFERENCES moves(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('contact', 'company', 'deal', 'note', 'task', 'pipeline')),
        -- The id the other program gave it, so moving again finds it.
        external_id TEXT NOT NULL,
        record_id TEXT NOT NULL,
        made INTEGER NOT NULL CHECK (made IN (0, 1)),
        -- What was filled in on a record that was here already: {"field": value}.
        filled TEXT,
        -- The record's own last change when the move ended.
        stamp TEXT,
        PRIMARY KEY (move_id, kind, external_id)
      ) STRICT;
      CREATE INDEX move_records_external ON move_records(kind, external_id);
      CREATE INDEX move_records_record ON move_records(record_id);

      -- What each starter pack added, so adding it again adds nothing twice.
      CREATE TABLE starter_pack_items (
        pack TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('field', 'pipeline', 'template', 'automation')),
        item TEXT NOT NULL,
        record_id TEXT NOT NULL,
        PRIMARY KEY (pack, kind, item)
      ) STRICT;

      -- The browser add-on's own keys. Each can only add people, for whoever made it.
      CREATE TABLE addon_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        -- The add-on that used it first; no other one can use it.
        origin TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      ) STRICT;
    `,
    down: `
      DROP TABLE addon_keys;
      DROP TABLE starter_pack_items;
      DROP TABLE move_records;
      DROP TABLE moves;
      DROP TABLE shop_baskets;
      DROP TABLE shop_products;
      DROP TABLE shop_orders;
      DROP TABLE shops;
    `,
  },
  {
    version: 78,
    name: 'ai_front_door',
    up: `
      -- What customers' AI assistants asked for. A person decides about everything except a
      -- look-up, which the customer proves is theirs with a one-time code. The words (details,
      -- email) go once it is decided; reference is the assistant's secret, kept until answered.
      CREATE TABLE assistant_asks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('booking', 'quote', 'support', 'lookup')),
        -- What it calls itself; nothing proves it.
        assistant TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        email TEXT,
        details TEXT,
        reference TEXT,
        check_id TEXT REFERENCES caller_checks(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'approved', 'declined', 'answered', 'expired')),
        -- Not sent to the relay yet.
        answer TEXT,
        result_type TEXT CHECK (result_type IN ('booking', 'deal', 'ticket')),
        result_id TEXT,
        source_key TEXT NOT NULL UNIQUE,
        received_at TEXT NOT NULL,
        decided_at TEXT
      ) STRICT;
      CREATE INDEX assistant_asks_received ON assistant_asks(received_at);
      CREATE INDEX assistant_asks_contact ON assistant_asks(contact_id);
      -- How often each assistant did what, by day; nothing about whom it was for.
      CREATE TABLE assistant_visits (
        day TEXT NOT NULL,
        assistant TEXT NOT NULL,
        action TEXT NOT NULL,
        visits INTEGER NOT NULL CHECK (visits > 0),
        PRIMARY KEY (day, assistant, action)
      ) STRICT;
    `,
    down: `
      DROP TABLE assistant_visits;
      DROP TABLE assistant_asks;
    `,
  },
  {
    version: 79,
    name: 'ai_reach',
    up: `
      -- What was looked up on the web: the exact words that left, and the pages that were read.
      CREATE TABLE web_lookups (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        way TEXT NOT NULL CHECK (way IN ('pages', 'wikipedia', 'brave')),
        sent TEXT NOT NULL,
        pages TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(pages)),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX web_lookups_at ON web_lookups(created_at);

      -- Team members who may ask SAM from their phone or from Slack, each confirmed with a code.
      CREATE TABLE reach_people (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        via TEXT NOT NULL CHECK (via IN ('text', 'slack')),
        address TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (via, address),
        UNIQUE (user_id, via)
      ) STRICT;
      CREATE TABLE reach_codes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        via TEXT NOT NULL CHECK (via IN ('text', 'slack')),
        address TEXT,
        code_hash TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (user_id, via)
      ) STRICT;
      -- What they asked. The words go once there is an answer: the AI's own log has them.
      CREATE TABLE reach_messages (
        id TEXT PRIMARY KEY,
        external_id TEXT NOT NULL UNIQUE,
        person_id TEXT NOT NULL REFERENCES reach_people(id) ON DELETE CASCADE,
        channel TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'answered', 'left', 'failed')),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX reach_messages_person ON reach_messages(person_id, created_at);
    `,
    down: `
      DROP TABLE reach_messages;
      DROP TABLE reach_codes;
      DROP TABLE reach_people;
      DROP TABLE web_lookups;
    `,
  },
  {
    version: 80,
    name: 'other_computers',
    up: `
      -- The ways in from outside this computer. No row, or open = 0: closed. Settings is JSON
      -- (the network card, the address, whether changes may be asked for).
      CREATE TABLE outside_doors (
        door TEXT PRIMARY KEY CHECK (door IN ('network', 'elsewhere', 'phones', 'ai')),
        open INTEGER NOT NULL CHECK (open IN (0, 1)),
        settings TEXT NOT NULL CHECK (json_valid(settings)),
        changed_at TEXT NOT NULL
      ) STRICT;
      -- Sign-ins that came through one of the first two; they count nowhere else.
      CREATE TABLE outside_sessions (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        door TEXT NOT NULL CHECK (door IN ('network', 'elsewhere')),
        address TEXT NOT NULL,
        browser TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      ) STRICT;
      -- A paired phone acts for one person. Its key is a sealed secret (phone:<id>), gone as
      -- soon as the phone is cut off. last_number: messages count up, so none works twice.
      CREATE TABLE phones (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        channel TEXT NOT NULL UNIQUE,
        pin_hash TEXT,
        wrong_pins INTEGER NOT NULL DEFAULT 0,
        last_number INTEGER NOT NULL DEFAULT 0,
        unlocked_until TEXT,
        push TEXT CHECK (push IS NULL OR json_valid(push)),
        push_details INTEGER NOT NULL DEFAULT 0 CHECK (push_details IN (0, 1)),
        told_until TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        cut_off_at TEXT,
        cut_off_why TEXT,
        CHECK (cut_off_at IS NULL OR push IS NULL)
      ) STRICT;
      CREATE INDEX phones_user ON phones(user_id);
      -- Online AI apps (Claude, ChatGPT) that somebody let in, with hashes of their keys only.
      CREATE TABLE outside_ai_apps (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        client_id TEXT NOT NULL,
        name TEXT NOT NULL,
        resource TEXT NOT NULL,
        may_ask_changes INTEGER NOT NULL CHECK (may_ask_changes IN (0, 1)),
        access_hash TEXT NOT NULL UNIQUE,
        access_until TEXT NOT NULL,
        refresh_hash TEXT NOT NULL UNIQUE,
        old_refresh_hash TEXT,
        created_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        last_used_at TEXT,
        cut_off_at TEXT
      ) STRICT;
      CREATE INDEX outside_ai_apps_user ON outside_ai_apps(user_id);
    `,
    down: `
      DROP TABLE outside_ai_apps;
      DROP TABLE phones;
      DROP TABLE outside_sessions;
      DROP TABLE outside_doors;
    `,
  },
  {
    version: 81,
    name: 'public_api_languages',
    up: `
      -- A key made before this only sends people and events ("events"); it gains nothing.
      ALTER TABLE api_keys ADD COLUMN access TEXT NOT NULL DEFAULT 'events'
        CHECK (access IN ('events', 'read', 'change'));
      -- Whose role, limits and hidden fields the key has; null for keys that only send events.
      ALTER TABLE api_keys ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
      -- The parts of SAM it reaches, as a JSON list; null for all.
      ALTER TABLE api_keys ADD COLUMN parts TEXT;
      ALTER TABLE api_keys ADD COLUMN may_send INTEGER NOT NULL DEFAULT 0
        CHECK (may_send IN (0, 1));

      -- What a change through a key answered, so that asking again repeats the answer, not the change.
      CREATE TABLE api_answers (
        key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
        repeat_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        -- Null while the first request is still running.
        status INTEGER,
        answer TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (key_id, repeat_key)
      ) STRICT;
      CREATE INDEX api_answers_created ON api_answers(created_at);

      -- Where SAM's own log is sent, for a team that watches its programs in one place.
      CREATE TABLE log_targets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        kind TEXT NOT NULL CHECK (kind IN ('otlp', 'webhook')),
        url TEXT NOT NULL,
        topics TEXT NOT NULL,
        with_names INTEGER NOT NULL DEFAULT 0 CHECK (with_names IN (0, 1)),
        audit_cursor TEXT NOT NULL,
        event_cursor TEXT NOT NULL,
        sent_count INTEGER NOT NULL DEFAULT 0,
        failures_in_row INTEGER NOT NULL DEFAULT 0,
        next_try_at TEXT,
        last_sent_at TEXT,
        last_error TEXT,
        stopped_at TEXT,
        stopped_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- The language of someone's screens; null follows English.
      ALTER TABLE users ADD COLUMN language TEXT;
    `,
    down: `
      ALTER TABLE users DROP COLUMN language;
      DROP TABLE log_targets;
      DROP TABLE api_answers;
      ALTER TABLE api_keys DROP COLUMN may_send;
      ALTER TABLE api_keys DROP COLUMN parts;
      ALTER TABLE api_keys DROP COLUMN user_id;
      ALTER TABLE api_keys DROP COLUMN access;
    `,
  },
  {
    version: 82,
    name: 'own_account_sign_in',
    up: `
      -- Google and Microsoft accounts the business signed in to through its own app there. The
      -- keys are in workspace_meta, sealed (see connections/ownAccounts.ts).
      CREATE TABLE own_accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
        subject TEXT NOT NULL,
        email TEXT NOT NULL,
        -- 1 for a Microsoft account of a person instead of a company.
        personal INTEGER NOT NULL DEFAULT 0 CHECK (personal IN (0, 1)),
        uses TEXT NOT NULL CHECK (json_valid(uses)),
        problem TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (provider, subject)
      ) STRICT;

      -- Who may sign in to SAM with Google or Microsoft. The first time ties it to one account.
      CREATE TABLE own_sign_ins (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
        subject TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, provider),
        UNIQUE (provider, subject)
      ) STRICT;

      -- Busy times read from a calendar link, or from the calendar SAM also writes to.
      ALTER TABLE calendar_busy ADD COLUMN source TEXT NOT NULL DEFAULT 'link'
        CHECK (source IN ('link', 'calendar'));

      -- What SAM put in the business's calendar, and the meetings it made in Zoom. "about" says
      -- which booking, class or event it is for; no details of people are kept here.
      CREATE TABLE outside_events (
        id TEXT PRIMARY KEY,
        place TEXT NOT NULL CHECK (place IN ('calendar', 'zoom')),
        about TEXT NOT NULL,
        remote_id TEXT,
        uid TEXT,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        -- A fingerprint of what was written last; null until it arrived.
        written TEXT,
        join_url TEXT,
        problem TEXT,
        asks TEXT CHECK (asks IN ('moved', 'deleted')),
        asks_starts_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (place, about),
        CHECK (asks IS NOT 'moved' OR asks_starts_at IS NOT NULL)
      ) STRICT;

      -- A new video link for each booking: from the calendar (Meet or Teams) or from Zoom.
      ALTER TABLE booking_pages ADD COLUMN video TEXT CHECK (video IN ('calendar', 'zoom'));
      ALTER TABLE bookings ADD COLUMN video TEXT CHECK (video IN ('calendar', 'zoom'));
      ALTER TABLE bookings ADD COLUMN video_url TEXT;

      -- Files that stay in Google Drive or OneDrive, linked to a record.
      CREATE TABLE cloud_links (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('google', 'microsoft')),
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        url TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT REFERENCES companies(id) ON DELETE CASCADE,
        deal_id TEXT REFERENCES deals(id) ON DELETE CASCADE,
        ticket_id TEXT REFERENCES tickets(id) ON DELETE CASCADE,
        added_by TEXT,
        created_at TEXT NOT NULL,
        CHECK ((contact_id IS NOT NULL) + (company_id IS NOT NULL) + (deal_id IS NOT NULL)
          + (ticket_id IS NOT NULL) = 1)
      ) STRICT;
      CREATE INDEX cloud_links_contact ON cloud_links(contact_id);
      CREATE INDEX cloud_links_company ON cloud_links(company_id);
      CREATE INDEX cloud_links_deal ON cloud_links(deal_id);
      CREATE INDEX cloud_links_ticket ON cloud_links(ticket_id);
    `,
    down: `
      DROP TABLE cloud_links;
      ALTER TABLE bookings DROP COLUMN video_url;
      ALTER TABLE bookings DROP COLUMN video;
      ALTER TABLE booking_pages DROP COLUMN video;
      DROP TABLE outside_events;
      DELETE FROM calendar_busy WHERE source = 'calendar';
      ALTER TABLE calendar_busy DROP COLUMN source;
      DROP TABLE own_sign_ins;
      DROP TABLE own_accounts;
    `,
  },
  {
    version: 83,
    name: 'phone_calls',
    up: `
      -- Each colleague's own phone, which rings first when SAM places a call through Twilio.
      CREATE TABLE phone_people (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        phone TEXT NOT NULL
      ) STRICT;

      -- Calls placed through the business's own Twilio account. A call from someone's own phone
      -- is only logged on the timeline, as SAM can't see it.
      CREATE TABLE phone_calls (
        id TEXT PRIMARY KEY,
        -- Twilio's ids: the call to our own phone, and the one to the customer.
        sid TEXT UNIQUE,
        customer_sid TEXT,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        number TEXT NOT NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL CHECK (status IN ('ringing_you', 'ringing_them', 'talking', 'ended')),
        outcome TEXT,
        problem TEXT,
        -- What both sides heard before the recording started; without it nothing is recorded.
        notice TEXT,
        recording TEXT NOT NULL DEFAULT 'none'
          CHECK (recording IN ('none', 'waiting', 'saved', 'removed', 'missing')),
        recording_sid TEXT,
        seconds INTEGER CHECK (seconds >= 0),
        -- Millionths of the currency: a minute costs a fraction of a cent.
        cost_micros INTEGER CHECK (cost_micros >= 0),
        currency TEXT,
        our_seconds INTEGER,
        their_seconds INTEGER,
        left_message TEXT,
        -- What the caller typed about it afterwards.
        said TEXT,
        note_id TEXT REFERENCES call_notes(id) ON DELETE SET NULL,
        event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        -- When to ask Twilio again for the price and the recording; null when all is known.
        look_at TEXT,
        looks INTEGER NOT NULL DEFAULT 0,
        CHECK (recording = 'none' OR notice IS NOT NULL)
      ) STRICT;
      CREATE INDEX phone_calls_contact ON phone_calls(contact_id);
      CREATE INDEX phone_calls_started ON phone_calls(started_at);
      CREATE INDEX phone_calls_event ON phone_calls(event_id);
      CREATE INDEX phone_calls_look ON phone_calls(look_at) WHERE look_at IS NOT NULL;

      -- Calls nobody answered, one row for each number until somebody called back.
      CREATE TABLE missed_calls (
        id TEXT PRIMARY KEY,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        -- Null: the number was hidden, or not found in the email about it.
        number TEXT,
        source TEXT NOT NULL CHECK (source IN ('typed', 'email', 'twilio')),
        times INTEGER NOT NULL DEFAULT 1 CHECK (times > 0),
        came_at TEXT NOT NULL,
        last_at TEXT NOT NULL,
        due_at TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        -- The message they left.
        note_id TEXT REFERENCES call_notes(id) ON DELETE SET NULL,
        message_read INTEGER NOT NULL DEFAULT 0 CHECK (message_read IN (0, 1)),
        -- What to know about it, such as an email whose sender could not be checked.
        remark TEXT,
        called_back_at TEXT,
        texted_at TEXT
      ) STRICT;
      CREATE INDEX missed_calls_contact ON missed_calls(contact_id);
      CREATE INDEX missed_calls_number ON missed_calls(number);
      CREATE INDEX missed_calls_came ON missed_calls(came_at);

      -- People to call one after another.
      CREATE TABLE dial_lists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE dial_people (
        list_id TEXT NOT NULL REFERENCES dial_lists(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        outcome TEXT,
        done_at TEXT,
        PRIMARY KEY (list_id, contact_id)
      ) STRICT;
      CREATE INDEX dial_people_contact ON dial_people(contact_id);

      -- Messages to leave when a call someone made reaches a voicemail.
      CREATE TABLE voice_messages (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        -- Typed words are read out by a computer's voice.
        kind TEXT NOT NULL CHECK (kind IN ('typed', 'recorded')),
        words TEXT,
        marketing INTEGER NOT NULL CHECK (marketing IN (0, 1)),
        call_sid TEXT,
        recording_sid TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        CHECK ((kind = 'typed') = (words IS NOT NULL))
      ) STRICT;

      -- What someone said about being called: never, and whether a computer's voice or an advert
      -- may be left on their voicemail, in the words they agreed to.
      CREATE TABLE call_choices (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
        do_not_call INTEGER NOT NULL DEFAULT 0 CHECK (do_not_call IN (0, 1)),
        agreed_at TEXT,
        agreed_words TEXT,
        agreed_how TEXT,
        updated_at TEXT NOT NULL,
        CHECK ((agreed_at IS NULL) = (agreed_words IS NULL)),
        CHECK ((agreed_at IS NULL) = (agreed_how IS NULL))
      ) STRICT;
    `,
    down: `
      DROP TABLE call_choices;
      DROP TABLE voice_messages;
      DROP TABLE dial_people;
      DROP TABLE dial_lists;
      DROP TABLE missed_calls;
      DROP TABLE phone_calls;
      DROP TABLE phone_people;
    `,
  },
  {
    version: 84,
    name: 'social_and_messages',
    up: `
      -- The business's own accounts. The keys are in workspace_meta, encrypted.
      CREATE TABLE social_accounts (
        network TEXT PRIMARY KEY CHECK (network IN ('bluesky', 'mastodon', 'facebook', 'instagram', 'telegram')),
        account_id TEXT NOT NULL,
        name TEXT NOT NULL,
        -- Mastodon: the server the account is on.
        server TEXT,
        -- Messages and comments go in the team inbox.
        inbox INTEGER NOT NULL DEFAULT 0 CHECK (inbox IN (0, 1)),
        -- How far messages and comments were read.
        messages_to TEXT,
        comments_to TEXT,
        checked_at TEXT,
        problem TEXT,
        connected_at TEXT NOT NULL
      ) STRICT;

      -- Posts that SAM puts up itself, once a person said so.
      ALTER TABLE social_posts ADD COLUMN by_sam INTEGER NOT NULL DEFAULT 0 CHECK (by_sam IN (0, 1));
      -- 'check': nobody knows whether it went out, so it is never sent again by itself.
      ALTER TABLE social_posts ADD COLUMN send_state TEXT CHECK (send_state IN ('sending', 'failed', 'check'));
      ALTER TABLE social_posts ADD COLUMN send_note TEXT;
      ALTER TABLE social_posts ADD COLUMN remote_id TEXT;
      ALTER TABLE social_posts ADD COLUMN remote_url TEXT;
      ALTER TABLE social_posts ADD COLUMN picture_id TEXT REFERENCES email_pictures(id) ON DELETE SET NULL;
      ALTER TABLE social_posts ADD COLUMN picture_alt TEXT;
      -- While Instagram fetches the picture from the relay: the secret of its address.
      ALTER TABLE social_posts ADD COLUMN picture_token TEXT;
      ALTER TABLE social_posts ADD COLUMN campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL;
      -- What the network counted, null where it does not say.
      ALTER TABLE social_posts ADD COLUMN likes INTEGER CHECK (likes >= 0);
      ALTER TABLE social_posts ADD COLUMN comments INTEGER CHECK (comments >= 0);
      ALTER TABLE social_posts ADD COLUMN shares INTEGER CHECK (shares >= 0);
      ALTER TABLE social_posts ADD COLUMN reach INTEGER CHECK (reach >= 0);
      ALTER TABLE social_posts ADD COLUMN counted_at TEXT;
      ALTER TABLE social_posts ADD COLUMN approval_status TEXT CHECK (approval_status IN ('pending', 'approved', 'rejected'));
      ALTER TABLE social_posts ADD COLUMN approval_requested_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE social_posts ADD COLUMN approval_requested_at TEXT;
      ALTER TABLE social_posts ADD COLUMN approval_decided_by TEXT REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE social_posts ADD COLUMN approval_decided_at TEXT;
      ALTER TABLE social_posts ADD COLUMN approval_note TEXT;
      CREATE INDEX social_posts_campaign ON social_posts(campaign_id);

      -- The team inbox takes more channels. A new column, so no conversation is touched.
      ALTER TABLE mail_conversations RENAME COLUMN channel TO old_channel;
      ALTER TABLE mail_conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'email'
        CHECK (channel IN ('email', 'sms', 'whatsapp', 'facebook', 'instagram', 'telegram'));
      UPDATE mail_conversations SET channel = old_channel;
      ALTER TABLE mail_conversations DROP COLUMN old_channel;
      -- Who writes on a network, and where an answer goes: the person's chat, or one comment.
      CREATE TABLE social_people (
        network TEXT NOT NULL CHECK (network IN ('facebook', 'instagram', 'telegram')),
        person_id TEXT NOT NULL,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (network, person_id)
      ) STRICT;
      CREATE INDEX social_people_contact ON social_people(contact_id);
      CREATE TABLE social_threads (
        conversation_id TEXT PRIMARY KEY REFERENCES mail_conversations(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('message', 'comment')),
        remote_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX social_threads_remote ON social_threads(remote_id);

      -- Lead forms on Google and Meta. Their keys are in workspace_meta, encrypted.
      CREATE TABLE lead_forms (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (source IN ('google', 'meta')),
        name TEXT NOT NULL CHECK (name <> ''),
        -- Meta's own number of the form.
        remote_id TEXT UNIQUE,
        campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
        -- The question or tick box that asks for marketing email, and its words.
        consent_question TEXT,
        consent_answer TEXT,
        consent_text TEXT,
        read_to TEXT,
        checked_at TEXT,
        problem TEXT,
        tested_at TEXT,
        created_at TEXT NOT NULL,
        CHECK ((source = 'meta') = (remote_id IS NOT NULL)),
        CHECK (consent_question IS NULL OR (consent_answer IS NOT NULL AND consent_text IS NOT NULL))
      ) STRICT;

      -- Reviews people left elsewhere, and the business's answers.
      CREATE TABLE reviews (
        id TEXT PRIMARY KEY,
        site TEXT NOT NULL CHECK (site IN ('google', 'facebook', 'trustpilot', 'other')),
        author TEXT NOT NULL,
        stars INTEGER CHECK (stars BETWEEN 1 AND 5),
        body TEXT NOT NULL,
        reviewed_on TEXT NOT NULL,
        url TEXT,
        -- The email that told about it: its text still has to be checked by a person.
        mail_id TEXT UNIQUE,
        answer TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'approved', 'answered')),
        approved_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        approved_at TEXT,
        answered_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (status = 'new' OR answer IS NOT NULL)
      ) STRICT;
      CREATE INDEX reviews_status ON reviews(status, reviewed_on);

      -- Whether someone agreed that ad services may be told about them, in the words they saw.
      CREATE TABLE ad_consents (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
        agreed INTEGER NOT NULL CHECK (agreed IN (0, 1)),
        words TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE ad_consents;
      DROP TABLE reviews;
      DROP TABLE lead_forms;
      DROP TABLE social_threads;
      DROP TABLE social_people;
      DELETE FROM mail_conversations WHERE channel IN ('facebook', 'instagram', 'telegram');
      ALTER TABLE mail_conversations RENAME COLUMN channel TO new_channel;
      ALTER TABLE mail_conversations ADD COLUMN channel TEXT NOT NULL DEFAULT 'email'
        CHECK (channel IN ('email', 'sms', 'whatsapp'));
      UPDATE mail_conversations SET channel = new_channel;
      ALTER TABLE mail_conversations DROP COLUMN new_channel;
      DROP INDEX social_posts_campaign;
      ALTER TABLE social_posts DROP COLUMN approval_note;
      ALTER TABLE social_posts DROP COLUMN approval_decided_at;
      ALTER TABLE social_posts DROP COLUMN approval_decided_by;
      ALTER TABLE social_posts DROP COLUMN approval_requested_at;
      ALTER TABLE social_posts DROP COLUMN approval_requested_by;
      ALTER TABLE social_posts DROP COLUMN approval_status;
      ALTER TABLE social_posts DROP COLUMN counted_at;
      ALTER TABLE social_posts DROP COLUMN reach;
      ALTER TABLE social_posts DROP COLUMN shares;
      ALTER TABLE social_posts DROP COLUMN comments;
      ALTER TABLE social_posts DROP COLUMN likes;
      ALTER TABLE social_posts DROP COLUMN campaign_id;
      ALTER TABLE social_posts DROP COLUMN picture_token;
      ALTER TABLE social_posts DROP COLUMN picture_alt;
      ALTER TABLE social_posts DROP COLUMN picture_id;
      ALTER TABLE social_posts DROP COLUMN remote_url;
      ALTER TABLE social_posts DROP COLUMN remote_id;
      ALTER TABLE social_posts DROP COLUMN send_note;
      ALTER TABLE social_posts DROP COLUMN send_state;
      ALTER TABLE social_posts DROP COLUMN by_sam;
      DROP TABLE social_accounts;
    `,
  },
  {
    version: 85,
    name: 'getting_paid',
    up: `
      -- How customers can pay the business directly. A change is a new row, so it stays known
      -- which details an earlier invoice went out with.
      CREATE TABLE pay_details (
        id TEXT PRIMARY KEY,
        details TEXT NOT NULL,
        changed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      -- The random code printed on an invoice or quote, and the secret of its page to pay on.
      CREATE TABLE document_codes (
        code TEXT PRIMARY KEY,
        invoice_id TEXT UNIQUE REFERENCES invoices(id) ON DELETE CASCADE,
        quote_id TEXT UNIQUE REFERENCES quotes(id) ON DELETE CASCADE,
        pay_token TEXT UNIQUE,
        created_at TEXT NOT NULL,
        CHECK ((invoice_id IS NULL) <> (quote_id IS NULL)),
        CHECK ((invoice_id IS NULL) = (pay_token IS NULL))
      ) STRICT;

      CREATE TABLE bank_files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('camt', 'ofx', 'csv')),
        added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      -- Money that came in. line_key is the same whenever the bank gives the same line again.
      CREATE TABLE bank_lines (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES bank_files(id) ON DELETE CASCADE,
        line_key TEXT NOT NULL UNIQUE,
        booked_on TEXT NOT NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        currency TEXT NOT NULL,
        payer TEXT NOT NULL,
        reference TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'recorded', 'aside')),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_bank_lines_status ON bank_lines(status, booked_on);
      CREATE INDEX idx_bank_lines_file ON bank_lines(file_id);

      CREATE TABLE bank_line_payments (
        payment_id TEXT PRIMARY KEY REFERENCES payments(id) ON DELETE CASCADE,
        line_id TEXT NOT NULL REFERENCES bank_lines(id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX idx_bank_line_payments_line ON bank_line_payments(line_id);

      -- Which column is what in a bank's CSV file, known by the file's first row.
      CREATE TABLE bank_layouts (
        header TEXT PRIMARY KEY,
        layout TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- What the accounting program already has. No link to the record: what was undone here
      -- after it was sent must still be known.
      CREATE TABLE accounting_sent (
        program TEXT NOT NULL CHECK (program IN ('xero', 'quickbooks', 'sage', 'zoho', 'gnucash')),
        kind TEXT NOT NULL CHECK (kind IN ('invoice', 'credit_note', 'payment', 'refund', 'expense')),
        record_id TEXT NOT NULL,
        label TEXT NOT NULL,
        cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        PRIMARY KEY (program, kind, record_id)
      ) STRICT;

      -- Both days included. moved_end: the contract ends that many days later for it.
      CREATE TABLE contract_pauses (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL REFERENCES service_contracts(id) ON DELETE CASCADE,
        from_on TEXT NOT NULL,
        until_on TEXT NOT NULL CHECK (until_on >= from_on),
        moved_end INTEGER NOT NULL DEFAULT 0 CHECK (moved_end >= 0),
        told_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_contract_pauses_contract ON contract_pauses(contract_id, from_on);

      -- A contract that was given a later end: a renewal, on the day it was agreed.
      CREATE TABLE contract_extensions (
        id TEXT PRIMARY KEY,
        contract_id TEXT NOT NULL REFERENCES service_contracts(id) ON DELETE CASCADE,
        old_end TEXT NOT NULL,
        new_end TEXT,
        extended_on TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_contract_extensions_contract ON contract_extensions(contract_id);
      -- What a contract brings in each month, for one not paid with a repeat invoice.
      ALTER TABLE service_contracts ADD COLUMN monthly_cents INTEGER CHECK (monthly_cents >= 0);
      ALTER TABLE service_contracts ADD COLUMN monthly_currency TEXT;

      -- Customers who withdrew from something they bought online.
      CREATE TABLE withdrawals (
        id TEXT PRIMARY KEY,
        source_key TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        reference TEXT NOT NULL,
        email TEXT NOT NULL,
        stated_at TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL,
        shop_order_id TEXT REFERENCES shop_orders(id) ON DELETE SET NULL,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        -- The day it was bought, when SAM knows which sale it is.
        sold_on TEXT,
        receipt_sent_at TEXT,
        receipt_problem TEXT,
        done_at TEXT,
        done_by TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX idx_withdrawals_contact ON withdrawals(contact_id);
    `,
    down: `
      DROP TABLE withdrawals;
      ALTER TABLE service_contracts DROP COLUMN monthly_currency;
      ALTER TABLE service_contracts DROP COLUMN monthly_cents;
      DROP TABLE contract_extensions;
      DROP TABLE contract_pauses;
      DROP TABLE accounting_sent;
      DROP TABLE bank_layouts;
      DROP TABLE bank_line_payments;
      DROP TABLE bank_lines;
      DROP TABLE bank_files;
      DROP TABLE document_codes;
      DROP TABLE pay_details;
    `,
  },
  {
    version: 86,
    name: 'ai_front_desk',
    up: `
      -- The owner's questions to someone who writes in the website chat, and what they said.
      CREATE TABLE chat_leads (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        -- As they were when the chat started: changing them later changes nothing here.
        questions TEXT NOT NULL CHECK (json_valid(questions)),
        answers TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(answers)),
        -- How often the same question was asked again.
        repeats INTEGER NOT NULL DEFAULT 0 CHECK (repeats >= 0),
        status TEXT NOT NULL CHECK (status IN ('asking', 'email', 'done', 'stopped')),
        fit TEXT CHECK (fit IN ('good', 'unsure', 'no')),
        created_at TEXT NOT NULL,
        finished_at TEXT,
        CHECK ((status = 'done') = (fit IS NOT NULL))
      ) STRICT;

      -- Texts and WhatsApp messages the AI looked at (see ai_answers for the website chat).
      CREATE TABLE text_answers (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES mail_conversations(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL UNIQUE REFERENCES mail_messages(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        answer TEXT,
        sources TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources)),
        status TEXT NOT NULL CHECK (status IN ('waiting', 'sent', 'no_article', 'skipped')),
        -- Someone on the team said it was wrong.
        wrong INTEGER NOT NULL DEFAULT 0 CHECK (wrong IN (0, 1)),
        -- 0 once the conversation was done or given back: the AI's answers are counted afresh.
        counts INTEGER NOT NULL DEFAULT 1 CHECK (counts IN (0, 1)),
        created_at TEXT NOT NULL,
        CHECK (status <> 'sent' OR answer IS NOT NULL)
      ) STRICT;
      CREATE INDEX text_answers_conversation ON text_answers(conversation_id, created_at);
      CREATE INDEX text_answers_status ON text_answers(status, created_at);

      -- Conversations by text where a person answers from here on and the AI stays quiet.
      CREATE TABLE text_handovers (
        conversation_id TEXT PRIMARY KEY REFERENCES mail_conversations(id) ON DELETE CASCADE,
        why TEXT NOT NULL CHECK (why IN ('customer', 'team', 'unknown', 'upset', 'limit')),
        at TEXT NOT NULL
      ) STRICT;

      -- Lookup tables a person made for one AI agent to keep. Without the agent they stay as
      -- ordinary tables.
      CREATE TABLE agent_tables (
        table_id TEXT PRIMARY KEY REFERENCES lookup_tables(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
        row_limit INTEGER NOT NULL CHECK (row_limit BETWEEN 1 AND 500)
      ) STRICT;
      CREATE INDEX agent_tables_agent ON agent_tables(agent_id);
    `,
    down: `
      DROP TABLE agent_tables;
      DROP TABLE text_handovers;
      DROP TABLE text_answers;
      DROP TABLE chat_leads;
    `,
  },
  {
    version: 87,
    name: 'company_facts',
    up: `
      -- What open registers and a company's own website say about it. Never about its people.
      CREATE TABLE company_facts (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('name', 'industry', 'postcode', 'region', 'country',
          'address', 'phone', 'email', 'number', 'lei', 'status')),
        value TEXT NOT NULL CHECK (value <> ''),
        source TEXT NOT NULL CHECK (source IN ('gleif', 'companies_house', 'website')),
        source_url TEXT NOT NULL,
        found_at TEXT NOT NULL,
        -- What a person took over, and when: it stays when the source says something else later.
        taken_value TEXT,
        taken_at TEXT,
        UNIQUE (company_id, kind, source),
        CHECK ((taken_value IS NULL) = (taken_at IS NULL))
      ) STRICT;

      -- Companies a person asked SAM to keep an eye on.
      CREATE TABLE company_watches (
        company_id TEXT PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
        register INTEGER NOT NULL CHECK (register IN (0, 1)),
        page_url TEXT,
        visits INTEGER NOT NULL CHECK (visits IN (0, 1)),
        -- What the register and the page said last time, to compare with.
        register_seen TEXT CHECK (json_valid(register_seen)),
        page_seen TEXT CHECK (json_valid(page_seen)),
        visits_since TEXT NOT NULL,
        checked_at TEXT,
        next_at TEXT NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
        problem TEXT,
        stopped_at TEXT,
        CHECK (register = 1 OR visits = 1 OR page_url IS NOT NULL)
      ) STRICT;
      CREATE INDEX company_watches_next ON company_watches(next_at) WHERE stopped_at IS NULL;

      -- Companies someone is looking at as possible customers.
      CREATE TABLE company_prospects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (name <> ''),
        website TEXT,
        number TEXT,
        address TEXT,
        postcode TEXT,
        country TEXT,
        industry TEXT,
        source TEXT NOT NULL CHECK (source IN ('companies_house', 'typed')),
        phone TEXT,
        -- A general address of the business, never one person's.
        email TEXT,
        -- What their website says: sentences with the words they come from and the page.
        about TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(about)),
        fits TEXT,
        subject TEXT,
        body TEXT,
        note TEXT,
        read_at TEXT,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        template_id TEXT REFERENCES email_templates(id) ON DELETE SET NULL,
        sent_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX company_prospects_company ON company_prospects(company_id);
    `,
    down: `
      DROP TABLE company_prospects;
      DROP TABLE company_watches;
      DROP TABLE company_facts;
    `,
  },
  {
    version: 88,
    name: 'ads_and_reports',
    up: `
      -- Ads a person plans in SAM and puts live themselves in the ad company's own screen. Its
      -- name, tag, dates and cost are those of its marketing campaign.
      CREATE TABLE ad_plans (
        id TEXT PRIMARY KEY,
        campaign_id TEXT NOT NULL UNIQUE REFERENCES campaigns(id) ON DELETE CASCADE,
        service TEXT NOT NULL CHECK (service IN ('google', 'meta', 'microsoft', 'linkedin', 'chatgpt')),
        goal TEXT NOT NULL CHECK (goal IN ('visits', 'leads', 'sales', 'known')),
        page_url TEXT NOT NULL,
        area TEXT NOT NULL DEFAULT '',
        keywords TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(keywords)),
        currency TEXT NOT NULL CHECK (length(currency) = 3),
        daily_cents INTEGER NOT NULL CHECK (daily_cents > 0),
        headlines TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(headlines)),
        texts TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(texts)),
        picture_id TEXT REFERENCES email_pictures(id) ON DELETE SET NULL,
        -- Warn when this much is spent and nobody has got in touch.
        warn_cents INTEGER CHECK (warn_cents > 0),
        -- What the ad company's reports call this campaign, as a person matched it.
        report_names TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(report_names)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- What the ad companies' own reports say was spent.
      CREATE TABLE ad_costs (
        plan_id TEXT NOT NULL REFERENCES ad_plans(id) ON DELETE CASCADE,
        from_on TEXT NOT NULL,
        until_on TEXT NOT NULL,
        currency TEXT NOT NULL CHECK (length(currency) = 3),
        cost_cents INTEGER NOT NULL CHECK (cost_cents >= 0),
        clicks INTEGER NOT NULL CHECK (clicks >= 0),
        PRIMARY KEY (plan_id, from_on, until_on, currency),
        CHECK (from_on <= until_on)
      ) STRICT;

      -- What a contract's price a month was, from when: reports on the past need the old price.
      CREATE TABLE contract_prices (
        contract_id TEXT NOT NULL REFERENCES service_contracts(id) ON DELETE CASCADE,
        since TEXT NOT NULL,
        cents INTEGER,
        currency TEXT,
        PRIMARY KEY (contract_id, since)
      ) STRICT;
      INSERT INTO contract_prices (contract_id, since, cents, currency)
        SELECT id, created_at, monthly_cents, monthly_currency FROM service_contracts;
      CREATE TRIGGER contract_prices_new AFTER INSERT ON service_contracts BEGIN
        INSERT INTO contract_prices (contract_id, since, cents, currency)
          VALUES (NEW.id, NEW.created_at, NEW.monthly_cents, NEW.monthly_currency);
      END;
      CREATE TRIGGER contract_prices_changed AFTER UPDATE OF monthly_cents, monthly_currency
        ON service_contracts
        WHEN OLD.monthly_cents IS NOT NEW.monthly_cents
          OR OLD.monthly_currency IS NOT NEW.monthly_currency
      BEGIN
        INSERT INTO contract_prices (contract_id, since, cents, currency)
          VALUES (NEW.id, NEW.updated_at, NEW.monthly_cents, NEW.monthly_currency)
          ON CONFLICT (contract_id, since)
            DO UPDATE SET cents = excluded.cents, currency = excluded.currency;
      END;

      -- What the last data export held, to tell what changed or is gone since.
      CREATE TABLE export_seen (
        kind TEXT NOT NULL,
        record_id TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (kind, record_id)
      ) STRICT;
    `,
    down: `
      DROP TABLE export_seen;
      DROP TRIGGER contract_prices_changed;
      DROP TRIGGER contract_prices_new;
      DROP TABLE contract_prices;
      DROP TABLE ad_costs;
      DROP TABLE ad_plans;
    `,
  },
  {
    version: 89,
    name: 'connections_and_media',
    up: `
      -- A key the sender puts in a header, for programs that can't sign (Zapier, Make).
      ALTER TABLE inbound_webhooks ADD COLUMN easy_key TEXT
        CHECK (easy_key IS NULL OR length(easy_key) >= 32);
      -- What was said and seen in a sound or video file on a record.
      CREATE TABLE file_listens (
        file_id TEXT PRIMARY KEY REFERENCES files (id) ON DELETE CASCADE,
        transcript TEXT NOT NULL,
        seen TEXT NOT NULL CHECK (json_valid(seen)),
        summary TEXT,
        warning TEXT,
        language TEXT NOT NULL,
        seconds INTEGER NOT NULL CHECK (seconds >= 0),
        created_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE file_listens;
      ALTER TABLE inbound_webhooks DROP COLUMN easy_key;
    `,
  },
  {
    version: 90,
    name: 'visits_to_paid',
    up: `
      -- What a visit cost the customer: products, parts and time, as an invoice takes them.
      ALTER TABLE field_jobs ADD COLUMN lines TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(lines));
      ALTER TABLE field_jobs ADD COLUMN invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL;
      -- What has to be ticked, read off or photographed there.
      ALTER TABLE field_jobs ADD COLUMN checks TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(checks));
      -- Visits planned together, every week or month.
      ALTER TABLE field_jobs ADD COLUMN series_id TEXT;
      -- Whether the customer is written to, and the day and time they were last told and reminded of.
      ALTER TABLE field_jobs ADD COLUMN tell_customer INTEGER NOT NULL DEFAULT 0
        CHECK (tell_customer IN (0, 1));
      ALTER TABLE field_jobs ADD COLUMN told_of TEXT;
      ALTER TABLE field_jobs ADD COLUMN reminded_of TEXT;
      ALTER TABLE field_jobs ADD COLUMN tell_error TEXT;
      ALTER TABLE field_jobs ADD COLUMN on_way_at TEXT;
      CREATE INDEX field_jobs_series ON field_jobs(series_id);
      CREATE TABLE visit_checklists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
        items TEXT NOT NULL CHECK (json_valid(items)),
        created_at TEXT NOT NULL
      ) STRICT;
      -- When each person works, by day of the week; null follows the business.
      ALTER TABLE users ADD COLUMN work_hours TEXT CHECK (work_hours IS NULL OR json_valid(work_hours));
      -- A small picture for customers, as a data address.
      ALTER TABLE users ADD COLUMN photo TEXT;
      CREATE TABLE days_off (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        from_on TEXT NOT NULL,
        until_on TEXT NOT NULL,
        note TEXT,
        CHECK (from_on <= until_on)
      ) STRICT;
      CREATE INDEX days_off_user ON days_off(user_id, until_on);
      -- Customers choose who they book, and answer the questions of a form.
      ALTER TABLE booking_pages ADD COLUMN choose_host INTEGER NOT NULL DEFAULT 0
        CHECK (choose_host IN (0, 1));
      ALTER TABLE booking_pages ADD COLUMN form_id TEXT REFERENCES forms(id) ON DELETE SET NULL;
      ALTER TABLE bookings ADD COLUMN series_id TEXT;
      ALTER TABLE bookings ADD COLUMN answers TEXT CHECK (answers IS NULL OR json_valid(answers));
      -- A small picture for quotes, as a data address.
      ALTER TABLE products ADD COLUMN picture TEXT;
      -- Times nobody can book, for one person or (null) the whole business.
      CREATE TABLE blocked_times (
        id TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        starts_at TEXT NOT NULL,
        ends_at TEXT NOT NULL,
        note TEXT,
        CHECK (starts_at < ends_at)
      ) STRICT;
      CREATE INDEX blocked_times_time ON blocked_times(starts_at);
    `,
    down: `
      DROP TABLE blocked_times;
      ALTER TABLE products DROP COLUMN picture;
      ALTER TABLE bookings DROP COLUMN answers;
      ALTER TABLE bookings DROP COLUMN series_id;
      ALTER TABLE booking_pages DROP COLUMN form_id;
      ALTER TABLE booking_pages DROP COLUMN choose_host;
      DROP TABLE days_off;
      ALTER TABLE users DROP COLUMN photo;
      ALTER TABLE users DROP COLUMN work_hours;
      DROP TABLE visit_checklists;
      DROP INDEX field_jobs_series;
      ALTER TABLE field_jobs DROP COLUMN on_way_at;
      ALTER TABLE field_jobs DROP COLUMN tell_error;
      ALTER TABLE field_jobs DROP COLUMN reminded_of;
      ALTER TABLE field_jobs DROP COLUMN told_of;
      ALTER TABLE field_jobs DROP COLUMN tell_customer;
      ALTER TABLE field_jobs DROP COLUMN series_id;
      ALTER TABLE field_jobs DROP COLUMN checks;
      ALTER TABLE field_jobs DROP COLUMN invoice_id;
      ALTER TABLE field_jobs DROP COLUMN lines;
    `,
  },
  {
    version: 91,
    name: 'run_the_business',
    up: `
      -- Bills the business has to pay.
      CREATE TABLE bills (
        id TEXT PRIMARY KEY,
        supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
        payee TEXT NOT NULL CHECK (length(trim(payee)) > 0),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        currency TEXT NOT NULL,
        due_on TEXT NOT NULL,
        reference TEXT,
        category TEXT NOT NULL,
        note TEXT,
        repeats TEXT CHECK (repeats IN ('week', 'month', 'year')),
        purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        paid_on TEXT,
        expense_id TEXT REFERENCES expenses(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX bills_due ON bills(paid_on, due_on);
      -- What a job cost: people's hours and what was spent on a visit.
      ALTER TABLE users ADD COLUMN hour_cost_cents INTEGER CHECK (hour_cost_cents >= 0);
      ALTER TABLE expenses ADD COLUMN job_id TEXT REFERENCES field_jobs(id) ON DELETE SET NULL;
      CREATE TABLE clock_entries (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        -- Empty for a time that was never clocked and waits for a yes.
        in_at TEXT NOT NULL,
        out_at TEXT,
        break_minutes INTEGER NOT NULL DEFAULT 0 CHECK (break_minutes >= 0),
        break_since TEXT,
        asked TEXT CHECK (asked IS NULL OR json_valid(asked)),
        reminded INTEGER NOT NULL DEFAULT 0 CHECK (reminded IN (0, 1))
      ) STRICT;
      CREATE INDEX clock_entries_time ON clock_entries(in_at);
      CREATE UNIQUE INDEX clock_entries_now ON clock_entries(user_id)
        WHERE out_at IS NULL AND in_at <> '';
      CREATE TABLE shifts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        note TEXT,
        CHECK (start_at < end_at)
      ) STRICT;
      CREATE INDEX shifts_user ON shifts(user_id, day);
      CREATE INDEX shifts_day ON shifts(day);
      CREATE TABLE shift_requests (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('give', 'off')),
        shift_id TEXT REFERENCES shifts(id) ON DELETE CASCADE,
        to_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        from_on TEXT,
        until_on TEXT,
        note TEXT
      ) STRICT;
      -- Tips belong to whoever did the work; they are not sales and carry no tax.
      CREATE TABLE tips (
        id TEXT PRIMARY KEY,
        reference TEXT NOT NULL UNIQUE,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        currency TEXT NOT NULL,
        paid_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE tips;
      DROP TABLE shift_requests;
      DROP TABLE shifts;
      DROP TABLE clock_entries;
      ALTER TABLE expenses DROP COLUMN job_id;
      ALTER TABLE users DROP COLUMN hour_cost_cents;
      DROP TABLE bills;
    `,
  },
  {
    version: 92,
    name: 'regular_customers',
    up: `
      -- What a booking page does besides: other services, a waiting list, a paper to sign, a fee.
      CREATE TABLE booking_more (
        page_id TEXT PRIMARY KEY REFERENCES booking_pages(id) ON DELETE CASCADE,
        add_ons TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(add_ons)),
        waiting INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1)),
        template_id TEXT REFERENCES contract_templates(id) ON DELETE SET NULL,
        no_show_cents INTEGER CHECK (no_show_cents > 0),
        free_cancel_hours INTEGER NOT NULL DEFAULT 24 CHECK (free_cancel_hours BETWEEN 0 AND 336)
      ) STRICT;
      ALTER TABLE bookings ADD COLUMN add_ons TEXT CHECK (add_ons IS NULL OR json_valid(add_ons));
      ALTER TABLE bookings ADD COLUMN no_show_at TEXT;
      CREATE TABLE booking_waits (
        id TEXT PRIMARY KEY,
        page_id TEXT NOT NULL REFERENCES booking_pages(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL,
        day TEXT NOT NULL,
        part TEXT NOT NULL CHECK (part IN ('any', 'morning', 'afternoon')),
        status TEXT NOT NULL CHECK (status IN ('waiting', 'booked', 'gone')),
        booking_id TEXT REFERENCES bookings(id) ON DELETE SET NULL,
        source_ref TEXT UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX booking_waits_open ON booking_waits (status, day);
      -- One signed paper can count for several bookings.
      CREATE TABLE booking_papers (
        booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        contract_id TEXT NOT NULL REFERENCES written_contracts(id) ON DELETE CASCADE,
        reminded_at TEXT,
        PRIMARY KEY (booking_id, contract_id)
      ) STRICT;
      -- A card saved for the fee of one booking. SAM never sees the card itself.
      CREATE TABLE booking_cards (
        booking_id TEXT PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('asked', 'saved', 'charging', 'charged', 'failed', 'over')),
        consent TEXT NOT NULL CHECK (length(trim(consent)) > 0),
        cents INTEGER NOT NULL CHECK (cents > 0),
        currency TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        payment_method TEXT,
        card_label TEXT,
        problem TEXT,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        asked_at TEXT NOT NULL,
        agreed_at TEXT
      ) STRICT;
      -- Packs of visits and memberships.
      CREATE TABLE offers (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('pack', 'membership', 'gift')),
        name TEXT NOT NULL CHECK (length(trim(name)) > 0),
        price_cents INTEGER NOT NULL CHECK (price_cents > 0),
        currency TEXT NOT NULL,
        visits INTEGER NOT NULL CHECK (visits >= 0),
        unit TEXT CHECK (unit IN ('week', 'month', 'year')),
        valid_days INTEGER CHECK (valid_days > 0),
        page_ids TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(page_ids)),
        price_list_id TEXT REFERENCES price_lists(id) ON DELETE SET NULL,
        form_id TEXT UNIQUE REFERENCES forms(id) ON DELETE SET NULL,
        active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        CHECK ((kind = 'membership') = (unit IS NOT NULL))
      ) STRICT;
      CREATE TABLE offer_sales (
        id TEXT PRIMARY KEY,
        offer_id TEXT NOT NULL REFERENCES offers(id),
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        visits INTEGER NOT NULL,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        recurring_id TEXT REFERENCES recurring_invoices(id) ON DELETE SET NULL,
        starts_on TEXT NOT NULL,
        ends_on TEXT,
        reminded_at TEXT,
        source_ref TEXT UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX offer_sales_contact ON offer_sales (contact_id);
      CREATE TABLE offer_uses (
        id TEXT PRIMARY KEY,
        sale_id TEXT NOT NULL REFERENCES offer_sales(id) ON DELETE CASCADE,
        booking_id TEXT UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        -- The first day of the period it counts in.
        period TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX offer_uses_sale ON offer_uses (sale_id, period);
      CREATE TABLE gift_cards (
        id TEXT PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        cents INTEGER NOT NULL CHECK (cents > 0),
        currency TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE SET NULL,
        to_name TEXT,
        to_email TEXT,
        message TEXT,
        send_on TEXT NOT NULL,
        sent_at TEXT,
        ends_on TEXT,
        stopped_at TEXT,
        source_ref TEXT UNIQUE,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE gift_card_uses (
        id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL REFERENCES gift_cards(id),
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        cents INTEGER NOT NULL CHECK (cents > 0),
        created_at TEXT NOT NULL
      ) STRICT;
      -- A bank payment that Stripe has started but that has not landed yet.
      CREATE TABLE payments_on_way (
        session_id TEXT PRIMARY KEY,
        invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
        cents INTEGER NOT NULL,
        since TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE payments_on_way;
      DROP TABLE gift_card_uses;
      DROP TABLE gift_cards;
      DROP TABLE offer_uses;
      DROP TABLE offer_sales;
      DROP TABLE offers;
      DROP TABLE booking_cards;
      DROP TABLE booking_papers;
      DROP TABLE booking_waits;
      ALTER TABLE bookings DROP COLUMN no_show_at;
      ALTER TABLE bookings DROP COLUMN add_ons;
      DROP TABLE booking_more;
    `,
  },
  {
    version: 93,
    name: 'small_teams',
    up: `
      -- Shown on the business's own website, because a person picked it.
      ALTER TABLE reviews ADD COLUMN shown INTEGER NOT NULL DEFAULT 0 CHECK (shown IN (0, 1));
      -- Where the business works from: a salon with two addresses has two.
      CREATE TABLE branches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        address TEXT,
        phone TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE branch_people (
        branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        PRIMARY KEY (branch_id, user_id)
      ) STRICT;
      ALTER TABLE booking_pages ADD COLUMN branch_id TEXT REFERENCES branches(id);
      ALTER TABLE bookings ADD COLUMN branch_id TEXT REFERENCES branches(id);
      ALTER TABLE field_jobs ADD COLUMN branch_id TEXT REFERENCES branches(id);
      ALTER TABLE invoices ADD COLUMN branch_id TEXT REFERENCES branches(id);
      -- What comes from something of one place belongs to it, unless someone says otherwise.
      CREATE TRIGGER booking_branch AFTER INSERT ON bookings WHEN NEW.branch_id IS NULL BEGIN
        UPDATE bookings SET branch_id = (SELECT branch_id FROM booking_pages WHERE id = NEW.page_id)
        WHERE id = NEW.id;
      END;
      CREATE TRIGGER job_branch AFTER INSERT ON field_jobs WHEN NEW.branch_id IS NULL BEGIN
        UPDATE field_jobs SET branch_id = coalesce(
          (SELECT branch_id FROM bookings WHERE id = NEW.booking_id),
          (SELECT max(branch_id) FROM branch_people WHERE user_id = NEW.user_id HAVING count(*) = 1))
        WHERE id = NEW.id;
      END;
      CREATE TRIGGER invoice_branch AFTER UPDATE OF invoice_id ON field_jobs
      WHEN NEW.invoice_id IS NOT NULL BEGIN
        UPDATE invoices SET branch_id = NEW.branch_id WHERE id = NEW.invoice_id AND branch_id IS NULL;
      END;
      -- A visit done by someone outside the business, who works through a link without a login.
      CREATE TABLE job_helpers (
        job_id TEXT PRIMARY KEY REFERENCES field_jobs(id) ON DELETE CASCADE,
        supplier_id TEXT NOT NULL REFERENCES suppliers(id),
        token TEXT NOT NULL UNIQUE,
        cents INTEGER NOT NULL CHECK (cents >= 0),
        status TEXT NOT NULL DEFAULT 'asked' CHECK (status IN ('asked', 'accepted', 'declined', 'finished')),
        note TEXT,
        bill_id TEXT,
        -- Photos that still wait on the relay.
        files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files)),
        answered_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE job_helpers;
      DROP TRIGGER invoice_branch;
      DROP TRIGGER job_branch;
      DROP TRIGGER booking_branch;
      ALTER TABLE invoices DROP COLUMN branch_id;
      ALTER TABLE field_jobs DROP COLUMN branch_id;
      ALTER TABLE bookings DROP COLUMN branch_id;
      ALTER TABLE booking_pages DROP COLUMN branch_id;
      DROP TABLE branch_people;
      DROP TABLE branches;
      ALTER TABLE reviews DROP COLUMN shown;
    `,
  },
  {
    version: 94,
    name: 'quick_when_big',
    // Found by using SAM with 100,000 customers and a million events.
    up: `
      CREATE INDEX events_type_recorded ON events(type, recorded_at);
      CREATE INDEX tickets_company ON tickets(company_id);
      CREATE INDEX invoices_company ON invoices(company_id);
      CREATE INDEX invoices_deal ON invoices(deal_id);
      -- Which email someone opened, clicked or answered. Only "= +m.id" can use it: a plain
      -- column makes SQLite convert the other side first.
      CREATE INDEX events_message ON events(type, json_extract(properties, '$.messageId'))
        WHERE json_extract(properties, '$.messageId') IS NOT NULL;
      CREATE INDEX messages_template ON messages(template_id);
      CREATE INDEX messages_ticket ON messages(ticket_id);
    `,
    down: `
      DROP INDEX messages_ticket;
      DROP INDEX messages_template;
      DROP INDEX events_message;
      DROP INDEX invoices_deal;
      DROP INDEX invoices_company;
      DROP INDEX tickets_company;
      DROP INDEX events_type_recorded;
    `,
  },
  {
    version: 95,
    name: 'what_left_and_sealed',
    up: `
      -- What went out of this computer, to whom and how much, added up for each hour.
      CREATE TABLE outside_calls (
        hour TEXT NOT NULL,
        host TEXT NOT NULL,
        port INTEGER NOT NULL,
        reason TEXT NOT NULL,
        ai INTEGER NOT NULL CHECK (ai IN (0, 1)),
        times INTEGER NOT NULL DEFAULT 0,
        sent INTEGER NOT NULL DEFAULT 0,
        received INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (hour, host, port, reason, ai)
      ) STRICT;
      -- Clients whose records only some people, and no outside AI, may see.
      CREATE TABLE sealed_clients (
        id TEXT PRIMARY KEY,
        contact_id TEXT UNIQUE REFERENCES contacts(id) ON DELETE CASCADE,
        company_id TEXT UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
        project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
        ai_may_read INTEGER NOT NULL DEFAULT 0 CHECK (ai_may_read IN (0, 1)),
        people TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(people)),
        sealed_by TEXT,
        created_at TEXT NOT NULL,
        CHECK ((contact_id IS NOT NULL) + (company_id IS NOT NULL) + (project_id IS NOT NULL) = 1)
      ) STRICT;
    `,
    down: `
      DROP TABLE sealed_clients;
      DROP TABLE outside_calls;
    `,
  },
  {
    version: 96,
    name: 'payment_shield_and_ai_receipts',
    up: `
      -- Which bank account each payee is paid into, and who checked a new one by phone.
      CREATE TABLE payee_accounts (
        id TEXT PRIMARY KEY,
        who TEXT NOT NULL,
        payee TEXT NOT NULL,
        account TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('trusted', 'waiting', 'refused')),
        call_number TEXT,
        checked_by TEXT,
        spoke_to TEXT,
        checked_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (who, account)
      ) STRICT;
      ALTER TABLE bills ADD COLUMN pay_to TEXT;
      ALTER TABLE suppliers ADD COLUMN phone_before TEXT;
      ALTER TABLE suppliers ADD COLUMN phone_changed_at TEXT;
      -- Email that pretends to come from somebody the business knows.
      CREATE TABLE mail_warnings (
        id TEXT PRIMARY KEY,
        mail_key TEXT NOT NULL UNIQUE,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        why TEXT NOT NULL,
        at TEXT NOT NULL,
        verdict TEXT CHECK (verdict IN ('fraud', 'fine')),
        decided_by TEXT
      ) STRICT;
      CREATE INDEX mail_warnings_sender ON mail_warnings(sender);
      -- What the AI did and who agreed, each line sealed to the one before. A line can't be
      -- changed or taken out; only its words can go, when a person is erased.
      CREATE TABLE ai_receipts (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        body TEXT,
        body_hash TEXT NOT NULL,
        hash TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ai_receipts_at ON ai_receipts(at);
      CREATE TRIGGER ai_receipts_no_update BEFORE UPDATE ON ai_receipts
        WHEN NEW.body IS NOT NULL OR NEW.seq <> OLD.seq OR NEW.at <> OLD.at
          OR NEW.body_hash <> OLD.body_hash OR NEW.hash <> OLD.hash
        BEGIN SELECT RAISE(ABORT, 'ai_receipts can only grow'); END;
      CREATE TRIGGER ai_receipts_no_delete BEFORE DELETE ON ai_receipts
        BEGIN SELECT RAISE(ABORT, 'ai_receipts can only grow'); END;
      CREATE TABLE ai_receipt_seals (
        seq INTEGER PRIMARY KEY REFERENCES ai_receipts(seq),
        at TEXT NOT NULL,
        public_key TEXT NOT NULL,
        signature TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE ai_receipt_seals;
      DROP TABLE ai_receipts;
      DROP TABLE mail_warnings;
      ALTER TABLE suppliers DROP COLUMN phone_changed_at;
      ALTER TABLE suppliers DROP COLUMN phone_before;
      ALTER TABLE bills DROP COLUMN pay_to;
      DROP TABLE payee_accounts;
    `,
  },
  {
    version: 97,
    name: 'what_the_ai_learns',
    up: `
      -- What the AI drafted next to what a person sent, without names, numbers and addresses.
      CREATE TABLE ai_drafts (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('ticket', 'chat', 'mail')),
        record_id TEXT,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        question TEXT NOT NULL,
        draft TEXT,
        sent TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ai_drafts_record ON ai_drafts(kind, record_id);
      CREATE INDEX ai_drafts_contact ON ai_drafts(contact_id);
      CREATE INDEX ai_drafts_at ON ai_drafts(created_at);
      -- How a person changed a draft, to notice when it is the same each time.
      CREATE TABLE ai_changes (
        draft_id TEXT NOT NULL REFERENCES ai_drafts(id) ON DELETE CASCADE,
        what TEXT NOT NULL,
        rule TEXT NOT NULL,
        PRIMARY KEY (what, draft_id)
      ) STRICT;
      CREATE INDEX ai_changes_draft ON ai_changes(draft_id);
      -- Rules a person said yes to. One that is changed or deleted keeps its dates. An empty
      -- rule is a no to "always do this?".
      CREATE TABLE ai_lessons (
        id TEXT PRIMARY KEY,
        rule TEXT NOT NULL,
        what TEXT,
        by_name TEXT,
        created_at TEXT NOT NULL,
        ended_at TEXT
      ) STRICT;
      -- Questions the business's own texts and records don't answer.
      CREATE TABLE ai_unsure (
        id TEXT PRIMARY KEY,
        question TEXT NOT NULL,
        at TEXT NOT NULL
      ) STRICT;
    `,
    down: `
      DROP TABLE ai_unsure;
      DROP TABLE ai_lessons;
      DROP TABLE ai_changes;
      DROP TABLE ai_drafts;
    `,
  },
  {
    version: 98,
    name: 'rehearsal',
    up: `
      -- Questions customers really asked, answered again by the AI to compare. Never sent.
      CREATE TABLE rehearsal_items (
        id TEXT PRIMARY KEY,
        record TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        asked_at TEXT NOT NULL,
        question TEXT NOT NULL,
        before TEXT NOT NULL CHECK (json_valid(before)),
        real_answer TEXT NOT NULL,
        answer TEXT,
        sources TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(sources)),
        topic TEXT,
        status TEXT NOT NULL CHECK (status IN ('waiting', 'done')),
        mark TEXT CHECK (mark IN ('same', 'better', 'worse', 'wrong'))
      ) STRICT;
      CREATE INDEX rehearsal_items_contact ON rehearsal_items(contact_id);
    `,
    down: `DROP TABLE rehearsal_items;`,
  },
  {
    version: 99,
    name: 'night_and_morning',
    up: `
      -- What the business promised customers, and what they promised.
      CREATE TABLE promises (
        id TEXT PRIMARY KEY,
        by TEXT NOT NULL CHECK (by IN ('us', 'them')),
        contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
        record TEXT NOT NULL,
        message_id TEXT NOT NULL,
        sentence TEXT NOT NULL,
        what TEXT NOT NULL CHECK (what IN ('quote', 'invoice', 'file', 'call', 'pay', 'other')),
        said_at TEXT NOT NULL,
        due_on TEXT,
        status TEXT NOT NULL CHECK (status IN ('asked', 'open', 'kept', 'no')),
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        closed_by TEXT,
        closed_at TEXT,
        UNIQUE (message_id, sentence)
      ) STRICT;
      CREATE INDEX promises_contact ON promises(contact_id);
      CREATE INDEX promises_status ON promises(status, due_on);
      CREATE INDEX promises_task ON promises(task_id);

      -- Which customers the AI still has to read at night: 1 changed, 2 the others, 0 read.
      CREATE TABLE night_reads (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id) ON DELETE CASCADE,
        waiting INTEGER NOT NULL DEFAULT 0 CHECK (waiting IN (0, 1, 2)),
        read_at TEXT
      ) STRICT;
      CREATE INDEX night_reads_waiting ON night_reads(waiting) WHERE waiting > 0;

      -- What night work found, with its proof. The key keeps one put away from coming back.
      CREATE TABLE night_findings (
        id TEXT PRIMARY KEY,
        key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        proof TEXT NOT NULL,
        path TEXT NOT NULL,
        cents INTEGER NOT NULL DEFAULT 0,
        currency TEXT,
        record_id TEXT,
        found_at TEXT NOT NULL,
        put_away_at TEXT
      ) STRICT;
      CREATE INDEX night_findings_contact ON night_findings(contact_id);
      CREATE INDEX night_findings_open ON night_findings(found_at) WHERE put_away_at IS NULL;

      -- What people did with a line of the morning list, so the next one is ordered better.
      CREATE TABLE morning_marks (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        line TEXT NOT NULL,
        kind TEXT NOT NULL,
        useful INTEGER NOT NULL CHECK (useful IN (0, 1)),
        at TEXT NOT NULL,
        PRIMARY KEY (user_id, line)
      ) STRICT;

      -- How things are done here, written down from work that repeats.
      CREATE TABLE our_ways (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        steps TEXT NOT NULL CHECK (json_valid(steps)),
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX our_ways_name ON our_ways(lower(name));
    `,
    down: `
      DROP TABLE our_ways;
      DROP TABLE morning_marks;
      DROP TABLE night_findings;
      DROP TABLE night_reads;
      DROP TABLE promises;
    `,
  },
  {
    version: 100,
    name: 'ai_calls',
    up: `
      -- Calls the AI answered on the business's own number. What was said moves to the call note.
      CREATE TABLE ai_calls (
        sid TEXT PRIMARY KEY,
        contact_id TEXT REFERENCES contacts(id) ON DELETE CASCADE,
        number TEXT,
        started_at TEXT NOT NULL,
        turns TEXT NOT NULL CHECK (json_valid(turns)),
        answers INTEGER NOT NULL DEFAULT 0,
        offered TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(offered)),
        wish TEXT,
        outcome TEXT CHECK (outcome IN ('answered', 'booked', 'person', 'message', 'ended')),
        note_id TEXT REFERENCES call_notes(id) ON DELETE SET NULL,
        ended_at TEXT
      ) STRICT;
      CREATE INDEX ai_calls_contact ON ai_calls(contact_id);
      CREATE INDEX ai_calls_started ON ai_calls(started_at);
      CREATE INDEX ai_calls_note ON ai_calls(note_id);
    `,
    down: 'DROP TABLE ai_calls;',
  },
  {
    version: 101,
    name: 'partners',
    up: `
      -- Other firms with SAM, for orders and bills without typing. Their key is a saved secret.
      CREATE TABLE partners (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('invited', 'asked', 'waiting', 'active', 'stopped')),
        supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        url TEXT,
        their_hook TEXT,
        my_hook TEXT NOT NULL UNIQUE,
        sent_n INTEGER NOT NULL DEFAULT 0,
        heard_n INTEGER NOT NULL DEFAULT 0,
        outbox TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(outbox)),
        problem TEXT,
        expires_at TEXT,
        active_at TEXT,
        stopped_at TEXT,
        stopped_by TEXT CHECK (stopped_by IN ('us', 'them')),
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX partners_supplier ON partners(supplier_id);
      CREATE INDEX partners_company ON partners(company_id);
      CREATE TABLE partner_docs (
        id TEXT PRIMARY KEY,
        partner_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('order_out', 'order_in', 'invoice_out', 'invoice_in')),
        -- The same for both: the buyer's order, or the seller's invoice.
        ref TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('new', 'accepted', 'declined', 'cancelled')),
        purchase_order_id TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
        quote_id TEXT REFERENCES quotes(id) ON DELETE SET NULL,
        invoice_id TEXT REFERENCES invoices(id) ON DELETE SET NULL,
        bill_id TEXT REFERENCES bills(id) ON DELETE SET NULL,
        heard TEXT CHECK (json_valid(heard)),
        told TEXT CHECK (json_valid(told)),
        created_at TEXT NOT NULL,
        UNIQUE (partner_id, kind, ref)
      ) STRICT;
      CREATE INDEX partner_docs_po ON partner_docs(purchase_order_id);
      CREATE INDEX partner_docs_quote ON partner_docs(quote_id);
      CREATE INDEX partner_docs_invoice ON partner_docs(invoice_id);
      CREATE INDEX partner_docs_bill ON partner_docs(bill_id);
    `,
    down: 'DROP TABLE partner_docs; DROP TABLE partners;',
  },
  {
    version: 102,
    name: 'companies_in_more_countries',
    up: `
      -- Companies can also come from the French register and from OpenStreetMap.
      ALTER TABLE company_facts RENAME TO old_company_facts;
      CREATE TABLE company_facts (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('name', 'industry', 'postcode', 'region', 'country',
          'address', 'phone', 'email', 'number', 'lei', 'status')),
        value TEXT NOT NULL CHECK (value <> ''),
        source TEXT NOT NULL CHECK (source IN ('gleif', 'companies_house', 'website', 'france', 'map')),
        source_url TEXT NOT NULL,
        found_at TEXT NOT NULL,
        -- What a person took over, and when: it stays when the source says something else later.
        taken_value TEXT,
        taken_at TEXT,
        UNIQUE (company_id, kind, source),
        CHECK ((taken_value IS NULL) = (taken_at IS NULL))
      ) STRICT;
      INSERT INTO company_facts SELECT * FROM old_company_facts;
      DROP TABLE old_company_facts;
      DROP INDEX company_prospects_company;
      ALTER TABLE company_prospects RENAME TO old_company_prospects;
      CREATE TABLE company_prospects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (name <> ''),
        website TEXT,
        number TEXT,
        address TEXT,
        postcode TEXT,
        country TEXT,
        industry TEXT,
        source TEXT NOT NULL CHECK (source IN ('companies_house', 'typed', 'france', 'map')),
        phone TEXT,
        -- A general address of the business, never one person's.
        email TEXT,
        -- What their website says: sentences with the words they come from and the page.
        about TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(about)),
        fits TEXT,
        subject TEXT,
        body TEXT,
        note TEXT,
        read_at TEXT,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        template_id TEXT REFERENCES email_templates(id) ON DELETE SET NULL,
        sent_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO company_prospects SELECT * FROM old_company_prospects;
      DROP TABLE old_company_prospects;
      CREATE INDEX company_prospects_company ON company_prospects(company_id);
    `,
    down: `
      ALTER TABLE company_facts RENAME TO old_company_facts;
      CREATE TABLE company_facts (
        id TEXT PRIMARY KEY,
        company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('name', 'industry', 'postcode', 'region', 'country',
          'address', 'phone', 'email', 'number', 'lei', 'status')),
        value TEXT NOT NULL CHECK (value <> ''),
        source TEXT NOT NULL CHECK (source IN ('gleif', 'companies_house', 'website')),
        source_url TEXT NOT NULL,
        found_at TEXT NOT NULL,
        -- What a person took over, and when: it stays when the source says something else later.
        taken_value TEXT,
        taken_at TEXT,
        UNIQUE (company_id, kind, source),
        CHECK ((taken_value IS NULL) = (taken_at IS NULL))
      ) STRICT;
      INSERT INTO company_facts SELECT * FROM old_company_facts WHERE source NOT IN ('france', 'map');
      DROP TABLE old_company_facts;
      DROP INDEX company_prospects_company;
      ALTER TABLE company_prospects RENAME TO old_company_prospects;
      CREATE TABLE company_prospects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL CHECK (name <> ''),
        website TEXT,
        number TEXT,
        address TEXT,
        postcode TEXT,
        country TEXT,
        industry TEXT,
        source TEXT NOT NULL CHECK (source IN ('companies_house', 'typed')),
        phone TEXT,
        -- A general address of the business, never one person's.
        email TEXT,
        -- What their website says: sentences with the words they come from and the page.
        about TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(about)),
        fits TEXT,
        subject TEXT,
        body TEXT,
        note TEXT,
        read_at TEXT,
        company_id TEXT REFERENCES companies(id) ON DELETE SET NULL,
        template_id TEXT REFERENCES email_templates(id) ON DELETE SET NULL,
        sent_at TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO company_prospects SELECT * FROM old_company_prospects WHERE source NOT IN ('france', 'map');
      DROP TABLE old_company_prospects;
      CREATE INDEX company_prospects_company ON company_prospects(company_id);
    `,
  },
];
