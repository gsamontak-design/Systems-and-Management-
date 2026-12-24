import { beforeEach, describe, expect, it } from 'vitest';
import { initWorkspace } from '../src/config/workspace.js';
import { addEmailPicture } from '../src/channels/emailPictures.js';
import { createCampaign } from '../src/marketing/campaigns.js';
import {
  createSocialPost,
  deleteSocialPost,
  getSocialPost,
  marketingCalendar,
  markPosted,
  updateSocialPost,
} from '../src/marketing/calendar.js';
import {
  decideContentApproval,
  pendingContentApprovals,
  requestContentApproval,
  setMarketingApproval,
} from '../src/marketing/contentApprovals.js';
import {
  connectSocial,
  disconnectSocial,
  socialAccounts,
} from '../src/marketing/socialNetworks.js';
import {
  campaignPosts,
  countPosts,
  hasPostsToCount,
  hasPostsToSend,
  letSamPost,
  publishDuePosts,
} from '../src/marketing/socialPublish.js';
import { metaLeadForms } from '../src/marketing/leadForms.js';
import { saveRelayConnection } from '../src/relay/relay.js';
import { createFirstOwner } from '../src/team/users.js';
import {
  BSKY,
  connect,
  fakeNet,
  JPEG,
  MASTODON,
  PAGE,
  PNG,
  type Answer,
  type Asked,
} from './batch6Social.fakes.js';
import { makeCtx, tempDir, type TestCtx } from './helpers.js';

const HOUR = 3_600_000;
const SOON = '2026-12-03T01:00:00Z';
let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
});

const plan = (channel: string, more: Record<string, unknown> = {}) =>
  createSocialPost(ctx, {
    channel: channel as 'bluesky',
    text: 'Tulips are in!',
    plannedFor: SOON,
    ...more,
  }).id;
const picture = (bytes = JPEG) =>
  addEmailPicture(ctx, { name: 'tulips.jpg', data: bytes.toString('base64') }).id;
const made = (a: Asked | undefined) => a?.body as Record<string, never>;

