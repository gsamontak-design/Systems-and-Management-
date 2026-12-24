import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  attachFile,
  createContact,
  createCompany,
  createDeal,
  createFileLink,
  createTicket,
  decideChange,
  deleteFileListen,
  eraseContact,
  exportContactData,
  getFileListen,
  listPendingChanges,
  listTasks,
  macListener,
  macMedia,
  registerReadDocument,
  sharePortalFile,
  spokenLanguage,
  sumUpFile,
  writeDownFile,
  type FileRecord,
  type Listener,
  type MediaReader,
} from '../src/index.js';
import { fakeListener, fakeModel, shop } from './batch3Calls.helpers.js';

const SAID = 'We will come on Monday. I promised to send the quote by Friday.';
const FACTS = {
  person: {},
  tasks: [
    {
      title: 'Send the quote',
      when: 'by Friday',
      sentence: 'I promised to send the quote by Friday.',
    },
    { title: 'Buy a boat', when: '', sentence: 'They want a boat.' },
  ],
  deal: {},
};
const still = { at: 5, words: ['PRICE LIST'], things: ['document'] };

/** Pretends to be the Mac: nothing real is opened or heard. */
function mac(
  over: Partial<MediaReader> & {
    seconds?: number;
    sound?: boolean;
    stills?: (typeof still)[];
  } = {},
  say: string | (() => Promise<string>) = SAID,
) {
  const heard: string[] = [];
  const base = fakeListener(say);
  const listener: Listener = {
    ...base,
    write: (path, language, signal) => {
      heard.push(path);
      return base.write(path, language, signal);
    },
    media: {
      look: () =>
        Promise.resolve({
          seconds: over.seconds ?? 61.4,
          sound: over.sound ?? true,
          stills: over.stills ?? [],
        }),
      soundOf: () => Promise.resolve(),
      ...over,
    },
  };
  return { heard, listener };
}

function setup(name = 'talk.m4a', on: FileRecord = 'contact') {
  const s = shop();
  const ann = createContact(s.ctx, { email: 'ann@x.example', firstName: 'Ann' });
  const id =
    on === 'contact'
      ? ann.id
      : on === 'deal'
        ? createDeal(s.ctx, { name: 'Boxes', contactId: ann.id }).id
        : on === 'ticket'
          ? createTicket(s.ctx, { subject: 'Broken', contactId: ann.id }).id
          : createCompany(s.ctx, { name: 'Bakery' }).id;
  const file = attachFile(s.ctx, s.workspace, {
    recordType: on,
    recordId: id,
    name,
    data: Buffer.from('sound').toString('base64'),
  });
  const left = () => readdirSync(s.workspace.path('files')).filter((n) => n.startsWith('.listen'));
  return { ...s, ann, file, left };
}

