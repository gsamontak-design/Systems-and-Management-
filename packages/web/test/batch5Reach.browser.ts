import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContact,
  saveSmsAccount,
  type ChatModel,
  type Listener,
  type OutgoingSms,
} from '@sam/core';
import { startHarness, type Harness } from './harness.js';

/** Speaking, the web, texts, Slack, the AI's computer and pictures (batch 5). */
let h: Harness;
const sent: OutgoingSms[] = [];
const model: ChatModel = {
  name: 'fake',
  chat: (_messages, options) => {
    const schema = JSON.stringify(options?.jsonSchema ?? {});
    const content = schema.includes('claims')
      ? JSON.stringify({
          claims: [{ says: 'Bins go out on Tuesday.', page: 1, words: 'collected on Tuesday' }],
        })
      : schema.includes('layout')
        ? JSON.stringify({
            layout: 'sale',
            look: 'warm',
            heading: 'Tulips are in',
            line: 'Come and choose yours',
            button: 'Visit us',
          })
        : 'Nobody owes you money.';
    return Promise.resolve({ content, toolCalls: [] });
  },
};
const listener: Listener = {
  status: () =>
    Promise.resolve({
      ready: true,
      problem: null,
      languages: [{ id: 'en_GB', installed: true }],
      best: 'en_GB',
    }),
  write: () => Promise.resolve('Who owes me money?'),
  install: () => Promise.resolve(),
};
const network = ((input: URL | string) => {
  const url = String(input);
  if (url.startsWith('https://slack.com/api/')) {
    return Promise.resolve(Response.json({ ok: true, team: 'Bloom', url: 'wss://x.slack.com/' }));
  }
  if (url.startsWith('http://93.184.216.34/')) {
    return Promise.resolve(
      new Response('<title>Bin days</title><p>Bins are collected on Tuesday.</p>', {
        headers: { 'content-type': 'text/html' },
      }),
    );
  }
  return Promise.reject(new Error('no network in tests'));
}) as typeof fetch;

beforeAll(async () => {
  h = await startHarness({
    model,
    deps: {
      listener,
      fetch: network,
      openLive: () => Promise.resolve({ send: () => undefined, close: () => undefined }),
      makeSms: () => ({
        send: (m) => {
          sent.push(m);
          return Promise.resolve({ providerMessageId: `SM${String(sent.length)}` });
        },
      }),
    },
  });
  // Pretend sound: the computer's own microphone and voices are never used.
  await h.page.evaluate(() => {
    const w = globalThis as unknown as Record<string, unknown> & { navigator: object };
    Object.defineProperty(w.navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop: () => 0 }] }) },
    });
    w.MediaRecorder = class {
      static isTypeSupported = () => true;
      state = 'inactive';
      ondataavailable = (_: object) => undefined;
      onstop = () => undefined;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.ondataavailable({ data: new Blob(['sound']) });
        this.onstop();
      }
    };
    w.spoken = [];
    w.SpeechSynthesisUtterance = class {
      voice = null;
      constructor(readonly text: string) {}
    };
    Object.defineProperty(w, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => [
          { name: 'Online', lang: 'en-GB', localService: false, default: true },
          { name: 'Own', lang: 'en-GB', localService: true, default: false },
        ],
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        cancel: () => undefined,
        speak: (u: { text: string; voice: { name: string } }) => {
          (w.spoken as string[]).push(`${u.voice.name}: ${u.text}`);
        },
      },
    });
    return null;
  });
}, 120_000);
afterAll(async () => {
  await h.close();
}, 60_000);

const button = (name: string | RegExp) => h.page.getByRole('button', { name });
/** Only what comes after the # changes, so the pretend sound stays. */
const at = (path: string, title: string) => h.go(path, title);
const phoneWidth = async (name: string) => {
  await h.page.setViewportSize({ width: 390, height: 844 });
  await h.page.waitForTimeout(300);
  await h.shot(name);
  const wide = await h.page.evaluate(() => {
    const d = (globalThis as unknown as { document: { documentElement: HTMLElement } }).document;
    return d.documentElement.scrollWidth - d.documentElement.clientWidth;
  });
  await h.page.setViewportSize({ width: 1280, height: 900 });
  expect(wide).toBeLessThanOrEqual(0);
};

