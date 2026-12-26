import { useState } from 'react';
import { boxTime, call, saveFile, typedTime, when } from '../api.js';
import { ActionButton } from '../kit.js';
import {
  Badge,
  Card,
  Empty,
  ErrorNote,
  Field,
  go,
  Header,
  Loading,
  useAction,
  useLoad,
} from '../ui.js';
import { ApprovalBar } from './MarketingExtras.js';
import { shrink } from './EmailDesigner.js';

type Can = (op: string) => boolean;

export const CHANNELS = [
  ['facebook', 'Facebook'],
  ['instagram', 'Instagram'],
  ['bluesky', 'Bluesky'],
  ['mastodon', 'Mastodon'],
  ['linkedin', 'LinkedIn'],
  ['x', 'X (Twitter)'],
  ['tiktok', 'TikTok'],
  ['google', 'Google Business'],
] as const;
const nameOf = (channel: string) => CHANNELS.find(([v]) => v === channel)?.[1] ?? channel;

/** Where a person puts a post up. A Mastodon server is the business's own, so it has none here. */
const OPEN: Record<string, string> = {
  facebook: 'https://www.facebook.com/',
  instagram: 'https://www.instagram.com/',
  bluesky: 'https://bsky.app/',
  linkedin: 'https://www.linkedin.com/feed/',
  x: 'https://x.com/compose/post',
  tiktok: 'https://www.tiktok.com/upload',
  google: 'https://business.google.com/',
};

export interface Post {
  id: string;
  channel: string;
  text: string;
  link: string | null;
  plannedFor: string;
  status: 'planned' | 'posted';
  postedAt: string | null;
  pictureId: string | null;
  pictureAlt: string | null;
  campaignId: string | null;
  bySam: boolean;
  sendState: 'sending' | 'failed' | 'check' | null;
  sendNote: string | null;
  url: string | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  reach: number | null;
  countedAt: string | null;
  updatedAt: string;
}

export interface PostExtras {
  pictureId: string | null;
  pictureAlt: string;
  campaignId: string;
}

/** One picture with what it shows, and the campaign a post belongs to. */
export function PostExtrasFields({
  value,
  can,
  onChange,
}: {
  value: PostExtras;
  can: Can;
  onChange: (next: PostExtras) => void;
}) {
  const campaigns = useLoad<{ id: string; name: string }[]>(can('campaigns') ? 'campaigns' : null);
  const { busy, error, run } = useAction();
  return (
    <>
      {can('addEmailPicture') ? (
        <Field label="Picture (optional)">
          <input
            type="file"
            accept="image/png,image/jpeg"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file === undefined) return;
              void run(async () => {
                const { id } = await call<{ id: string }>('addEmailPicture', await shrink(file));
                onChange({ ...value, pictureId: id });
              });
            }}
          />
        </Field>
      ) : null}
      {value.pictureId === null ? null : (
        <>
          <Field label="What the picture shows, for people who can’t see it">
            <input
              value={value.pictureAlt}
              maxLength={500}
              onChange={(e) => {
                onChange({ ...value, pictureAlt: e.target.value });
              }}
            />
          </Field>
          <button
            type="button"
            className="link"
            onClick={() => {
              onChange({ ...value, pictureId: null, pictureAlt: '' });
            }}
          >
            Leave the picture out
          </button>
        </>
      )}
      {(campaigns.data ?? []).length === 0 ? null : (
        <Field label="Campaign (optional)">
          <select
            value={value.campaignId}
            onChange={(e) => {
              onChange({ ...value, campaignId: e.target.value });
            }}
          >
            <option value="">None</option>
            {(campaigns.data ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <ErrorNote error={error} />
    </>
  );
}

/** The fields as the server takes them. */
export const extrasOf = (x: PostExtras) => ({
  pictureId: x.pictureId,
  pictureAlt: x.pictureId === null || x.pictureAlt.trim() === '' ? null : x.pictureAlt.trim(),
  campaignId: x.campaignId === '' ? null : x.campaignId,
});

function EditPost({ post, can, done }: { post: Post; can: Can; done: () => void }) {
  const [text, setText] = useState(post.text);
  const [link, setLink] = useState(post.link ?? '');
  const [at, setAt] = useState(boxTime(post.plannedFor));
  const [extras, setExtras] = useState<PostExtras>({
    pictureId: post.pictureId,
    pictureAlt: post.pictureAlt ?? '',
    campaignId: post.campaignId ?? '',
  });
  const { busy, error, run } = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() =>
          call('updateSocialPost', {
            id: post.id,
            patch: {
              text,
              link: link.trim() === '' ? null : link.trim(),
              plannedFor: typedTime(at),
              ...extrasOf(extras),
            },
          }),
        ).then((ok) => {
          if (ok) done();
        });
      }}
    >
      <Field label="When">
        <input
          type="datetime-local"
          required
          value={at}
          onChange={(e) => {
            setAt(e.target.value);
          }}
        />
      </Field>
      <Field label="Post">
        <textarea
          rows={5}
          required
          maxLength={3000}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
          }}
        />
      </Field>
      <Field label="Link (optional)">
        <input
          type="url"
          placeholder="https://"
          value={link}
          onChange={(e) => {
            setLink(e.target.value);
          }}
        />
      </Field>
      <PostExtrasFields value={extras} can={can} onChange={setExtras} />
      <ErrorNote error={error} />
      <div className="row">
        <button type="submit" className="primary" disabled={busy}>
          Save post
        </button>
        <button type="button" onClick={done}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const number = (n: number | null) => (n === null ? 'not given' : n.toLocaleString());