describe('listening to a file on a record', () => {
  it('writes it down, sums it up and only proposes tasks that were really said', async () => {
    const { ctx, workspace, registry, owner, ann, file, left } = setup();
    const { heard, listener } = mac();
    const got = await writeDownFile(ctx, { workspace, listener }, file.id);
    expect(got).toMatchObject({ transcript: SAID, seconds: 61, language: 'en_GB', summary: null });
    expect(heard[0]).toMatch(/\.listen-.*\.m4a$/);
    expect(left()).toEqual([]);

    const model = fakeModel({ summary: 'Ann gets a quote.', facts: FACTS });
    expect(await sumUpFile(ctx, { model, registry, user: owner }, file.id)).toEqual({
      proposed: 1,
    });
    expect(getFileListen(ctx, file.id)?.summary).toBe('Ann gets a quote.');
    expect(listTasks(ctx).items).toEqual([]);
    const [change, ...more] = listPendingChanges(ctx).items;
    expect(more).toEqual([]);
    expect(change).toMatchObject({ requestedBy: 'SAM, from a recording' });
    decideChange(ctx, registry, change?.id ?? '', { approve: true, by: owner });
    expect(listTasks(ctx).items).toMatchObject([{ title: 'Send the quote', contactId: ann.id }]);

    const out = exportContactData(ctx, ann.id, workspace) as unknown as { fileTexts: unknown[] };
    expect(out.fileTexts).toHaveLength(1);
    eraseContact(ctx, ann.id, 'ann@x.example', workspace);
    expect(ctx.db.prepare('SELECT count(*) FROM file_listens').pluck().get()).toBe(0);
  });

  it('says what is on a video, also when nobody speaks in it', async () => {
    const { ctx, workspace, registry, file } = setup('Clip.MOV', 'deal');
    const film = mac({ stills: [still, { at: 9, words: [], things: [] }] });
    const got = await writeDownFile(ctx, { workspace, listener: film.listener }, file.id, {
      language: 'de_DE',
    });
    expect(got).toMatchObject({ seen: [still], language: 'de_DE' });
    expect(film.heard[0]).toMatch(/-sound\.m4a$/);
    const model = fakeModel({ facts: { person: {}, tasks: [], deal: {} } });
    await sumUpFile(ctx, { model, registry }, file.id);
    expect(model.asked[0]).toContain('PRICE LIST');

    const silent = mac({ stills: [still], sound: false }).listener;
    expect(await writeDownFile(ctx, { workspace, listener: silent }, file.id)).toMatchObject({
      transcript: '',
      warning: 'This video has no sound.',
      summary: null,
    });
    const { SamError } = await import('../src/index.js');
    const quiet = mac({ stills: [still] }, () =>
      Promise.reject(new SamError('CONFLICT', 'No words were heard')),
    ).listener;
    const again = await writeDownFile(ctx, { workspace, listener: quiet }, file.id);
    expect(again.warning).toBe('No words were heard');
    deleteFileListen(ctx, file.id);
    expect(getFileListen(ctx, file.id)).toBeNull();
    await expect(sumUpFile(ctx, { model, registry }, file.id)).rejects.toThrow(
      'Listen to the file',
    );
  });

  it('puts tasks from a ticket on its customer, and from a company on nobody', async () => {
    for (const on of ['ticket', 'company'] as const) {
      const { ctx, workspace, registry, ann, file } = setup('a.mp3', on);
      await writeDownFile(ctx, { workspace, listener: mac().listener }, file.id);
      ctx.advance(30 * 86_400_000);
      await sumUpFile(ctx, { model: fakeModel({ facts: FACTS }), registry }, file.id);
      const args = listPendingChanges(ctx).items[0]?.args;
      expect(args).toEqual({
        title: 'Send the quote',
        dueInDays: 0,
        ...(on === 'ticket' ? { contact: ann.id } : {}),
      });
    }
  });

  it('refuses what it can’t do, can be stopped, and leaves nothing behind', async () => {
    const { ctx, workspace, registry, file, left } = setup('a.mp4');
    const go = (listener: Listener, more = {}) =>
      writeDownFile(ctx, { workspace, listener }, file.id, more);
    await expect(go(mac({ seconds: 3601 }).listener)).rejects.toThrow('longer than 60 minutes');
    await expect(go(mac({ sound: false }).listener)).rejects.toThrow('no sound');
    await expect(go(mac({}, () => Promise.reject(new Error('x'))).listener)).rejects.toThrow('x');
    await expect(go(fakeListener('x'))).rejects.toThrow('can’t listen');
    const stop = new AbortController();
    const stopping = mac({}, () => {
      stop.abort();
      return Promise.reject(new Error('killed'));
    }).listener;
    await expect(go(stopping, { signal: stop.signal })).rejects.toThrow('Stopped.');
    expect(left()).toEqual([]);
    expect(getFileListen(ctx, file.id)).toBeNull();

    await writeDownFile(ctx, { workspace, listener: mac().listener }, file.id);
    await expect(
      sumUpFile(ctx, { model: fakeModel(), registry, signal: stop.signal }, file.id),
    ).rejects.toThrow('Stopped.');

    const pdf = setup('a.pdf');
    await expect(
      writeDownFile(pdf.ctx, { workspace: pdf.workspace, listener: mac().listener }, pdf.file.id),
    ).rejects.toThrow('M4A');
    const gone = setup();
    for (const n of readdirSync(gone.workspace.path('files'))) {
      (await import('node:fs')).rmSync(gone.workspace.path('files', n));
    }
    await expect(
      writeDownFile(
        gone.ctx,
        { workspace: gone.workspace, listener: mac().listener },
        gone.file.id,
      ),
    ).rejects.toThrow('missing');
  });

  it('takes sound and video up to 45 MB, but shares only small files', () => {
    const { ctx, workspace, ann } = setup();
    const add = (name: string, mb: number) =>
      attachFile(ctx, workspace, {
        recordType: 'contact',
        recordId: ann.id,
        name,
        data: Buffer.alloc(mb * 1024 * 1024).toString('base64'),
      });
    const film = add('a.mp4', 11);
    expect(() => add('a.pdf', 11)).toThrow('larger than 10 MB');
    expect(() => add('b.mp4', 46)).toThrow('larger than 45 MB');
    expect(() => createFileLink(ctx, film.id)).toThrow('up to 10 MB');
    expect(() => sharePortalFile(ctx, film.id, true, null)).toThrow('up to 10 MB');
  });

  it('lets the automation step find facts in a recording', async () => {
    const { ctx, workspace, registry, ann, file } = setup();
    const { heard, listener } = mac({}, 'The order number is 4471.');
    const model = fakeModel();
    model.chat = () => Promise.resolve({ content: '{"order":"4471"}', toolCalls: [] });
    const none = () => Promise.reject(new Error('not asked'));
    const readers = { pdf: none, picture: none };
    const step = async (l?: Listener) => {
      const r = registerReadDocument(
        (await import('../src/index.js')).builtInActions(),
        () => model,
        workspace,
        readers,
        l,
      );
      return r
        .get('read_document')
        ?.run({ ctx, contactId: ann.id, registry, context: {} } as never, {
          facts: [{ name: 'order' }],
        });
    };
    expect(await step()).toMatchObject({ order: 'not found', file: 'talk.m4a' });
    expect(await step(listener)).toMatchObject({ order: '4471', allFound: 'yes' });
    // The second time the text is there already.
    expect(await step(listener)).toMatchObject({ order: '4471' });
    expect(heard).toHaveLength(1);
    expect(getFileListen(ctx, file.id)?.transcript).toContain('4471');
  });
});

