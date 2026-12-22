import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  computerFacts,
  createUser,
  initWorkspace,
  judgeComputer,
  NO_LISTENER,
  otherEngineStatus,
  pictureIdea,
  removeOtherEngine,
  SamError,
  saveOtherEngine,
  saveReachSettings,
  withOtherEngine,
  wordsFromSpeech,
  type ChatModel,
  type Listener,
} from '../src/index.js';
import { openDatabase } from '../src/db/database.js';
import { migrateDown, migrateUp } from '../src/db/migrate.js';
import { migrations } from '../src/db/migrations/index.js';
import { makeCtx, tempDir } from './helpers.js';

const GB = 1024 ** 3;
const own: ChatModel = {
  name: 'own',
  chat: () => Promise.resolve({ content: 'from here', toolCalls: [] }),
};
const HI = [{ role: 'user' as const, content: 'Hi' }];

it('migration 79 goes back to the exact earlier tables', () => {
  const db = openDatabase(':memory:');
  const schema = () =>
    db
      .prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
  migrateUp(
    db,
    migrations.filter((m) => m.version < 79),
  );
  const before = schema();
  const upTo = migrations.filter((m) => m.version <= 79);
  migrateUp(db, upTo);
  expect(schema()).not.toEqual(before);
  migrateDown(db, upTo, 78);
  expect(schema()).toEqual(before);
  db.close();
});

describe('an engine on another computer', () => {
  const network = (over: Partial<{ ips: string[]; needsKey: boolean; status: number }> = {}) => {
    const seen: { url: string; auth: string }[] = [];
    return {
      seen,
      deps: {
        lookup: (host: string) =>
          host === 'gone.local'
            ? Promise.reject(new Error('ENOTFOUND'))
            : Promise.resolve(over.ips ?? ['192.168.1.20']),
        fetch: ((url: URL, init: RequestInit) => {
          const auth = (init.headers as Record<string, string>).Authorization ?? '';
          seen.push({ url: url.href, auth });
          if (over.status !== undefined)
            return Promise.resolve(new Response('{}', { status: over.status }));
          if (over.needsKey !== false && auth !== 'Bearer the-right-key') {
            return Promise.resolve(Response.json({ error: 'wrong key' }, { status: 401 }));
          }
          return Promise.resolve(
            Response.json({ choices: [{ message: { content: 'from there' } }] }),
          );
        }) as unknown as typeof fetch,
      },
    };
  };
  const good = {
    address: 'office-mac.local:8080',
    model: 'granite',
    key: 'the-right-key',
    understood: true,
  };
  const setup = () => {
    const ctx = makeCtx();
    const user = createUser(ctx, {
      email: 'o@biz.example',
      name: 'Olive',
      password: 'a long password 1',
      role: 'owner',
    });
    return { ctx, user };
  };

  it('answers instead of this one only while it is on', async () => {
    const { ctx, user } = setup();
    const { deps, seen } = network();
    const model = withOtherEngine(ctx, own, deps);
    expect(await saveOtherEngine(ctx, good, deps)).toEqual({
      on: false,
      address: 'http://office-mac.local:8080',
      model: 'granite',
    });
    expect((await model.chat(HI)).content).toBe('from here');
    saveReachSettings(ctx, user, { otherEngine: true });
    expect((await model.chat(HI)).content).toBe('from there');
    expect(seen.at(-1)).toEqual({
      url: 'http://office-mac.local:8080/v1/chat/completions',
      auth: 'Bearer the-right-key',
    });
    expect(removeOtherEngine(ctx)).toEqual({ on: false, address: null, model: null });
    expect((await model.chat(HI)).content).toBe('from here');
  });

  it('takes only an address on the business’s own network', async () => {
    const { ctx } = setup();
    for (const ips of [
      ['93.184.216.34'],
      ['127.0.0.1'],
      ['169.254.169.254'],
      ['192.168.1.20', '8.8.8.8'],
      ['::1'],
      [],
    ]) {
      const { deps, seen } = network({ ips });
      await expect(saveOtherEngine(ctx, good, deps)).rejects.toThrow(/not a computer on your own/);
      expect(seen).toEqual([]);
    }
    const { deps } = network({ ips: ['fe80::1', 'fd00::20'] });
    expect((await saveOtherEngine(ctx, good, deps)).model).toBe('granite');
    await expect(saveOtherEngine(ctx, { ...good, address: 'gone.local' }, deps)).rejects.toThrow(
      /No computer called gone.local/,
    );
    for (const address of ['http://a:b@10.0.0.2', 'http://10.0.0.2/v1', 'http://']) {
      await expect(saveOtherEngine(ctx, { ...good, address }, deps)).rejects.toThrow(/like http/);
    }
  });

  it('checks the address again at every question', async () => {
    const { ctx, user } = setup();
    const { deps } = network();
    await saveOtherEngine(ctx, good, deps);
    saveReachSettings(ctx, user, { otherEngine: true });
    const moved = network({ ips: ['8.8.8.8'] });
    await expect(withOtherEngine(ctx, own, moved.deps).chat(HI)).rejects.toThrow(/not a computer/);
    expect(moved.seen).toEqual([]);
  });

  it('needs a key, the owner’s tick and an answer', async () => {
    const { ctx } = setup();
    const open = network({ needsKey: false });
    await expect(saveOtherEngine(ctx, good, open.deps)).rejects.toThrow(/without the right key/);
    const { deps } = network();
    await expect(saveOtherEngine(ctx, { ...good, understood: false }, deps)).rejects.toThrow(
      /tick/,
    );
    await expect(saveOtherEngine(ctx, { ...good, key: 'the-wrong-key' }, deps)).rejects.toThrow(
      /AI on your other computer answered 401/,
    );
    const off = { ...deps, fetch: () => Promise.reject(new Error('refused')) };
    await expect(saveOtherEngine(ctx, good, off)).rejects.toThrow(/can’t be reached/);
    // A redirect to somewhere else is no answer.
    await expect(saveOtherEngine(ctx, good, network({ status: 302 }).deps)).rejects.toThrow(/302/);
    expect(otherEngineStatus(ctx).address).toBeNull();
  });
});

