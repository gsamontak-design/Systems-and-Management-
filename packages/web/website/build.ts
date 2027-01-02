/**
 * Makes SAM's public website in dist-website/: `npm run website`, and, once there is a web
 * address, `npm run website -- https://your.address`. Plain files, no scripts, nothing from
 * other sites. Help comes from the guide inside the app and the comparison from docs/compare.md,
 * so neither is written twice. It publishes nothing.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GUIDES, type Guide } from '../src/guides.ts';

const here = dirname(fileURLToPath(import.meta.url));
const esc = (t: string) => t.replace(/[&<>"]/g, (c) => `&#${String(c.charCodeAt(0))};`);

/** The Markdown docs/compare.md uses: headings, lists, one table, bold text and links by name. */
export function markdown(source: string): string {
  const links = new Map(
    [...source.matchAll(/^\[(\w+)\]: (\S+)$/gm)].map((m) => [m[1] ?? '', m[2] ?? '']),
  );
  const inline = (t: string) =>
    esc(t)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]]+)\]\[(\w+)\]/g, (_, text: string, name: string) => {
        const to = links.get(name);
        if (to === undefined) throw new Error(`No address for [${name}]`);
        return `<a href="${esc(to)}">${text}</a>`;
      });
  return source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^\[\w+\]: \S+$/gm, '')
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter((b) => b !== '')
    .map((b) => {
      const head = /^(#{1,3}) (.+)$/.exec(b);
      if (head !== null) {
        const n = String(head[1]?.length);
        return `<h${n}>${inline(head[2] ?? '')}</h${n}>`;
      }
      if (b.startsWith('- ')) {
        const items = b.slice(2).split(/\n- /);
        return `<ul>${items.map((i) => `<li>${inline(i.replace(/\s+/g, ' '))}</li>`).join('')}</ul>`;
      }
      if (b.startsWith('|')) {
        const rows = b
          .split('\n')
          .filter((r) => !/^\|[\s|:-]+\|$/.test(r))
          .map((r) => r.slice(1, -1).split('|'));
        const row = (r: string[], tag: string) =>
          `<tr>${r.map((c) => `<${tag}>${inline(c.trim())}</${tag}>`).join('')}</tr>`;
        return `<div class="wide"><table><thead>${row(rows[0] ?? [], 'th')}</thead><tbody>${rows
          .slice(1)
          .map((r) => row(r, 'td'))
          .join('')}</tbody></table></div>`;
      }
      return `<p>${inline(b.replace(/\s+/g, ' '))}</p>`;
    })
    .join('\n');
}

interface Page {
  file: string;
  title: string;
  about: string;
  body: string;
  /** Extra facts for search engines and AI assistants. */
  data?: object;
}

const guidePage = (g: Guide): Page => ({
  file: `help/${g.path}.html`,
  title: `${g.title}: how it works in SAM`,
  about: g.about,
  body: `<section class="band"><div class="in text">
<p><a href="index.html">All help</a></p>
<h1>${esc(g.title)}</h1>
<p>${esc(g.about)}</p>
<h2>Step by step</h2>
<ol>${g.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
${g.also === undefined ? '' : `<h2>Also here</h2>${g.also.map((a) => `<h3>${esc(a.title)}</h3><p>${esc(a.text)}</p>`).join('')}`}
</div></section>`,
});

