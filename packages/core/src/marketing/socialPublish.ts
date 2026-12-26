import type { Workspace } from '../config/workspace.js';
import { getEmailPicture } from '../channels/emailPictures.js';
import { publishFileLinks } from '../crm/fileLinks.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { SamError } from '../errors.js';
import { getRelayConnection, relayPublicBaseUrl } from '../relay/relay.js';
import { randomToken } from '../security/secrets.js';
import { getSocialPost, markPosted, type SocialPost } from './calendar.js';
import { postApprovalBlocker } from './contentApprovals.js';
import {
  countPost,
  connected,
  NetworkProblem,
  noteAccount,
  postBlocker,
  postsItself,
  putUp,
  socialAccounts,
  type PostingNetwork,
  type SocialDeps,
} from './socialNetworks.js';

/**
 * Posts SAM puts up itself: only ones a person switched on, at their planned time, and with
 * "approve before publishing" on only after an admin's yes. A post is noted as "being sent"
 * before it leaves; when nobody can tell whether it arrived, a person is asked to look and it
 * is never sent a second time by itself.
 */
export interface PublishDeps extends SocialDeps {
  /** Instagram fetches the picture from the business's own relay; only the SAM app can do that. */
  workspace?: Workspace;
}

const HOUR = 3_600_000;
/** After this long (SAM was closed) a post may make no sense any more, so a person decides. */
const LATE_MS = 24 * HOUR;

/** Whether SAM can put this post up, in plain words, or null when it can. */
export function samPostBlocker(ctx: Ctx, post: SocialPost): string | null {
  if (!postsItself(post.channel)) {
    return 'This network only takes posts from its partners, so a person puts this one up';
  }
  connected(ctx, post.channel);
  if (post.channel === 'instagram' && getRelayConnection(ctx) === null) {
    return 'Instagram fetches the picture from your website relay, and that is not connected';
  }
  const mime = post.pictureId === null ? null : getEmailPicture(ctx, post.pictureId).mime;
  return postBlocker(post.channel, { text: post.text, link: post.link, mime });
}

/**
 * Says whether SAM puts a post up itself. Switching it on again after "please check" or a
 * refusal sends it once more, so only a person may do this.
 */
export function letSamPost(ctx: Ctx, id: string, on: boolean): SocialPost {
  const post = getSocialPost(ctx, id);
  if (post.status === 'posted') throw new SamError('CONFLICT', 'This post is already posted');
  if (post.sendState === 'sending') {
    throw new SamError('CONFLICT', 'SAM is putting this post up right now');
  }
  if (on) {
    const blocker = samPostBlocker(ctx, post);
    if (blocker !== null) throw new SamError('CONFLICT', blocker);
    if (post.sendState === null && ctx.now().getTime() - Date.parse(post.plannedFor) > LATE_MS) {
      throw new SamError('CONFLICT', 'Its time has passed. Choose a new time first');
    }
    if (post.sendState !== null && Date.parse(post.plannedFor) < ctx.now().getTime()) {
      // "Try again" means now, however long ago it was planned.
      ctx.db
        .prepare('UPDATE social_posts SET planned_for = ? WHERE id = ?')
        .run(timestamp(ctx), id);
    }
  }
  ctx.db
    .prepare(
      `UPDATE social_posts SET by_sam = ?, send_state = CASE ? WHEN 1 THEN NULL ELSE send_state END,
         send_note = CASE ? WHEN 1 THEN NULL ELSE send_note END WHERE id = ?`,
    )
    .run(...[Number(on), Number(on), Number(on)], id);
  return getSocialPost(ctx, id);
}

const set = (ctx: Ctx, id: string, state: SocialPost['sendState'], note: string | null) =>
  ctx.db
    .prepare(
      'UPDATE social_posts SET send_state = ?, send_note = ?, picture_token = NULL WHERE id = ?',
    )
    .run(state, note, id);

const CHECK =
  'SAM does not know whether this post went out. Look on the network: if it is there, mark it as posted. If not, let SAM try again.';