describe('connecting', () => {
  it('keeps the account by name, and its key encrypted and out of sight', async () => {
    const net = fakeNet({ ...BSKY, ...MASTODON, ...PAGE });
    await connect.bluesky(ctx, net.deps);
    await connect.mastodon(ctx, net.deps);
    const all = await connect.facebook(ctx, net.deps);
    expect(all.map((a) => [a.network, a.name])).toEqual([
      ['bluesky', 'bloom.bsky.social'],
      ['facebook', 'Bloom Flowers'],
      ['instagram', '@bloom'],
      ['mastodon', '@bloom@mastodon.example'],
    ]);
    expect(JSON.stringify(all)).not.toContain('key');
    // The key travels in a header, never in the address.
    expect(net.to('graph.facebook').every((a) => !a.url.includes('page-key'))).toBe(true);
    expect(net.to('graph.facebook')[0]?.headers.get('authorization')).toBe('Bearer page-key');
    disconnectSocial(ctx, 'instagram');
    expect(socialAccounts(ctx).map((a) => a.network)).toEqual(['bluesky', 'mastodon']);
    expect(ctx.db.prepare("SELECT 1 FROM workspace_meta WHERE key = 'app:facebook'").get()).toBe(
      undefined,
    );
  });

  it('refuses the wrong kind of key, in plain words', async () => {
    const net = fakeNet({
      createSession: { status: 401, body: { error: 'AuthenticationRequired' } },
      'me?fields=': {
        status: 400,
        body: { error: { code: 100, message: 'Tried accessing nonexisting field (category)' } },
      },
      verify_credentials: { body: [] },
    });
    await expect(
      connectSocial(ctx, 'bluesky', { handle: 'a', password: 'my real password' }, net.deps),
    ).rejects.toThrow('never the password you sign in with');
    await expect(connect.bluesky(ctx, net.deps)).rejects.toThrow('does not know this name');
    net.rules['me/accounts'] = { body: { data: [] } };
    await expect(connect.facebook(ctx, net.deps)).rejects.toThrow('not for a Page');
    net.rules['me/accounts'] = { body: { data: [{ id: '1' }, { id: '2' }] } };
    await expect(connect.facebook(ctx, net.deps)).rejects.toThrow('several Pages');
    await expect(connect.mastodon(ctx, net.deps)).rejects.toThrow('an answer SAM does not know');
    await expect(connectSocial(ctx, 'tiktok', {}, net.deps)).rejects.toThrow('network');
    expect(socialAccounts(ctx)).toEqual([]);
  });

  it('finds the one Page a system user’s key is for, and keeps that Page’s own key', async () => {
    const net = fakeNet({
      'me?fields=': { status: 400, body: { error: { message: 'nonexisting field (category)' } } },
      'me/accounts': { body: { data: [{ id: '100', name: 'Bloom', access_token: 'own-key' }] } },
      leadgen_forms: { body: {} },
    });
    expect(await connect.facebook(ctx, net.deps)).toMatchObject([{ name: 'Bloom' }]);
    await metaLeadForms(ctx, net.deps);
    expect(net.to('leadgen_forms')[0]?.headers.get('authorization')).toBe('Bearer own-key');
  });

  it('takes the link of a post away again', () => {
    const post = createSocialPost(ctx, {
      ...{ channel: 'linkedin', text: 'Hi', link: 'https://bloom.example/' },
      plannedFor: '2026-12-03T09:00:00Z',
    });
    expect(updateSocialPost(ctx, post.id, { text: 'Hello' }).link).toBe('https://bloom.example/');
    expect(updateSocialPost(ctx, post.id, { link: null }).link).toBeNull();
  });

  it('never talks to a Mastodon server inside the building', async () => {
    const net = fakeNet(MASTODON);
    await expect(
      connect.mastodon(ctx, { ...net.deps, lookup: () => Promise.resolve(['192.168.1.1']) }),
    ).rejects.toThrow('could not be reached');
    expect(net.asked).toEqual([]);
  });

  it('forgets the Instagram account when the Page has none any more', async () => {
    const net = fakeNet({ ...PAGE });
    await connect.facebook(ctx, net.deps);
    net.rules['me?fields='] = { body: { id: '100', name: 'Bloom', category: 'Florist' } };
    expect((await connect.facebook(ctx, net.deps)).map((a) => a.network)).toEqual(['facebook']);
  });
});