/** One planned post: what it says, who puts it up, and what became of it. */
export function PostPage({ id, can }: { id: string; can: Can }) {
  const data = useLoad<{
    post: Post;
    blocker: string | null;
    needsApproval: boolean;
    picture: { name: string; url: string } | null;
  }>('socialPostTools', { id });
  const [editing, setEditing] = useState(false);
  const [copied, setCopied] = useState(false);
  /** The tick as it was just set, until the server's answer is on screen. */
  const [ticked, setTicked] = useState<boolean | null>(null);
  const { busy, error, run } = useAction();
  if (data.error !== null) return <ErrorNote error={data.error} />;
  if (data.data === null) return <Loading what="post" />;
  const { post, blocker, needsApproval, picture } = data.data;
  const where = nameOf(post.channel);
  const planned = post.status === 'planned';
  const letSam = (on: boolean) => {
    setTicked(on);
    void run(() => call('letSamPost', { id, on })).then(() => {
      setTicked(null);
      data.reload();
    });
  };
  return (
    <>
      <Header title={`${where} post`}>
        {planned ? (
          <Badge>planned for {when(post.plannedFor)}</Badge>
        ) : (
          <Badge tone="good">posted {when(post.postedAt)}</Badge>
        )}
        {can('deleteSocialPost') ? (
          <ActionButton
            label="Remove"
            confirm={
              planned
                ? 'Remove this planned post?'
                : `Remove this post from SAM? It stays on ${where}.`
            }
            run={() => call('deleteSocialPost', { id })}
            done={() => {
              go('/calendar');
            }}
          />
        ) : null}
      </Header>
      <p>
        <a href="#/calendar">← Calendar</a>
      </p>
      <Card title="The post">
        {editing ? (
          <EditPost
            post={post}
            can={can}
            done={() => {
              setEditing(false);
              data.reload();
            }}
          />
        ) : (
          <>
            <p className="pre">{post.text}</p>
            {post.link === null ? null : <p>{post.link}</p>}
            {picture === null ? null : (
              <img className="text-picture" src={picture.url} alt={post.pictureAlt ?? ''} />
            )}
            {planned && can('updateSocialPost') ? (
              <button
                type="button"
                onClick={() => {
                  setEditing(true);
                }}
              >
                Change
              </button>
            ) : null}
          </>
        )}
      </Card>
      {planned ? (
        <>
          <Card title="Let SAM put it up">
            {post.sendState === 'check' ? (
              <div role="alert">
                <p className="error">{post.sendNote}</p>
                <div className="row">
                  <ActionButton
                    primary
                    label="It is there"
                    run={() => call('markPosted', { id })}
                    done={data.reload}
                  />
                  {can('letSamPost') ? (
                    <ActionButton
                      label="It is not there, send it again"
                      run={() => call('letSamPost', { id, on: true })}
                      done={data.reload}
                    />
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                {post.sendNote === null ? null : (
                  <p className={post.sendState === 'failed' ? 'error' : 'muted'}>{post.sendNote}</p>
                )}
                {blocker !== null ? (
                  <p className="muted">
                    {blocker}.{' '}
                    {can('connectSocial') ? <a href="#/social">Your social accounts</a> : null}
                  </p>
                ) : post.sendState === 'failed' ? (
                  <ActionButton
                    label="Try again"
                    run={() => call('letSamPost', { id, on: true })}
                    done={data.reload}
                  />
                ) : (
                  <>
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={ticked ?? post.bySam}
                        disabled={busy || !can('letSamPost')}
                        onChange={(e) => {
                          letSam(e.target.checked);
                        }}
                      />
                      SAM puts this on {where} at the planned time
                    </label>
                    <p className="muted small">
                      Everyone can read it there. SAM has to be running at that time
                      {needsApproval ? ', and an admin has to say yes first' : ''}. Changing the
                      post takes the tick away.
                    </p>
                  </>
                )}
              </>
            )}
            <ErrorNote error={error} />
          </Card>
          <ApprovalBar
            key={post.updatedAt}
            kind="post"
            id={id}
            updatedAt={post.updatedAt}
            can={can}
          />
          <Card title="Or put it up yourself">
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  const all = post.link === null ? post.text : `${post.text}\n\n${post.link}`;
                  void navigator.clipboard.writeText(all).then(() => {
                    setCopied(true);
                  });
                }}
              >
                {copied ? 'Copied' : 'Copy the text'}
              </button>
              {picture === null ? null : (
                <button
                  type="button"
                  onClick={() => {
                    void run(async () => {
                      const blob = await (await fetch(picture.url)).blob();
                      saveFile(picture.name, blob, blob.type);
                    });
                  }}
                >
                  Save the picture
                </button>
              )}
              {OPEN[post.channel] === undefined ? null : (
                <a href={OPEN[post.channel]} target="_blank" rel="noreferrer">
                  Open {where}
                </a>
              )}
              {can('markPosted') ? (
                <ActionButton
                  label="I posted it"
                  run={() => call('markPosted', { id })}
                  done={data.reload}
                />
              ) : null}
            </div>
          </Card>
        </>
      ) : (
        <Card title="What became of it">
          {post.url === null ? null : (
            <p>
              <a href={post.url} target="_blank" rel="noreferrer">
                See it on {where}
              </a>
            </p>
          )}
          {post.countedAt === null ? (
            <Empty>
              No numbers yet. SAM reads likes and comments back only for posts it put up itself.
            </Empty>
          ) : (
            <>
              <p>
                Likes: {number(post.likes)}. Comments: {number(post.comments)}. Shares:{' '}
                {number(post.shares)}. People reached: {number(post.reach)}.
              </p>
              <p className="muted small">
                As {where} counted them, {when(post.countedAt)}.
              </p>
            </>
          )}
        </Card>
      )}
    </>
  );
}

