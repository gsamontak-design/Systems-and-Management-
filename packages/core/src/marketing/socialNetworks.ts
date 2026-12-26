import { z } from 'zod';
import {
  askOutside,
  row,
  rowsOf,
  text,
  type OutsideAnswer,
  type OutsideDeps,
  type OutsideRequest,
  type Row,
} from '../connections/outsideCall.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { SamError } from '../errors.js';
import { publicFetch } from '../security/publicFetch.js';
import { readSecret, saveSecret } from '../security/secretBox.js';
import { randomToken } from '../security/secrets.js';
import { linkSpans } from '../util/linkSpans.js';
import { readBytes } from '../workflows/webRequest.js';

/**
 * The business's own accounts on social networks, each with its own key: an app password on
 * Bluesky, an access token on Mastodon, a Page's access token from the business's own Meta app
 * (it covers the Instagram account that belongs to the Page), and its own Telegram bot. SAM has
 * no key or app of its own there. Everything a network answers is only ever data.
 */
export const SOCIAL_NETWORKS = [
  'bluesky',
  'mastodon',
  'facebook',
  'instagram',
  'telegram',
] as const;
export type SocialNetwork = (typeof SOCIAL_NETWORKS)[number];
export const NETWORK_NAMES: Record<SocialNetwork, string> = {
  bluesky: 'Bluesky',
  mastodon: 'Mastodon',
  facebook: 'Facebook',
  instagram: 'Instagram',
  telegram: 'Telegram',
};

export interface SocialDeps extends OutsideDeps {
  lookup?: (host: string) => Promise<string[]>;
  /** Waits while a network prepares a picture (tests don't). */
  wait?: (ms: number) => Promise<void>;
}

export interface SocialAccount {
  network: SocialNetwork;
  name: string;
  server: string | null;
  inbox: boolean;
  checkedAt: string | null;
  problem: string | null;
  connectedAt: string;
}

export interface AccountRow {
  network: SocialNetwork;
  account_id: string;
  name: string;
  server: string | null;
  inbox: 0 | 1;
  messages_to: string | null;
  comments_to: string | null;
  checked_at: string | null;
  problem: string | null;
  connected_at: string;
}

export function accountRow(ctx: Ctx, network: SocialNetwork): AccountRow | null {
  return (
    (ctx.db.prepare('SELECT * FROM social_accounts WHERE network = ?').get(network) as
      AccountRow | undefined) ?? null
  );
}

export function socialAccounts(ctx: Ctx): SocialAccount[] {
  return (
    ctx.db.prepare('SELECT * FROM social_accounts ORDER BY network').all() as AccountRow[]
  ).map((r) => ({
    network: r.network,
    name: r.name,
    server: r.server,
    inbox: r.inbox === 1,
    checkedAt: r.checked_at,
    problem: r.problem,
    connectedAt: r.connected_at,
  }));
}

/** Instagram goes through the Page it belongs to, with the Page's key. */
const secretOf = (network: SocialNetwork) =>
  `app:${network === 'instagram' ? 'facebook' : network}`;

/** The account and its key, or a plain error while it is not connected. */
export function connected(ctx: Ctx, network: SocialNetwork): AccountRow & { key: string } {
  const account = accountRow(ctx, network);
  const key = account === null ? null : readSecret(ctx, secretOf(network));
  if (account === null || key === null) {
    throw new SamError('CONFLICT', `Connect ${NETWORK_NAMES[network]} first`);
  }
  return { ...account, key };
}

/**
 * What went wrong with a request. 'refused': the network said no, so nothing happened.
 * 'later': nothing happened yet, and it may work soon. 'unclear': it may have happened.
 */
export class NetworkProblem extends SamError {
  readonly kind: 'refused' | 'later' | 'unclear';
  constructor(kind: NetworkProblem['kind'], message: string, cause?: unknown) {
    super('CONFLICT', message, { cause });
    this.kind = kind;
  }
}

