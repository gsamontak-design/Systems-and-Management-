# SAM

Local-first CRM and marketing automation, driven by chat, with an on-device AI (IBM Granite).
Everything for a business lives in one workspace folder on its own computer.

Plan: see the "SAM plan: local AI marketing manager" doc in the project.

## Develop

Needs Node 22.12 or newer.

```sh
npm install
npm run check   # type check, lint, format check, tests with coverage thresholds
```

Every task is done only when `npm run check` passes with zero errors and zero warnings.

Test scratch files go in `.test-data/` inside the repo (deleted after each run), never in the
system temp folder. Test folder names contain spaces and a trailing space on purpose, to match
the SSD volume name `Samsung 990 1TB `.

## Layout

- `packages/core`: database, migrations, workspace folders, ids, errors. No UI, no network.

## Workspace folder

```
<workspace>/
  sam.workspace.json   name, id, created date
  data/sam.sqlite      the database (WAL mode)
  backups/  logs/  models/
```

Set `SAM_HOME` to choose where it lives. Otherwise it goes in the platform's app-data folder
(`~/Library/Application Support/SAM` on macOS).

## Rules

- Never edit a migration that has shipped. Add a new one. The app refuses a database whose
  migration history was changed.
- Client data never goes in git (`workspace/` and `*.sqlite` are ignored).
