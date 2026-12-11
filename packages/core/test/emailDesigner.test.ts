import { describe, expect, it } from 'vitest';
import { createContact } from '../src/crm/contacts.js';
import { isSamError } from '../src/errors.js';
import { saveSettings } from '../src/settings/settings.js';
import { getBrandKit, saveBrandKit } from '../src/channels/brandKit.js';
import { composeEmail, sendTestEmail, type OutgoingEmail } from '../src/channels/email.js';
import {
  addEmailPicture,
  getEmailPicture,
  pictureDataUrl,
  pictureIds,
} from '../src/channels/emailPictures.js';
import { createTemplate, renderBody } from '../src/channels/templates.js';
import { makeCtx } from './helpers.js';

const GIF = 'R0lGODlhAQABAAAAACwAAAAAAQABAAA=';
const business = {
  businessName: 'Bloom Florist',
  fromName: 'Bloom',
  fromEmail: 'hello@bloom.example',
  postalAddress: '1 Market St, Springfield',
};
const now = new Date('2026-12-28T10:00:00Z');

function samError(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(isSamError(e)).toBe(true);
    return (e as Error).message;
  }
  throw new Error('expected a SamError');
}

describe('email designer blocks in sent email', () => {
  it('renders spacers, social links, videos and countdowns, with plain text', () => {
    const r = renderBody(
      [
        ':: space 32',
        ':: social\n[Instagram](https://ig.example/bloom)\nnot a link\n[Shop](javascript:x)',
        ':: video [See the shop](https://www.youtube.com/watch?v=abcdefghijk)',
        ':: video [Tour](https://vimeo.example/1)',
        ':: countdown 2026-12-31 Sale ends **Thursday**',
        ':: countdown 2026-12-28',
        ':: countdown 2026-12-01 Gone',
        ':: space 999',
      ].join('\n\n'),
      (u) => `T(${u})`,
      { now },
    );
    expect(r.html).toContain('<div style="height:32px;line-height:32px">&nbsp;</div>');
    expect(r.html).toContain('<a href="T(https://ig.example/bloom)"');
    expect(r.html).not.toContain('javascript');
    expect(r.html).toContain('src="https://img.youtube.com/vi/abcdefghijk/hqdefault.jpg"');
    expect(r.html).toContain('&#9654; Tour</a>');
    expect(r.html).toContain(
      '>4 days to go</p><p style="margin-top:4px">Sale ends <strong>Thursday</strong>',
    );
    expect(r.html).toContain('>Last day</p>');
    expect(r.html).toContain('>It has ended</p>');
    expect(r.html).toContain('height:120px');
    expect(r.links).toEqual([
      'https://ig.example/bloom',
      'https://www.youtube.com/watch?v=abcdefghijk',
      'https://vimeo.example/1',
    ]);
    expect(r.text).toBe(
      'Instagram (https://ig.example/bloom)\nnot a link\n[Shop](javascript:x)\n\n' +
        'See the shop (https://www.youtube.com/watch?v=abcdefghijk)\n\nTour (https://vimeo.example/1)\n\n' +
        '4 days to go\nSale ends Thursday\n\nLast day\n\nIt has ended\nGone',
    );
  });

  it('renders columns and a product box, each line as its own block', () => {
    const r = renderBody(
      [
        ':: columns\n![Rose](https://img.example/r.png)\n### Roses\n||\n### Lilies\n>> [Buy](https://s.example/l)\n||\nThird\n||\nFourth is dropped',
        '% bg=#f5f5f7\n:: product\n![Tulip](sam:pic_abcdefgh)\n### Tulips\n**£20.00**\nFresh today\n>> [Buy now](https://s.example/t)',
      ].join('\n\n'),
      undefined,
      { picture: (id) => `P(${id})` },
    );
    expect(r.html).toContain(
      '<td valign="top" width="33%" style="padding:8px"><p><img src="https://img.example/r.png"',
    );
    expect(r.html).toContain('<h3>Lilies</h3><p><a class="button" href="https://s.example/l"');
    expect(r.html).not.toContain('Fourth');
    expect(r.html).toContain(
      '<div style="background:#f5f5f7;padding:12px 16px;border-radius:8px"><div style="border:1px solid #d2d2d7',
    );
    expect(r.html).toContain('<img src="P(pic_abcdefgh)" alt="Tulip"');
    expect(r.html).toContain('<p><strong>£20.00</strong></p>');
    expect(r.text).toBe(
      'Rose\nRoses\nLilies\nBuy (https://s.example/l)\nThird\nFourth is dropped\n\nTulip\nTulips\n£20.00\nFresh today\nBuy now (https://s.example/t)',
    );
    // By default an added picture points at its inline attachment.
    expect(renderBody('![x](sam:pic_abcdefgh)').html).toContain('src="cid:pic_abcdefgh@sam"');
    // Boxes don't go inside boxes: there the line is just text.
    expect(renderBody(':: columns\n:: product').html).toContain('<p>:: product</p>');
  });

  it('knows the new fonts', () => {
    expect(renderBody('%% font=elegant\n\nHi').html).toContain('font-family:Palatino');
    expect(renderBody('%% font=modern\n\nHi').html).toContain("font-family:'Helvetica Neue'");
  });
});

