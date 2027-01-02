/**
 * The parts of the phone's page a person works with: visits, messages, the calendar, quotes and
 * invoices, and what can be added to a contact. It runs inside phonePage.ts's script and uses
 * its helpers; like there, words from SAM only ever become text, never part of the page.
 */
export const WORK = String.raw`
  function two(n) { return (n < 10 ? '0' : '') + n; }
  function dayText(d) { return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()); }
  function plusDays(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
  function niceDay(text) { return new Date(text + 'T12:00').toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' }); }
  function money(cents, currency) {
    try { return (cents / 100).toLocaleString([], { style: 'currency', currency: currency }); }
    catch (e) { return (cents / 100).toFixed(2) + ' ' + currency; }
  }
  function link(text, work) {
    return h('a', { href: '#', onclick: function (e) { e.preventDefault(); attempt(work); } }, text);
  }
  function pick(label, options, value) {
    var s = h('select', {});
    options.forEach(function (o) { s.append(h('option', { value: o[0] }, o[1])); });
    if (value !== undefined) s.value = value;
    return { row: h('label', {}, label, s), input: s };
  }
  function area(label, props) {
    var t = h('textarea', Object.assign({ rows: 4, maxLength: 5000 }, props));
    return { row: h('label', {}, label, t), input: t };
  }
  // An older SAM at the computer, or a role that may not, leaves that part out.
  function without(e) { if (!e.message) throw e; return null; }
  // A page one step deeper than the tabs: it stays while another app is in front.
  function page(back) {
    detail = true; nav.hidden = false;
    show.apply(null, [button('Back', back)].concat(Array.prototype.slice.call(arguments, 1)));
    scrollTo(0, 0);
  }
  function toTab() { return go(tab); }

  // ---- The morning list ----
  function morningRow(l) {
    var li = h('li', {}, h('strong', {}, l.title), h('small', {}, l.why));
    async function mark(useful) { await ask('markMorning', { mark: { line: l.line, kind: l.kind, useful: useful } }); li.remove(); }
    // Only what works on a phone has its button here; the rest is for the computer.
    if (l.button.op) li.append(button(l.button.label, async function () {
      if (l.button.confirm && !confirm(l.button.confirm)) return;
      await ask(l.button.op, l.button.args); await mark(true);
    }));
    li.append(button('Not useful', function () { return mark(false); }));
    return li;
  }

  // ---- Visits ----
  function visitRow(v) {
    return h('li', {}, h('strong', {}, (v.atTime ? v.atTime + ' ' : '') , link(v.title, function () { return visit(v.id); })),
      h('small', {}, [v.contactName || v.companyName, v.address, v.status === 'planned' ? null : v.status].filter(Boolean).join(' · ')));
  }
  async function visitsPart() {
    var now = new Date(), days = [dayText(now), dayText(plusDays(now, 1))];
    var all = await ask('myVisits', { days: days }).catch(without);
    if (!all) return null;
    all = all.filter(function (v) { return v.status !== 'cancelled'; });
    if (all.length === 0) return null;
    return h('div', {}, h('h2', {}, 'Your visits today'), list(all.filter(function (v) { return v.day === days[0]; }).map(visitRow), 'None today.'),
      h('h2', {}, 'Tomorrow'), list(all.filter(function (v) { return v.day === days[1]; }).map(visitRow), 'None tomorrow.'));
  }
  function mapLink(address) {
    var q = encodeURIComponent(address);
    var apple = /iPhone|iPad|Macintosh/.test(navigator.userAgent);
    return h('a', { href: apple ? 'https://maps.apple.com/?q=' + q : 'https://www.google.com/maps/search/?api=1&query=' + q, target: '_blank', rel: 'noopener noreferrer' }, address + ' (open the map)');
  }
  async function pieces(f) {
    for (var at = 0; at < f.size; at += PIECE) {
      say('Sending: ' + Math.floor(at * 100 / f.size) + '%. Keep this page open.');
      await ask('soundPart', { at: at, data: b64(await f.slice(at, at + PIECE).arrayBuffer()) });
    }
  }
  async function smaller(file) {
    var img;
    try { img = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { throw new Problem('This phone cannot read that picture. Choose another one.'); }
    var by = Math.min(1, 1600 / Math.max(img.width, img.height)), c = document.createElement('canvas');
    c.width = Math.round(img.width * by); c.height = Math.round(img.height * by);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return new Promise(function (ok, no) { c.toBlob(function (b) { if (b) ok(b); else no(new Problem('This phone cannot read that picture. Choose another one.')); }, 'image/jpeg', 0.8); });
  }
  function signPad() {
    var NS = 'http://www.w3.org/2000/svg', strokes = [], line = null;
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 600 200'); svg.setAttribute('class', 'sign'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Sheet to sign on');
    function at(e) {
      var r = svg.getBoundingClientRect();
      return Math.max(0, Math.min(599, Math.round((e.clientX - r.left) * 600 / r.width))) + ',' + Math.max(0, Math.min(199, Math.round((e.clientY - r.top) * 200 / r.height)));
    }
    function full() { return strokes.reduce(function (n, s) { return n + s.length * 8; }, 0) > 19000; }
    svg.addEventListener('pointerdown', function (e) {
      if (full()) return;
      e.preventDefault(); svg.setPointerCapture(e.pointerId);
      strokes.push([at(e)]); line = document.createElementNS(NS, 'polyline'); svg.append(line);
    });
    svg.addEventListener('pointermove', function (e) {
      if (!line || full()) return;
      var p = at(e), s = strokes[strokes.length - 1];
      if (s[s.length - 1] !== p) { s.push(p); line.setAttribute('points', s.join(' ')); }
    });
    ['pointerup', 'pointercancel'].forEach(function (k) { svg.addEventListener(k, function () { line = null; }); });
    return { el: h('div', {}, h('p', { className: 'muted' }, 'The customer can sign here with a finger.'), svg,
      h('button', { type: 'button', onclick: function () { strokes = []; svg.replaceChildren(); } }, 'Clear the drawing')),
    value: function () { return strokes.map(function (s) { return s.join(' '); }).join(';'); } };
  }
  async function visit(id) {
    var v = await ask('fieldJob', { id: id }), again = function () { return visit(id); };
    var planned = v.status === 'planned', who = v.contactId && { id: v.contactId, name: v.contactName || 'the customer' };
    var photo = h('input', { type: 'file', accept: 'image/*', id: 'photo', onchange: function () {
      var file = photo.files[0];
      if (file) attempt(async function () {
        var small = await smaller(file);
        await pieces(small);
        await ask('photoDone', { id: id, size: small.size, name: 'photo-' + dayText(new Date()) + '-' + Date.now() % 100000 + '.jpg' });
        photo.value = '';
        count.textContent = 'Photos: ' + (await ask('fieldJob', { id: id })).photos.length;
        say('The photo is at your computer.');
      });
    } });
    var count = h('h2', {}, 'Photos: ' + v.photos.length);
    var checks = v.checks.map(function (c, i) {
      var box = h('input', { type: 'checkbox', checked: c.done, disabled: !planned });
      var read = c.needs === 'reading' ? h('input', { value: c.reading || '', placeholder: 'What you read off', 'aria-label': c.text + ': what you read off', disabled: !planned }) : null;
      box.addEventListener('change', function () {
        attempt(async function () {
          try { await ask('tickCheck', { id: id, check: { index: i, done: box.checked, reading: read ? read.value : null } }); }
          catch (e) { box.checked = !box.checked; throw e; }
        });
      });
      return h('li', {}, h('label', { className: 'check' }, box, c.text + (c.needs === 'photo' ? ' (needs a photo)' : '') + (c.required ? '' : ' (optional)')), read);
    });
    var minutes = pick('How far away are you?', [['5', '5 minutes'], ['10', '10 minutes'], ['20', '20 minutes'], ['30', '30 minutes'], ['45', '45 minutes'], ['60', '1 hour']], '20');
    var done = area('What was done', { id: 'work', value: v.workDone || '' }), name = field('Name of the customer who signs (empty: nobody was there)', { id: 'signer', maxLength: 200, autocomplete: 'off' }), pad = signPad();
    page(toTab, h('h1', {}, v.title),
      h('p', {}, niceDay(v.day) + (v.atTime ? ' at ' + v.atTime : '') + ', ' + v.minutes + ' minutes' + (planned ? '' : ' · ' + v.status)),
      v.address ? h('p', {}, mapLink(v.address)) : null,
      who ? h('p', {}, link(who.name, function () { return contact(who.id); })) : v.companyName ? h('p', {}, v.companyName) : null,
      who && v.contactPhone ? h('p', {}, callLink(who, v.contactPhone)) : null,
      v.details ? h('blockquote', {}, v.details) : null,
      planned && who && v.contactPhone ? h('div', {}, minutes.row, button('Text “on my way”', async function () { await ask('onMyWay', { id: id, minutes: Number(minutes.input.value) }); say('The customer knows you are on the way.'); })) : null,
      checks.length ? h('h2', {}, 'Checklist') : null, checks.length ? list(checks) : null,
      count, v.signedAt ? null : h('label', {}, 'Add a photo', photo),
      who ? button('Add a note', async function () { note(who, again); }) : null,
      planned ? form(async function () {
        if (!done.input.value.trim()) throw new Problem('Say what was done first.');
        var by = name.input.value.trim();
        await ask('finishFieldJob', { id: id, finish: { workDone: done.input.value.trim(), signedName: by || null, signedDrawing: by && pad.value() ? pad.value() : null } });
        await visit(id); say('The visit is done.');
      }, h('h2', {}, 'Finish the visit'), done.row, name.row, pad.el, h('div', { className: 'row' }, h('button', { className: 'main' }, 'Mark as done'))) : null,
      v.status === 'done' ? h('div', {}, h('h2', {}, 'What was done'), h('p', { className: 'pre' }, v.workDone || ''), v.signedName ? none('Signed by ' + v.signedName) : null) : null,
      v.invoiceId ? button('Open the invoice', function () { return invoice(v.invoiceId); }) :
        v.status === 'done' && v.lines.length ? button('Make the invoice', async function () { await invoice((await ask('invoiceFromJob', { id: id })).id); }, 'main') : null);
  }

  // ---- Messages ----
  var CHANNEL = { chat: 'Website chat', email: 'Email', sms: 'Text', whatsapp: 'WhatsApp', instagram: 'Instagram', facebook: 'Facebook', telegram: 'Telegram' };
  tabs.messages = async function () {
    var chats = await ask('chats', { status: 'open' }).catch(without) || [];
    var mail = await ask('inbox', { filter: { status: 'open', limit: 50 } }).catch(without);
    var all = chats.map(function (c) { return { kind: 'chat', id: c.id, name: c.visitorName || c.visitorEmail || 'A visitor', unread: c.unread, at: c.lastMessageAt, preview: '' }; })
      .concat((mail ? mail.items : []).map(function (c) { return { kind: c.channel, id: c.id, name: c.contactName, unread: c.unread, at: c.lastMessageAt, preview: c.preview, subject: c.subject }; }))
      .sort(function (a, b) { return a.at < b.at ? 1 : -1; });
    return [h('h1', {}, 'Messages'), list(all.map(function (c) {
      return h('li', {}, h(c.unread ? 'strong' : 'span', {}, link(c.name + (c.unread ? ' (' + c.unread + ' new)' : ''), function () { return talk(c); })),
        h('small', {}, (CHANNEL[c.kind] || c.kind) + ' · ' + when(c.at)), c.preview ? h('small', {}, c.preview.slice(0, 120)) : null);
    }), 'Nobody is waiting for an answer.')];
  };
  async function talk(c) {
    var chat = c.kind === 'chat', d = await ask(chat ? 'chat' : 'mailConversation', { id: c.id }), who = chat ? d.chat.contactId : d.conversation.contactId;
    var extras = chat ? await ask('chatExtras', { id: c.id }).catch(without) : null;
    var snippets = await ask('snippets').catch(without) || [];
    var drafts = extras ? extras.answers.filter(function (a) { return a.status === 'suggested'; }) : [], ready = drafts[drafts.length - 1];
    var lines = d.messages.slice(-30).map(chat
      ? function (m) { return { mine: m.direction === 'out', text: m.text, at: m.createdAt, bad: m.status === 'failed' ? m.statusReason : null }; }
      : function (m) { return { mine: m.kind !== 'in', text: (m.kind === 'note' ? 'Note: ' : '') + m.body, at: m.createdAt, bad: m.problem }; });
    var answer = area('Your answer', { id: 'answer', rows: 5, value: ready ? ready.answer || '' : '' });
    var add = pick('Ready-made answers', [['', 'Choose one']].concat(snippets.map(function (s) { return [s.id, s.shortcut]; })));
    add.input.addEventListener('change', function () {
      var id = add.input.value;
      if (id) attempt(async function () {
        var text = (await ask('fillSnippet', Object.assign({ id: id }, who ? { contactId: who } : {}))).text;
        answer.input.value = (answer.input.value.trim() ? answer.input.value + '\n' : '') + text; add.input.value = '';
      });
    });
    if (c.unread) await (chat ? ask('markChatRead', { id: c.id }) : ask('markMail', { id: c.id, read: true })).catch(without);
    page(toTab, h('h1', {}, c.name), none((CHANNEL[c.kind] || c.kind) + (c.subject ? ' · ' + c.subject : '')),
      who ? h('p', {}, link('Open the contact', function () { return contact(who); })) : null,
      h.apply(null, ['ul', { className: 'talk' }].concat(lines.map(function (m) {
        return h('li', { className: 'pre' + (m.mine ? ' mine' : '') }, m.text, h('small', {}, (m.mine ? 'You, ' : '') + when(m.at)), m.bad ? h('small', { className: 'bad' }, 'Not sent: ' + m.bad) : null);
      }))),
      ready ? none('The AI wrote the answer below. Read it before you send it.') : null,
      form(async function () {
        var text = answer.input.value.trim();
        if (!text) throw new Problem('Write an answer first.');
        if (ready) await ask('sendAiSuggestion', { id: ready.id, text: text });
        else if (chat) await ask('replyToChat', { id: c.id, text: text });
        else await ask(c.kind === 'email' ? 'replyToMail' : c.kind === 'sms' || c.kind === 'whatsapp' ? 'replyToText' : 'replyToSocial', { id: c.id, reply: { body: text } });
        await talk(Object.assign({}, c, { unread: 0 })); say('Sent.');
      }, answer.row, h('div', { className: 'row' }, h('button', { className: 'main' }, 'Send'),
        button('Draft with AI', async function () {
          say('The AI is writing. This can take a minute.');
          answer.input.value = (await ask(chat ? 'draftChatReply' : 'draftMailReply', { id: c.id })).draft; say('Read it before you send it.');
        }),
        button('Nothing more to do', async function () { await ask(chat ? 'setChatStatus' : 'setMailStatus', { id: c.id, status: chat ? 'closed' : 'done' }); await go('messages'); }))),
      snippets.length ? add.row : null);
  }

  // ---- The calendar ----
  var week = 0;
  tabs.calendar = async function () {
    var from = plusDays(new Date(), week * 7), days = [0, 1, 2, 3, 4, 5, 6].map(function (n) { return dayText(plusDays(from, n)); });
    var bookings = await ask('bookings', { days: (week + 1) * 7 + 1, status: 'confirmed' }).catch(without) || [];
    var visits = await ask('myVisits', { days: days }).catch(without) || [], blocked = await ask('blockedTimes').catch(without) || [];
    var parts = [h('h1', {}, 'Calendar'),
      h('div', { className: 'row' }, button('Add a booking', newBooking, 'main'), button('Block out time', blockOut)),
      h('div', { className: 'row' }, week ? button('Earlier', function () { week--; return go('calendar'); }) : null, button('Later', function () { week++; return go('calendar'); }))];
    days.forEach(function (d) {
      var rows = bookings.filter(function (b) { return dayText(new Date(b.startsAt)) === d; }).map(function (b) {
        return [hour(b.startsAt), h('li', {}, h('strong', {}, hour(b.startsAt) + ' ', link(b.title + ' with ' + b.name, function () { return booking(b); })))];
      }).concat(visits.filter(function (v) { return v.day === d && v.status !== 'cancelled'; }).map(function (v) { return [v.atTime || '', visitRow(v)]; }))
        .concat(blocked.filter(function (b) { return dayText(new Date(b.start)) <= d && dayText(new Date(b.end)) >= d; }).map(function (b) {
          return [hour(b.start), h('li', {}, 'Blocked ' + when(b.start) + ' to ' + when(b.end), h('small', {}, [b.userName || 'everyone', b.note].filter(Boolean).join(' · ')),
            button('Open it again', async function () { await ask('unblockTime', { id: b.id }); await go('calendar'); }))];
        }))
        .sort(function (a, b) { return a[0] < b[0] ? -1 : 1; }).map(function (r) { return r[1]; });
      parts.push(h('h2', {}, niceDay(d)), list(rows, 'Free.'));
    });
    return parts;
  };
  function hour(iso) { var d = new Date(iso); return two(d.getHours()) + ':' + two(d.getMinutes()); }
  function booking(b) {
    page(toTab, h('h1', {}, b.title), h('p', {}, when(b.startsAt) + ' with ' + b.name), b.note ? h('blockquote', {}, b.note) : null,
      list(Object.keys(b.answers || {}).map(function (q) { return h('li', {}, h('small', {}, q), b.answers[q]); }), ''),
      b.contactId ? h('p', {}, link('Open the contact', function () { return contact(b.contactId); })) : null,
      none('SAM tells the customer when you move or cancel it.'),
      h('div', { className: 'row' }, b.pageId ? button('Move', async function () {
        await times(b.pageId, 'Move ' + b.name, function () { return booking(b); }, async function (start) {
          await ask('rescheduleBooking', { id: b.id, start: start }); await go('calendar'); say('Moved to ' + when(start) + '.');
        });
      }, 'main') : null, button('Cancel the booking', async function () {
        if (!confirm('Cancel the booking of ' + b.name + '? They are told.')) return;
        await ask('cancelBooking', { id: b.id }); await go('calendar'); say('Cancelled.');
      })));
  }
  // Free times from a day on, as buttons.
  async function times(pageId, title, back, chosen) {
    var day = field('From which day', { type: 'date', value: dayText(new Date()), min: dayText(new Date()) }), found = h('div', { className: 'row' });
    async function fill() {
      var d = await ask('bookingPage', { id: pageId, from: new Date(day.input.value + 'T00:00').toISOString() });
      found.replaceChildren.apply(found, d.slots.map(function (s) { return button(when(s.start), function () { return chosen(s.start); }); }));
      if (d.slots.length === 0) found.append(none('No free times from that day on.'));
    }
    day.input.addEventListener('change', function () { if (day.input.value) attempt(fill); });
    page(back, h('h1', {}, title), day.row, found);
    await fill();
  }
  async function newBooking(who) {
    var pages = (await ask('bookingPages')).filter(function (p) { return p.active; });
    if (pages.length === 0) throw new Problem('Make a booking page at your computer first.');
    var which = pick('What for?', pages.map(function (p) { return [p.id, p.title]; }));
    var name = field('Name of the customer', { required: true, maxLength: 200, value: who && who.name || '' }), email = field('Their email', { type: 'email', required: true, value: who && who.email || '' });
    page(toTab, h('h1', {}, 'Add a booking'), form(async function () {
      await times(which.input.value, 'Choose a time', function () { return newBooking(who); }, async function (start) {
        await ask('book', { booking: { page: which.input.value, start: start, name: name.input.value.trim(), email: email.input.value.trim() } });
        await go('calendar'); say('Booked for ' + when(start) + '. The customer gets an email.');
      });
    }, which.row, name.row, email.row, h('button', { className: 'main' }, 'Choose a time')));
  }
  async function blockOut() {
    var day = field('Day', { type: 'date', required: true, value: dayText(new Date()) }), from = field('From', { type: 'time', required: true, value: '09:00' }), until = field('Until', { type: 'time', required: true, value: '17:00' });
    var why = field('Why (only your team sees it)', { maxLength: 200 }), all = h('input', { type: 'checkbox' });
    page(toTab, h('h1', {}, 'Block out time'), form(async function () {
      var time = { start: new Date(day.input.value + 'T' + from.input.value).toISOString(), end: new Date(day.input.value + 'T' + until.input.value).toISOString() };
      if (why.input.value.trim()) time.note = why.input.value.trim();
      if (all.checked) time.userId = null;
      await ask('blockTime', { time: time }); await go('calendar'); say('Nobody can book that time now.');
    }, day.row, from.row, until.row, why.row, h('label', { className: 'check' }, all, 'For the whole business, not only me'), h('button', { className: 'main' }, 'Block this time')));
  }

  // ---- Quotes and invoices ----
  tabs.money = async function () {
    var got = [];
    for (var s of ['draft', 'sent', 'accepted']) got = got.concat((await ask('quotes', { status: s })).slice(0, 30));
    var bills = (await ask('invoices', { status: 'open' })).slice(0, 50).concat((await ask('invoices', { status: 'draft' })).slice(0, 30));
    return [h('h1', {}, 'Quotes and invoices'), none('To make a quote, open a contact first.'),
      h('h2', {}, 'Invoices to be paid'), list(bills.map(function (i) {
        return h('li', {}, link('INV-' + i.number + ', ' + money(i.status === 'open' ? i.balanceCents : i.totalCents, i.currency), function () { return invoice(i.id); }), h('small', {}, i.overdue ? 'overdue' : i.status === 'open' ? 'waiting for payment' : 'not sent yet'));
      }), 'None.'),
      h('h2', {}, 'Quotes'), list(got.map(function (q) { return h('li', {}, link(q.title + ', ' + money(q.totalCents, q.currency), function () { return quote(q.id); }), h('small', {}, q.status)); }), 'None.')];
  };
  function lineList(d) {
    return list(d.lines.map(function (l) {
      return h('li', {}, l.quantity + ' × ' + l.name + (l.optional ? (l.picked ? ' (chosen)' : ' (optional)') : ''), h('small', {}, money(l.netCents + l.taxCents, d.currency)));
    }), 'No lines.');
  }
  function sender(words, op, id, again) {
    return button(words, async function () { await ask(op, { id: id }); await again(id); say('Sent.'); });
  }
  async function quote(id) {
    var q = (await ask('quote', { id: id })).quote, open = q.status === 'draft' || q.status === 'sent', chosen = q.lines.some(function (l) { return l.optional; });
    page(function () { return go('money'); }, h('h1', {}, q.title), h('p', {}, h('strong', {}, money(q.totalCents, q.currency)), ' · ' + q.status),
      q.contactId ? h('p', {}, link('Open the contact', function () { return contact(q.contactId); })) : null, lineList(q),
      open && q.contactId ? h('div', { className: 'row' }, sender('Send by email', 'sendQuote', id, quote), sender('Send by text', 'textQuote', id, quote)) : null,
      q.status === 'sent' && !chosen ? button('The customer said yes', async function () { await ask('decideQuote', { id: id, decision: 'accepted' }); await quote(id); }) : null,
      q.status === 'accepted' ? button('Make the invoice', async function () { await invoice((await ask('invoiceFromQuote', { id: id })).id); }, 'main') : null);
  }
  async function invoice(id) {
    var i = (await ask('invoice', { id: id })).invoice, paid = field('Cash you got', { type: 'number', step: 'any', min: '0.01', required: true, value: (i.balanceCents / 100).toFixed(2) });
    page(function () { return go('money'); }, h('h1', {}, 'Invoice INV-' + i.number),
      h('p', {}, h('strong', {}, money(i.totalCents, i.currency)), i.status === 'open' ? ' · still to pay ' + money(i.balanceCents, i.currency) : ' · ' + i.status),
      i.contactId ? h('p', {}, link('Open the contact', function () { return contact(i.contactId); })) : null, lineList(i),
      (i.status === 'draft' || i.status === 'open') && i.contactId ? h('div', { className: 'row' }, sender('Send by email', 'sendInvoice', id, invoice), sender('Send by text', 'textInvoice', id, invoice)) : null,
      i.status === 'open' ? form(async function () {
        await ask('recordPayment', { id: id, payment: { amount: Number(paid.input.value), method: 'cash' } }); await invoice(id); say('Saved.');
      }, h('h2', {}, 'Paid in cash'), paid.row, h('button', {}, 'Save the payment')) : null);
  }
  async function newQuote(who) {
    var templates = await ask('quoteTemplates').catch(without) || [], products = await ask('products'), rows = h('div', {}), all = [];
    var from = pick('Start from', [['', 'Your price list']].concat(templates.map(function (t) { return [t.id, t.name]; })));
    var title = field('What is it for?', { id: 'title', maxLength: 200 });
    function row() {
      var what = pick('What', [['', 'Something else']].concat(products.map(function (p) { return [p.id, p.name + ', ' + money(p.unitPriceCents, p.currency)]; }))), other = field('Name it', { maxLength: 200 }), price = field('Price each', { type: 'number', step: 'any', min: '0' }), count = field('How many', { type: 'number', step: 'any', min: '0.001', value: '1' });
      function fit() { other.row.hidden = price.row.hidden = Boolean(what.input.value); }
      what.input.addEventListener('change', fit); fit();
      all.push({ line: function () {
        var n = Number(count.input.value);
        return what.input.value ? { productId: what.input.value, quantity: n } : other.input.value.trim() ? { name: other.input.value.trim(), unitPrice: Number(price.input.value), quantity: n } : null;
      } });
      rows.append(h('fieldset', {}, what.row, other.row, price.row, count.row));
    }
    row();
    var own = h('div', {}, title.row, rows, h('button', { type: 'button', onclick: row }, 'Add another line'));
    from.input.addEventListener('change', function () { own.hidden = Boolean(from.input.value); });
    page(function () { return contact(who.id); }, h('h1', {}, 'New quote'), h('p', {}, 'For ' + who.name), form(async function () {
      var made;
      if (from.input.value) made = await ask('quoteFromTemplate', { id: from.input.value, to: { contactId: who.id } });
      else {
        var lines = all.map(function (r) { return r.line(); }).filter(Boolean);
        if (!title.input.value.trim() || lines.length === 0) throw new Problem('Say what it is for, and add at least one line.');
        made = await ask('createQuote', { quote: { title: title.input.value.trim(), contactId: who.id, lines: lines } });
      }
      await quote(made.id);
    }, templates.length ? from.row : null, own, h('div', { className: 'row' }, h('button', { className: 'main' }, 'Make the quote'))));
  }

  // ---- Contacts ----
  function person(c) {
    var first = field('First name', { maxLength: 200, value: c ? c.firstName || '' : '' }), last = field('Last name', { maxLength: 200, value: c ? c.lastName || '' : '' });
    var phone = field('Phone', { type: 'tel', value: c ? c.phone || '' : '' }), email = field('Email', { type: 'email', value: c ? c.email || '' : '' });
    page(c ? function () { return contact(c.id); } : toTab, h('h1', {}, c ? 'Change ' + nameOf(c) : 'New contact'), form(async function () {
      var v = { firstName: first.input.value.trim() || null, lastName: last.input.value.trim() || null, phone: phone.input.value.trim() || null, email: email.input.value.trim() || null };
      if (!v.firstName && !v.lastName && !v.phone && !v.email) throw new Problem('Fill in at least one of them.');
      var id = c ? c.id : (await ask('createContact', { contact: v })).id;
      if (c) await ask('updateContact', { id: id, patch: v });
      await contact(id); say('Saved.');
    }, first.row, last.row, phone.row, email.row, h('button', { className: 'main' }, 'Save')));
  }
  function note(who, back) {
    var text = area('Note', { id: 'note', rows: 6 });
    page(back, h('h1', {}, 'Add a note'), h('p', {}, 'About ' + who.name), none('You can speak it: press the microphone on your phone’s keyboard.'), form(async function () {
      if (!text.input.value.trim()) throw new Problem('Write something first.');
      await ask('addNote', { note: { contactId: who.id, body: text.input.value.trim() } }); await back(); say('Saved.');
    }, text.row, h('button', { className: 'main' }, 'Save')));
  }
  function task(who, back) {
    var title = field('What needs doing', { required: true, maxLength: 200 }), day = field('Due on', { type: 'date' });
    page(back, h('h1', {}, 'Add a task'), who ? h('p', {}, 'For ' + who.name) : null, form(async function () {
      var t = { title: title.input.value.trim() };
      if (who) t.contactId = who.id;
      if (day.input.value) t.dueAt = new Date(day.input.value + 'T09:00').toISOString();
      await ask('createTask', { task: t }); await back(); say('Saved.');
    }, title.row, day.row, h('button', { className: 'main' }, 'Save')));
  }
  function planVisit(who) {
    var title = field('What needs doing', { required: true, maxLength: 200 }), day = field('Day', { type: 'date', required: true, value: dayText(new Date()) }), at = field('Time (empty: any)', { type: 'time' }), tell = h('input', { type: 'checkbox', checked: true });
    page(function () { return contact(who.id); }, h('h1', {}, 'Plan a visit'), h('p', {}, 'To ' + who.name), form(async function () {
      var j = { title: title.input.value.trim(), day: day.input.value, contactId: who.id, tellCustomer: tell.checked };
      if (at.input.value) j.atTime = at.input.value;
      await visit((await ask('createFieldJob', { job: j })).id); say('Planned.');
    }, title.row, day.row, at.row, h('label', { className: 'check' }, tell, 'Message the customer now and the day before'), h('button', { className: 'main' }, 'Save')));
  }
  async function dealsPart(contactId) {
    var deals = await ask('contactDeals', { contactId: contactId }).catch(without);
    if (!deals || deals.length === 0) return null;
    var lines = await ask('pipelines');
    return h('div', {}, h('h2', {}, 'Deals'), list(deals.map(function (d) {
      var p = lines.find(function (x) { return x.id === d.pipelineId; }), stages = p ? p.stages : [];
      var stage = pick('Stage', stages.map(function (s) { return [s.id, s.name]; }), d.stageId), why = field('Why was it lost?', { maxLength: 500 });
      function fit() { var s = stages.find(function (x) { return x.id === stage.input.value; }); why.row.hidden = !s || s.outcome !== 'lost'; }
      stage.input.addEventListener('change', fit); fit();
      return h('li', {}, h('strong', {}, d.name), d.amountCents === null ? null : h('small', {}, money(d.amountCents, d.currency)), stage.row, why.row, button('Move the deal', async function () {
        var m = { id: d.id, stageId: stage.input.value };
        if (!why.row.hidden) m.reason = why.input.value;
        await ask('moveDeal', m); say('Moved.');
      }));
    })));
  }
  tabs.more = async function () {
    return [h('h1', {}, 'More'), h('div', { className: 'menu' }, button('Quotes and invoices', function () { return go('money'); }), button('Approvals', function () { return go('approvals'); }), button('This phone', function () { return go('phone'); }))];
  };
`;
