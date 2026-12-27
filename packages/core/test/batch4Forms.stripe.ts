import type { EmailTransport, OutgoingEmail } from '../src/channels/email.js';

type Params = Record<string, string>;
export interface FakeSession {
  id: string;
  status: 'open' | 'complete' | 'expired';
  mode: string;
  url: string;
  payment_link?: string;
  payment_status?: string;
  amount_total?: number;
  currency?: string;
  created: number;
  client_reference_id?: string | null;
  params: Params;
  setup_intent?: unknown;
}
export interface FakeIntent {
  id: string;
  status: string;
  amount: number;
  created: number;
  customer: string;
  metadata: Params;
}

/** A pretend Stripe that remembers, so tests can see that money moved once. Never the real one. */
export function pretendStripe(now: () => Date) {
  const sessions: FakeSession[] = [];
  const intents: FakeIntent[] = [];
  const links = new Map<string, { id: string; url: string; active: boolean; params: Params }>();
  const calls: string[] = [];
  const detached: string[] = [];
  const refunds: Params[] = [];
  const answers = new Map<string, { status: number; body: unknown }>();
  /** What happens to the next charges: a decline code, 'lost' (done, answer lost) or 'down'. */
  const next: string[] = [];
  const at = () => Math.floor(now().getTime() / 1000);
  let n = 0;

  const run = (method: string, url: URL, p: Params): { status: number; body: unknown } => {
    const path = url.pathname;
    const ok = (body: unknown) => ({ status: 200, body });
    const id = path.split('/')[path.startsWith('/v1/checkout/') ? 4 : 3] ?? '';
    if (path === '/v1/prices') return ok({ id: `price_${String(++n)}` });
    if (path === '/v1/customers') return ok({ id: `cus_${String(++n)}` });
    if (path.startsWith('/v1/customers/')) return ok({ id });
    if (path === '/v1/payment_links') {
      const link = {
        id: `plink_${String(++n)}`,
        url: `https://buy.stripe.com/${String(n)}`,
        active: true,
        params: p,
      };
      links.set(link.id, link);
      return ok({ ...link, metadata: { sam_amount: p['metadata[sam_amount]'] } });
    }
    if (path.startsWith('/v1/payment_links/')) {
      const link = links.get(id);
      if (link === undefined) return { status: 404, body: {} };
      if (method === 'POST') link.active = p.active === 'true';
      return ok({ ...link, metadata: { sam_amount: link.params['metadata[sam_amount]'] } });
    }
    if (path === '/v1/checkout/sessions' && method === 'POST') {
      const s: FakeSession = {
        id: `cs_${String(++n)}`,
        status: 'open',
        mode: p.mode ?? '',
        url: `https://checkout.stripe.com/c/${String(n)}`,
        created: at(),
        params: p,
      };
      sessions.push(s);
      return ok(s);
    }
    if (path === '/v1/checkout/sessions') {
      const q = url.searchParams;
      const found = sessions.filter(
        (s) =>
          s.payment_link === q.get('payment_link') &&
          (q.get('status') === null || s.status === q.get('status')) &&
          s.created >= Number(q.get('created[gte]') ?? 0),
      );
      return ok({ data: found, has_more: false });
    }
    if (path.startsWith('/v1/checkout/sessions/')) {
      const s = sessions.find((x) => x.id === id);
      if (s === undefined) return { status: 404, body: {} };
      if (path.endsWith('/expire')) s.status = 'expired';
      return ok(s);
    }
    if (path === '/v1/refunds') {
      if (method === 'GET') return ok({ data: [] });
      refunds.push(p);
      return ok({ id: `re_${String(++n)}`, status: 'succeeded', amount: Number(p.amount) });
    }
    if (path.endsWith('/detach')) {
      detached.push(id);
      return ok({ id });
    }
    if (path === '/v1/payment_intents' && method === 'GET') {
      const of = url.searchParams.get('customer');
      return ok({ data: intents.filter((i) => i.customer === of) });
    }
    if (path === '/v1/payment_intents') {
      const how = next.shift();
      const problem = how === undefined || how === 'lost' ? undefined : how;
      const intent: FakeIntent = {
        id: `pi_${String(++n)}`,
        status: problem === undefined ? 'succeeded' : 'requires_payment_method',
        amount: Number(p.amount),
        created: at(),
        customer: p.customer ?? '',
        metadata: {
          sam_invoice: p['metadata[sam_invoice]'] ?? '',
          sam_booking: p['metadata[sam_booking]'] ?? '',
        },
      };
      intents.push(intent);
      if (problem !== undefined) {
        return {
          status: 402,
          body: { error: { message: 'Declined.', code: problem, payment_intent: intent } },
        };
      }
      return ok(intent);
    }
    if (path.endsWith('/cancel')) {
      const i = intents.find((x) => x.id === id);
      if (i === undefined || i.status === 'canceled') return { status: 400, body: {} };
      i.status = 'canceled';
      return ok(i);
    }
    return { status: 404, body: { error: { message: `No ${path}` } } };
  };

  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? 'GET';
    if (url.host !== 'api.stripe.com') return Promise.reject(new Error(`Not Stripe: ${url.host}`));
    calls.push(`${method} ${url.pathname}`);
    const key = new Headers(init?.headers).get('Idempotency-Key');
    const charge = method === 'POST' && url.pathname === '/v1/payment_intents';
    if (charge && next[0] === 'down') {
      next.shift();
      return Promise.reject(new Error('no internet'));
    }
    const lost = charge && next[0] === 'lost';
    const params = Object.fromEntries(new URLSearchParams(init?.body as string | undefined));
    const answer = (key === null ? undefined : answers.get(key)) ?? run(method, url, params);
    if (key !== null) answers.set(key, answer);
    if (lost) return Promise.reject(new Error('the answer got lost'));
    return Promise.resolve(new Response(JSON.stringify(answer.body), { status: answer.status }));
  }) as typeof fetch;

  return {
    fetchImpl,
    sessions,
    intents,
    links,
    calls,
    detached,
    refunds,
    next,
    /** The customer saves a card on the newest setup page. */
    saveCard(pm = 'pm_1') {
      const s = sessions.filter((x) => x.mode === 'setup').at(-1);
      if (s === undefined) throw new Error('nobody was asked');
      s.status = 'complete';
      s.setup_intent = {
        status: 'succeeded',
        latest_attempt: { created: at() },
        payment_method: { id: pm, card: { brand: 'visa', last4: '4242' } },
      };
      return s;
    },
    /** The customer pays on a pay link. */
    pay(linkId: string, cents: number, currency: string, ref: string | null = null) {
      const s: FakeSession = {
        id: `cs_${String(++n)}`,
        status: 'complete',
        mode: 'payment',
        url: '',
        payment_link: linkId,
        payment_status: 'paid',
        amount_total: cents,
        currency: currency.toLowerCase(),
        created: at(),
        client_reference_id: ref,
        params: {},
      };
      sessions.push(s);
      return s;
    },
    charged: () => intents.filter((i) => i.status === 'succeeded'),
  };
}

export function mailbox(): EmailTransport & { sent: OutgoingEmail[] } {
  const sent: OutgoingEmail[] = [];
  return {
    sent,
    send: (e) => {
      sent.push(e);
      return Promise.resolve({ providerMessageId: 'p1' });
    },
  };
}