describe('pictures added in the designer', () => {
  it('keeps real pictures only, and sends them inline', () => {
    const ctx = makeCtx();
    const pic = addEmailPicture(ctx, { name: '../../Tulips.gif', data: GIF });
    expect(pic).toMatchObject({ name: 'Tulips.gif', mime: 'image/gif' });
    expect(pictureDataUrl(ctx, pic.id)).toBe(`data:image/gif;base64,${GIF}`);
    expect(pictureDataUrl(ctx, 'pic_missing')).toBe('');
    expect(samError(() => addEmailPicture(ctx, { name: 'x.png', data: 'aGVsbG8=' }))).toContain(
      'PNG, JPEG, GIF or WebP',
    );
    expect(samError(() => addEmailPicture(ctx, { name: 'x', data: '***' }))).toContain('base64');
    expect(samError(() => getEmailPicture(ctx, 'nope'))).toContain('not found');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]).toString('base64');
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    const webp = Buffer.from('RIFF0000WEBPVP8 ').toString('base64');
    expect(addEmailPicture(ctx, { name: 'a', data: png }).mime).toBe('image/png');
    expect(addEmailPicture(ctx, { name: 'b', data: jpg }).mime).toBe('image/jpeg');
    expect(addEmailPicture(ctx, { name: 'c', data: webp }).mime).toBe('image/webp');
    expect(pictureIds(`![a](sam:${pic.id})\n![b](sam:${pic.id}) [c](https://x.example)`)).toEqual([
      pic.id,
    ]);

    saveSettings(ctx, business);
    const ann = createContact(ctx, { firstName: 'Ann', email: 'ann@mail.example' });
    const t = createTemplate(ctx, { name: 'P', subject: 'S', body: `![Tulips](sam:${pic.id})` });
    const email = composeEmail(ctx, t.id, ann.id, 'm1');
    expect(email.html).toContain(`src="cid:${pic.id}@sam"`);
    expect(email.inline).toEqual([
      {
        cid: `${pic.id}@sam`,
        filename: 'Tulips.gif',
        contentType: 'image/gif',
        content: Buffer.from(GIF, 'base64'),
      },
    ]);
    const plain = createTemplate(ctx, { name: 'Q', subject: 'S', body: 'Hi' });
    expect(composeEmail(ctx, plain.id, ann.id, 'm2').inline).toBeUndefined();
  });
});

describe('brand kit and test sends', () => {
  it('saves the brand and checks it', () => {
    const ctx = makeCtx();
    expect(getBrandKit(ctx)).toEqual({});
    const kit = { bg: '#f5f5f7', accent: '#0a84ff', font: 'serif', logo: 'sam:pic_abcdefgh' };
    expect(saveBrandKit(ctx, kit)).toEqual(kit);
    expect(getBrandKit(ctx)).toEqual(kit);
    expect(samError(() => saveBrandKit(ctx, { bg: 'red' }))).toContain('colour');
    expect(samError(() => saveBrandKit(ctx, { logo: 'javascript:x' }))).toContain('picture');
  });

  it('sends an unsaved email once to one address, with fallbacks filled in', async () => {
    const ctx = makeCtx();
    const sent: OutgoingEmail[] = [];
    const transport = {
      send: (e: OutgoingEmail) => {
        sent.push(e);
        return Promise.resolve({ providerMessageId: 'p1' });
      },
    };
    const input = {
      subject: 'News from {{business.name}}',
      body: 'Hi {{firstName | there}}\n\n![x](sam:pic_abcdefgh)',
      to: 'sam@bloom.example',
    };
    await expect(sendTestEmail(ctx, transport, input)).rejects.toThrow('business details');
    saveSettings(ctx, business);
    await expect(sendTestEmail(ctx, transport, { ...input, to: 'nope' })).rejects.toThrow(
      'test email',
    );
    const pic = addEmailPicture(ctx, { name: 'p.gif', data: GIF });
    expect(
      await sendTestEmail(ctx, transport, {
        ...input,
        body: `Hi {{firstName | there}}\n\n![x](sam:${pic.id})`,
      }),
    ).toEqual({
      sentTo: 'sam@bloom.example',
    });
    expect(sent[0]).toMatchObject({
      to: 'sam@bloom.example',
      subject: '[Test] News from Bloom Florist',
      text: 'Hi there\n\nx',
    });
    expect(sent[0]?.inline?.[0]?.cid).toBe(`${pic.id}@sam`);
  });
});
