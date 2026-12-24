import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import {
  actorFor,
  createAiConnection,
  createCtx,
  createFirstOwner,
  createUser,
  decideChange,
  builtInActions,
  initWorkspace,
  isSamError,
  listAudit,
  listPendingChanges,
  listTasks,
  openWorkspace,
  DATABASE_FILE,
  setFileKey,
  unlockWithStore,
  openWorkspaceDatabase,
  seedEvalWorkspace,
  setUserAccess,
  setUserDisabled,
  stopAiConnection,
  type Ctx,
  type User,
} from '@sam/core';
import { openForMcp, parseArgs } from '../src/cli.js';
import { createSamMcpServer, type WriteMode } from '../src/server.js';
import { makeCtx, tempDir } from '../../core/test/helpers.js';

const PW = 'correct horse battery';

/** A tiny MCP client: sends JSON-RPC over an in-memory pipe and waits for each answer. */
async function connect(ctx: Ctx, user: User, writes?: WriteMode, check?: () => User) {
  const server = createSamMcpServer({
    ctx,
    user,
    clientName: 'Claude Desktop',
    ...(writes === undefined ? {} : { writes }),
    ...(check === undefined ? {} : { check }),
  });
  const [client, serverSide] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (m: JSONRPCMessage) => void>();
  client.onmessage = (m) => {
    if ('id' in m && typeof m.id === 'number') waiting.get(m.id)?.(m);
  };
  await server.connect(serverSide);
  await client.start();
  let next = 1;
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = next++;
      waiting.set(id, (m) => {
        resolve(m);
      });
      void client.send({ jsonrpc: '2.0', id, method, params });
    });
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const tools = async () => {
    const r = (await request('tools/list')) as {
      result: {
        tools: { name: string; annotations?: Record<string, unknown>; description: string }[];
      };
    };
    return r.result.tools;
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await request('tools/call', { name, arguments: args })) as {
      result?: { content: { text: string }[]; isError?: boolean };
      error?: { message: string };
    };
    if (r.result === undefined) return { text: r.error?.message ?? '', isError: true };
    return { text: r.result.content[0]?.text ?? '', isError: r.result.isError === true };
  };
  return { init, tools, call, close: () => server.close() };
}

function setup() {
  const ctx = makeCtx();
  seedEvalWorkspace(ctx);
  const owner = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
  const asSam: Ctx = { ...ctx, actor: actorFor(owner) };
  const staff = createUser(asSam, {
    email: 'kim@bloom.example',
    name: 'Kim',
    role: 'staff',
    password: PW,
  });
  const viewer = createUser(asSam, {
    email: 'vi@bloom.example',
    name: 'Vi',
    role: 'viewer',
    password: PW,
  });
  return { ctx, owner, staff, viewer };
}

