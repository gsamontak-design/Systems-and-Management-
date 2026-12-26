# Opening SAM

## The Mac app (one click)

```sh
npm install
npm run package:mac
```

This makes `dist-mac/SAM.app` and `dist-mac/SAM.dmg` (Apple silicon Macs, macOS 13 or later).
Open the disk image and drag SAM to Applications. SAM.app carries its own Node, so the
business's computer needs nothing else installed; the local AI needs the free Ollama app,
and Settings > Local AI downloads the model with one button.

- The data lives in `~/Library/Application Support/SAM`; logs in `~/Library/Logs/SAM`.
- Closing the window keeps SAM running in the background (automations keep sending, and http://127.0.0.1:4100 keeps working in your browser). Click SAM in the Dock to bring the window back. Quit SAM (Cmd-Q) stops everything it runs. Only one SAM opens at a time.
- The app is signed "ad hoc", which is free. On another Mac, the first open needs
  System Settings > Privacy & Security > Open Anyway; the DMG holds the steps ("Open me first").
  [releasing.md](releasing.md) tells how to make new versions, sign with Apple's certificate and
  build for Intel Macs.
- Settings > Updates shows which SAM you have and what is new, and installs a newer one from a file.
- Phones and Windows: see [other-devices.md](other-devices.md).
- For Claude or Codex, the MCP connector is inside the app:
  `/Applications/SAM.app/Contents/Resources/node /Applications/SAM.app/Contents/Resources/app/mcp.mjs`.
  It needs a private key, which SAM makes under Your sign-in > AI apps outside SAM.

## From the source code

SAM runs on your own computer. Its screens open in your web browser, but nothing is sent
over the internet: the address is `http://127.0.0.1:4100`, which only this computer can reach.

## Start it

```sh
npm install
npm run build
npm start
```

Then open http://127.0.0.1:4100. The first time, SAM asks you to create the owner account.

Options (after `npm start --`):

| Option                     | What it does                        | Default                                      |
| -------------------------- | ----------------------------------- | -------------------------------------------- |
| `--workspace <folder>`     | Where the business's data lives     | `~/Library/Application Support/SAM` on a Mac |
| `--port <number>`          | The address's port                  | `4100`                                       |
| `--model <name>` or `none` | The local AI model (through Ollama) | `granite4.2:8b`                              |

## What is where

| Screen      | What you do there                                                            |
| ----------- | ---------------------------------------------------------------------------- |
| Home        | This period's numbers, your to-dos, hottest leads, money owed                |
| Ask SAM     | Ask the local AI anything; it prepares changes and waits for **Do it**       |
| Contacts    | People, their notes, tasks, deals, tickets, invoices, records and timeline   |
| Deals       | The pipeline as a board: drag a deal to another stage                        |
| Tasks       | To-dos with priorities and due dates                                         |
| Support     | Tickets, answers (sent back the way the customer wrote), AI drafts           |
| Money       | Invoices, payments, quotes and what is owed                                  |
| Reports     | Build and save reports, dashboards, sales forecast, what brings in money     |
| Automations | Draw automations on a canvas, or describe them and let the AI draw them      |
| Approvals   | Changes asked for by Claude or Codex, and automations waiting for a yes      |
| Records     | Your own kinds of record, like pets, cars or properties                      |
| Team        | People, roles and passwords                                                  |
| Settings    | Business details, your mailbox, texts, Stripe, the local AI, background jobs |
| Activity    | Everything that changed, who did it, and when                                |

Each person only sees the screens and buttons their role allows (owner, admin, staff, viewer).

## For developers

- `npm run dev -w @sam/web` serves the screens with live reload; it talks to a running `npm start`.
- `NODE_PATH=/opt/node-tools/node_modules npm run test:browser` runs the screens in Chromium.