export function pages(): Page[] {
  const part = (name: string) => readFileSync(join(here, name), 'utf8');
  return [
    {
      file: 'index.html',
      title: 'SAM: a CRM for your Mac with its own AI inside',
      about:
        'Customers, bookings, quotes and invoices on your own Mac, with an AI that comes with it and works with the internet off. Ask to be one of the first to try SAM.',
      body: part('index.html'),
      data: {
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'SAM',
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'macOS',
      },
    },
    {
      file: 'security.html',
      title: 'How SAM keeps your customer data safe',
      about:
        'Your records stay on your own Mac. What protects them, what goes through the internet sealed, and what SAM can’t promise yet.',
      body: part('security.html'),
    },
    {
      file: 'compare.html',
      title: 'SAM next to HubSpot, Jobber, DenchClaw and others',
      about:
        'What each product does better, with a link and a date for every fact: SAM, HubSpot, Jobber, DenchClaw, PlanckCRM and CabinCRM.',
      body: `<section class="band"><div class="in text">${markdown(readFileSync(join(here, '../../../docs/compare.md'), 'utf8'))}</div></section>`,
    },
    {
      file: 'help/index.html',
      title: 'Help for SAM: how each screen works',
      about:
        'Plain steps for every main screen of SAM, from your first contact to your first paid invoice.',
      body: `<section class="band"><div class="in"><h1>How each screen works</h1>
<p>The same help is inside SAM, also without the internet.</p>
<ul class="list">${GUIDES.map((g) => `<li><a href="${g.path}.html">${esc(g.title)}</a><p>${esc(g.about)}</p></li>`).join('')}</ul></div></section>`,
    },
    ...GUIDES.map(guidePage),
  ];
}

function whole(p: Page, address: string | null): string {
  const up = p.file.includes('/') ? '../' : '';
  const link = (to: string, name: string) => `<a href="${up}${to}">${name}</a>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)}</title>
<meta name="description" content="${esc(p.about)}">
<meta property="og:title" content="${esc(p.title)}">
<meta property="og:description" content="${esc(p.about)}">
${address === null ? '' : `<link rel="canonical" href="${esc(address)}/${p.file.replace(/index\.html$/, '')}">\n`}<link rel="icon" href="${up}favicon.svg">
<link rel="stylesheet" href="${up}site.css">
${p.data === undefined ? '' : `<script type="application/ld+json">${JSON.stringify(p.data)}</script>\n`}</head>
<body>
<header class="band top"><div class="in">
<a class="name" href="${up}index.html"><img src="${up}favicon.svg" alt="" width="30" height="30">SAM</a>
${link('help/index.html', 'Help')} ${link('security.html', 'Security')} ${link('compare.html', 'Compare')}
</div></header>
<main>
${p.body}
</main>
<footer class="band field"><div class="in">
${link('legal/terms.html', 'Terms of use')} ${link('legal/privacy.html', 'Privacy notice')} ${link('legal/your-data.html', 'What stays and what leaves')} ${link('legal/data-agreement.html', 'Data agreement')} ${link('legal/services.html', 'Outside services')} <a href="mailto:help@samontak.com">help@samontak.com</a>
</div></footer>
</body>
</html>
`;
}

/** Writes the whole website into `out`, which is emptied first. */
export function buildWebsite(out: string, address: string | null = null): string[] {
  const root = address?.replace(/\/+$/, '') ?? null;
  if (root !== null && !/^https:\/\/[a-z0-9.-]+(\/[\w./-]*)?$/i.test(root)) {
    throw new Error('Give the address like https://example.com');
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, 'help'), { recursive: true });
  const all = pages();
  for (const p of all) writeFileSync(join(out, p.file), whole(p, root));
  cpSync(join(here, 'shots'), join(out, 'shots'), { recursive: true });
  cpSync(join(here, 'site.css'), join(out, 'site.css'));
  cpSync(join(here, '../public/legal'), join(out, 'legal'), { recursive: true });
  cpSync(join(here, '../public/favicon.svg'), join(out, 'favicon.svg'));
  const files = all.map((p) => p.file);
  if (root !== null) {
    writeFileSync(
      join(out, 'sitemap.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${files
        .map((f) => `<url><loc>${esc(root)}/${f.replace(/index\.html$/, '')}</loc></url>`)
        .join('')}</urlset>\n`,
    );
    writeFileSync(
      join(out, 'robots.txt'),
      `User-agent: *\nAllow: /\nSitemap: ${root}/sitemap.xml\n`,
    );
  }
  return files;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const files = buildWebsite(join(here, '../../../dist-website'), process.argv[2] ?? null);
  process.stdout.write(
    `${String(files.length)} pages are in dist-website. Open index.html to look.\n`,
  );
}
