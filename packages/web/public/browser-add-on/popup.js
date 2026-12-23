// The add-on's window. It talks to one address only: SAM on this computer (127.0.0.1).
const el = (id) => document.getElementById(id);
const FIELDS = ['firstName', 'lastName', 'email', 'phone', 'company', 'note'];
const say = (text) => {
  el('status').textContent = text;
};
const show = (id) => {
  for (const form of ['connect', 'person']) el(form).hidden = form !== id;
};

/** "4820.KEY", as SAM shows it. */
function partsOf(code) {
  const m = /^(\d{2,5})\.([\w-]{20,100})$/.exec(code.trim());
  return m === null ? null : { port: m[1], key: m[2] };
}

function fill({ name, email }) {
  const [first = '', ...rest] = name.split(' ');
  el('firstName').value = first;
  el('lastName').value = rest.join(' ');
  el('email').value = email;
}

async function readPage() {
  show('person');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let page = { people: [], phone: '', company: '' };
  try {
    const [first] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['read.js'],
    });
    page = first?.result ?? page;
  } catch {
    say('The browser does not let add-ons read this page. You can still type.');
  }
  el('phone').value = page.phone;
  el('company').value = page.company;
  // Without what comes after "?" or "#": that is often a secret or a tracking code.
  const url = URL.parse(tab?.url ?? '');
  el('note').value =
    url !== null && /^https?:$/.test(url.protocol) ? `Found on ${url.origin}${url.pathname}` : '';
  if (page.people.length === 0) return;
  fill(page.people[0]);
  el('found').hidden = page.people.length < 2;
  el('who').replaceChildren(
    ...page.people.map((p, i) => new Option(p.name === '' ? p.email : `${p.name} (${p.email})`, i)),
  );
  el('who').onchange = () => fill(page.people[Number(el('who').value)]);
}

el('connect').onsubmit = async (event) => {
  event.preventDefault();
  if (partsOf(el('code').value) === null) {
    say('That is not a code from SAM. Copy the whole line.');
    return;
  }
  await chrome.storage.local.set({ code: el('code').value.trim() });
  el('code').value = '';
  say('');
  await readPage();
};

el('forget').onclick = async () => {
  await chrome.storage.local.remove('code');
  say('Disconnected. To be sure, also press Stop in SAM.');
  show('connect');
};

el('person').onsubmit = async (event) => {
  event.preventDefault();
  const button = event.submitter;
  const { code } = await chrome.storage.local.get('code');
  const at = partsOf(code ?? '');
  if (at === null) {
    show('connect');
    return;
  }
  button.disabled = true;
  say('Saving…');
  try {
    const res = await fetch(`http://127.0.0.1:${at.port}/add-on/person`, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${at.key}` },
      body: JSON.stringify(Object.fromEntries(FIELDS.map((f) => [f, el(f).value]))),
    });
    const answer = await res.json();
    if (res.ok) {
      say(answer.known ? 'Already in SAM. What was missing is filled in.' : 'Saved to SAM.');
      return;
    }
    say(answer.error?.message ?? 'SAM could not save this.');
    if (res.status === 401) show('connect');
  } catch {
    say('SAM does not answer. Open SAM on this computer, then try again.');
  }
  button.disabled = false;
};

void chrome.storage.local.get('code').then(({ code }) => {
  if (partsOf(code ?? '') === null) show('connect');
  else return readPage();
});