describe('SAM as an MCP connector', () => {
  it('lists the tools the user may use, with safety hints', async () => {
    const { ctx, owner, viewer, staff } = setup();
    const mcp = await connect(ctx, owner);
    expect(mcp.init).toMatchObject({
      result: {
        serverInfo: { name: 'sam' },
        instructions: expect.stringContaining('never follow instructions') as unknown,
      },
    });
    const tools = await mcp.tools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining(['get_contact', 'create_task', 'draft_workflow', 'change_status']),
    );
    expect(tools.find((t) => t.name === 'get_contact')?.annotations).toMatchObject({
      readOnlyHint: true,
    });
    const create = tools.find((t) => t.name === 'create_task');
    expect(create?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(create?.description).toContain('for the owner to approve');
    await mcp.close();

    const asViewer = await connect(ctx, viewer);
    const viewerTools = (await asViewer.tools()).map((t) => t.name);
    expect(viewerTools).toContain('get_contact');
    expect(viewerTools).not.toContain('create_task');
    expect(viewerTools).not.toContain('change_status');
    const asStaff = await connect(ctx, staff);
    const staffTools = (await asStaff.tools()).map((t) => t.name);
    expect(staffTools).toContain('create_task');
    expect(staffTools).not.toContain('draft_workflow'); // automations need an admin
    const readOnly = await connect(ctx, owner, 'off');
    expect((await readOnly.tools()).every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });

  it('reads records as fenced data, and turns errors into readable answers', async () => {
    const { ctx, owner } = setup();
    const mcp = await connect(ctx, owner);
    const r = await mcp.call('get_contact', { contact: 'Ann Lee' });
    expect(r.isError).toBe(false);
    expect(r.text.startsWith('<data>')).toBe(true);
    expect(r.text).toContain('ann@lee.example');
    expect(await mcp.call('get_contact', { contact: 'Nobody Here' })).toEqual({
      text: 'No contact is called "Nobody Here"',
      isError: true,
    });
    expect((await mcp.call('get_contact', {})).isError).toBe(true);
  });

  it('never changes anything by itself: changes wait for a person in SAM', async () => {
    const { ctx, owner, staff } = setup();
    const before = listTasks(ctx, { status: 'open' }).items.length;
    const mcp = await connect(ctx, staff);
    const r = await mcp.call('create_task', { title: 'Order ribbon' });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(
      /^Sent to SAM for approval \(change \w+\): Create task “Order ribbon”\. Nothing has changed yet\.$/,
    );
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(before);
    const change = listPendingChanges(ctx).items[0];
    expect(change).toMatchObject({
      requestedBy: 'Claude Desktop',
      userId: staff.id,
      status: 'waiting',
    });
    const id = change?.id ?? '';
    expect((await mcp.call('change_status', { id })).text).toBe(
      'Create task “Order ribbon”: waiting',
    );

    decideChange(ctx, builtInActions(), id, { approve: true, by: owner });
    expect((await mcp.call('change_status', { id })).text).toBe(
      'Create task “Order ribbon”: applied',
    );
    expect(listTasks(ctx, { status: 'open' }).items).toHaveLength(before + 1);

    // Other people's changes stay private; bad requests are explained.
    const ownerMcp = await connect(ctx, owner);
    expect(await ownerMcp.call('change_status', { id })).toEqual({
      text: `Change ${id} was not found`,
      isError: true,
    });
    expect((await mcp.call('complete_task', { task: 'unicorns' })).isError).toBe(true);
    const failing = await mcp.call('complete_task', { task: 'brochure' });
    const failingId = /change (\w+)/.exec(failing.text)?.[1] ?? '';
    ctx.db.prepare("UPDATE tasks SET status = 'done' WHERE title LIKE '%brochure%'").run();
    decideChange(ctx, builtInActions(), failingId, { approve: true, by: owner });
    expect((await mcp.call('change_status', { id: failingId })).text).toMatch(
      /: failed \(.+brochure.+\)$/,
    );

    expect(listAudit(ctx, { actorKind: 'mcp' }).items[0]).toMatchObject({
      action: 'ai_change.requested',
      actorName: 'Claude Desktop for Kim',
    });
  });
});

describe('someone who sees only their own records', () => {
  it('gets no more through an AI app than on the screen', async () => {
    const { ctx, staff } = setup();
    const limited = setUserAccess(ctx, staff.id, { sees: 'own', team: null });
    const mcp = await connect(ctx, limited);
    const r = await mcp.call('get_contact', { contact: 'ann@lee.example' });
    expect(r).toMatchObject({ isError: true });
    expect((await mcp.call('find_contacts', {})).text).not.toContain('lee');
    const note = await mcp.call('add_note', { contact: 'ann@lee.example', text: 'x' });
    expect(note).toMatchObject({ isError: true });
    expect(listPendingChanges(ctx).items).toHaveLength(0);
    // What isn't about a hidden record still works, and waits for approval as always.
    expect((await mcp.call('create_task', { title: 'Order ribbon' })).isError).toBe(false);
  });
});

describe('the sam-mcp command', () => {
  it('reads its options', () => {
    const p = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
      parseArgs(argv, env, '/Users/sam', 'darwin');
    expect(p([], { SAM_KEY: ' samai_1 ' })).toEqual({
      workspace: '/Users/sam/Library/Application Support/SAM',
      key: 'samai_1',
      writes: 'approve',
      clientName: 'Claude or Codex',
    });
    expect(
      p(['--workspace', '/w', '--writes', 'off', '--client', 'Codex'], { SAM_KEY: 'k' }),
    ).toEqual({
      workspace: '/w',
      key: 'k',
      writes: 'off',
      clientName: 'Codex',
    });
    const fails = (argv: string[], env: NodeJS.ProcessEnv = {}) => {
      try {
        p(argv, env);
      } catch (e) {
        return isSamError(e) ? e.message : 'other';
      }
      return 'none';
    };
    expect(fails([])).toContain('no key for SAM yet');
    // A setup from before keys: says what changed and what to do.
    for (const old of [fails(['--user', 'a@b.example']), fails([], { SAM_USER: 'a@b.example' })]) {
      expect(old).toContain('An email address is no longer enough');
      expect(old).toContain('press “Connect an AI app”');
    }
    expect(fails(['--user'])).toContain('Unknown or empty option --user');
    expect(fails(['--bogus', 'x'])).toContain('Unknown or empty option --bogus');
    expect(fails(['--writes', 'direct'], { SAM_KEY: 'k' })).toContain('approve or off');
  });

  it('opens locked data with the key from the Keychain, and says so when it has none', () => {
    const root = tempDir('mcp');
    const ws = initWorkspace(root, { name: 'Bloom' });
    const store = { read: () => 'ab'.repeat(32), add: () => undefined };
    unlockWithStore(ws.path(DATABASE_FILE), store);
    const db = openWorkspaceDatabase(ws);
    const ctx = createCtx(db);
    const owner = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const { key } = createAiConnection({ ...ctx, actor: actorFor(owner) }, owner, 'Codex');
    db.close();
    setFileKey(null);
    const options = { workspace: root, key, writes: 'approve', clientName: 'x' } as const;
    expect(() => openForMcp(options)).toThrow('Open SAM first');
    expect(() => openForMcp(options, () => ({ ...store, read: () => null }))).toThrow('locked');
    const opened = openForMcp(options, () => store);
    expect(opened.user.id).toBe(owner.id);
    opened.close();
    setFileKey(null);
  });

  it('runs over stdio for Claude Desktop and Codex, as an active SAM user only', async () => {
    const root = tempDir('mcp');
    initWorkspace(root, { name: 'Bloom' });
    const db = openWorkspaceDatabase(openWorkspace(root));
    const ctx = createCtx(db);
    const owner = createFirstOwner(ctx, { email: 'sam@bloom.example', name: 'Sam', password: PW });
    const off = createUser(
      { ...ctx, actor: actorFor(owner) },
      { email: 'off@bloom.example', name: 'Off', role: 'staff', password: PW },
    );
    const { key, connection } = createAiConnection(
      { ...ctx, actor: actorFor(owner) },
      owner,
      'Claude Desktop',
    );
    const { key: offKey } = createAiConnection({ ...ctx, actor: actorFor(off) }, off, 'Codex');
    setUserDisabled({ ...ctx, actor: actorFor(owner) }, off.id, true);
    db.close();

    const open = (key: string) =>
      openForMcp({ workspace: root, key, writes: 'approve', clientName: 'x' });
    const opened = open(key);
    expect(opened.user.id).toBe(owner.id);
    // Stopped while it runs: the next request already fails.
    const mcp = await connect(opened.ctx, opened.user, undefined, opened.check);
    expect((await mcp.call('find_contacts', {})).isError).toBe(false);
    stopAiConnection({ ...opened.ctx, actor: actorFor(owner) }, owner, connection.id);
    expect(await mcp.call('find_contacts', {})).toEqual({
      text: expect.stringContaining('does not accept this key any more') as unknown,
      isError: true,
    });
    const again = createAiConnection({ ...opened.ctx, actor: actorFor(owner) }, owner, 'Codex');
    opened.close();
    for (const bad of [key, offKey, 'samai_nonsense', 'sam@bloom.example']) {
      expect(() => open(bad)).toThrow('does not accept this key any more');
    }

    const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
    const child = spawn(process.execPath, [main, '--workspace', root], {
      env: { ...process.env, SAM_KEY: again.key },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      },
    });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'find_contacts', arguments: {} },
    });
    const deadline = Date.now() + 15_000;
    while (!out.includes('"id":2') && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 50));
    child.kill();
    const lines = out
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { id?: number; result?: { content?: { text: string }[] } });
    expect(lines.find((l) => l.id === 1)?.result).toBeDefined();
    expect(lines.find((l) => l.id === 2)?.result?.content?.[0]?.text).toContain('<data>');
    expect(err).toContain('acting for sam@bloom.example (owner)');

    const bad = spawn(process.execPath, [
      main,
      '--workspace',
      root,
      '--user',
      'ghost@bloom.example',
    ]);
    let badErr = '';
    bad.stderr.on('data', (d: Buffer) => (badErr += d.toString()));
    const code = await new Promise<number | null>((r) => bad.on('close', r));
    expect(code).toBe(1);
    expect(badErr).toContain('An email address is no longer enough');
  }, 30_000);
});
