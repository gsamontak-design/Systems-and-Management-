import { beforeEach, describe, expect, it } from 'vitest';
import {
  actorFor,
  allowOwnSignIn,
  bookSlot,
  cloudDrives,
  companyGroups,
  compareWithGroup,
  copyCloudFile,
  createBookingPage,
  createContact,
  createFirstOwner,
  createUser,
  exportContactData,
  finishOwnFlow,
  finishOwnLogin,
  linkCloudFile,
  listCloudLinks,
  listFiles,
  initWorkspace,
  ownLoginWays,
  ownSignIns,
  portalView,
  removeCloudLink,
  saveOwnApp,
  searchCloudFiles,
  setCloudFilesForTeam,
  setUserDisabled,
  startOwnFlow,
  startOwnLogin,
  type OwnUse,
  type Provider,
  type User,
} from '../src/index.js';
import { PERSONAL_TENANT } from '../src/connections/idToken.js';
import {
  GOOGLE_APP,
  json,
  MICROSOFT_APP,
  outsideWorld,
  type Someone,
  type World,
} from './fakeOutsideWorld.js';
import { makeCtx, tempDir, type TestCtx } from './helpers.js';

const PW = 'correct horse battery';
const origin = 'http://127.0.0.1:4321';
let ctx: TestCtx;
let world: World;
let ann: User;
let ben: User;
beforeEach(() => {
  const plain = makeCtx();
  ann = createFirstOwner(plain, { name: 'Ann', email: 'ann@bloom.example', password: PW });
  ctx = { ...plain, actor: actorFor(ann) };
  ben = createUser(ctx, { name: 'Ben', email: 'ben@bloom.example', role: 'staff', password: PW });
  world = outsideWorld(ctx.now);
  saveOwnApp(ctx, 'google', GOOGLE_APP);
  saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
});
const comeBack = async (url: string, who: Someone) => {
  const q = world.signIn(url, who).searchParams;
  await finishOwnFlow(ctx, { state: q.get('state'), code: q.get('code'), error: null }, world);
};
async function account(provider: Provider, use: OwnUse) {
  const start = startOwnFlow(ctx, { provider, origin, uses: [use] });
  await comeBack(start.url, { sub: 'ann', email: 'ann@bloom.example' });
  return ctx.db
    .prepare('SELECT id FROM own_accounts WHERE provider = ?')
    .pluck()
    .get(provider) as string;
}

