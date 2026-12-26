import { SamError } from '../errors.js';
import type { Ctx } from '../crm/context.js';
import { listUsers, requireTeamManager } from '../team/users.js';
import { getOwnAccount, ownAccessToken, PROVIDER_NAMES } from './ownAccounts.js';
import {
  askOutside,
  outsideProblem,
  rowsOf,
  text,
  type OutsideDeps,
  type Row,
} from './outsideCall.js';

/**
 * Compares a group in Google Workspace or Microsoft 365 with the team in SAM. It only
 * proposes: an owner adds each person, or switches them off, on the Team screen.
 */
const MOST_PAGES = 20;

async function all(
  ctx: Ctx,
  accountId: string,
  first: string,
  key: 'groups' | 'members' | 'value',
  deps: OutsideDeps,
): Promise<Row[]> {
  const name = PROVIDER_NAMES[getOwnAccount(ctx, accountId).provider];
  const token = await ownAccessToken(ctx, accountId, 'team', deps);
  const out: Row[] = [];
  let next: string | null = first;
  for (let i = 0; next !== null; i++) {
    // Half a list would propose to switch off people who are in the other half.
    if (i === MOST_PAGES) throw new SamError('CONFLICT', 'That is more than SAM can compare');
    const a = await askOutside(name, next, { token }, deps);
    if (a.status === 403) {
      throw new SamError(
        'CONFLICT',
        `${name} does not let this account read groups. Connect one that manages your company there.`,
      );
    }
    if (a.status !== 200) throw outsideProblem(name, a);
    out.push(...rowsOf(a.body[key]));
    const page = text(a.body.nextPageToken);
    if (page === null) next = text(a.body['@odata.nextLink']);
    else {
      const url: URL = new URL(first);
      url.searchParams.set('pageToken', page);
      next = url.href;
    }
  }
  return out;
}

const DIRECTORY = 'https://admin.googleapis.com/admin/directory/v1/groups';
const GRAPH = 'https://graph.microsoft.com/v1.0/groups';

export async function companyGroups(
  ctx: Ctx,
  accountId: string,
  deps: OutsideDeps = {},
): Promise<{ id: string; name: string }[]> {
  requireTeamManager(ctx);
  const google = getOwnAccount(ctx, accountId).provider === 'google';
  const rows = google
    ? await all(ctx, accountId, `${DIRECTORY}?customer=my_customer&maxResults=200`, 'groups', deps)
    : await all(ctx, accountId, `${GRAPH}?$select=id,displayName&$top=100`, 'value', deps);
  return rows
    .flatMap((g) => {
      const id = text(g.id);
      return id === null ? [] : [{ id, name: text(google ? g.name : g.displayName) ?? id }];
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface GroupProposal {
  /** In the group, without a login in SAM. */
  add: { email: string; name: string }[];
  /** With a login that is switched off in SAM. */
  switchOn: { id: string; name: string; email: string }[];
  /** With a login in SAM, but not in the group. Never an owner. */
  switchOff: { id: string; name: string; email: string }[];
  members: number;
}

export async function compareWithGroup(
  ctx: Ctx,
  accountId: string,
  groupId: string,
  deps: OutsideDeps = {},
): Promise<GroupProposal> {
  requireTeamManager(ctx);
  const google = getOwnAccount(ctx, accountId).provider === 'google';
  const id = encodeURIComponent(groupId);
  const rows = google
    ? await all(
        ctx,
        accountId,
        `${DIRECTORY}/${id}/members?maxResults=200&includeDerivedMembership=true`,
        'members',
        deps,
      )
    : await all(
        ctx,
        accountId,
        `${GRAPH}/${id}/transitiveMembers/microsoft.graph.user?$select=displayName,mail,userPrincipalName,accountEnabled&$top=100`,
        'value',
        deps,
      );
  const members = new Map<string, { names: string[]; name: string }>();
  for (const m of rows) {
    if (google ? m.type !== 'USER' || m.status === 'SUSPENDED' : m.accountEnabled === false)
      continue;
    const names = [google ? m.email : m.mail, m.userPrincipalName].flatMap((v) => {
      const address = text(v)?.toLowerCase();
      return address === undefined ? [] : [address];
    });
    const [email] = names;
    if (email === undefined) continue;
    members.set(email, { names, name: text(m.displayName) ?? email.split('@')[0] ?? email });
  }
  const known = new Set([...members.values()].flatMap((m) => m.names));
  const users = listUsers(ctx);
  const has = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const short = (u: (typeof users)[number]) => ({ id: u.id, name: u.name, email: u.email });
  const mine = ctx.actor?.id ?? null;
  return {
    add: [...members]
      .filter(([, m]) => !m.names.some((n) => has.has(n)))
      .map(([email, m]) => ({ email, name: m.name })),
    switchOn: users
      .filter((u) => u.disabledAt !== null && known.has(u.email.toLowerCase()))
      .map(short),
    switchOff: users
      .filter(
        (u) =>
          u.disabledAt === null &&
          u.role !== 'owner' &&
          u.id !== mine &&
          !known.has(u.email.toLowerCase()),
      )
      .map(short),
    members: members.size,
  };
}
