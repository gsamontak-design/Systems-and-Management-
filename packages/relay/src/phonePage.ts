import { WORK } from './phoneWork.js';

/**
 * SAM on a phone: one small page that is paired with the client's own SAM. Everything it says
 * and hears is sealed with a key that only this phone and that computer have (the twin of
 * packages/core/src/security/phones.ts). It keeps its key where scripts can use but not read
 * it, and nothing else: what it shows is gone when it is closed. It writes only with
 * textContent, so nobody's name or note can become part of the page.
 */
const SCRIPT = String.raw`(function () {
  'use strict';
  var enc = new TextEncoder(), dec = new TextDecoder(), subtle = crypto.subtle;
  var main = document.querySelector('main'), nav = document.querySelector('nav');
  var status = document.getElementById('status');
  var DB = 'sam-phone:' + location.pathname;
  var saved = null, tab = 'today';
  // The person being called with this phone, and whether another app may open over this page.
  var calling = null, sending = false, detail = false;

  // ---- Kept on this phone: its key, its number and nothing about customers ----
  function idb(mode, work) {
    return new Promise(function (ok, no) {
      var open = indexedDB.open(DB, 1);
      open.onupgradeneeded = function () { open.result.createObjectStore('kept'); };
      open.onerror = function () { no(open.error); };
      open.onsuccess = function () {
        var t = open.result.transaction('kept', mode), r = work(t.objectStore('kept'));
        t.oncomplete = function () { open.result.close(); ok(r.result); };
        t.onerror = function () { no(t.error); };
      };
    });
  }
  function keep() { return idb('readwrite', function (s) { return s.put(saved, 'me'); }); }
  function forget() { saved = null; return idb('readwrite', function (s) { return s.clear(); }); }

  // ---- Sealing ----
  function b64(buf) {
    var s = '', a = new Uint8Array(buf);
    for (var i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64(t) {
    return Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/')), function (c) { return c.charCodeAt(0); });
  }
  async function hkdf(secret, info, bytes) {
    var k = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) }, k, bytes * 8));
  }
  function aes(raw) { return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']); }
  async function seal(key, label, value) {
    var iv = crypto.getRandomValues(new Uint8Array(12));
    var c = new Uint8Array(await subtle.encrypt(
      { name: 'AES-GCM', iv: iv, additionalData: enc.encode(label) }, key, enc.encode(JSON.stringify(value))));
    var all = new Uint8Array(12 + c.length);
    all.set(iv); all.set(c, 12);
    return b64(all);
  }
  async function open(key, label, box) {
    var a = unb64(box);
    return JSON.parse(dec.decode(await subtle.decrypt(
      { name: 'AES-GCM', iv: a.slice(0, 12), additionalData: enc.encode(label) }, key, a.slice(12))));
  }

  // ---- Talking to SAM ----
  function Problem(message, gone) { this.message = message; this.gone = gone; }
  async function carry(to, box) {
    var res;
    try {
      res = await fetch('ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to: to, box: box }) });
    } catch (e) { throw new Problem('No connection. Check your internet and try again.'); }
    if (res.status === 410 || res.status === 404) throw new Problem('This phone is not connected to SAM any more.', true);
    if (res.status === 503) throw new Problem('SAM does not answer. Its computer may be off or asleep.');
    if (res.status === 429) throw new Problem('Too many tries. Wait a little.');
    if (!res.ok) throw new Problem('SAM could not read that. Try again.');
    return res.text();
  }
  var line = Promise.resolve();
  // One at a time: SAM refuses a message with a lower number than one it already had.
  function ask(op, args) {
    var mine = line.then(async function () {
      if (!saved) throw new Problem('This phone is not connected to SAM any more.', true);
      var n = saved.n = Math.max(Date.now(), saved.n + 1), ch = saved.channel;
      await keep();
      var a = await open(saved.key, 'down:' + ch, await carry(ch, await seal(saved.key, 'up:' + ch, { n: n, op: op, args: args || {} })));
      if (a.n !== n) throw new Problem('That answer belonged to something else. Try again.');
      if (a.error) throw new Problem(a.error);
      if (a.result && a.result.locked) { showUnlock(); throw new Problem(''); }
      return a.result;
    });
    line = mine.catch(function () {});
    return mine;
  }
  async function pair(code, name) {
    var clean = code.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
    if (clean.length !== 20) throw new Problem('The code has 20 letters and numbers.');
    var out = await hkdf(enc.encode(clean), 'sam-phone-pair-v1', 48);
    var id = 'pair-' + Array.from(out.slice(0, 16), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    var key = await aes(out.slice(16));
    var EC = { name: 'ECDH', namedCurve: 'P-256' };
    var mine = await subtle.generateKey(EC, false, ['deriveBits']);
    var pub = await subtle.exportKey('jwk', mine.publicKey);
    var box;
    try {
      box = await carry(id, await seal(key, 'pair:up', { key: { x: pub.x, y: pub.y }, name: name }));
    } catch (e) {
      throw e.gone ? new Problem('That code does not work. Check it, or make a new one in SAM.') : e;
    }
    var a = await open(key, 'pair:down', box);
    var theirs = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: a.key.x, y: a.key.y }, EC, false, []);
    var shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256));
    saved = { channel: a.channel, key: await aes(await hkdf(shared, 'sam-phone-v1', 32)), n: 0 };
    await keep();
  }

  // ---- The page ----
  function h(tag, props) {
    var el = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), props[k]);
      else if (k in el && k !== 'list') el[k] = props[k];
      else el.setAttribute(k, props[k]);
    });
    for (var i = 2; i < arguments.length; i++) if (arguments[i] !== null) el.append(arguments[i]);
    return el;
  }
  function show() { main.replaceChildren.apply(main, Array.prototype.filter.call(arguments, Boolean)); }
  function say(text) { status.textContent = text; }
  async function attempt(work) {
    say('One moment…');
    try { await work(); if (status.textContent === 'One moment…') say(''); }
    catch (e) {
      say(e instanceof Problem ? e.message : 'Something went wrong. Try again.');
      if (e instanceof Problem && e.gone) { await forget(); showPair(); }
    }
  }
  function button(text, work, kind) {
    return h('button', { type: 'button', className: kind || '', onclick: function (e) {
      e.target.disabled = true;
      attempt(work).then(function () { e.target.disabled = false; });
    } }, text);
  }
  function form(work) {
    var f = h('form', { onsubmit: function (e) { e.preventDefault(); attempt(work); } });
    for (var i = 1; i < arguments.length; i++) if (arguments[i]) f.append(arguments[i]);
    return f;
  }
  function field(label, props) {
    var input = h('input', props);
    return { row: h('label', {}, label, input), input: input };
  }
  function when(iso) {
    return new Date(iso).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function nameOf(c) { return [c.firstName, c.lastName].filter(Boolean).join(' ') || c.email || c.phone || 'No name'; }
  function none(text) { return h('p', { className: 'muted' }, text); }

  function showPair() {
    nav.hidden = true;
    var code = field('Code from SAM', { id: 'code', autocomplete: 'off', autocapitalize: 'characters', spellcheck: false, required: true, placeholder: 'XXXX-XXXX-XXXX-XXXX-XXXX' });
    var name = field('Name of this phone', { id: 'name', maxLength: 60, required: true, value: /iPhone/.test(navigator.userAgent) ? 'My iPhone' : 'My phone' });
    show(h('h1', {}, 'Connect this phone'),
      h('p', {}, 'At your computer, open SAM, go to Settings, then Phones and other computers, and press “Connect my phone”.'),
      form(async function () { await pair(code.input.value, name.input.value.trim()); await begin(); }, code.row, name.row, h('button', { className: 'main' }, 'Connect')),
      none('To get notifications on an iPhone, first add this page to your Home Screen (Share, then Add to Home Screen) and connect from there.'));
  }
  function pinField(label, isNew) {
    return field(label, { type: 'password', inputMode: 'numeric', autocomplete: isNew ? 'new-password' : 'current-password', minLength: 6, maxLength: 12, required: true, pattern: '[0-9]*' });
  }
  function showChoose() {
    nav.hidden = true;
    var a = pinField('PIN (6 to 12 numbers)', true), b = pinField('The same PIN again', true);
    show(h('h1', {}, 'Choose a PIN'), h('p', {}, 'SAM asks for it after ten minutes without use. Five wrong tries disconnect this phone.'),
      form(async function () {
        if (a.input.value !== b.input.value) throw new Problem('The two are not the same.');
        await ask('choosePin', { pin: a.input.value });
        await go('today');
      }, a.row, b.row, h('button', { className: 'main' }, 'Save')));
  }
  function showUnlock() {
    // What someone was writing comes back once the PIN is right.
    var kept = detail ? Array.from(main.childNodes) : null;
    detail = false; main.hidden = false; nav.hidden = true;
    var pin = pinField('PIN');
    show(h('h1', {}, 'SAM is locked'),
      form(async function () {
        var r = await ask('unlock', { pin: pin.input.value });
        pin.input.value = '';
        if (r.ok && kept && !calling) { detail = true; nav.hidden = false; show.apply(null, kept); return; }
        if (r.ok) return calling ? result(calling) : go(tab);
        if (r.left === 0) throw new Problem('That was the fifth wrong PIN. Connect this phone again from your computer.', true);
        throw new Problem('Wrong PIN. ' + r.left + (r.left === 1 ? ' try' : ' tries') + ' left.');
      }, pin.row, h('button', { className: 'main' }, 'Unlock')));
    pin.input.focus();
  }

  var tabs = {
    today: async function () {
      var end = new Date(); end.setHours(23, 59, 59, 999);
      var tasks = (await ask('tasks', { status: 'open', dueBefore: end.toISOString(), limit: 50 })).items;
      var news = (await ask('notifications')).items.slice(0, 10);
      var missed = await ask('missedCalls').catch(function (e) { if (!e.message) throw e; return null; });
      var visits = await visitsPart();
      var first = await ask('morningList').catch(without);
      return [h('h1', {}, 'Today'),
        first && first.length ? h('h2', {}, 'What matters most now') : null,
        first && first.length ? list(first.map(morningRow)) : null, visits,
        missed && missed.waiting.length ? h('h2', {}, 'Calls to return') : null,
        missed && missed.waiting.length ? list(missed.waiting.slice(0, 20).map(function (m) {
          var who = m.contactId && { id: m.contactId, name: m.name || m.number };
          return h('li', {}, h('strong', {}, m.name || m.number || 'Number not shown'), h('small', {}, 'Called ' + when(m.lastAt)), who && m.number ? callLink(who, m.number) : null);
        })) : null,
        missed ? button('Add a recording', async function () { recording(null); }) : null,
        h('h2', {}, 'To do'), button('Add a task', async function () { task(null, toTab); }),
        tasks.length === 0 ? none('Nothing is due today.') : h.apply(null, ['ul', {}].concat(tasks.map(function (t) {
          var li = h('li', {}, h('strong', {}, t.title), h('small', {}, t.dueAt ? 'Due ' + when(t.dueAt) : ''),
            button('Done', async function () { await ask('setTaskDone', { id: t.id, done: true }); li.remove(); }));
          return li;
        }))),
        h('h2', {}, 'News'),
        news.length === 0 ? none('No news yet.') : h.apply(null, ['ul', {}].concat(news.map(function (n) {
          return h('li', {}, n.contactId ? h('a', { href: '#', onclick: function (e) { e.preventDefault(); attempt(function () { return contact(n.contactId); }); } }, n.text) : n.text, h('small', {}, when(n.at)));
        })))];
    },
    contacts: async function () {
      var list = h('ul', {}), text = field('Find a contact', { type: 'search', id: 'find' });
      function fill(items) {
        list.replaceChildren.apply(list, items.map(function (c) {
          return h('li', {}, h('a', { href: '#', onclick: function (e) { e.preventDefault(); attempt(function () { return contact(c.id); }); } }, c.title), h('small', {}, c.detail || ''));
        }));
        if (items.length === 0) list.append(none('Nobody found.'));
      }
      var some = (await ask('contacts', { limit: 25 })).items;
      fill(some.map(function (c) { return { id: c.id, title: nameOf(c), detail: c.email }; }));
      return [h('h1', {}, 'Contacts'), button('New contact', async function () { person(null); }), form(async function () {
        var groups = await ask('search', { text: text.input.value });
        var g = groups.find(function (x) { return x.kind === 'contact'; });
        fill(g ? g.hits : []);
      }, text.row, h('button', {}, 'Find')), list];
    },
    approvals: async function () {
      var changes = (await ask('pendingChanges', { status: 'waiting' })).items;
      var flows = await ask('approvals').catch(function () { return []; });
      function item(title, small, more, yes, no) {
        var li = h('li', {}, h('strong', {}, title), h('small', {}, small), more ? h('blockquote', {}, more) : null,
          h('div', { className: 'row' }, button('Approve', async function () { await yes(); li.remove(); say('Approved.'); }, 'main'), button('Decline', async function () { await no(); li.remove(); say('Declined.'); })));
        return li;
      }
      var all = changes.map(function (c) {
        return item(c.summary, c.requestedBy + ', ' + when(c.createdAt), c.sentence,
          function () { return ask('decideChange', { id: c.id, approve: true }); }, function () { return ask('decideChange', { id: c.id, approve: false }); });
      }).concat(flows.map(function (f) {
        return item(f.question, f.workflowName, f.preview,
          function () { return ask('decideApproval', { enrollmentId: f.enrollmentId, approved: true }); }, function () { return ask('decideApproval', { enrollmentId: f.enrollmentId, approved: false }); });
      }));
      return [h('h1', {}, 'Approvals'), all.length === 0 ? none('Nothing is waiting for you.') : h.apply(null, ['ul', {}].concat(all))];
    },
    phone: async function () {
      var details = h('input', { type: 'checkbox', id: 'details' });
      var can = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
      return [h('h1', {}, 'This phone'), h('h2', {}, 'Notifications'),
        can ? h('div', {}, h('label', { className: 'check' }, details, 'Show names and words on the lock screen'),
          none('Without this, a notification only says something like “New enquiry”.'),
          h('div', { className: 'row' }, button('Turn on', function () { return notify(details.checked); }, 'main'), button('Turn off', async function () {
            var reg = await navigator.serviceWorker.getRegistration();
            var sub = reg && await reg.pushManager.getSubscription();
            if (sub) await sub.unsubscribe();
            await ask('push', { target: null }); say('Notifications are off.');
          }))) : none('This browser can’t show them. On an iPhone, add this page to your Home Screen first and connect from there.'),
        h('h2', {}, 'Safety'),
        h('div', { className: 'row' }, button('Lock now', async function () { await ask('lock'); showUnlock(); }), button('Disconnect this phone', async function () {
          if (!confirm('Disconnect this phone from SAM?')) return;
          await ask('forget'); await forget(); showPair(); say('Disconnected.');
        }))];
    },
  };
  function list(items, empty) { return items.length ? h.apply(null, ['ul', {}].concat(items)) : none(empty); }
  // SAM can't hear or see a call made with this phone, so it asks afterwards.
  function callLink(who, number) {
    return h('a', { href: 'tel:' + number.replace(/[^+0-9]/g, ''), onclick: function () { calling = who; } }, 'Call ' + number);
  }
  function result(who) {
    var how = h('select', { id: 'outcome', required: true });
    [['', 'Choose one'], ['connected', 'Reached them'], ['no answer', 'No answer'], ['left voicemail', 'Left a message'], ['busy', 'Busy'], ['wrong number', 'Wrong number']].forEach(function (o) { how.append(h('option', { value: o[0] }, o[1])); });
    var note = h('textarea', { id: 'said', rows: 4, maxLength: 5000 });
    var next = field('Next task, if there is one', { id: 'next', maxLength: 200, placeholder: 'Send the quote' }), day = field('Due on', { id: 'due', type: 'date' });
    nav.hidden = false;
    show(h('h1', {}, 'How did the call go?'), h('p', {}, who.name), none('SAM can’t see calls made with this phone, so it does not know how long it took or how it went.'),
      form(async function () {
        var r = { contactId: who.id, outcome: how.value };
        if (note.value.trim()) r.note = note.value.trim();
        if (next.input.value.trim()) {
          r.task = { title: next.input.value.trim() };
          if (day.input.value) r.task.dueAt = new Date(day.input.value + 'T09:00').toISOString();
        }
        await ask('saveCallResult', { result: r });
        calling = null;
        await contact(who.id);
        say('Saved.');
      }, h('label', {}, 'What happened', how), h('label', {}, 'Note', note), next.row, day.row,
      h('div', { className: 'row' }, h('button', { className: 'main' }, 'Save'), button('I did not call', async function () { calling = null; await contact(who.id); }))));
    scrollTo(0, 0);
  }
  var PIECE = 65536, MOST = 30 * 1024 * 1024;
  function recording(who) {
    sending = true;
    var file = h('input', { type: 'file', id: 'sound', accept: 'audio/*,.m4a,.mp3,.wav', required: true });
    var title = field('What was it about?', { id: 'about', maxLength: 200, required: true, placeholder: 'Meeting about the garden' });
    show(button('Back', function () { return who ? contact(who.id) : go(tab); }), h('h1', {}, 'Add a recording'),
      who ? h('p', {}, 'With ' + who.name) : null,
      h('p', {}, 'Record the meeting with your phone’s own recorder. On an iPhone that is Voice Memos: open the recording, choose Share, then Save to Files, and pick it here. Tell everyone in the room before you record.'),
      form(async function () {
        var f = file.files[0];
        if (f.size > MOST) throw new Problem('The recording is larger than 30 MB. Add it at your computer.');
        await pieces(f);
        await ask('soundDone', { size: f.size, name: f.name, title: title.input.value.trim(), contactId: who ? who.id : null });
        show(h('h1', {}, 'The recording is at your computer'), h('p', {}, 'SAM writes it down there. You find it under Call notes.'), button('Done', function () { return who ? contact(who.id) : go(tab); }, 'main'));
        say('');
      }, h('label', {}, 'Recording (up to 30 MB)', file), title.row, h('button', { className: 'main' }, 'Send to SAM')));
    scrollTo(0, 0);
  }
  async function contact(id) {
    sending = false;
    var d = await ask('contact', { id: id }), c = d.contact, who = { id: id, name: nameOf(c) };
    // An older SAM at the computer does not know these yet.
    var i = await ask('callInfo', { contactId: id }).catch(function (e) { if (!e.message) throw e; return null; });
    var deals = await dealsPart(id), again = function () { return contact(id); };
    detail = true; nav.hidden = false;
    show(button('Back', function () { return go(tab); }), h('h1', {}, nameOf(c)),
      d.company ? h('p', {}, d.company.name) : null,
      c.phone && i && i.blocked ? h('p', {}, i.blocked + '.') : c.phone ? h('p', {}, callLink(who, i && i.dial ? i.dial : c.phone)) : null,
      i ? h('div', { className: 'row' }, button('Save how a call went', async function () { result(who); }), button('Add a recording', async function () { recording(who); })) : null,
      c.email ? h('p', {}, h('a', { href: 'mailto:' + encodeURIComponent(c.email) }, c.email)) : null,
      h('div', { className: 'row' }, button('Add a note', async function () { note(who, again); }), button('Add a task', async function () { task(who, again); }), button('New quote', function () { return newQuote(who); }),
        button('Plan a visit', async function () { planVisit(who); }), button('Add a booking', function () { return newBooking({ name: who.name, email: c.email }); }), button('Change', async function () { person(c); })),
      deals, h('h2', {}, 'Notes'),
      d.notes && d.notes.length ? h.apply(null, ['ul', {}].concat(d.notes.slice(0, 10).map(function (n) { return h('li', { className: 'pre' }, n.body, h('small', {}, when(n.createdAt))); }))) : none('No notes.'));
    scrollTo(0, 0);
  }
${WORK}
  async function notify(details) {
    if (await Notification.requestPermission() !== 'granted') throw new Problem('The phone does not allow it. Change that in its settings for this page.');
    var reg = await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    var key = (await (await fetch('push-key')).json()).key;
    var sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(key) });
    var j = sub.toJSON();
    await ask('push', { target: { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth }, details: details });
    say('Notifications are on.');
  }
  async function go(name) {
    tab = name; sending = false; detail = false; main.hidden = false;
    var parts = await tabs[name]();
    // Someone who tapped on in the meantime stays where they went.
    if (tab !== name || detail) return;
    nav.hidden = false;
    nav.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-current', b.dataset.tab === name || (b.dataset.tab === 'more' && ['money', 'approvals', 'phone'].includes(name)) ? 'page' : 'false'); });
    show.apply(null, parts.filter(Boolean));
    scrollTo(0, 0);
  }
  async function begin() {
    var me = await ask('hello');
    if (!me.hasPin) showChoose();
    else if (!me.unlocked) showUnlock();
    else await go(tab);
  }
  nav.addEventListener('click', function (e) { if (e.target.dataset.tab) attempt(function () { return go(e.target.dataset.tab); }); });
  document.addEventListener('visibilitychange', function () {
    // Nothing about customers stays on screen for whoever picks the phone up next.
    if (sending) return;
    if (document.hidden) { if (detail) main.hidden = true; else if (!nav.hidden) show(); }
    else if (saved && !nav.hidden && calling) attempt(async function () { if ((await ask('hello')).unlocked) result(calling); else showUnlock(); });
    else if (saved && detail) attempt(async function () { if ((await ask('hello')).unlocked) main.hidden = false; else showUnlock(); });
    else if (saved && !nav.hidden) attempt(function () { return go(tab); });
  });
  idb('readonly', function (s) { return s.get('me'); }).then(function (v) {
    saved = v || null;
    if (saved) attempt(begin); else showPair();
  }, function () { say('This page can’t keep its key here. Private browsing may be on.'); });
})();
`;

