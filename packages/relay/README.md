# SAM relay

A tiny Cloudflare Worker that gives every client's SAM a public address for email opens and
clicks, unsubscribe links, website forms and webhooks, even while the client's computer is off.
Runs on the **Workers Free plan**: 100,000 requests a day across all clients, never billed.
If a day goes over the limit, extra requests fail until midnight UTC (emails still carry a
reply-to-unsubscribe fallback).

What it keeps, and for how long:

- Opens, clicks and unsubscribes: the signed code only (no names or email addresses).
- Form entries and webhooks: sealed to the client's own key, so the relay can't read them.
- Everything is deleted as soon as the client's app has collected it.

## Deploy (once, by Sam)

1. Create a free Cloudflare account.
2. In this folder: `npx wrangler login`, then `npx wrangler deploy`.
3. Set the admin token (a long random string only Sam knows):
   `npx wrangler secret put ADMIN_TOKEN`.

## Add a client

`POST /v1/sites` with `Authorization: Bearer <ADMIN_TOKEN>` and the body from SAM's
`relaySetupRequest()`. The answer has the `siteId` and `pullKey` for SAM's
`saveRelayConnection()`. The app then sets its public address to `relayPublicBaseUrl()`.