describe('signing in to SAM with Google or Microsoft', () => {
  const benThere: Someone = { sub: 'ben-1', email: 'Ben@bloom.example' };
  const signIn = async (provider: Provider, who = benThere, code?: string) => {
    const start = startOwnLogin(ctx, provider, origin);
    expect(finishOwnLogin(ctx, start.ticket)).toBeNull();
    await comeBack(start.url, who);
    return () => finishOwnLogin(ctx, start.ticket, code);
  };

  it('lets in only someone with a login whom an owner allowed, with that account', async () => {
    expect(ownLoginWays(ctx)).toEqual([]);
    expect(() => startOwnLogin(ctx, 'google', origin)).toThrow(/Use your password/);
    allowOwnSignIn(ctx, ben.id, 'google', true);
    expect(ownLoginWays(ctx)).toEqual(['google']);
    const done = await signIn('google');
    expect(done()).toMatchObject({ user: { id: ben.id } });
    // Only once.
    expect(done).toThrow(/took too long/);
    expect(ownSignIns(ctx).allowed).toEqual([{ userId: ben.id, provider: 'google', used: true }]);
    // The same address on another account, someone not allowed, and a stranger.
    expect(await signIn('google', { ...benThere, sub: 'other' })).toThrow(/not the account/);
    expect(await signIn('google', { sub: 'a', email: 'ann@bloom.example' })).toThrow(/not sign in/);
    expect(await signIn('google', { sub: 'x', email: 'eve@evil.example' })).toThrow(/not sign in/);
    expect(ctx.db.prepare('SELECT count(*) FROM users').pluck().get()).toBe(2);
    // An address Google does not vouch for.
    const loose = await signIn('google', { ...benThere, claims: { email_verified: false } });
    expect(loose).toThrow(/not sign in/);
    const late = await signIn('google');
    setUserDisabled(ctx, ben.id, true);
    expect(late).toThrow(/not sign in/);
  });

  it('stops at once when it is taken away', async () => {
    allowOwnSignIn(ctx, ben.id, 'google', true);
    allowOwnSignIn(ctx, ann.id, 'google', true);
    const done = await signIn('google');
    allowOwnSignIn(ctx, ben.id, 'google', false);
    expect(done).toThrow(/not sign in/);
    expect(() => allowOwnSignIn({ ...ctx, actor: actorFor(ben) }, ben.id, 'google', true)).toThrow(
      /Only an owner/,
    );
  });

  it('needs the company’s own Microsoft directory, and never takes a personal account', async () => {
    saveOwnApp(ctx, 'microsoft', { clientId: MICROSOFT_APP.clientId, tenant: '' });
    expect(() => allowOwnSignIn(ctx, ben.id, 'microsoft', true)).toThrow(/tenant/);
    saveOwnApp(ctx, 'microsoft', MICROSOFT_APP);
    allowOwnSignIn(ctx, ben.id, 'microsoft', true);
    expect((await signIn('microsoft'))()).toMatchObject({ user: { id: ben.id } });
    world.claims = {
      tid: PERSONAL_TENANT,
      iss: `https://login.microsoftonline.com/${PERSONAL_TENANT}/v2.0`,
    };
    expect(await signIn('microsoft')).toThrow(/another company/);
  });

  it('still asks for the two-step code, and slows down guessing', async () => {
    allowOwnSignIn(ctx, ben.id, 'google', true);
    ctx.db
      .prepare('UPDATE users SET two_step_secret = ?, two_step_on_at = ? WHERE id = ?')
      .run('JBSWY3DPEHPK3PXP', ctx.now().toISOString(), ben.id);
    const start = startOwnLogin(ctx, 'google', origin);
    await comeBack(start.url, benThere);
    expect(finishOwnLogin(ctx, start.ticket)).toEqual({ needsCode: true });
    for (let i = 0; i < 10; i++) {
      expect(() => finishOwnLogin(ctx, start.ticket, 'nonsense')).toThrow(/not right/);
    }
    expect(() => finishOwnLogin(ctx, start.ticket, 'nonsense')).toThrow(/Too many/);
  });
});

describe('the members of a company group', () => {
  it('proposes who to add and switch off, never an owner or yourself (Google)', async () => {
    const id = await account('google', 'team');
    const cal = createUser(ctx, { name: 'Cal', email: 'c@x.example', role: 'staff', password: PW });
    setUserDisabled(ctx, cal.id, true);
    world.handlers.push((url) => {
      if (url.host !== 'admin.googleapis.com') return undefined;
      if (url.pathname.endsWith('/groups')) {
        return json({ groups: [{ id: 'g2', name: 'Sales' }, { id: 'g1', name: 'All' }, {}] });
      }
      return url.searchParams.has('pageToken')
        ? json({
            members: [
              { type: 'USER', email: 'c@x.example' },
              { type: 'GROUP', email: 'g@x' },
              { type: 'USER', status: 'SUSPENDED', email: 'old@x.example' },
            ],
          })
        : json({ members: [{ type: 'USER', email: 'Dee@x.example' }], nextPageToken: 'p2' });
    });
    expect((await companyGroups(ctx, id, world)).map((g) => g.name)).toEqual(['All', 'Sales']);
    expect(await compareWithGroup(ctx, id, 'g1', world)).toEqual({
      add: [{ email: 'dee@x.example', name: 'dee' }],
      switchOn: [{ id: cal.id, name: 'Cal', email: 'c@x.example' }],
      switchOff: [{ id: ben.id, name: 'Ben', email: 'ben@bloom.example' }],
      members: 2,
    });
    // It only proposes.
    expect(ctx.db.prepare('SELECT count(*) FROM users').pluck().get()).toBe(3);
    await expect(
      compareWithGroup({ ...ctx, actor: actorFor(ben) }, id, 'g1', world),
    ).rejects.toThrow(/Only an owner/);
  });

  it('reads Microsoft groups, and says so when it may not or gets no end', async () => {
    const id = await account('microsoft', 'team');
    let answer = 200;
    let endless = false;
    world.handlers.push((url) => {
      if (url.host !== 'graph.microsoft.com') return undefined;
      if (answer !== 200) return json({ error: { message: 'no' } }, answer);
      const next = endless ? { '@odata.nextLink': url.href } : {};
      return url.pathname.endsWith('/groups')
        ? json({ value: [{ id: 'g', displayName: 'Everyone' }], ...next })
        : json({
            value: [
              { displayName: 'Ben', mail: null, userPrincipalName: 'BEN@bloom.example' },
              { displayName: 'Dee Fox', mail: 'dee@x.example', userPrincipalName: 'd@x.example' },
              { displayName: 'Gone', mail: 'gone@x.example', accountEnabled: false },
              { displayName: 'No address' },
            ],
          });
    });
    expect(await companyGroups(ctx, id, world)).toEqual([{ id: 'g', name: 'Everyone' }]);
    expect(await compareWithGroup(ctx, id, 'g', world)).toMatchObject({
      add: [{ email: 'dee@x.example', name: 'Dee Fox' }],
      switchOff: [],
    });
    endless = true;
    await expect(companyGroups(ctx, id, world)).rejects.toThrow(/more than SAM/);
    answer = 403;
    await expect(companyGroups(ctx, id, world)).rejects.toThrow(/does not let/);
    answer = 500;
    await expect(companyGroups(ctx, id, world)).rejects.toThrow(/500/);
  });
});

