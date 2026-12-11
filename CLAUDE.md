# CLAUDE.md

Rules for any AI coding agent working in this repository. They bias toward caution over speed.
Sources: Andrej Karpathy-inspired guidelines (github.com/multica-ai/andrej-karpathy-skills, MIT),
plus this project's own DRY and zero-deletion rules.

## 0. This project

- SAM: local-first CRM and marketing automation. TypeScript monorepo, npm workspaces:
  `packages/core` (domain logic, SQLite), `channels` (SMTP/IMAP), `server` (HTTP API + app ops),
  `relay` (Cloudflare Worker, must stay free of Node-only code), `mcp` (MCP server), `web` (React UI).
- The gate is `npm run check` (typecheck, eslint strict, prettier, vitest with coverage).
  Browser tests: `npm run test:browser`. Nothing is done until the gate passes with zero errors.
- Plan first, then build. Backend and behaviour before looks. Test every feature before moving on.

## 1. Think before coding

- State assumptions. If a request can be read two ways, say which reading you chose, or ask.
- If a simpler approach exists, say so. If something is unclear, stop and name it.

## 2. Search before you write (DRY)

Before writing ANY new function, type, schema or component, search for one that already does it:

| Looking for                             | Search here first                                                          |
| --------------------------------------- | -------------------------------------------------------------------------- |
| Generic helpers (ids, CSV, text, dates) | `packages/core/src/util/`                                                  |
| Errors, validation                      | `packages/core/src/errors.ts`, the `zod` schemas in the same domain folder |
| Secrets, tokens, hashing                | `packages/core/src/security/`                                              |
| Money and dates for quotes/invoices     | `packages/core/src/revenue/money.ts`, `revenue/documents.ts`               |
| Sending email / texts                   | `packages/core/src/channels/`                                              |
| UI building blocks                      | `packages/web/src/ui.tsx`, `packages/web/src/kit.tsx`                      |
| API types used by the UI                | `packages/web/src/api.ts` (and the matching type in `core`)                |

Use `grep -rn "<idea>" packages/*/src` with two or three likely names before deciding nothing exists.

- Never copy-paste logic. If the same logic is needed in a second place, extract it into a shared
  helper in the folder above and call it from both places, in the same change.
- Do not create a second helper with a new name for something that already exists.
- Exception: `packages/relay` runs on Cloudflare Workers and must not import `core`. Small duplicates
  there are allowed; leave a one-line comment naming the twin in `core`.

## 3. Simplicity first

- Minimum code that solves the asked problem. No speculative features, options or abstractions.
- No error handling for impossible cases. If 200 lines could be 50, write the 50.

## 4. Surgical changes and zero deletion

- Touch only what the task needs. Don't reformat, rename or "improve" nearby code.
- Match the existing style even if you would do it differently.
- NEVER delete working functions, exports, edge-case handlers, tests, migrations or comments unless
  the user explicitly asks. If you think something is dead, say so in your reply and leave it.
- Migrations are append-only: add a new numbered migration, never edit an old one.
- You may remove only imports/variables that YOUR change made unused.
- When moving code (refactor), move it whole, keep the old export path working (re-export) until the
  user agrees to drop it, and prove behaviour is unchanged: same tests pass before and after.
- Every changed line should trace back to the user's request.

## 5. Goal-driven execution

- Turn each task into a check: "fix bug" means write a failing test, then make it pass;
  "refactor X" means the full gate passes before and after.
- For multi-step work, write a short plan first: `step -> how it will be verified`.
- Restructuring or large changes need the user's approval of the plan before any file is edited.

## 6. Safety

- Make a safety commit (or tag) before any large change.
- Never commit secrets, `.env` files or local databases.
- AI output is untrusted: it may suggest actions, never run them unchecked (see `core/src/ai`).
