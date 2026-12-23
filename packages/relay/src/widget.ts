/**
 * The website chat bubble. A business pastes one line on its site:
 *   <script src="https://<relay>/s/<site>/chat.js" async></script>
 * It lives in a shadow root, so the site's styles can't break it (and it can't break the
 * site), and it only ever shows text with textContent, never as HTML.
 */
const SCRIPT = String.raw`(function () {
  var me = document.currentScript;
  if (!me || window.__samChat) return;
  window.__samChat = true;
  var base = me.src.replace(/\/chat\.js(\?.*)?$/, '');
  var NAME = __NAME__;
  var AI = __AI__;
  // SAM puts this in front of every message an AI wrote (AI_MARK in core/channels/chatMarks.ts).
  var MARK = /^\u{1F916} (AI[^:]{0,40}): /u;
  var MAX_FILE = 5 * 1024 * 1024;
  var KEY = 'sam-chat:' + base;
  var state = null;
  try { state = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { state = null; }
  if (!state || typeof state !== 'object') state = { chat: null, secret: null, after: 0, log: [], email: '' };
  function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) {} }

  var host = document.createElement('div');
  host.setAttribute('data-sam-chat', '');
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML =
    '<style>' +
    ':host{all:initial}*{box-sizing:border-box;font:15px/1.4 system-ui,sans-serif}' +
    '.b{position:fixed;right:20px;bottom:20px;z-index:2147483000;border:0;border-radius:28px;padding:14px 20px;background:#1f2937;color:#fff;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)}' +
    '.b i{display:none;margin-left:8px;background:#ef4444;border-radius:9px;padding:0 6px;font-style:normal;font-size:12px}' +
    '.b.u i{display:inline-block}' +
    '.p{position:fixed;right:20px;bottom:84px;z-index:2147483000;width:min(360px,calc(100vw - 32px));height:min(480px,calc(100vh - 120px));display:none;flex-direction:column;background:#fff;color:#111;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.25);overflow:hidden}' +
    '.p.o{display:flex}.h{padding:14px 16px;background:#1f2937;color:#fff;font-weight:600;display:flex;justify-content:space-between}' +
    '.h button{background:none;border:0;color:#fff;font-size:20px;cursor:pointer;line-height:1}' +
    '.l{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#f8fafc}' +
    '.m{max-width:80%;padding:8px 12px;border-radius:12px;white-space:pre-wrap;word-wrap:break-word}' +
    '.me{align-self:flex-end;background:#1f2937;color:#fff}.them{align-self:flex-start;background:#e5e7eb}' +
    '.hint{color:#6b7280;font-size:13px;text-align:center}' +
    'form{display:flex;flex-direction:column;gap:6px;padding:10px;border-top:1px solid #e5e7eb}' +
    'input,textarea{width:100%;border:1px solid #d1d5db;border-radius:8px;padding:8px;color:#111;background:#fff}' +
    'textarea{resize:none;height:64px}.s{align-self:flex-end;border:0;border-radius:8px;padding:8px 16px;background:#1f2937;color:#fff;cursor:pointer}' +
    '.e{color:#b91c1c;font-size:13px}' +
    '.n{padding:8px 16px;background:#eef2ff;color:#1e1b4b;font-size:13px}.n[hidden],.f[hidden],.q[hidden]{display:none}' +
    '.k{display:block;width:max-content;margin-bottom:4px;padding:0 8px;border-radius:9px;background:#312e81;color:#fff;font-size:12px}' +
    '.q{display:flex;flex-wrap:wrap;gap:6px;padding:8px 10px;background:#f8fafc}' +
    '.q button,.f span,.d{border:1px solid #1f2937;border-radius:8px;padding:6px 12px;background:#fff;color:#1f2937;cursor:pointer}' +
    '.d{display:block;margin-top:6px}.r{display:flex;justify-content:space-between;align-items:center}' +
    '.f{cursor:pointer}.f input{position:absolute;width:1px;height:1px;opacity:0;padding:0}.f input:focus-visible+span{outline:2px solid #1d4ed8;outline-offset:2px}' +
    '</style>' +
    '<button class="b" type="button" aria-label="Open chat">Chat with us<i>1</i></button>' +
    '<div class="p" role="dialog" aria-label="Chat"><div class="h"><span class="t"></span><button type="button" class="x" aria-label="Close chat">&times;</button></div>' +
    '<div class="n" hidden>An AI assistant answers first. You can ask for a person at any time.</div>' +
    '<div class="l" aria-live="polite"></div>' +
    '<div class="q" hidden><button type="button" class="yes">Yes, that helped</button><button type="button" class="person">Talk to a person</button></div>' +
    '<form><input class="em" type="email" maxlength="320" placeholder="Your email (so we can reply later)" autocomplete="email">' +
    '<textarea class="tx" maxlength="2000" placeholder="Type your message" required></textarea>' +
    '<div class="e" role="alert" hidden></div><div class="r"><label class="f" hidden><input type="file" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf"><span>Send a photo or PDF</span></label><button class="s" type="submit">Send</button></div></form></div>';
  var bubble = root.querySelector('.b');
  var panel = root.querySelector('.p');
  var list = root.querySelector('.l');
  var email = root.querySelector('.em');
  var text = root.querySelector('.tx');
  var err = root.querySelector('.e');
  var pick = root.querySelector('.f');
  var ask = root.querySelector('.q');
  var yes = root.querySelector('.yes');
  root.querySelector('.t').textContent = NAME;
  root.querySelector('.n').hidden = !AI;

  function render() {
    list.textContent = '';
    if (state.log.length === 0) {
      var hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = 'Ask us anything. We usually reply within a few hours.';
      list.appendChild(hint);
    }
    for (var i = 0; i < state.log.length; i++) {
      var d = document.createElement('div');
      d.className = 'm ' + (state.log[i].from === 'me' ? 'me' : 'them');
      var mark = state.log[i].from === 'me' ? null : MARK.exec(state.log[i].text);
      if (mark) {
        var label = document.createElement('span');
        label.className = 'k';
        label.textContent = mark[1];
        d.appendChild(label);
      }
      d.appendChild(document.createTextNode(mark ? state.log[i].text.slice(mark[0].length) : state.log[i].text));
      if (state.log[i].file) d.appendChild(fileButton(state.log[i].file));
      list.appendChild(d);
    }
    var last = state.log[state.log.length - 1];
    yes.hidden = !last || last.from === 'me' || !MARK.test(last.text) || !!state.thanked;
    ask.hidden = !state.chat || !!state.person || (!AI && yes.hidden);
    pick.hidden = !state.chat;
    list.scrollTop = list.scrollHeight;
    email.hidden = !!state.email;
  }
  function fileButton(file) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'd';
    b.textContent = 'Download ' + file.name;
    b.addEventListener('click', function () {
      fetch(base + '/chat/' + encodeURIComponent(state.chat) + '/file/' + encodeURIComponent(file.id), {
        headers: { 'x-chat-secret': state.secret }
      }).then(function (r) {
        if (!r.ok) throw new Error('it is no longer here');
        return r.blob();
      }).then(function (blob) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = file.name;
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
      }).catch(function (e) { problem('File not downloaded: ' + e.message); });
    });
    return b;
  }
  function problem(words) {
    err.textContent = words;
    err.hidden = false;
  }
  function answered(r) {
    return r.json().then(function (j) {
      if (!r.ok) throw new Error(j && j.error ? j.error.message : 'Not sent');
      return j;
    });
  }
  // Something a button says: that the answer helped, or that a person is wanted.
  function tell(extra) {
    if (busy) return;
    busy = true;
    err.hidden = true;
    extra.chat = state.chat;
    extra.secret = state.secret;
    fetch(base + '/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(extra)
    }).then(answered).then(function () {
      if (extra.person) state.person = true;
      if (extra.solved) state.thanked = true;
      if (extra.text) state.log.push({ from: 'me', text: extra.text });
      save();
      render();
      schedule();
    }).catch(function (e) { problem('Message not sent: ' + e.message); })
      .then(function () { busy = false; });
  }
  yes.addEventListener('click', function () { tell({ solved: true }); });
  root.querySelector('.person').addEventListener('click', function () {
    tell({ person: true, text: 'I would like to talk to a person.' });
  });
  pick.querySelector('input').addEventListener('change', function (ev) {
    var file = ev.target.files[0];
    ev.target.value = '';
    if (!file || busy) return;
    if (file.size > MAX_FILE) { problem('File not sent: it is larger than 5 MB'); return; }
    busy = true;
    err.hidden = true;
    fetch(base + '/chat/' + encodeURIComponent(state.chat) + '/file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-chat-secret': state.secret, 'x-file-name': encodeURIComponent(file.name) },
      body: file
    }).then(answered).then(function () {
      state.log.push({ from: 'me', text: 'Sent a file: ' + file.name });
      save();
      render();
    }).catch(function (e) { problem('File not sent: ' + e.message); })
      .then(function () { busy = false; });
  });
  var began = Date.now();
  var busy = false;
  function isOpen() { return panel.classList.contains('o'); }
  function open(on) {
    panel.classList.toggle('o', on);
    if (on) { bubble.classList.remove('u'); render(); text.focus(); }
    schedule();
  }
  bubble.addEventListener('click', function () { open(!isOpen()); });
  root.querySelector('.x').addEventListener('click', function () { open(false); });

  var timer = null;
  function schedule() {
    clearTimeout(timer);
    if (state.chat) timer = setTimeout(poll, isOpen() ? 4000 : 30000);
  }
  function poll() {
    fetch(base + '/chat/' + encodeURIComponent(state.chat) + '?after=' + state.after, {
      headers: { 'x-chat-secret': state.secret }
    }).then(function (r) {
      if (r.status === 404 || r.status === 401) { state.chat = null; state.secret = null; state.person = false; save(); return null; }
      return r.ok ? r.json() : null;
    }).then(function (body) {
      if (body && body.replies && body.replies.length) {
        for (var i = 0; i < body.replies.length; i++) {
          state.log.push({ from: 'them', text: String(body.replies[i].text), file: body.replies[i].file });
          state.thanked = false;
          state.after = Math.max(state.after, body.replies[i].id);
        }
        state.log = state.log.slice(-200);
        save();
        if (isOpen()) render(); else bubble.classList.add('u');
      }
    }).catch(function () {}).then(schedule);
  }

  root.querySelector('form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var t = text.value.trim();
    if (!t || busy) return;
    var mail = state.email || email.value.trim();
    var body = { text: t, page: String(location.href).slice(0, 500) };
    if (mail) body.email = mail;
    if (state.chat) { body.chat = state.chat; body.secret = state.secret; }
    err.hidden = true;
    busy = true;
    // The relay refuses a first message sent faster than a person types, so wait that out.
    var wait = state.chat ? 0 : Math.max(0, 2100 - (Date.now() - began));
    new Promise(function (go) { setTimeout(go, wait); }).then(function () {
      if (!state.chat) body.took = Date.now() - began;
      return fetch(base + '/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }).then(function (r) {
      return r.json().then(function (j) { return { ok: r.ok, j: j }; });
    }).then(function (res) {
      if (!res.ok) throw new Error(res.j && res.j.error ? res.j.error.message : 'Not sent');
      state.chat = res.j.chat;
      if (res.j.secret) state.secret = res.j.secret;
      if (mail) state.email = mail;
      state.log.push({ from: 'me', text: t });
      text.value = '';
      save();
      render();
      schedule();
    }).catch(function (e) {
      err.textContent = 'Message not sent: ' + e.message;
      err.hidden = false;
    }).then(function () { busy = false; });
  });

  document.body.appendChild(host);
  render();
  schedule();
})();
`;

/** The widget script for one business, with its name safely embedded. */
export function chatWidgetScript(businessName: string, ai = false): string {
  // JSON is valid JavaScript; "<" is escaped so a name can never close the script tag.
  const name = JSON.stringify(businessName).replace(/</g, '\\u003c');
  return SCRIPT.replace('__NAME__', () => name).replace('__AI__', () => String(ai));
}