/** Shows what arrives. The words were decrypted by the phone's own system. */
const WORKER = String.raw`self.addEventListener('push', function (e) {
  var text = 'News in SAM';
  try { text = String(e.data.json().text).slice(0, 300); } catch (x) {}
  e.waitUntil(self.registration.showNotification('SAM', { body: text, tag: 'sam', icon: 'icon.svg' }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window' }).then(function (all) {
    return all.length > 0 ? all[0].focus() : self.clients.openWindow('./');
  }));
});
`;

const STYLE = `:root{color-scheme:light dark;--line:#d5d5d8;--main:#1d4ed8;--muted:#5f6368}
@media(prefers-color-scheme:dark){:root{--line:#3a3a3e;--main:#8ab4f8;--muted:#a0a4aa}}
*{box-sizing:border-box}body{margin:0;font:17px/1.45 system-ui,sans-serif;padding:env(safe-area-inset-top) 0 90px}
main{max-width:34rem;margin:0 auto;padding:12px 16px;overflow-wrap:anywhere}h1{font-size:1.6rem;margin:.4em 0}h2{font-size:1.05rem;margin:1.4em 0 .3em}
#status{max-width:34rem;margin:0 auto;padding:8px 16px;min-height:2.4em}
ul{list-style:none;margin:0;padding:0}li{border-bottom:1px solid var(--line);padding:12px 0}small{display:block;color:var(--muted)}.muted{color:var(--muted)}.pre{white-space:pre-wrap}
label{display:block;margin:12px 0}input:not([type=checkbox]),select,textarea{background:Canvas;color:inherit;display:block;width:100%;font:inherit;padding:12px;margin-top:4px;border:1px solid var(--line);border-radius:10px}
.check{display:flex;gap:10px;align-items:center}.check input{width:22px;height:22px}
button{font:inherit;min-height:44px;padding:8px 16px;border-radius:10px;border:1px solid var(--line);background:none;color:inherit}button.main{background:var(--main);border-color:var(--main);color:Canvas}button:disabled{opacity:.5}
a{color:var(--main);display:inline-block;padding:4px 0}blockquote{margin:8px 0;padding-left:12px;border-left:3px solid var(--line);white-space:pre-wrap}
.sign{display:block;width:100%;border:1px solid var(--line);border-radius:10px;touch-action:none}.sign polyline{fill:none;stroke:currentColor;stroke-width:3;stroke-linecap:round;stroke-linejoin:round}
.talk .mine{padding-left:15%;text-align:right}.bad{color:#d93025}.menu button{display:block;width:100%;margin:10px 0;text-align:left}fieldset{border:1px solid var(--line);border-radius:10px;margin:12px 0}[hidden]{display:none!important}
.row{display:flex;gap:10px;margin-top:8px;flex-wrap:wrap}
nav{position:fixed;inset:auto 0 0;display:flex;background:Canvas;border-top:1px solid var(--line);padding-bottom:env(safe-area-inset-bottom)}nav[hidden]{display:none}
nav button{flex:1;border:0;border-radius:0;min-height:56px;padding:4px;font-size:14px}nav button[aria-current=page]{color:var(--main);font-weight:600}`;

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SAM</title>
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex">
<link rel="manifest" href="manifest.webmanifest"><link rel="icon" href="icon.svg"><link rel="stylesheet" href="app.css"></head>
<body><p id="status" role="status"></p><main></main>
<nav hidden aria-label="Parts of SAM"><button type="button" data-tab="today">Today</button><button type="button" data-tab="messages">Messages</button><button type="button" data-tab="calendar">Calendar</button><button type="button" data-tab="contacts">Contacts</button><button type="button" data-tab="more">More</button></nav>
<script src="app.js"></script></body></html>`;

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#1d4ed8"/><text x="32" y="42" font-family="system-ui,sans-serif" font-size="26" font-weight="700" text-anchor="middle" fill="#fff">SAM</text></svg>`;

const file = (type: string, text: string) => () =>
  new Response(text, {
    headers: {
      'Content-Type': `${type}; charset=utf-8`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });

/** The files of the phone's page, by path. */
export const PHONE_FILES: Record<string, (() => Response) | undefined> = {
  '/phone/': file('text/html', HTML),
  '/phone/app.js': file('text/javascript', SCRIPT),
  '/phone/app.css': file('text/css', STYLE),
  '/phone/sw.js': file('text/javascript', WORKER),
  '/phone/icon.svg': file('image/svg+xml', ICON),
  '/phone/manifest.webmanifest': file(
    'application/manifest+json',
    JSON.stringify({
      name: 'SAM',
      short_name: 'SAM',
      start_url: './',
      scope: './',
      display: 'standalone',
      icons: [{ src: 'icon.svg', sizes: 'any', type: 'image/svg+xml' }],
    }),
  ),
};
