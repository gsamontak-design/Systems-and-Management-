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
];