describe('putting posts up', () => {
  it('only touches posts a person switched on, once, at their time', async () => {
    const net = fakeNet({
      ...BSKY,
      createRecord: { body: { uri: 'at://did:plc:bloom/app.bsky.feed.post/3k', cid: 'c' } },
    });
    await connect.bluesky(ctx, net.deps);
    const mine = plan('bluesky');
    const id = plan('bluesky', { link: 'https://bloom.example/tulips' });
    expect(hasPostsToSend(ctx)).toBe(false);
    letSamPost(ctx, id, true);
    expect(hasPostsToSend(ctx)).toBe(true);
    await publishDuePosts(ctx, net.deps);
    expect(net.to('createRecord')).toEqual([]);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, net.deps);
    await publishDuePosts(ctx, net.deps);
    expect(net.to('createRecord')).toHaveLength(1);
    const { record } = made(net.to('createRecord')[0]) as unknown as {
      record: { text: string; facets: unknown };
    };
    expect(record.text).toBe('Tulips are in!\n\nhttps://bloom.example/tulips');
    expect(record.facets).toMatchObject([
      {
        index: { byteStart: 16, byteEnd: 44 },
        features: [{ uri: 'https://bloom.example/tulips' }],
      },
    ]);
    expect(getSocialPost(ctx, id)).toMatchObject({
      status: 'posted',
      url: 'https://bsky.app/profile/did:plc:bloom/post/3k',
      sendState: null,
    });
    expect(getSocialPost(ctx, mine).status).toBe('planned');
    expect(() => letSamPost(ctx, id, true)).toThrow('already posted');
  });

  it('sends the picture along with what it shows', async () => {
    const net = fakeNet({
      ...BSKY,
      ...MASTODON,
      ...PAGE,
      '100?fields=id': { body: { id: '100' } },
      uploadBlob: { body: { blob: { ref: 'x' } } },
      createRecord: { body: { uri: 'at://a/b/c' } },
      '/api/v2/media': { status: 202, body: { id: '55', url: null } },
      '/api/v1/media/55': { body: { id: '55', url: 'https://m.example/p.jpg' } },
      '/api/v1/statuses': { body: { id: '77', url: 'https://mastodon.example/@bloom/77' } },
      '/photos': { body: { id: '5', post_id: '100_5' } },
    });
    await connect.bluesky(ctx, net.deps);
    await connect.mastodon(ctx, net.deps);
    await connect.facebook(ctx, net.deps);
    const about = { pictureId: picture(), pictureAlt: 'Red tulips' };
    const ids = ['bluesky', 'mastodon', 'facebook'].map((c) => plan(c, about));
    for (const id of ids) letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, net.deps);
    expect(ids.map((id) => getSocialPost(ctx, id).url)).toEqual([
      'https://bsky.app/profile/did:plc:bloom/post/c',
      'https://mastodon.example/@bloom/77',
      'https://www.facebook.com/100_5',
    ]);
    expect(net.to('uploadBlob')[0]?.headers.get('content-type')).toBe('image/jpeg');
    expect(JSON.stringify(made(net.to('createRecord')[0]))).toContain('Red tulips');
    const sent = Buffer.from(net.to('/api/v2/media')[0]?.body as Uint8Array).toString('latin1');
    expect(sent).toContain('Red tulips');
    expect(sent).toContain('Content-Type: image/jpeg');
    expect(made(net.to('/api/v1/statuses')[0])).toMatchObject({ media_ids: ['55'] });
    const form = net.to('/photos')[0]?.body as FormData;
    expect(form.get('caption')).toBe('Tulips are in!');
    expect(form.get('alt_text_custom')).toBe('Red tulips');
  });

  it('waits for a yes when posts need approval, and a change takes the yes away', async () => {
    const sam = createFirstOwner(ctx, {
      email: 'sam@bloom.example',
      name: 'Sam',
      password: 'correct horse battery',
    });
    const net = fakeNet({ ...BSKY, createRecord: { body: { uri: 'at://a/b/c' } } });
    await connect.bluesky(ctx, net.deps);
    setMarketingApproval(ctx, sam, true);
    const id = plan('bluesky');
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id)).toMatchObject({ status: 'planned', sendState: null });
    expect(getSocialPost(ctx, id).sendNote).toContain("needs an admin's approval");
    requestContentApproval(ctx, sam, 'post', id);
    expect(pendingContentApprovals(ctx)).toMatchObject([{ kind: 'post', name: 'Tulips are in!' }]);
    decideContentApproval(ctx, sam, 'post', id, { decision: 'approved' });
    updateSocialPost(ctx, id, { text: 'Roses are in!' });
    expect(getSocialPost(ctx, id).bySam).toBe(false);
    letSamPost(ctx, id, true);
    await publishDuePosts(ctx, net.deps);
    expect(net.to('createRecord')).toEqual([]);
    decideContentApproval(ctx, sam, 'post', id, { decision: 'approved' });
    // Another time is the same post.
    updateSocialPost(ctx, id, { plannedFor: '2026-12-03T01:30:00Z' });
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).status).toBe('posted');
  });

  it.each<[string, Answer]>([
    ['no answer', 'offline'],
    ['trouble at the network', { status: 502, body: '<html>' }],
    ['an answer without the post', { body: {} }],
  ])('never sends twice after %s', async (_what, answer) => {
    const net = fakeNet({ ...BSKY, createRecord: answer });
    await connect.bluesky(ctx, net.deps);
    const id = plan('bluesky');
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    for (let i = 0; i < 3; i++) await publishDuePosts(ctx, net.deps);
    expect(net.to('createRecord')).toHaveLength(1);
    expect(getSocialPost(ctx, id)).toMatchObject({ status: 'planned', sendState: 'check' });
    const [item] = marketingCalendar(ctx, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z');
    expect(item?.problem).toContain('does not know whether this post went out');
    // A person looked: it is not there.
    net.rules.createRecord = { body: { uri: 'at://a/b/c' } };
    letSamPost(ctx, id, true);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).status).toBe('posted');
  });

  it('asks a person after SAM was stopped halfway', async () => {
    const net = fakeNet(BSKY);
    await connect.bluesky(ctx, net.deps);
    const id = plan('bluesky');
    letSamPost(ctx, id, true);
    ctx.db.prepare("UPDATE social_posts SET send_state = 'sending'").run();
    expect(() => markPosted(ctx, id)).toThrow('right now');
    expect(() => letSamPost(ctx, id, false)).toThrow('right now');
    expect(() => updateSocialPost(ctx, id, { text: 'x' })).toThrow('right now');
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).sendState).toBe('check');
    markPosted(ctx, id);
    expect(getSocialPost(ctx, id)).toMatchObject({ status: 'posted', sendState: null, url: null });
  });

  it('tries again by itself only while nothing left the computer', async () => {
    const net = fakeNet({ ...BSKY });
    await connect.bluesky(ctx, net.deps);
    const id = plan('bluesky');
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    net.rules.createSession = 'offline';
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id)).toMatchObject({ sendState: null, bySam: true });
    expect(getSocialPost(ctx, id).sendNote).toContain('could not be reached');
    net.rules.createSession = { status: 503 };
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).sendState).toBeNull();
    ctx.advance(26 * HOUR);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id)).toMatchObject({ sendState: 'failed' });
    expect(getSocialPost(ctx, id).sendNote).toContain('more than a day ago');
  });

  it('says why a network refused, and tries again when asked', async () => {
    const net = fakeNet({
      ...PAGE,
      '100?fields=id': { body: { id: '100' } },
      '/feed': { status: 400, body: { error: { code: 200, message: 'No\npermission' } } },
    });
    await connect.facebook(ctx, net.deps);
    const id = plan('facebook', { link: 'https://bloom.example' });
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id)).toMatchObject({
      sendState: 'failed',
      sendNote: 'Facebook said no: “No permission”',
    });
    expect(made(net.to('/feed')[0])).toEqual({
      message: 'Tulips are in!',
      link: 'https://bloom.example',
    });
    net.rules['100?fields=id'] = { status: 400, body: { error: { code: 190 } } };
    letSamPost(ctx, id, true);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).sendNote).toContain('does not accept the key any more');
    net.rules['100?fields=id'] = { status: 400, body: { error: { code: 32 } } };
    letSamPost(ctx, id, true);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id)).toMatchObject({ sendState: null });
    disconnectSocial(ctx, 'facebook');
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).sendNote).toBe('Connect Facebook first');
  });

  it('says before the time what a network does not take', async () => {
    const net = fakeNet({ ...BSKY, ...PAGE });
    expect(() => letSamPost(ctx, plan('linkedin'), true)).toThrow('a person puts this one up');
    expect(() => letSamPost(ctx, plan('bluesky'), true)).toThrow('Connect Bluesky first');
    await connect.bluesky(ctx, net.deps);
    await connect.facebook(ctx, net.deps);
    expect(() => letSamPost(ctx, plan('bluesky', { text: 'x'.repeat(301) }), true)).toThrow('300');
    expect(() => letSamPost(ctx, plan('instagram'), true)).toThrow('website relay');
    const old = plan('bluesky', { plannedFor: '2026-12-01T00:00:00Z' });
    expect(() => letSamPost(ctx, old, true)).toThrow('Its time has passed');
    expect(() => plan('bluesky', { pictureId: 'pic_unknown' })).toThrow('Picture');
  });
});

