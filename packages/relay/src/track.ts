/**
 * Page visits on the business's own website. The business pastes one line, once:
 *   <script src="https://<relay>/s/<site>/track.js" async></script>
 * Nothing is stored or sent until the visitor agrees, and never when their browser says "Do
 * Not Track" or "Global Privacy Control". By default a small bar asks; a website with its own
 * cookie banner adds data-consent="website" and calls samTracking(true) or (false).
 * The visitor is a random number until they send one of the business's forms.
 */
const SCRIPT = String.raw`(function () {
  var me = document.currentScript;
  if (!me || window.__samTrack) return;
  window.__samTrack = true;
  var base = me.src.replace(/\/track\.js.*$/, '');
  var KEY = 'sam-visitor:' + base;
  var own = me.getAttribute('data-consent') === 'website';
  function refused() {
    return navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;
  }
  function read() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function write(v) { try { localStorage.setItem(KEY, v); } catch (e) {} }
  function visitor() { var v = read(); return v && v !== 'no' ? v : null; }
  // Which ad or link brought them, for the form they may send on a later page: kept only until
  // the browser tab closes, and only with the same yes as a visit.
  function fromAd() {
    var out = {}, q = new URLSearchParams(location.search);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid'].forEach(function (k) {
      var v = q.get(k);
      if (v) out['_' + k] = v.slice(0, 200);
    });
    try {
      if (Object.keys(out).length > 0) sessionStorage.setItem(KEY + ':ad', JSON.stringify(out));
      else out = JSON.parse(sessionStorage.getItem(KEY + ':ad') || '{}');
    } catch (e) {}
    return out;
  }
  function send(path, gone) {
    var v = visitor();
    if (!v || refused()) return;
    fetch(base + path, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visitor: v, url: location.origin + location.pathname, title: document.title.slice(0, 200), gone: gone })
    }).catch(function () {});
  }
  // Says once a minute that the page is still being looked at, with the same consent as a visit.
  function here() { if (document.visibilityState === 'visible') send('/live'); }
  var timer = null;
  function visit() {
    if (!visitor() || refused()) return;
    fromAd();
    send('/visit');
    here();
    if (!timer) timer = setInterval(here, 60000);
  }
  document.addEventListener('visibilitychange', here);
  window.addEventListener('pagehide', function () { send('/live', true); });
  function choose(yes) {
    if (refused()) return;
    if (!yes) { send('/live', true); write('no'); return; }
    if (visitor()) return;
    var b = crypto.getRandomValues(new Uint8Array(16)), id = '';
    for (var i = 0; i < b.length; i++) id += ('0' + b[i].toString(16)).slice(-2);
    write(id);
    visit();
  }
  window.samTracking = choose;
  if (refused()) return;
  document.addEventListener('submit', function (ev) {
    var f = ev.target, v = visitor();
    if (!v || !f || !f.action || String(f.action).indexOf(base + '/f/') !== 0 || f.querySelector('[name="_visitor"]')) return;
    var more = fromAd();
    more._visitor = v;
    Object.keys(more).forEach(function (k) {
      if (f.querySelector('[name="' + k + '"]')) return;
      var i = document.createElement('input');
      i.type = 'hidden';
      i.name = k;
      i.value = more[k];
      f.appendChild(i);
    });
  }, true);
  if (read() !== null) { visit(); return; }
  if (own) return;
  function ask() {
    var host = document.createElement('div');
    var root = host.attachShadow({ mode: 'open' });
    var style = document.createElement('style');
    style.textContent = ':host{all:initial}section{position:fixed;left:16px;bottom:16px;z-index:2147483000;max-width:min(340px,calc(100vw - 32px));box-sizing:border-box;padding:16px;border-radius:12px;background:#fff;color:#111;box-shadow:0 8px 30px rgba(0,0,0,.25);font:15px/1.45 system-ui,sans-serif}p{margin:0 0 12px}button{font:inherit;min-height:40px;padding:6px 16px;margin-right:8px;border-radius:8px;border:1px solid #1f2937;background:#fff;color:#1f2937;cursor:pointer}';
    var box = document.createElement('section');
    box.setAttribute('aria-label', 'Remembering your visit');
    var p = document.createElement('p');
    p.textContent = 'May we remember which of our pages you visit? It helps us answer you better.';
    box.appendChild(p);
    [['No', false], ['Yes', true]].forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = c[0];
      b.addEventListener('click', function () { choose(c[1]); host.remove(); });
      box.appendChild(b);
    });
    root.appendChild(style);
    root.appendChild(box);
    document.body.appendChild(host);
  }
  if (document.body) ask(); else document.addEventListener('DOMContentLoaded', ask);
})();
`;

export const trackScript = (): string => SCRIPT;

const VISITOR = /^[A-Za-z0-9_-]{16,64}$/;

/** One visit with only the fields it may have, or null if it isn't one. */
export function cleanVisit(
  raw: string | null,
): { visitor: string; url: string; title: string } | null {
  let v: Record<string, unknown> | null;
  try {
    v = JSON.parse(raw ?? '') as Record<string, unknown> | null;
  } catch {
    return null;
  }
  if (typeof v?.visitor !== 'string' || !VISITOR.test(v.visitor)) return null;
  if (typeof v.url !== 'string' || v.url.length > 2000 || !/^https?:\/\//.test(v.url)) return null;
  const url = v.url.replace(/[?#].*$/, '').slice(0, 500);
  return {
    visitor: v.visitor,
    url,
    title: typeof v.title === 'string' ? v.title.slice(0, 200) : '',
  };
}