/** Reads an answer: its data when it is a yes, else the right kind of problem. */
async function answered(
  name: string,
  /** The request that makes the post public or sends the message: no answer leaves it unclear. */
  final: boolean,
  ask: () => Promise<OutsideAnswer>,
): Promise<Row> {
  let a: OutsideAnswer;
  try {
    a = await ask();
  } catch (error) {
    throw final
      ? new NetworkProblem('unclear', `${name} did not say whether it arrived`, error)
      : new NetworkProblem('later', `${name} could not be reached`, error);
  }
  if (a.status >= 200 && a.status < 300) return a.body;
  const said = row(a.body.error);
  const why = (
    text(said.message) ??
    text(a.body.message) ??
    text(a.body.description) ??
    text(a.body.error) ??
    ''
  )
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  if (a.status >= 500 && final) {
    throw new NetworkProblem('unclear', `${name} had a problem and did not say whether it arrived`);
  }
  // Meta says "too many requests" with these numbers and an ordinary "no".
  if (a.status === 429 || [4, 17, 32, 613].includes(Number(said.code))) {
    throw new NetworkProblem('later', `${name} asks SAM to slow down. It tries again by itself`);
  }
  if (a.status >= 500) throw new NetworkProblem('later', `${name} has a problem right now`);
  if (a.status === 401 || said.code === 190) {
    throw new NetworkProblem(
      'refused',
      `${name} does not accept the key any more. Make a new one and connect again`,
    );
  }
  throw new NetworkProblem('refused', `${name} said no${why === '' ? '' : `: “${why}”`}`);
}

// ---- Bluesky ----

const BSKY = 'https://bsky.social/xrpc/';

const bsky = (
  method: string,
  init: OutsideRequest,
  deps: SocialDeps,
  final = false,
): Promise<Row> =>
  answered('Bluesky', final, () => askOutside('Bluesky', `${BSKY}${method}`, init, deps));

async function bskyLogin(handle: string, password: string, deps: SocialDeps) {
  const s = await bsky(
    'com.atproto.server.createSession',
    { json: { identifier: handle, password } },
    deps,
  ).catch((error: unknown) => {
    if (error instanceof NetworkProblem && error.kind === 'refused') {
      throw new NetworkProblem('refused', 'Bluesky does not know this name with this app password');
    }
    throw error;
  });
  const token = text(s.accessJwt);
  const did = text(s.did);
  if (token === null || did === null) throw strange('Bluesky');
  return { token, did, handle: text(s.handle) ?? handle };
}

/** An account's number at Meta: it becomes part of addresses, so nothing else passes. */
const number = (v: unknown) => (/^\d{1,30}$/.test(text(v) ?? '') ? text(v) : null);

const strange = (name: string) =>
  new NetworkProblem('refused', `${name} sent an answer SAM does not know`);

// ---- Mastodon ----