export interface CampaignPosts {
  posts: Post[];
  totals: Record<'likes' | 'comments' | 'shares' | 'reach', number | null>;
}

/** The posts of a campaign, with what each network counted. */
export function CampaignSocialCard({ social }: { social: CampaignPosts }) {
  const { posts, totals } = social;
  return (
    <Card title="Social posts">
      {posts.length === 0 ? (
        <p className="muted">
          None yet. Choose this campaign when you plan a post in the{' '}
          <a href="#/calendar">calendar</a>.
        </p>
      ) : (
        <>
          <table className="table">
            <thead>
              <tr>
                <th>Post</th>
                <th>Likes</th>
                <th>Comments</th>
                <th>Shares</th>
                <th>Reached</th>
              </tr>
            </thead>
            <tbody>
              {posts.map((p) => (
                <tr key={p.id}>
                  <td>
                    <a href={`#/posts/${p.id}`}>
                      {nameOf(p.channel)}: {p.text.slice(0, 60)}
                    </a>
                  </td>
                  {[p.likes, p.comments, p.shares, p.reach].map((n, i) => (
                    <td key={i}>{n ?? '–'}</td>
                  ))}
                </tr>
              ))}
              <tr>
                <th>All together</th>
                {[totals.likes, totals.comments, totals.shares, totals.reach].map((n, i) => (
                  <td key={i}>{n ?? '–'}</td>
                ))}
              </tr>
            </tbody>
          </table>
          <p className="muted small">
            A dash means the network does not say. Someone who saw two posts counts twice in
            “Reached”.
          </p>
        </>
      )}
    </Card>
  );
}
