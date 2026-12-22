import { describe, expect, it } from 'vitest';
import {
  contactTopics,
  createTopic,
  getSubscription,
  preferenceLink,
  pullRelay,
  signTrackingToken,
} from '@sam/core';
import { noteRelayCan } from '../../core/src/relay/relayCan.js';
import { robotAgent } from '../../core/src/inbound/robots.js';
import { robotAgent as relayAgent } from '../src/robots.js';
import { connected } from './batch4Email.kit.js';

describe('robots on the relay', () => {
  it('knows the same programs as the app', () => {
    for (const agent of [
      'Mozilla/5.0',
      'Mozilla/5.0 (Macintosh)',
      'Barracuda Sentinel',
      'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)',
      'python-requests/2.31',
      'Mozilla/5.0 (compatible; bingbot/2.0)',
      '',
      null,
    ]) {
      expect(relayAgent(agent), String(agent)).toBe(robotAgent(agent));
    }
    expect(relayAgent('Barracuda Sentinel')).toBe('scanner');
  });

  it('passes on what a program calls itself, and nothing about people', async () => {
    const { ctx, base, fetchImpl, contact } = await connected();
    const ids = { contactId: contact.id, messageId: 'm1' };
    const open = `${base}/t/o/${signTrackingToken(ctx, { kind: 'open', ...ids })}`;
    const click = (n: string) =>
      `${base}/t/c/${signTrackingToken(ctx, { kind: 'click', ...ids, url: `https://x.example/${n}` })}`;
    const as = (agent: string) => ({
      headers: { 'User-Agent': agent },
      redirect: 'manual' as const,
    });
    await fetchImpl(open, as('Mozilla/5.0'));
    await fetchImpl(open, as('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'));
    expect((await fetchImpl(click('a'), as('Barracuda Sentinel'))).status).toBe(302);
    await fetchImpl(click('b'), as('Mozilla/5.0 (Macintosh)'));

    let items: Record<string, unknown>[] = [];
    const spy = (async (url: string, init?: RequestInit) => {
      const r = await fetchImpl(url, init);
      if (url.includes('/inbox')) {
        items = [...items, ...((await r.clone().json()) as { items: typeof items }).items];
      }
      return r;
    }) as typeof fetch;
    expect((await pullRelay(ctx, spy)).rejected).toEqual([]);
    expect(items.map((i) => i.agent)).toEqual([
      'Mozilla/5.0',
      undefined,
      'Barracuda Sentinel',
      undefined,
    ]);
    const types = ctx.db
      .prepare("SELECT type FROM events WHERE source = 'tracking' ORDER BY id")
      .pluck()
      .all();
    expect(types).toEqual([
      'robot.email_opened',
      'email.opened',
      'robot.email_clicked',
      'email.clicked',
    ]);
    // Collected ones are forgotten, names included.
    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 0, rejected: [] });
  });
});

describe('one person’s preferences on the relay', () => {
  it('shows their choices, and applies the ones they make', async () => {
    const { ctx, fetchImpl, contact } = await connected();
    createTopic(ctx, { name: 'News' });
    createTopic(ctx, { name: 'Offers & <more>' });
    const off = (n: string) =>
      contactTopics(ctx, contact.id).find((t) => t.name.startsWith(n))?.wanted === false;
    const post = (url: string, body: string) =>
      fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });

    // An older relay can only stop everything, and the app says so.
    const old = preferenceLink(ctx, contact.id);
    expect(old.topics).toBe(false);
    expect(await (await fetchImpl(old.url ?? '')).text()).toContain('Unsubscribe?');

    noteRelayCan(ctx, { can: ['topics'] });
    const { url, topics } = preferenceLink(ctx, contact.id);
    expect(topics).toBe(true);
    const page = await (await fetchImpl(url ?? '')).text();
    expect(page).toContain('Offers &amp; &lt;more&gt;');
    expect(page.match(/ checked/g)).toHaveLength(2);
    expect(page).not.toContain('ann@');

    // A topic made after the link was copied isn't on that page, so it stays as it was.
    createTopic(ctx, { name: 'Later' });
    expect(await (await post(url ?? '', 'choice=topics&topic=news')).text()).toContain('saved');
    expect(await pullRelay(ctx, fetchImpl)).toEqual({ saved: 1, rejected: [] });
    expect([off('News'), off('Offers'), off('Later')]).toEqual([false, true, false]);
    await post(url ?? '', 'choice=topics&topic=news&topic=offers_more');
    await pullRelay(ctx, fetchImpl);
    expect(off('Offers')).toBe(false);
    expect(getSubscription(ctx, contact.id, 'email')?.status).not.toBe('unsubscribed');

    // The button for everything, and the inbox's own one-click button.
    await post(url ?? '', 'List-Unsubscribe=One-Click');
    await pullRelay(ctx, fetchImpl);
    expect(getSubscription(ctx, contact.id, 'email')?.status).toBe('unsubscribed');
  });

  it('keeps the link short enough with many topics', async () => {
    const { ctx, fetchImpl, contact } = await connected();
    noteRelayCan(ctx, { can: ['topics'] });
    for (let i = 0; i < 60; i += 1) createTopic(ctx, { name: `Topic number ${String(i)}` });
    const { url } = preferenceLink(ctx, contact.id);
    expect((await fetchImpl(url ?? '')).status).toBe(200);
  });
});
