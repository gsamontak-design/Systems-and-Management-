// Runs in the page once, when you press the add-on's button. It changes nothing on the page and
// sends nothing: it hands what it finds to the add-on's own window. The last line is the answer.
(() => {
  const MOST = 30;
  const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,24}/gi;
  const clean = (text) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const people = new Map();
  const add = (email, name) => {
    const key = clean(email).toLowerCase();
    if (key.match(EMAIL)?.[0] !== key) return;
    const known = people.get(key);
    const said = clean(name);
    const good = said === '' || said.includes('@') ? '' : said;
    if (known === undefined) {
      if (people.size < MOST) people.set(key, { email: key, name: good });
    } else if (known.name === '') known.name = good;
  };
  const inside = (text) => {
    for (const email of text.match(EMAIL) ?? []) add(email, '');
  };
  // What is marked on the page comes first, then the sender of an open Gmail message.
  const marked = String(getSelection() ?? '').slice(0, 5000);
  inside(marked);
  for (const e of document.querySelectorAll('.gD[email], span[email]')) {
    add(e.getAttribute('email'), e.getAttribute('name') ?? e.textContent);
  }
  // "Ann Lee <ann@example.com>", as many mail pages write it.
  const words = (document.body?.innerText ?? '').slice(0, 200_000);
  for (const m of words.matchAll(/([^\n<>"]{2,80}?)"?\s*<([^\s<>]+@[^\s<>]+)>/g))
    add(m[2], m[1].replace(/^.*[:"]/, ''));
  let phone = '';
  for (const a of document.querySelectorAll('a[href^="mailto:" i], a[href^="tel:" i]')) {
    let to = a
      .getAttribute('href')
      .replace(/^(mailto|tel):/i, '')
      .split('?')[0];
    try {
      to = decodeURIComponent(to);
    } catch {
      // A stray % sign: take it as it is written.
    }
    if (a.protocol === 'tel:') phone ||= clean(to);
    else add(to, a.textContent);
  }
  inside(words);
  const company = clean(document.querySelector('meta[property="og:site_name"]')?.content);
  const mail = document.querySelector('span[email]') !== null;
  return { people: [...people.values()], phone: mail ? '' : phone, company: mail ? '' : company };
})();
