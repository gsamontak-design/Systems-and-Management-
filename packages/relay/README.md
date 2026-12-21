# SAM relay

A tiny Cloudflare Worker that gives every client's SAM a public address for email opens and
clicks, unsubscribe links, website forms, webhooks, incoming texts and the website chat bubble, even while the client's computer is off.
Runs on the **Workers Free plan**: 100,000 requests a day across all clients, never billed.
If a day goes over the limit, extra requests fail until midnight UTC (emails still carry a
reply-to-unsubscribe fallback).

What it keeps, and for how long:

- Opens, clicks and unsubscribes: the signed code only (no names or email addresses).
- Form entries and webhooks: sealed to the client's own key, so the relay can't read them.
- Incoming texts (Twilio) and visitors' chat messages: sealed the same way.
- The business's chat replies: kept so the visitor's browser can show them, and deleted with
  the chat after 30 days without messages.
- Published help articles: kept until the app publishes again (drafts never leave the app).
- The status page: the services and updates the app published, until it publishes again.
- Files shared by private link: encrypted with a key made from the link, of which the relay
  keeps only a hash, so it can't read them. Deleted when the link is turned off or expires (at
  the app's next visit). Each open is kept, as a time only, until the app has collected it.
- Booking pages: the free times the app published. A booked time is removed at once; the
  customer's name, email and note are sealed to the app.
- Everything else is deleted as soon as the client's app has collected it.

Each client's two public addresses to paste:

- Chat bubble on their website: `<script src="https://<relay>/s/<site>/chat.js" async></script>`
- Twilio "A message comes in" webhook (HTTP POST): `https://<relay>/s/<site>/sms`
- Help centre (published knowledge base articles): `https://<relay>/s/<site>/help`
- Status page: `https://<relay>/s/<site>/status`
- Booking page (book a call): `https://<relay>/s/<site>/book/<page>`
- Quote answers: the accept link in quote emails opens `https://<relay>/s/<site>/q/<code>`; the
  customer's name and answer are sealed to the app.

## Deploy (once, by Sam)

1. Create a free Cloudflare account.
2. In this folder: `npx wrangler login`, then `npx wrangler deploy`.
3. Set the admin token (a long random string only Sam knows):
   `npx wrangler secret put ADMIN_TOKEN`.

## Add a client

`POST /v1/sites` with `Authorization: Bearer <ADMIN_TOKEN>` and the body from SAM's
`relaySetupRequest()`. The answer has the `siteId` and `pullKey` for SAM's
`saveRelayConnection()`. The app then sets its public address to `relayPublicBaseUrl()`.