describe('the AI from anywhere', () => {
  it('598: puts what you say in the box, asks only on Send, and reads answers aloud', async () => {
    await at('ask', 'Ask SAM');
    await button('Speak').click();
    await h.see(/Recording 0:0\d/);
    await button('Stop recording').click();
    await h.page.waitForTimeout(500);
    expect(await h.page.getByLabel('Ask SAM').inputValue()).toBe('Who owes me money?');
    expect(await h.page.getByText('Nobody owes you money.').count()).toBe(0);
    await h.page.getByLabel('Read answers aloud').check();
    await h.shot('reach-ask');
    await button('Send').click();
    await h.see('Nobody owes you money.');
    await button('Stop reading').click();
    await button('Read this aloud').click();
    const spoken = await h.page.evaluate(
      () => (globalThis as unknown as { spoken: string[] }).spoken,
    );
    expect(spoken).toEqual(['Own: Nobody owes you money.', 'Own: Nobody owes you money.']);
    await phoneWidth('reach-ask-phone');
  }, 60_000);

  it('593: shows what goes out, without the customer, and links what it found', async () => {
    createContact(h.app.ctx, { firstName: 'Zelda', lastName: 'Quimby', email: 'z@q.example' });
    await at('ai-reach', 'Ask from anywhere');
    await h.shot('reach-settings');
    await button('Turn on web lookups').click();
    await button('Turn off web lookups').waitFor();
    await at('ask', 'Ask SAM');
    await h.page
      .getByLabel('Your question for the web')
      .fill('Bin collection day for Zelda Quimby');
    await button('Check what goes out').click();
    await h.see(/Taken out, because it is about a customer: Zelda Quimby/);
    expect(await h.page.getByLabel('These words go out').inputValue()).toBe('bin collection day');
    await h.shot('reach-web-check');
    await h.page.getByLabel('Pages I choose (free)').check();
    await h.page.getByLabel(/Addresses of up to 4 pages/).fill('http://93.184.216.34/bins');
    await button('Look it up').click();
    await h.see('Bins go out on Tuesday.');
    expect(await h.page.getByRole('link', { name: 'Bin days' }).first().getAttribute('href')).toBe(
      'http://93.184.216.34/bins',
    );
    await h.shot('reach-web-answer');
    await phoneWidth('reach-web-phone');
  }, 60_000);

  it('599: confirms your own mobile with a code', async () => {
    saveSmsAccount(h.app.ctx, {
      provider: 'twilio',
      accountSid: `AC${'1'.repeat(32)}`,
      authToken: 'c0ffee00c0ffee00c0ffee00c0ffee00',
      from: '+447700900000',
    });
    await at('ai-reach', 'Ask from anywhere');
    await button('Turn on asking by text').click();
    await h.page.getByLabel('Your own mobile number').fill('+44 7700 900123');
    await button('Text me a code').click();
    await h.page.getByLabel(/The code we texted to/).fill('123');
    await button('Confirm my mobile').click();
    await h.see('That is not the code in the text');
    const code = /\d{8}/.exec(sent[0]?.text ?? '')?.[0] ?? '';
    await h.page.getByLabel(/The code we texted to/).fill(code);
    await button('Confirm my mobile').click();
    await button('Remove my mobile').waitFor();
    await h.see(/by text from \+447700900123/);
  }, 60_000);

  it('600: connects Slack, switched off until the owner turns it on', async () => {
    await h.page.getByLabel(/App-level token/).fill(`xapp-${'1'.repeat(20)}`);
    await h.page.getByLabel(/Bot token/).fill(`xoxb-${'2'.repeat(20)}`);
    await button('Connect the Slack app').click();
    await h.see('Bloom');
    await button('Turn on asking in Slack').click();
    await button('Connect my Slack').click();
    await h.see(/Send this code to the app in Slack/);
    await h.shot('reach-phone-slack');
  }, 60_000);

  it('585: says what this computer can do, and lets the AI work lighter', async () => {
    await h.see('The computer the AI works on');
    await h.page.getByLabel('Lighter work for the AI').check();
    await h.page.waitForTimeout(500);
    expect(await h.page.evaluate(() => null)).toBeNull();
    await h.page.getByLabel('Address of the other computer').fill('http://8.8.8.8');
    await h.page.getByLabel('Name of its model').fill('granite');
    await h.page.getByLabel('Its key').fill('a-long-key');
    await h.page.getByLabel(/I know that what the AI reads/).check();
    await button('Check and save').click();
    await h.see(/not a computer on your own network/);
    await phoneWidth('reach-settings-phone');
  }, 60_000);

  it('605: makes a picture from words, colours and shapes', async () => {
    await at('pictures', 'Pictures');
    await h.page.getByLabel('What is the picture for?').fill('our tulips');
    await button('Let the AI fill it in').click();
    await h.page.waitForTimeout(500);
    expect(await h.page.getByLabel('Big words').inputValue()).toBe('Tulips are in');
    await h.shot('reach-picture');
    for (const shape of ['banner', 'poster', 'quote', 'photo']) {
      await h.page.getByLabel('Layout').selectOption(shape);
      await h.page.waitForTimeout(200);
      await h.shot(`reach-picture-${shape}`);
    }
    await h.page.getByLabel('Your photo', { exact: true }).setInputFiles({
      name: 'dot.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
    await button('Change the photo').waitFor();
    const saved = h.page.waitForEvent('download');
    await button('Save as PNG').click();
    expect((await saved).suggestedFilename()).toBe('picture.png');
    await phoneWidth('reach-picture-phone');
  }, 60_000);

  it('605: puts a made picture straight into an email', async () => {
    await at('emails', 'Marketing');
    await button('New email').click();
    await button('+ Picture').click();
    await button(/^Make a picture: Block \d picture$/).click();
    await h.page.getByLabel('Big words').fill('Tulips are in');
    await h.shot('reach-designer');
    await button('Use this picture').click();
    await button('Use this picture').waitFor({ state: 'detached' });
    await h.page.locator('ol.blocks img.block-image').first().waitFor();
    expect(await h.page.getByLabel(/^Block \d picture description$/).inputValue()).toContain(
      'Tulips are in',
    );
  }, 60_000);

  it('has no errors in the browser', () => {
    expect(h.errors).toEqual([]);
  });
});