describe('files from Google Drive and OneDrive', () => {
  const setup = (provider: Provider) => {
    const file = { size: 5 as number | undefined, body: 'hello', status: 200 };
    world.handlers.push((url, { headers }) => {
      if (url.host === 'files.example') {
        // The key never goes to the server that only holds the bytes.
        return headers.has('authorization')
          ? json({}, 400)
          : new Response(file.body, { status: file.status });
      }
      const google = {
        id: 'f1',
        name: 'Plan.txt',
        mimeType: 'text/plain',
        size: '5',
        webViewLink: 'https://drive.google.com/f1',
      };
      if (url.host === 'www.googleapis.com' && url.pathname.startsWith('/drive/v3/files')) {
        if (url.searchParams.get('alt') === 'media' || url.pathname.endsWith('/export')) {
          return new Response(file.body, { status: file.status });
        }
        if (url.pathname.endsWith('/files')) {
          return json({
            files: [
              google,
              { ...google, id: 'doc' },
              { ...google, id: 'folder', mimeType: 'application/vnd.google-apps.folder' },
              { ...google, id: 'bad', webViewLink: 'javascript:alert(1)' },
            ],
          });
        }
        if (url.pathname.endsWith('/doc')) {
          return json({
            ...google,
            name: 'Notes',
            size: undefined,
            mimeType: 'application/vnd.google-apps.document',
          });
        }
        return url.pathname.endsWith('/f1') ? json({ ...google, size: file.size }) : json({}, 404);
      }
      if (url.host === 'graph.microsoft.com' && url.pathname.includes('/me/drive')) {
        const one = {
          id: 'o1',
          name: 'Plan.docx',
          size: file.size,
          webUrl: 'https://x.sharepoint.com/1',
          file: {},
        };
        if (url.pathname.endsWith('/content')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://files.example/1' },
          });
        }
        return url.pathname.includes('/search')
          ? json({ value: [one, { ...one, id: 'dir', file: undefined }] })
          : json(url.pathname.endsWith('/dir') ? { ...one, file: undefined } : one);
      }
      return undefined;
    });
    return account(provider, 'files').then((accountId) => {
      const contact = createContact(ctx, { firstName: 'Kim', email: 'kim@x.example' });
      const pick = (fileId: string) => ({
        accountId,
        fileId,
        recordType: 'contact' as const,
        recordId: contact.id,
      });
      return { file, accountId, contact, pick };
    });
  };

  it('finds files, links one and copies one (Google Drive)', async () => {
    const { file, accountId, contact, pick } = await setup('google');
    const workspace = initWorkspace(tempDir('files'), { name: 'Shop' });
    const found = await searchCloudFiles(ctx, ann, { accountId, words: "Ann's plan" }, world);
    expect(found.map((f) => f.id)).toEqual(['f1', 'doc']);
    expect(new URL(world.calls.at(-1)?.url ?? '').searchParams.get('q')).toContain(
      "fullText contains 'Ann\\'s plan'",
    );
    const link = await linkCloudFile(ctx, ann, pick('f1'), world);
    expect(link).toMatchObject({ name: 'Plan.txt', url: 'https://drive.google.com/f1' });
    expect(listCloudLinks(ctx, 'contact', contact.id)).toHaveLength(1);
    expect(JSON.stringify(exportContactData(ctx, contact.id))).toContain('drive.google.com/f1');
    expect(() => {
      removeCloudLink(ctx, link.id, ben);
    }).toThrow(/Only the person/);
    removeCloudLink(ctx, link.id, ann);
    expect(() => {
      removeCloudLink(ctx, link.id, ann);
    }).toThrow(/not found/i);
    await copyCloudFile(ctx, workspace, ann, pick('f1'), world);
    await copyCloudFile(ctx, workspace, ann, pick('doc'), world);
    expect(
      listFiles(ctx, 'contact', contact.id)
        .map((f) => f.name)
        .sort(),
    ).toEqual(['Notes.pdf', 'Plan.txt']);
    file.status = 403;
    await expect(copyCloudFile(ctx, workspace, ann, pick('f1'), world)).rejects.toThrow(/link/);
    file.size = 20 * 1024 * 1024;
    await expect(copyCloudFile(ctx, workspace, ann, pick('f1'), world)).rejects.toThrow(/10 MB/);
    await expect(linkCloudFile(ctx, ann, pick('gone'), world)).rejects.toThrow(/404/);
  });

  it('does the same with OneDrive, without sending the key along', async () => {
    const { file, accountId, contact, pick } = await setup('microsoft');
    const workspace = initWorkspace(tempDir('files'), { name: 'Shop' });
    expect(await searchCloudFiles(ctx, ann, { accountId, words: 'plan' }, world)).toMatchObject([
      { id: 'o1', sizeBytes: 5, asPdf: false },
    ]);
    await copyCloudFile(ctx, workspace, ann, pick('o1'), world);
    expect(listFiles(ctx, 'contact', contact.id)).toMatchObject([{ name: 'Plan.docx' }]);
    await expect(linkCloudFile(ctx, ann, pick('dir'), world)).rejects.toThrow(/not a folder/);
    file.body = 'x'.repeat(10 * 1024 * 1024 + 1);
    await expect(copyCloudFile(ctx, workspace, ann, pick('o1'), world)).rejects.toThrow(/10 MB/);
  });

  it('is for owners and admins, until an owner opens it to the team', async () => {
    const { accountId } = await setup('google');
    expect(cloudDrives(ctx, ben)).toEqual([]);
    await expect(searchCloudFiles(ctx, ben, { accountId, words: 'plan' }, world)).rejects.toThrow(
      /may not search/,
    );
    setCloudFilesForTeam(ctx, true);
    expect(cloudDrives(ctx, ben)).toHaveLength(1);
    expect(cloudDrives(ctx, { ...ben, sees: 'own' })).toEqual([]);
    setCloudFilesForTeam(ctx, false);
    expect(cloudDrives(ctx, ben)).toEqual([]);
  });
});

it('shows bookings to come in the customer portal', () => {
  const page = createBookingPage(ctx, {
    title: 'Intro call',
    durationMinutes: 30,
    location: 'https://meet.example/1',
  });
  bookSlot(ctx, {
    page: page.id,
    start: '2026-12-07T10:00:00.000Z',
    name: 'Kim',
    email: 'kim@x.example',
  });
  const id = ctx.db.prepare('SELECT contact_id FROM bookings').pluck().get() as string;
  expect(portalView(ctx, id).bookings).toMatchObject([
    { title: 'Intro call', where: 'https://meet.example/1' },
  ]);
  ctx.advance(9 * 86_400_000);
  expect(portalView(ctx, id).bookings).toEqual([]);
});