describe('what this computer can do', () => {
  const mac = { memoryBytes: 16 * GB, freeBytes: 50 * GB, platform: 'darwin', arch: 'arm64' };
  it('says it before anything is downloaded', () => {
    expect(judgeComputer(mac, false)).toMatchObject({ able: true });
    const small = judgeComputer({ ...mac, memoryBytes: 8 * GB }, false);
    expect(small.able).toBe(false);
    expect(small.summary).toMatch(/too little memory/);
    expect(small.parts[0]).toEqual({ label: 'Memory', value: '8 GB (needs 16 GB)', ok: false });
    expect(judgeComputer({ ...mac, freeBytes: 2 * GB }, false).summary).toMatch(/more free room/);
    expect(judgeComputer({ ...mac, freeBytes: 2 * GB }, true).able).toBe(true);
    expect(judgeComputer({ ...mac, freeBytes: null }, false).parts[1]?.value).toBe(
      'Could not be read',
    );
    expect(judgeComputer({ ...mac, arch: 'x64' }, false).summary).toMatch(/longer/);
    expect(judgeComputer({ ...mac, platform: 'linux' }, false).parts[2]?.value).toBe('ARM');
  });
  it('reads this computer', async () => {
    expect((await computerFacts(tempDir('disk'))).freeBytes).toBeGreaterThan(0);
    expect(await computerFacts(null)).toMatchObject({
      freeBytes: null,
      platform: process.platform,
    });
    expect((await computerFacts('/no/such/folder')).freeBytes).toBeNull();
  });
});

describe('speech for the message box', () => {
  const status = {
    ready: true,
    problem: null,
    languages: [
      { id: 'de_DE', installed: true },
      { id: 'en_GB', installed: false },
    ],
    best: 'en_GB',
  };
  const sound = Buffer.from('sound').toString('base64');
  it('is written down on this Mac and thrown away, whatever happens', async () => {
    const ctx = makeCtx();
    const workspace = initWorkspace(tempDir('speech'), { name: 'W' });
    const heard: string[] = [];
    const listener: Listener = {
      status: () => Promise.resolve(status),
      install: () => Promise.resolve(),
      write: (path, language) => {
        heard.push(`${language}:${readFileSync(path, 'utf8')}`);
        return Promise.resolve(' Who owes me money? ');
      },
    };
    expect(await wordsFromSpeech(ctx, workspace, listener, sound)).toEqual({
      text: 'Who owes me money?',
    });
    expect(heard).toEqual(['de_DE:sound']);
    let path = '';
    const deaf = {
      ...listener,
      write: (p: string) => {
        path = p;
        return Promise.reject(new SamError('CONFLICT', 'No words were heard'));
      },
    };
    await expect(wordsFromSpeech(ctx, workspace, deaf, sound)).rejects.toThrow('No words');
    expect(path).not.toBe('');
    expect(existsSync(path)).toBe(false);
    expect(readdirSync(workspace.path('files')).filter((f) => f.startsWith('.speech'))).toEqual([]);
    await expect(wordsFromSpeech(ctx, workspace, listener, '')).rejects.toThrow('Nothing was');
    const long = Buffer.alloc(800 * 1024).toString('base64');
    await expect(wordsFromSpeech(ctx, workspace, listener, long)).rejects.toThrow(/two minutes/);
    const none = { ...listener, status: () => Promise.resolve(NO_LISTENER) };
    await expect(wordsFromSpeech(ctx, workspace, none, sound)).rejects.toThrow(/SAM app for Mac/);
  });
});

describe('an idea for a picture', () => {
  const idea = {
    layout: 'sale',
    look: 'warm',
    heading: 'Spring tulips',
    line: '',
    button: 'See them',
  };
  const says = (text: string): ChatModel => ({
    name: 'x',
    chat: () => Promise.resolve({ content: text, toolCalls: [] }),
  });
  it('is words, a layout and a look, with a warning for what was made up', async () => {
    const ctx = makeCtx();
    expect(await pictureIdea(ctx, says(JSON.stringify(idea)), 'spring tulips')).toEqual({
      ...idea,
      warning: null,
    });
    const invented = JSON.stringify({ ...idea, line: 'Now 50% off' });
    expect((await pictureIdea(ctx, says(invented), 'spring tulips')).warning).toMatch(/50%/);
    await expect(pictureIdea(ctx, says('{"layout":"a face"}'), 'tulips')).rejects.toThrow(
      /could not be used/,
    );
    await expect(pictureIdea(ctx, says('{}'), 'x')).rejects.toThrow(/description/);
  });
});