describe('Instagram', () => {
  const workspace = () => initWorkspace(tempDir('social'), { name: 'Bloom' });
  const relay = () => {
    saveRelayConnection(ctx, {
      url: 'https://relay.example',
      siteId: 'site_abcdefghijklmnop',
      pullKey: 'p'.repeat(32),
    });
  };
  const RULES = {
    ...PAGE,
    'PUT /documents/': { body: {} },
    'PUT /documents': (a: Asked): Answer => ({
      body: { missing: (a.body as { links: { id: string }[] }).links.map((l) => l.id) },
    }),
    '/m/': { body: new Uint8Array(JPEG) },
    'POST /200/media_publish': { body: { id: '900' } },
    'POST /200/media': { body: { id: '800' } },
    '800?fields=status_code': { body: { status_code: 'FINISHED' } },
    '900?fields=permalink': { body: { permalink: 'https://www.instagram.com/p/x/' } },
  };

  it('fetches the picture from the relay, which forgets it afterwards', async () => {
    const net = fakeNet({ ...RULES });
    await connect.facebook(ctx, net.deps);
    relay();
    expect(() => letSamPost(ctx, plan('instagram'), true)).toThrow('needs a picture');
    expect(() => letSamPost(ctx, plan('instagram', { pictureId: picture(PNG) }), true)).toThrow(
      'JPEG',
    );
    const long = plan('instagram', { pictureId: picture(), text: 'x'.repeat(2201) });
    expect(() => letSamPost(ctx, long, true)).toThrow('2,200');
    const id = plan('instagram', { pictureId: picture() });
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, { ...net.deps, workspace: workspace() });
    expect(getSocialPost(ctx, id)).toMatchObject({
      status: 'posted',
      url: 'https://www.instagram.com/p/x/',
    });
    const address = String(made(net.to('/200/media')[0]).image_url);
    expect(address).toMatch(/^https:\/\/relay\.example\/s\/site_abcdefghijklmnop\/m\/[\w-]{43}$/);
    expect(
      ctx.db.prepare('SELECT picture_token FROM social_posts WHERE id = ?').pluck().get(id),
    ).toBe(null);
  });

  it.each<[string, Record<string, Answer>, string | null, string]>([
    ['an old relay', { '/m/': { status: 404 } }, 'failed', 'it needs an update'],
    ['a relay that is away', { '/m/': 'offline' }, null, 'relay could not be reached'],
    [
      'a picture Instagram refuses',
      { '800?fields=status_code': { body: { status_code: 'ERROR' } } },
      'failed',
      'could not use the picture',
    ],
    [
      'a picture that takes too long',
      { '800?fields=status_code': { body: { status_code: 'IN_PROGRESS' } } },
      null,
      'still preparing',
    ],
    [
      'a strange answer',
      { 'POST /200/media': { body: { id: '../x' } } },
      'failed',
      'does not know',
    ],
  ])('posts nothing with %s', async (_what, other, state, says) => {
    const net = fakeNet({ ...RULES, ...other });
    await connect.facebook(ctx, net.deps);
    relay();
    const id = plan('instagram', { pictureId: picture() });
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, { ...net.deps, workspace: workspace() });
    expect(net.to('media_publish')).toEqual([]);
    expect(getSocialPost(ctx, id).sendState).toBe(state);
    expect(getSocialPost(ctx, id).sendNote).toContain(says);
  });

  it('needs the SAM app for it', async () => {
    const net = fakeNet({ ...RULES });
    await connect.facebook(ctx, net.deps);
    relay();
    const id = plan('instagram', { pictureId: picture() });
    letSamPost(ctx, id, true);
    ctx.advance(2 * HOUR);
    await publishDuePosts(ctx, net.deps);
    expect(getSocialPost(ctx, id).sendNote).toContain('website relay');
  });
});