describe('the Mac’s own programs', () => {
  it('asks for the length, the stills and the sound, and explains a bad file', async () => {
    const ran: string[][] = [];
    let answer = `note<answer>${JSON.stringify({ seconds: 3, sound: true, stills: [still] })}</answer>`;
    const media = macMedia((path, args) => {
      ran.push([path, ...args]);
      return answer === '' ? Promise.reject(new Error('killed')) : Promise.resolve(answer);
    });
    expect(await media.look('/x/a.mov')).toEqual({ seconds: 3, sound: true, stills: [still] });
    await media.soundOf('/x/a.mov', '/x/b.m4a');
    expect(ran.map((r) => r[0])).toEqual(['/usr/bin/osascript', '/usr/bin/avconvert']);
    answer = '<answer>{"seconds":null}</answer>';
    await expect(media.look('/x/a.mov')).rejects.toThrow('can’t read that file');
    answer = '';
    await expect(media.look('/x/a.mov')).rejects.toThrow('can’t read that file');
    await expect(media.soundOf('/x/a.mov', '/x/b')).rejects.toThrow('can’t read that file');
  });

  it('chooses a language that is on this Mac', async () => {
    const speech = (over: object): Listener => ({
      ...fakeListener('x'),
      status: () =>
        Promise.resolve({ ready: true, problem: null, best: 'fr_FR', languages: [], ...over }),
    });
    expect(await spokenLanguage(speech({}))).toBe('fr_FR');
    expect(await spokenLanguage(speech({ best: null }))).toBe('en_US');
    const languages = [{ id: 'de_DE', installed: true }];
    expect(await spokenLanguage(speech({ languages }))).toBe('de_DE');
    expect(await spokenLanguage(speech({}), 'hi_IN')).toBe('hi_IN');
    await expect(spokenLanguage(speech({ ready: false }))).rejects.toThrow('can’t write down');
    expect(macListener('/x').media).toBeDefined();
  });
});