/** The server is typed in by a person, so only the public internet can be reached. */
function mastodon(
  account: { server: string | null; key: string },
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer>;
  },
  deps: SocialDeps,
  final = false,
): Promise<Row> {
  return answered('Mastodon', final, async () => {
    const res = await publicFetch(
      new URL(path, account.server ?? ''),
      {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${account.key}`,
          ...init.headers,
        },
        signal: AbortSignal.timeout(20_000),
      },
      deps,
    );
    const bytes = await readBytes(res, 2 * 1024 * 1024);
    let body: unknown = null;
    try {
      body = JSON.parse(bytes.toString('utf8'));
    } catch {
      // A page instead of data: the status says enough.
    }
    return { status: res.status, body: row(body) };
  });
}

/** One file and one line of text, the way a web form sends them. */
function multipart(picture: PostPicture): { type: string; body: Uint8Array<ArrayBuffer> } {
  const edge = `sam-${randomToken(12)}`;
  const part = (about: string) => `--${edge}\r\nContent-Disposition: form-data; ${about}\r\n`;
  return {
    type: `multipart/form-data; boundary=${edge}`,
    body: new Uint8Array(
      Buffer.concat([
        Buffer.from(
          `${part('name="description"')}\r\n${picture.alt}\r\n${part('name="file"; filename="picture"')}Content-Type: ${picture.mime}\r\n\r\n`,
        ),
        picture.data,
        Buffer.from(`\r\n--${edge}--\r\n`),
      ]),
    ),
  };
}

// ---- Facebook and Instagram ----

/** Meta keeps each version working for about two years. */
const GRAPH = 'https://graph.facebook.com/v25.0/';

/** One request to Meta with the Page's key. It never goes in the address. */
export function graph(
  key: string,
  path: string,
  init: OutsideRequest,
  deps: SocialDeps,
  final = false,
  name = 'Facebook',
): Promise<Row> {
  return answered(name, final, () =>
    askOutside(name, `${GRAPH}${path}`, { ...init, token: key }, deps),
  );
}

// ---- Telegram ----

/** One request to the bot. Its key is part of the address there, so no error repeats that. */
export function telegram(
  key: string,
  method: string,
  json: Record<string, unknown>,
  deps: SocialDeps,
  final = false,
): Promise<Row> {
  return answered('Telegram', final, () =>
    askOutside('Telegram', `https://api.telegram.org/bot${key}/${method}`, { json }, deps),
  );
}

// ---- Connecting ----

const line = z.string().trim().min(1).max(500);
const keySchemas = {
  bluesky: z
    .object({
      handle: line.transform((h) => h.replace(/^@/, '').toLowerCase()),
      password: line.regex(
        /^[a-z0-9]{4}(-[a-z0-9]{4}){3}$/,
        'must be an app password like abcd-efgh-ijkl-mnop, never the password you sign in with',
      ),
    })
    .strict(),
  mastodon: z
    .object({
      server: line
        .transform((s) => (/^https?:\/\//i.test(s) ? s : `https://${s}`))
        .pipe(z.url({ protocol: /^https$/, error: 'must be your server, like mastodon.social' })),
      token: line,
    })
    .strict(),
  facebook: z.object({ token: line }).strict(),
  telegram: z
    .object({
      token: line.regex(/^\d{5,20}:[\w-]{30,60}$/, 'must be the token @BotFather gave you'),
    })
    .strict(),
};

function saveAccount(
  ctx: Ctx,
  a: { network: SocialNetwork; id: string; name: string; server?: string },
): void {
  // Another account than before: how far the old one was read says nothing.
  if (accountRow(ctx, a.network)?.account_id !== a.id) {
    ctx.db.prepare('DELETE FROM social_accounts WHERE network = ?').run(a.network);
  }
  ctx.db
    .prepare(
      `INSERT INTO social_accounts (network, account_id, name, server, connected_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(network) DO UPDATE SET name = excluded.name, server = excluded.server, problem = NULL`,
    )
    .run(a.network, a.id, a.name.slice(0, 100), a.server ?? null, timestamp(ctx));
}

/** Connects an account, once the network says the key is right. */
export async function connectSocial(
  ctx: Ctx,
  network: unknown,
  keys: unknown,
  deps: SocialDeps = {},
): Promise<SocialAccount[]> {
  const which = parseInput(
    z.enum(['bluesky', 'mastodon', 'facebook', 'telegram']),
    network,
    'network',
  );
  if (which === 'bluesky') {
    const v = parseInput(keySchemas.bluesky, keys, 'Bluesky account');
    const s = await bskyLogin(v.handle, v.password, deps);
    ctx.db.transaction(() => {
      saveAccount(ctx, { network: 'bluesky', id: s.did, name: s.handle });
      saveSecret(ctx, 'app:bluesky', v.password);
    })();
  } else if (which === 'mastodon') {
    const v = parseInput(keySchemas.mastodon, keys, 'Mastodon account');
    const server = new URL(v.server).origin;
    const me = await mastodon(
      { server, key: v.token },
      '/api/v1/accounts/verify_credentials',
      {},
      deps,
    );
    const id = text(me.id);
    if (id === null) throw strange('Mastodon');
    ctx.db.transaction(() => {
      saveAccount(ctx, {
        ...{ network: 'mastodon', id, server },
        name: `@${text(me.username) ?? 'account'}@${new URL(server).host}`,
      });
      saveSecret(ctx, 'app:mastodon', v.token);
    })();
  } else if (which === 'facebook') {
    const v = parseInput(keySchemas.facebook, keys, 'Facebook Page');
    // Only a Page has a category: the key of a person or a system user finds the Page it is for.
    const fields = 'fields=id,name,category,instagram_business_account{id,username}';
    const page = await graph(v.token, `me?${fields}`, {}, deps).catch(async (error: unknown) => {
      if (!(error instanceof NetworkProblem) || !/category/i.test(error.message)) throw error;
      const [one, more] = rowsOf(
        (await graph(v.token, `me/accounts?${fields},access_token&limit=2`, {}, deps)).data,
      );
      if (one === undefined || more !== undefined) {
        throw new NetworkProblem(
          'refused',
          one === undefined
            ? 'This key is not for a Page. Give it your Page, or copy the Page’s own access token'
            : 'This key is for several Pages. Give it only one, or copy that Page’s own access token',
        );
      }
      return one;
    });
    const id = number(page.id);
    const token = page.access_token === undefined ? v.token : text(page.access_token);
    if (id === null || token === null) throw strange('Facebook');
    const insta = row(page.instagram_business_account);
    const instaId = number(insta.id);
    ctx.db.transaction(() => {
      saveAccount(ctx, { network: 'facebook', id, name: text(page.name) ?? 'Your Page' });
      if (instaId === null) {
        ctx.db.prepare("DELETE FROM social_accounts WHERE network = 'instagram'").run();
      } else {
        const username = text(insta.username);
        saveAccount(ctx, {
          network: 'instagram',
          id: instaId,
          name: username === null ? 'Your Instagram account' : `@${username}`,
        });
      }
      saveSecret(ctx, 'app:facebook', token);
    })();
  } else {
    const v = parseInput(keySchemas.telegram, keys, 'Telegram bot');
    const me = row((await telegram(v.token, 'getMe', {}, deps)).result);
    if (typeof me.id !== 'number') throw strange('Telegram');
    const id = String(me.id);
    ctx.db.transaction(() => {
      saveAccount(ctx, { network: 'telegram', id, name: `@${text(me.username) ?? 'bot'}` });
      // A bot has no other use here than its messages.
      ctx.db.prepare("UPDATE social_accounts SET inbox = 1 WHERE network = 'telegram'").run();
      saveSecret(ctx, 'app:telegram', v.token);
    })();
  }
  return socialAccounts(ctx);
}

/** Forgets the account and its key. Posts, conversations and contacts stay. */
export function disconnectSocial(ctx: Ctx, network: SocialNetwork): SocialAccount[] {
  const which = network === 'instagram' ? 'facebook' : network;
  ctx.db.transaction(() => {
    ctx.db.prepare('DELETE FROM workspace_meta WHERE key = ?').run(secretOf(which));
    ctx.db.prepare('DELETE FROM social_accounts WHERE network = ?').run(which);
    if (which === 'facebook') {
      ctx.db.prepare("DELETE FROM social_accounts WHERE network = 'instagram'").run();
    }
  })();
  return socialAccounts(ctx);
}

/** What went wrong last time, or null, for the screen. */
export function noteAccount(ctx: Ctx, network: SocialNetwork, problem: string | null): void {
  ctx.db
    .prepare('UPDATE social_accounts SET checked_at = ?, problem = ? WHERE network = ?')
    .run(timestamp(ctx), problem, network);
}

// ---- Posting ----

export interface PostPicture {
  data: Buffer;
  mime: string;
  alt: string;
}
export interface PostToSend {
  id: string;
  text: string;
  link: string | null;
  picture: PostPicture | null;
  /** Instagram: gives the picture a public address, only when it is needed. */
  pictureAddress: () => Promise<string>;
}
export interface PostedAs {
  id: string;
  url: string | null;
}
export interface PostCounts {
  likes: number | null;
  comments: number | null;
  shares: number | null;
  reach: number | null;
}

/** The networks SAM can post to itself. The others only take posts through a partner program. */
export const POSTS_ITSELF = ['bluesky', 'mastodon', 'facebook', 'instagram'] as const;
export type PostingNetwork = (typeof POSTS_ITSELF)[number];
export const postsItself = (channel: string): channel is PostingNetwork =>
  (POSTS_ITSELF as readonly string[]).includes(channel);

const withLink = (p: Pick<PostToSend, 'text' | 'link'>) =>
  p.link === null || p.text.includes(p.link) ? p.text : `${p.text}\n\n${p.link}`;

const letters = (s: string) => [...new Intl.Segmenter('en').segment(s)].length;

/** Why a post doesn't fit its network, in plain words, or null when it does. */
export function postBlocker(
  network: PostingNetwork,
  p: Pick<PostToSend, 'text' | 'link'> & { mime: string | null },
): string | null {
  const n = letters(withLink(p));
  if (network === 'bluesky' && n > 300) {
    return `Bluesky takes 300 characters at most, with the link; this has ${String(n)}`;
  }
  if (network !== 'instagram') return null;
  if (p.mime === null) return 'Instagram needs a picture with every post';
  if (p.mime !== 'image/jpeg') return 'Instagram only takes JPEG pictures (.jpg)';
  return n > 2200 ? 'Instagram takes 2,200 characters at most' : null;
}

const pause = (deps: SocialDeps) =>
  (deps.wait ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms))))(2000);

const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
const total = (v: unknown) => count(row(row(v).summary).total_count);

/** Posted, but the answer has no number: it is there, and a person has to look. */
const lost = (name: string) =>
  new NetworkProblem('unclear', `${name} took the post but did not say where it is`);

/** The number of a post is put in later addresses, so it must look like one. */
const remoteId = (v: unknown, name: string): string => {
  const id = text(v);
  if (id === null || !/^[\w:./-]{1,300}$/.test(id)) throw lost(name);
  return id;
};

const NETWORKS: Record<
  PostingNetwork,
  {
    post: (a: AccountRow & { key: string }, p: PostToSend, deps: SocialDeps) => Promise<PostedAs>;
    counts: (a: AccountRow & { key: string }, id: string, deps: SocialDeps) => Promise<PostCounts>;
  }
> = {
  bluesky: {
    post: async (a, p, deps) => {
      const { token, did } = await bskyLogin(a.name, a.key, deps);
      const words = withLink(p);
      let embed: Row | undefined;
      if (p.picture !== null) {
        const { blob } = await bsky(
          'com.atproto.repo.uploadBlob',
          {
            token,
            method: 'POST',
            headers: { 'Content-Type': p.picture.mime },
            body: new Uint8Array(p.picture.data),
          },
          deps,
        );
        embed = {
          $type: 'app.bsky.embed.images',
          images: [{ alt: p.picture.alt, image: blob }],
        };
      }
      const made = await bsky(
        'com.atproto.repo.createRecord',
        {
          token,
          json: {
            repo: did,
            collection: 'app.bsky.feed.post',
            record: {
              $type: 'app.bsky.feed.post',
              text: words,
              createdAt: new Date().toISOString(),
              facets: linkSpans(words).map((l) => ({
                index: { byteStart: l.start, byteEnd: l.end },
                features: [{ $type: 'app.bsky.richtext.facet#link', uri: l.url }],
              })),
              ...(embed === undefined ? {} : { embed }),
            },
          },
        },
        deps,
        true,
      );
      const id = remoteId(made.uri, 'Bluesky');
      return { id, url: `https://bsky.app/profile/${did}/post/${id.split('/').at(-1) ?? ''}` };
    },
    counts: async (a, id, deps) => {
      const { token } = await bskyLogin(a.name, a.key, deps);
      const found = await bsky(
        `app.bsky.feed.getPosts?uris=${encodeURIComponent(id)}`,
        { token },
        deps,
      );
      const p = rowsOf(found.posts)[0] ?? {};
      return {
        likes: count(p.likeCount),
        comments: count(p.replyCount),
        shares: count(p.repostCount),
        reach: null,
      };
    },
  },
  mastodon: {
    post: async (a, p, deps) => {
      // First something harmless, so being offline or a wrong key is never unclear.
      await mastodon(a, '/api/v1/accounts/verify_credentials', {}, deps);
      const media: string[] = [];
      if (p.picture !== null) {
        const form = multipart(p.picture);
        const m = await mastodon(
          a,
          '/api/v2/media',
          { method: 'POST', headers: { 'Content-Type': form.type }, body: form.body },
          deps,
        );
        const id = text(m.id);
        if (id === null || !/^\w{1,50}$/.test(id)) throw strange('Mastodon');
        // Without an address the server is still working on it.
        let ready = text(m.url) !== null;
        for (let i = 0; i < 5 && !ready; i++) {
          await pause(deps);
          ready = text((await mastodon(a, `/api/v1/media/${id}`, {}, deps)).url) !== null;
        }
        if (!ready) throw new NetworkProblem('later', 'Mastodon is still preparing the picture');
        media.push(id);
      }
      const made = await mastodon(
        a,
        '/api/v1/statuses',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `sam-${p.id}` },
          body: JSON.stringify({ status: withLink(p), media_ids: media, visibility: 'public' }),
        },
        deps,
        true,
      );
      return { id: remoteId(made.id, 'Mastodon'), url: https(made.url) };
    },
    counts: async (a, id, deps) => {
      const p = await mastodon(a, `/api/v1/statuses/${encodeURIComponent(id)}`, {}, deps);
      return {
        likes: count(p.favourites_count),
        comments: count(p.replies_count),
        shares: count(p.reblogs_count),
        reach: null,
      };
    },
  },
  facebook: {
    post: async (a, p, deps) => {
      await graph(a.key, `${a.account_id}?fields=id`, {}, deps); // As for Mastodon.
      let made: Row;
      if (p.picture === null) {
        const json = { message: p.text, ...(p.link === null ? {} : { link: p.link }) };
        made = await graph(a.key, `${a.account_id}/feed`, { json }, deps, true);
      } else {
        const body = new FormData();
        body.set('caption', withLink(p));
        body.set('alt_text_custom', p.picture.alt);
        body.set(
          'source',
          new Blob([new Uint8Array(p.picture.data)], { type: p.picture.mime }),
          'picture',
        );
        made = await graph(a.key, `${a.account_id}/photos`, { method: 'POST', body }, deps, true);
      }
      const id = remoteId(made.post_id ?? made.id, 'Facebook');
      return { id, url: `https://www.facebook.com/${id}` };
    },
    counts: async (a, id, deps) => {
      const p = await graph(
        a.key,
        `${id}?fields=reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares`,
        {},
        deps,
      );
      return {
        likes: total(p.reactions),
        comments: total(p.comments),
        // Facebook leaves it out while nobody shared the post.
        shares: p.shares === undefined ? 0 : count(row(p.shares).count),
        reach: await insight(a.key, id, 'post_total_media_view_unique', deps),
      };
    },
  },
  instagram: {
    post: async (a, p, deps) => {
      const ask = (path: string, init: OutsideRequest, final = false) =>
        graph(a.key, path, init, deps, final, 'Instagram');
      const box = await ask(`${a.account_id}/media`, {
        json: {
          image_url: await p.pictureAddress(),
          caption: withLink(p),
          alt_text: p.picture?.alt ?? '',
        },
      });
      const id = text(box.id);
      if (id === null || !/^\d+$/.test(id)) throw strange('Instagram');
      let state = '';
      for (let i = 0; i < 6 && state !== 'FINISHED'; i++) {
        if (i > 0) await pause(deps);
        state = text((await ask(`${id}?fields=status_code`, {})).status_code) ?? '';
        if (state === 'ERROR' || state === 'EXPIRED') {
          throw new NetworkProblem('refused', 'Instagram could not use the picture');
        }
      }
      if (state !== 'FINISHED') {
        throw new NetworkProblem('later', 'Instagram is still preparing the picture');
      }
      const made = await ask(`${a.account_id}/media_publish`, { json: { creation_id: id } }, true);
      const post = remoteId(made.id, 'Instagram');
      // It is up already: without its address it is still posted.
      const at = await ask(`${post}?fields=permalink`, {}).catch((): Row => ({}));
      return { id: post, url: https(at.permalink) };
    },
    counts: async (a, id, deps) => {
      const p = await graph(
        a.key,
        `${id}?fields=like_count,comments_count`,
        {},
        deps,
        false,
        'Instagram',
      );
      return {
        likes: count(p.like_count),
        comments: count(p.comments_count),
        shares: await insight(a.key, id, 'shares', deps),
        reach: await insight(a.key, id, 'reach', deps),
      };
    },
  },
};

/** Only a web address is ever shown as a link. */
const https = (v: unknown): string | null => {
  const url = text(v);
  return url !== null && url.length <= 2000 && /^https:\/\/[^\s"'<>]+$/.test(url) ? url : null;
};

/** A number Meta only gives some accounts; without it the others still count. */
async function insight(
  key: string,
  id: string,
  metric: string,
  deps: SocialDeps,
): Promise<number | null> {
  try {
    const found = await graph(key, `${id}/insights?metric=${metric}&period=lifetime`, {}, deps);
    return count(rowsOf(rowsOf(found.data)[0]?.values)[0]?.value);
  } catch (error) {
    if (error instanceof NetworkProblem && error.kind === 'refused') return null;
    throw error;
  }
}

/** Puts a post up. Fails with a NetworkProblem that says whether it may be up all the same. */
export const putUp = (
  ctx: Ctx,
  network: PostingNetwork,
  p: PostToSend,
  deps: SocialDeps,
): Promise<PostedAs> => NETWORKS[network].post(connected(ctx, network), p, deps);

export const countPost = (
  ctx: Ctx,
  network: PostingNetwork,
  id: string,
  deps: SocialDeps,
): Promise<PostCounts> => NETWORKS[network].counts(connected(ctx, network), id, deps);
