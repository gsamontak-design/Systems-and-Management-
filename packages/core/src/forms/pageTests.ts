import { z } from 'zod';
import { SamError } from '../errors.js';
import { timestamp, type Ctx } from '../crm/context.js';
import { parseInput } from '../crm/validation.js';
import { clearContentApproval, getContentApproval } from '../marketing/contentApprovals.js';
import {
  checkBlocks,
  getLandingPage,
  pageBlock,
  type LandingPage,
  type PageBlock,
} from './pages.js';

/**
 * Page tests: a landing page can have a second version (B). The relay shows each version to
 * half of the visitors and remembers which one they got; visits and sign-ups are counted per
 * version until someone picks the version to keep.
 */
export interface PageTest {
  id: string;
  pageId: string;
  /** Version B; version A is the page itself. */
  title: string;
  blocks: PageBlock[];
  startedAt: string;
  endedAt: string | null;
  kept: 'a' | 'b' | null;
  a: VersionCount;
  b: VersionCount;
  verdict: PageTestVerdict;
}
export interface VersionCount {
  views: number;
  signUps: number;
  /** Sign-ups per visit, 0 to 1. */
  rate: number;
}
export type PageTestVerdict = 'too_little' | 'even' | 'a' | 'b';

/** Below this, a difference says more about luck than about the page. */
export const MIN_TEST_VISITS = 100;
export const MIN_TEST_SIGN_UPS = 10;

/** Which version is doing better, when the difference is unlikely to be luck (95%). */
export function pageTestVerdict(
  a: { views: number; signUps: number },
  b: { views: number; signUps: number },
  /** How far apart they must be; higher when more than two versions are compared. */
  bar = 1.96,
): PageTestVerdict {
  const signUps = a.signUps + b.signUps;
  if (Math.min(a.views, b.views) < MIN_TEST_VISITS || signUps < MIN_TEST_SIGN_UPS) {
    return 'too_little';
  }
  const all = Math.min(1, signUps / (a.views + b.views));
  const spread = Math.sqrt(all * (1 - all) * (1 / a.views + 1 / b.views));
  const difference = b.signUps / b.views - a.signUps / a.views;
  if (Math.abs(difference) <= bar * spread) return 'even';
  return difference > 0 ? 'b' : 'a';
}

interface Row {
  id: string;
  page_id: string;
  title: string;
  blocks: string;
  views_a: number;
  views_b: number;
  started_at: string;
  ended_at: string | null;
  kept: 'a' | 'b' | null;
}

function fromRow(ctx: Ctx, r: Row): PageTest {
  const signUps = ctx.db
    .prepare(
      `SELECT json_extract(properties, '$.pageVersion') AS version, count(*) AS n FROM events
       WHERE type = 'form.submitted' AND json_extract(properties, '$.pageTest') = ? GROUP BY version`,
    )
    .all(r.id) as { version: string; n: number }[];
  const count = (version: 'a' | 'b', views: number): VersionCount => {
    const n = signUps.find((s) => s.version === version)?.n ?? 0;
    return { views, signUps: n, rate: views === 0 ? 0 : Math.min(1, n / views) };
  };
  const a = count('a', r.views_a);
  const b = count('b', r.views_b);
  return {
    id: r.id,
    pageId: r.page_id,
    title: r.title,
    blocks: JSON.parse(r.blocks) as PageBlock[],
    startedAt: r.started_at,
    endedAt: r.ended_at,
    kept: r.kept,
    a,
    b,
    verdict: pageTestVerdict(a, b),
  };
}

/** The page's tests, newest first; a running one has no `endedAt`. */
export function listPageTests(ctx: Ctx, pageId: string): PageTest[] {
  return (
    ctx.db
      .prepare('SELECT * FROM page_tests WHERE page_id = ? ORDER BY id DESC')
      .all(pageId) as Row[]
  ).map((r) => fromRow(ctx, r));
}

const running = (ctx: Ctx, pageId: string) =>
  listPageTests(ctx, pageId).find((t) => t.endedAt === null);

const versionSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    blocks: z.array(pageBlock).min(1).max(60),
  })
  .strict();

/** Starts showing a second version to half of the page's visitors. */
export function startPageTest(
  ctx: Ctx,
  pageId: string,
  input: z.input<typeof versionSchema>,
): PageTest {
  const page = getLandingPage(ctx, pageId);
  const v = parseInput(versionSchema, input, 'second version');
  checkBlocks(ctx, v.blocks);
  if (running(ctx, page.id) !== undefined) {
    throw new SamError('CONFLICT', 'This page already has a test. End that one first');
  }
  const id = ctx.newId();
  ctx.db.transaction(() => {
    const at = timestamp(ctx);
    ctx.db
      .prepare(
        'INSERT INTO page_tests (id, page_id, title, blocks, started_at) VALUES (?, ?, ?, ?, ?)',
      )
      .run(id, page.id, v.title, JSON.stringify(v.blocks), at);
    // The second version is new content, so it needs a yes too.
    ctx.db.prepare('UPDATE landing_pages SET updated_at = ? WHERE id = ?').run(at, page.id);
    clearContentApproval(ctx, 'page', page.id);
  })();
  return fromRow(ctx, ctx.db.prepare('SELECT * FROM page_tests WHERE id = ?').get(id) as Row);
}

/** "Use this version": ends the test; from now on everyone sees the version that is kept. */
export function endPageTest(ctx: Ctx, pageId: string, keep: 'a' | 'b'): LandingPage {
  const page = getLandingPage(ctx, pageId);
  const test = running(ctx, page.id);
  if (test === undefined) throw new SamError('CONFLICT', 'This page has no running test');
  ctx.db.transaction(() => {
    const at = timestamp(ctx);
    ctx.db
      .prepare('UPDATE page_tests SET ended_at = ?, kept = ? WHERE id = ?')
      .run(at, keep, test.id);
    const b = { title: test.title, blocks: JSON.stringify(test.blocks) };
    ctx.db
      .prepare('UPDATE landing_pages SET title = ?, blocks = ?, updated_at = ? WHERE id = ?')
      .run(
        keep === 'b' ? b.title : page.title,
        keep === 'b' ? b.blocks : JSON.stringify(page.blocks),
        at,
        page.id,
      );
    // If both versions were approved, so is the one kept, and it stays (or goes) live.
    ctx.db
      .prepare(
        `UPDATE landing_pages SET approved_content = json_set(approved_content, '$.test', NULL${
          keep === 'b' ? ", '$.title', @title, '$.blocks', json(@blocks)" : ''
        }) WHERE id = @id AND json_extract(approved_content, '$.test.id') = @test`,
      )
      .run({ id: page.id, test: test.id, ...(keep === 'b' ? b : {}) });
    if (getContentApproval(ctx, 'page', page.id).status !== 'approved') {
      clearContentApproval(ctx, 'page', page.id);
    }
  })();
  return getLandingPage(ctx, page.id);
}