describe('what became of posts', () => {
  const posted = (channel: string, remote: string, campaignId?: string) => {
    const id = plan(channel, campaignId === undefined ? {} : { campaignId });
    markPosted(ctx, id);
    ctx.db.prepare('UPDATE social_posts SET remote_id = ? WHERE id = ?').run(remote, id);
    return id;
  };

  it('reads the numbers back and adds them up for the campaign', async () => {
    const net = fakeNet({
      ...BSKY,
      ...MASTODON,
      ...PAGE,
      getPosts: { body: { posts: [{ likeCount: 4, replyCount: 1, repostCount: 2 }] } },
      '/statuses/77': { body: { favourites_count: 3, replies_count: 0, reblogs_count: 1 } },
      '100_5/insights': { body: { data: [{ values: [{ value: 250 }] }] } },
      '100_5?fields': {
        body: {
          reactions: { summary: { total_count: 9 } },
          comments: { summary: { total_count: 2 } },
        },
      },
      '900/insights?metric=reach': { status: 400, body: { error: { code: 100 } } },
      '900/insights?metric=shares': { body: { data: [{ values: [{ value: 6 }] }] } },
      '900?fields': { body: { like_count: 11, comments_count: 'many' } },
    });
    await connect.bluesky(ctx, net.deps);
    await connect.mastodon(ctx, net.deps);
    await connect.facebook(ctx, net.deps);
    const spring = createCampaign(ctx, { name: 'Spring' }).id;
    posted('bluesky', 'at://a/b/c', spring);
    posted('mastodon', '77', spring);
    posted('facebook', '100_5', spring);
    const insta = posted('instagram', '900', spring);
    expect(hasPostsToCount(ctx)).toBe(true);
    expect(await countPosts(ctx, net.deps)).toBe(4);
    const { posts, totals } = campaignPosts(ctx, spring);
    expect(posts).toHaveLength(4);
    expect(totals).toEqual({ likes: 27, comments: 3, shares: 9, reach: 250 });
    // What a network doesn't say stays unknown, never zero.
    expect(getSocialPost(ctx, insta)).toMatchObject({ comments: null, reach: null, shares: 6 });
    const before = net.asked.length;
    expect(await countPosts(ctx, net.deps)).toBe(0);
    expect(net.asked).toHaveLength(before);
    ctx.advance(2 * HOUR);
    expect(await countPosts(ctx, net.deps)).toBe(4);
    ctx.advance(40 * 24 * HOUR);
    expect(hasPostsToCount(ctx)).toBe(false);
    expect(await countPosts(ctx, net.deps)).toBe(0);
  });

  it('keeps the old numbers when a network is away or the post is gone', async () => {
    const net = fakeNet({ ...MASTODON, ...BSKY, '/statuses/': { status: 404, body: {} } });
    await connect.mastodon(ctx, net.deps);
    const gone = posted('mastodon', '1');
    posted('bluesky', 'at://a/b/c');
    expect(await countPosts(ctx, net.deps)).toBe(0);
    expect(getSocialPost(ctx, gone).likes).toBeNull();
    expect(socialAccounts(ctx)[0]?.problem).toBeNull();
    ctx.advance(2 * HOUR);
    net.rules['/statuses/'] = 'offline';
    posted('mastodon', '2');
    expect(await countPosts(ctx, net.deps)).toBe(0);
    expect(net.to('/statuses/')).toHaveLength(2);
    expect(socialAccounts(ctx)[0]?.problem).toContain('could not be reached');
  });

  it('has empty totals without posts, and deleting a campaign keeps its posts', () => {
    const c = createCampaign(ctx, { name: 'Empty' }).id;
    expect(campaignPosts(ctx, c).totals.likes).toBeNull();
    const id = plan('x', { campaignId: c });
    ctx.db.prepare('DELETE FROM campaigns').run();
    expect(getSocialPost(ctx, id).campaignId).toBeNull();
    deleteSocialPost(ctx, id);
  });
});
