# Outgoing webhooks

SAM can tell another app when something happens (a deal is won, a contact is added, a form is
filled in). Add a webhook in **Settings > Connections > Outgoing webhooks** with:

- an `https://` address on the public internet (SAM never calls addresses on your own network),
- one or more event patterns, such as `deal.won`, `contact.*` or `form.submitted`
  (`*` stands for any one part).

## What SAM sends

One `POST` per event, with a JSON body:

```json
{
  "id": "01J…",
  "event": {
    "id": "01J…",
    "type": "deal.won",
    "occurredAt": "2026-12-10T09:30:00.000Z",
    "contactId": "01J…",
    "companyId": null,
    "dealId": "01J…",
    "properties": {}
  },
  "contact": { "id": "01J…", "email": "ann@example.com", "firstName": "Ann", "lastName": "Lee" }
}
```

`id` is the delivery's id: retries of the same delivery keep it, so you can ignore repeats.
The **Send a test** button posts an event of type `webhook.test` about a made-up person
(`ann@example.com`, with `id` empty), so the other app sees every box it can use.

Headers:

| Header            | Value                                                   |
| ----------------- | ------------------------------------------------------- |
| `X-SAM-Event`     | the event type, e.g. `deal.won`                         |
| `X-SAM-Delivery`  | the delivery id (same as `id` in the body)              |
| `X-SAM-Timestamp` | when it was sent, in seconds since 1970 (Unix time)     |
| `X-SAM-Signature` | `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` |

## Checking the signature

Use the webhook's secret (starts with `whsec_`, shown in SAM). In Node.js:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

function fromSam(secret, rawBody, headers) {
  const ts = headers['x-sam-timestamp'];
  const expected = `sha256=${createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')}`;
  const given = headers['x-sam-signature'] ?? '';
  const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300; // refuse replays older than 5 min
  return (
    fresh &&
    given.length === expected.length &&
    timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}
```

Check the signature on the raw body, before parsing the JSON.

## Retries and turning off

Answer with any `2xx` status to say you got it. Anything else (including redirects, timeouts
after 15 seconds and network errors) is tried again after 1, 5, 30, 120 and 480 minutes, so
6 tries in all. After 20 failed tries in a row the webhook turns itself off and the team gets
a notification; turn it back on in SAM once the other app is fixed.

The delivery log in SAM keeps the last 100 deliveries of each webhook, with the status code
only (never the body). If a person is erased while their delivery is waiting, it is dropped.
