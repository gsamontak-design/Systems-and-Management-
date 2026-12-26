import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { importDesign, macPageReader, type PageReader } from '../src/channels/importDesign.js';
import { renderBody } from '../src/channels/templates.js';
import { writeZip } from '../src/util/zip.js';
import { tempDir } from './helpers.js';

const PNG = Buffer.from('89504e470d0a1a0a00', 'hex');
const noPdf: PageReader = () => Promise.reject(new Error('not asked'));
const bring = (name: string, bytes: Buffer | string, page = noPdf, more = {}) =>
  importDesign({ name, data: Buffer.from(bytes).toString('base64'), ...more }, page);

const EMAIL = `<!DOCTYPE html><html><head><title>x</title><style>p{color:red}</style></head>
<body><!--[if mso]><p>Outlook only</p><![endif]-->
<div style="display:none">A secret first line</div>
<script>alert("<p>no</p>")</script>
<table><tr><td align="center"><a href="https://shop.example/a(b)"><img src="images/hero%20one.png?x=1" alt="Our [new] boiler"></a></td></tr>
<tr><td style="text-align:center"><span style="font-size: 32px">Warm &amp; <b>dry</b></span></td></tr>
<tr><td><p>Hello {{contact.email}}, **read** [this](https://bad.example).<br>:: columns</p>
<p>See <a href="https://shop.example/tips">our <i>tips</i></a> or <a href="javascript:alert(1)">run this</a> and <b>do it</b>, now.
<ul><li>One<li>Two <b>big</b></ul></td></tr>
<tr><td bgcolor="#0a84ff"><a href="https://shop.example/buy" style="color:#fff"><div>Buy now</div></a></td></tr></table><hr>
<img src="https://cdn.example/pic.jpg"><img src="images/hero%20one.png?x=1" alt="again"><img src="logo.svg"><img src="track.gif" width="1" height="1">
<form action="https://bad.example"><input name="card"><button onclick="x()">Pay</button></form></body></html>`;

describe('a design made elsewhere', () => {
  it('comes in as blocks from a zip with HTML and pictures, with nothing of the code', async () => {
    const zip = writeZip({
      '__MACOSX/index.html': Buffer.from('<p>junk</p>'),
      'mail/index.html': Buffer.from(EMAIL),
      'mail/images/hero one.png': PNG,
      'mail/logo.svg': Buffer.from('<svg onload="alert(1)"/>'),
    });
    const got = await bring('design.zip', zip);
    expect(got.body.split('\n\n')).toEqual([
      '% align=center\n[![Our (new) boiler](sam:design-0)](https://shop.example/a%28b%29)',
      '% align=center\n## Warm & dry',
      'Hello {contact.email}, *read* (this)(https://bad.example).\n\u200b:: columns',
      'See [our tips](https://shop.example/tips) or run this and **do it**, now.',
      '- One\n- Two **big**',
      '% bg=#0a84ff\n>> [Buy now](https://shop.example/buy)',
      '---',
      '![](https://cdn.example/pic.jpg)',
      '![again](sam:design-0)',
      'Pay',
    ]);
    expect(got.pictures).toEqual([
      { key: 'design-0', name: 'hero%20one.png?x=1', data: PNG.toString('base64') },
    ]);
    expect(got.notes.join(' ')).toContain('1 picture still comes from another website');
    expect(got.notes.join(' ')).toContain('1 picture could not be brought in');
  });

  it('reads one HTML file with pictures inside it, and survives broken code', async () => {
    const data = `data:image/png;base64,${PNG.toString('base64')}`;
    const got = await bring(
      'a.html',
      `<p style="background:rgb(1, 2, 300)">1 < 2 <b>bold</b><p align=right>Next</p></x><a class="btn" style='background:#abc' href=https://a.example>Go</a><img src='${data}' alt="Dot"><p title="never closed>text`,
    );
    expect(got.body).toBe(
      [
        '1 < 2 **bold**',
        '% align=right\nNext',
        '% bg=#aabbcc\n>> [Go](https://a.example/)',
        '![Dot](sam:design-0)',
        'text',
      ].join('\n\n'),
    );
    await expect(bring('a.html', '<p></p>')).rejects.toThrow('no words or pictures');
    await expect(bring('a.html', `<p>${'x'.repeat(1024 * 1024)}`)).rejects.toThrow('1 MB');
    await expect(bring('a.txt', 'hello')).rejects.toThrow('SAM can bring in');
    await expect(bring('a.zip', writeZip({ 'a.txt': PNG }))).rejects.toThrow('no email in this');
    // A file made to be slow is not.
    await bring('a.html', `<p>x</p>${'<a "'.repeat(200_000)}`);
  });

  it('takes a picture, or a page of a PDF, as one picture that asks what it shows', async () => {
    expect(await bring('Sale.png', PNG)).toMatchObject({
      ...{ body: '![](sam:design-0)', pictures: [{ name: 'Sale.png' }] },
    });
    const pdf: PageReader = (_b, page) =>
      Promise.resolve({ pages: 2, picture: page > 2 ? '' : 'cGFnZQ==' });
    const got = await bring('Sale.pdf', '%PDF-1.7', pdf, { page: 2 });
    expect(got.pictures).toEqual([{ key: 'design-0', name: 'Sale.jpg', data: 'cGFnZQ==' }]);
    expect(got.notes[0]).toBe('This is page 2 of 2.');
    await expect(bring('Sale.pdf', '%PDF-1.7', pdf, { page: 3 })).rejects.toThrow('has 2 pages');
  });

  it('asks the Mac for a page, and says so where there is none', async () => {
    const folder = tempDir('pages');
    const program = join(folder, 'osascript');
    writeFileSync(program, `#!/bin/sh\necho '<answer>{"pages":1,"picture":"YQ=="}</answer>'\n`);
    chmodSync(program, 0o700);
    const read = macPageReader(folder, { platform: 'darwin', program });
    expect(await read(Buffer.from('%PDF-'), 1)).toEqual({ pages: 1, picture: 'YQ==' });
    expect(() => macPageReader(folder, { platform: 'linux' })(PNG, 1)).toThrow('on a Mac');
  });
});

it('sends a picture that is a link, counted like any other', () => {
  const body =
    '[![Our boiler](sam:pic_abcdef)](https://shop.example/a)\n\n![Dot](https://x.example/a.png)';
  const html = renderBody(body, (u) => `https://t.example/?${u}`);
  expect(html.links).toEqual(['https://shop.example/a']);
  expect(html.html).toContain('<a href="https://t.example/?https://shop.example/a"><img src="');
  expect(html.text).toBe('Our boiler (https://shop.example/a)\n\nDot');
  expect(renderBody('[![](sam:pic_abcdef)](https://shop.example/a)').text).toBe(
    'https://shop.example/a',
  );
});