/** Puts a picture on the relay behind an address nobody can guess, and checks it is there. */
async function pictureAddress(ctx: Ctx, id: string, deps: PublishDeps): Promise<string> {
  const relay = getRelayConnection(ctx);
  if (relay === null || deps.workspace === undefined) {
    throw new NetworkProblem(
      'refused',
      'Instagram fetches the picture from your website relay, and that is not connected',
    );
  }
  const doFetch = deps.fetch ?? fetch;
  const token = randomToken();
  ctx.db.prepare('UPDATE social_posts SET picture_token = ? WHERE id = ?').run(token, id);
  const url = `${relayPublicBaseUrl(relay)}/m/${token}`;
  let res: Response;
  try {
    await publishFileLinks(ctx, deps.workspace, doFetch);
    res = await doFetch(url, { method: 'GET', signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    throw new NetworkProblem('later', 'Your website relay could not be reached', error);
  }
  if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) {
    throw new NetworkProblem(
      'refused',
      'Your website relay cannot hand out pictures yet: it needs an update. Until then, put Instagram posts up yourself',
    );
  }
  return url;
}

async function publishOne(ctx: Ctx, post: SocialPost, deps: PublishDeps): Promise<void> {
  const channel = post.channel as PostingNetwork;
  const blocker = samPostBlocker(ctx, post);
  if (blocker !== null) {
    set(ctx, post.id, 'failed', blocker);
    return;
  }
  // Noted before anything leaves, so a crash halfway can never send it twice.
  const mine = ctx.db
    .prepare(
      `UPDATE social_posts SET send_state = 'sending', send_note = NULL
       WHERE id = ? AND status = 'planned' AND by_sam = 1 AND send_state IS NULL`,
    )
    .run(post.id);
  if (mine.changes === 0) return;
  const picture = post.pictureId === null ? null : getEmailPicture(ctx, post.pictureId);
  try {
    const made = await putUp(
      ctx,
      channel,
      {
        id: post.id,
        text: post.text,
        link: post.link,
        picture:
          picture === null
            ? null
            : { data: picture.data, mime: picture.mime, alt: post.pictureAlt ?? '' },
        pictureAddress: () => pictureAddress(ctx, post.id, deps),
      },
      deps,
    );
    ctx.db.transaction(() => {
      set(ctx, post.id, null, null);
      // Someone removed it from the calendar meanwhile: then there is nothing to note.
      const there = ctx.db
        .prepare('UPDATE social_posts SET remote_id = ?, remote_url = ? WHERE id = ?')
        .run(made.id, made.url, post.id);
      if (there.changes > 0) markPosted(ctx, post.id);
    })();
  } catch (error) {
    if (!(error instanceof NetworkProblem)) {
      set(ctx, post.id, 'check', CHECK);
      throw error;
    }
    if (error.kind === 'unclear') set(ctx, post.id, 'check', `${error.message}. ${CHECK}`);
    else if (error.kind === 'refused') set(ctx, post.id, 'failed', error.message);
    else set(ctx, post.id, null, `${error.message}. SAM tries again by itself.`);
  }
}

export const hasPostsToSend = (ctx: Ctx): boolean =>
  ctx.db
    .prepare("SELECT 1 FROM social_posts WHERE by_sam = 1 AND status = 'planned' LIMIT 1")
    .get() !== undefined;

/** Puts up every post whose time has come. Runs one at a time, from one job. */
export async function publishDuePosts(ctx: Ctx, deps: PublishDeps = {}): Promise<void> {
  // Left over from when SAM was stopped in the middle of sending.
  ctx.db
    .prepare(
      "UPDATE social_posts SET send_state = 'check', send_note = ?, picture_token = NULL WHERE send_state = 'sending'",
    )
    .run(CHECK);
  const now = ctx.now();
  const due = ctx.db
    .prepare(
      `SELECT id FROM social_posts WHERE by_sam = 1 AND status = 'planned' AND send_state IS NULL
         AND planned_for <= ? ORDER BY planned_for, id LIMIT 20`,
    )
    .pluck()
    .all(now.toISOString()) as string[];
  for (const id of due) {
    const post = getSocialPost(ctx, id);
    if (now.getTime() - Date.parse(post.plannedFor) > LATE_MS) {
      const why = post.sendNote ?? 'SAM was closed at its time.';
      set(ctx, id, 'failed', `This was planned more than a day ago. ${why}`);
      continue;
    }
    const waits = postApprovalBlocker(ctx, id);
    if (waits !== null) {
      set(ctx, id, null, waits);
      continue;
    }
    try {
      await publishOne(ctx, post, deps);
    } catch (error) {
      // Not connected any more, or something nobody foresaw: the other posts still go.
      const state = getSocialPost(ctx, id).sendState;
      if (state === null) {
        set(ctx, id, 'failed', error instanceof SamError ? error.message : 'It could not be sent');
      }
    }
  }
}

/** Numbers change most in the first days, and hardly after a month. */
const COUNT_FOR_DAYS = 30;

/** Reads back likes, comments, shares and reach of the posts SAM put up, a few at a time. */
export async function countPosts(ctx: Ctx, deps: SocialDeps = {}): Promise<number> {
  const now = ctx.now().getTime();
  const rows = ctx.db
    .prepare(
      `SELECT id, channel, remote_id FROM social_posts
       WHERE status = 'posted' AND remote_id IS NOT NULL AND posted_at > @from
         AND (counted_at IS NULL OR counted_at < CASE WHEN posted_at > @fresh THEN @hour ELSE @day END)
       ORDER BY counted_at, id LIMIT 20`,
    )
    .all({
      from: new Date(now - COUNT_FOR_DAYS * 24 * HOUR).toISOString(),
      fresh: new Date(now - 48 * HOUR).toISOString(),
      hour: new Date(now - HOUR).toISOString(),
      day: new Date(now - 24 * HOUR).toISOString(),
    }) as { id: string; channel: PostingNetwork; remote_id: string }[];
  const known = new Set(socialAccounts(ctx).map((a) => a.network));
  const tired = new Set<string>();
  let counted = 0;
  for (const r of rows) {
    if (!known.has(r.channel) || tired.has(r.channel)) continue;
    try {
      const n = await countPost(ctx, r.channel, r.remote_id, deps);
      ctx.db
        .prepare(
          `UPDATE social_posts SET likes = coalesce(@likes, likes), comments = coalesce(@comments, comments),
             shares = coalesce(@shares, shares), reach = coalesce(@reach, reach), counted_at = @at WHERE id = @id`,
        )
        .run({ ...n, at: timestamp(ctx), id: r.id });
      noteAccount(ctx, r.channel, null);
      counted++;
    } catch (error) {
      if (!(error instanceof SamError)) throw error;
      // Taken down there, or refused: asked again when its turn comes, never at every check.
      ctx.db
        .prepare('UPDATE social_posts SET counted_at = ? WHERE id = ?')
        .run(timestamp(ctx), r.id);
      if (error instanceof NetworkProblem && error.kind === 'refused') continue;
      noteAccount(ctx, r.channel, error.message);
      tired.add(r.channel);
    }
  }
  return counted;
}

export const hasPostsToCount = (ctx: Ctx): boolean =>
  ctx.db
    .prepare('SELECT 1 FROM social_posts WHERE remote_id IS NOT NULL AND posted_at > ? LIMIT 1')
    .get(new Date(ctx.now().getTime() - COUNT_FOR_DAYS * 24 * HOUR).toISOString()) !== undefined;

export interface CampaignPosts {
  posts: SocialPost[];
  /** The sums of what the networks gave; null when none of them gave any. */
  totals: Record<'likes' | 'comments' | 'shares' | 'reach', number | null>;
}

/** A campaign's social posts with what became of them. */
export function campaignPosts(ctx: Ctx, campaignId: string): CampaignPosts {
  const posts = (
    ctx.db
      .prepare('SELECT id FROM social_posts WHERE campaign_id = ? ORDER BY planned_for DESC, id')
      .pluck()
      .all(campaignId) as string[]
  ).map((id) => getSocialPost(ctx, id));
  const sum = (key: 'likes' | 'comments' | 'shares' | 'reach') => {
    const given = posts.flatMap((p) => p[key] ?? []);
    return given.length === 0 ? null : given.reduce((a, b) => a + b, 0);
  };
  return {
    posts,
    totals: {
      likes: sum('likes'),
      comments: sum('comments'),
      shares: sum('shares'),
      reach: sum('reach'),
    },
  };
}
