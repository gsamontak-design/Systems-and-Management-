# SAM relay

A tiny Cloudflare Worker that gives every client's SAM a public address for email opens and
clicks, unsubscribe links, website forms, webhooks, incoming texts and the website chat bubble, even while the client's computer is off.
Runs on the **Workers Free plan**: 100,000 requests a day across all clients, never billed.
If a day goes over the limit, extra requests fail until midnight UTC (emails still carry a
reply-to-unsubscribe fallback).

The free plan also has 13,000 GB-seconds of Durable Object time a day. A site whose app keeps a
question open all day (webhook replies, phones or online AI apps) uses about 10,800 of them, so
only **one** such site fits; past the limit the whole relay fails until midnight UTC. Two or more
need the paid plan. https://developers.cloudflare.com/durable-objects/platform/pricing/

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
- What customers' AI assistants may read (`/facts`, `/llms.txt`, `/mcp`): the facts the owner
  chose, until the app publishes again or closes the door. What an assistant asks for is sealed
  to the app; answers to it are kept sealed with a key only the asker has. Visits are counted
  by day and assistant name for 14 days, without addresses.
- People's phones and online AI apps (`/phone`, `/connect`), only once the owner switched them
  on in SAM: each message is passed on in memory and never stored. What phones and SAM say to
  each other is sealed, so the relay can't read it. What an online AI app asks and gets does
  pass through readable.
- Calls the AI answers (`/call`), only while the phone menu with the AI is in use: Twilio sends the
  caller's number and what it heard, readable, and gets back what to say. Passed on in memory and
  never stored.
- Notifications to phones: sealed by SAM for the phone's browser and passed on at once. The
  relay keeps only the key pair it signs them with.
- Replies to webhooks: only while the app is asking for them, in memory and never stored.
- Everything else is deleted as soon as the client's app has collected it.

Each client's two public addresses to paste:

- Chat bubble on their website: `<script src="https://<relay>/s/<site>/chat.js" async></script>`
- Twilio "A message comes in" webhook (HTTP POST): `https://<relay>/s/<site>/sms`
- Help centre (published knowledge base articles): `https://<relay>/s/<site>/help`
- Status page: `https://<relay>/s/<site>/status`
- Booking page (book a call): `https://<relay>/s/<site>/book/<page>`
- Quote answers: the accept link in quote emails opens `https://<relay>/s/<site>/q/<code>`; the
  customer's name and answer are sealed to the app.

## An address of one's own (optional)

A domain in the same Cloudflare account can stand in front of the relay: Workers & Pages, the
relay, Settings, Domains & Routes, Add, Custom domain. Paths stay the same
(`https://go.example.com/s/<site>/…`). SAM then checks it and uses it in links.

## Deploy (once, by Sam)

1. Create a free Cloudflare account.
2. In this folder: `npx wrangler login`, then `npx wrangler deploy`.
3. Set the admin token (a long random string only Sam knows):
   `npx wrangler secret put ADMIN_TOKEN`.

## Add a client

`POST /v1/sites` with `Authorization: Bearer <ADMIN_TOKEN>` and the body from SAM's
`relaySetupRequest()`. The answer has the `siteId` and `pullKey` for SAM's
`saveRelayConnection()`. The app then sets its public address to `relayPublicBaseUrl()`.
