import { FORM_LOGIC } from './formLogic.js';

/** A form shown as a pop-up on the business's website, as the app published it. */
export interface PopupData {
  formId: string;
  title: string;
  when: 'seconds' | 'scroll' | 'leaving';
  amount: number;
  againAfterDays: number;
  fields: PopupField[];
  consentLabel: string | null;
  submitLabel: string;
  thankYou: string;
}
interface PopupField {
  key: string;
  label: string;
  type: string;
  required?: boolean;
  options?: string[];
  newPage?: boolean;
  showIf?: { field: string; is: string };
}

const isText = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && v.length <= max;
const isNumber = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;

function isField(v: unknown): v is PopupField {
  const f = v as Record<string, unknown>;
  const showIf = f.showIf as Record<string, unknown> | undefined;
  return (
    KEY.test(String(f.key)) &&
    isText(f.label, 200) &&
    isText(f.type, 20) &&
    (f.required === undefined || typeof f.required === 'boolean') &&
    (f.newPage === undefined || typeof f.newPage === 'boolean') &&
    (f.options === undefined ||
      (Array.isArray(f.options) &&
        f.options.length <= 50 &&
        f.options.every((o) => isText(o, 100)))) &&
    (showIf === undefined || (KEY.test(String(showIf.field)) && isText(showIf.is, 100)))
  );
}

export function isPopup(v: unknown): v is PopupData {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    /^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(p.formId)) &&
    isText(p.title, 100) &&
    (p.when === 'seconds' || p.when === 'scroll' || p.when === 'leaving') &&
    isNumber(p.amount, 0, 600) &&
    isNumber(p.againAfterDays, 1, 365) &&
    Array.isArray(p.fields) &&
    p.fields.length <= 30 &&
    p.fields.every((f) => typeof f === 'object' && f !== null && isField(f)) &&
    (p.consentLabel === null || isText(p.consentLabel, 300)) &&
    isText(p.submitLabel, 50) &&
    isText(p.thankYou, 500)
  );
}

/**
 * The pop-up. A business pastes one line on its site:
 *   <script src="https://<relay>/s/<site>/popup/<form>.js" async></script>
 * Like the chat bubble it lives in a shadow root and only ever shows text as text. It is a
 * real <dialog>, so the browser keeps the keyboard inside it, closes it with Escape and puts
 * the focus back where it was.
 */
const SCRIPT = String.raw`(function () {
  var me = document.currentScript;
  if (!me) return;
  var base = me.src.replace(/\/popup\/[^/]*$/, '');
  var P = __POPUP__;
  var KEY = 'sam-popup:' + base + ':' + P.formId;
  var open = (window.__samPopups = window.__samPopups || {});
  if (open[KEY]) return;
  open[KEY] = true;
  try { if (Number(localStorage.getItem(KEY) || 0) > Date.now()) return; } catch (e) {}
  function rest() {
    try { localStorage.setItem(KEY, String(Date.now() + P.againAfterDays * 86400000)); } catch (e) {}
  }
  __LOGIC__
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    for (var k in props || {}) {
      if (k === 'text') n.textContent = props[k];
      else n.setAttribute(k, props[k]);
    }
    (kids || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }
  var TYPES = { email: 'email', phone: 'tel', number: 'number', date: 'date', checkbox: 'checkbox' };
  function choices(f) {
    var kids = [el('legend', { text: f.label + (f.required ? ' *' : '') })].concat((f.options || []).map(function (o) {
      var box = el('input', { type: 'checkbox', name: f.key + '[]', value: o });
      return el('label', { 'class': 'c' }, [box, el('span', { text: o })]);
    }));
    var row = el('fieldset', { 'class': 'q' }, kids);
    if (f.required) row.setAttribute('data-sam-any', '');
    return row;
  }
  function when(row, f) {
    if (f.showIf) { row.setAttribute('data-sam-if', f.showIf.field); row.setAttribute('data-sam-is', f.showIf.is); }
    return row;
  }
  function question(f) {
    if (f.type === 'choices') return when(choices(f), f);
    var id = 'q-' + f.key;
    var need = f.required ? (f.showIf ? { 'data-sam-required': '' } : { required: '' }) : {};
    var input;
    if (f.type === 'textarea') input = el('textarea', { rows: '3', maxlength: '5000' });
    else if (f.type === 'select') {
      input = el('select', {}, [el('option', { value: '', text: 'Choose…' })].concat(
        (f.options || []).map(function (o) { return el('option', { value: o, text: o }); })));
    } else {
      input = el('input', { type: TYPES[f.type] || 'text' });
      if (f.type === 'checkbox') input.value = 'yes'; else input.maxLength = 500;
    }
    input.id = id;
    input.name = f.key;
    for (var k in need) input.setAttribute(k, need[k]);
    var label = el('label', { 'for': id, text: f.label + (f.required ? ' *' : '') });
    var row = el('div', { 'class': f.type === 'checkbox' ? 'c' : 'q' }, f.type === 'checkbox' ? [input, label] : [label, input]);
    return when(row, f);
  }
  var shown = false;
  function show() {
    if (shown) return;
    shown = true;
    var host = el('div', { 'data-sam-popup': '' });
    var root = host.attachShadow({ mode: 'open' });
    var close = el('button', { type: 'button', 'class': 'x', 'aria-label': 'Close', text: '×' });
    var error = el('p', { 'class': 'e', role: 'alert' });
    var trap = el('input', { name: '_hp', type: 'text', tabindex: '-1', autocomplete: 'off' });
    var send = el('button', { type: 'submit', text: P.submitLabel });
    var rows = P.fields.map(question);
    if (P.consentLabel) rows.push(question({ key: '_consent', type: 'checkbox', label: P.consentLabel }));
    var steps = [];
    rows.forEach(function (row, i) {
      if (i === 0 || (P.fields[i] && P.fields[i].newPage)) steps.push(el('div'));
      steps[steps.length - 1].appendChild(row);
    });
    if (steps.length > 1) {
      steps.forEach(function (s) { s.setAttribute('data-sam-step', ''); });
      rows = steps;
    }
    var form = el('form', {}, rows.concat([el('div', { 'class': 'h', 'aria-hidden': 'true' }, [trap]), error, send]));
    var dialog = el('dialog', { 'aria-labelledby': 't', tabindex: '-1' }, [close, el('h2', { id: 't', text: P.title }), form]);
    root.appendChild(el('style', { text:
      ':host{all:initial}*{box-sizing:border-box;font:16px/1.45 system-ui,sans-serif}' +
      'dialog{width:min(420px,calc(100vw - 32px));max-height:calc(100vh - 32px);overflow:auto;border:0;border-radius:14px;padding:24px;background:#fff;color:#111;box-shadow:0 12px 40px rgba(0,0,0,.3)}' +
      'dialog:focus{outline:none}dialog::backdrop{background:rgba(0,0,0,.45)}' +
      'h2{font-size:22px;font-weight:700;margin:0 32px 14px 0}.x{position:absolute;top:12px;right:12px;width:36px;height:36px;padding:0;background:none;color:#444;font-size:26px;line-height:1}' +
      '.q,.c{margin:0 0 12px}.q label{display:block;margin-bottom:4px}.c{display:flex;gap:8px;align-items:flex-start}.c input{margin-top:4px}' +
      'fieldset{border:0;padding:0}legend{padding:0;margin-bottom:4px}fieldset .c{margin:0 0 6px}' +
      '.q input:not([type=checkbox]),textarea,select{width:100%;padding:9px;border:1px solid #767676;border-radius:8px;background:#fff;color:#111}' +
      'button{border:0;border-radius:8px;padding:11px 20px;background:#1f2937;color:#fff;cursor:pointer}' +
      '.h{position:absolute;left:-9999px}.e{color:#b91c1c;margin:0 0 10px}.e:empty{display:none}' }));
    root.appendChild(dialog);
    (document.body || document.documentElement).appendChild(host);
    samForm(form);
    close.addEventListener('click', function () { dialog.close(); });
    dialog.addEventListener('close', function () { rest(); host.remove(); });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var fields = {};
      form.querySelectorAll('[name]').forEach(function (i) {
        if (i.disabled || (i.type === 'checkbox' && !i.checked)) return;
        var many = /\[\]$/.test(i.name) && fields[i.name];
        fields[i.name] = many ? many + '\n' + i.value : i.value;
      });
      // Only there when the visitor agreed to be remembered (see track.ts).
      try { var v = localStorage.getItem('sam-visitor:' + base); if (v && v !== 'no') { fields._visitor = v; Object.assign(fields, JSON.parse(sessionStorage.getItem('sam-visitor:' + base + ':ad') || '{}')); } } catch (e) {}
      send.disabled = true;
      error.textContent = '';
      fetch(base + '/f/' + P.formId, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(fields)
      }).then(function (r) {
        if (r.status === 410 || r.status === 429) {
          return r.json().then(function (j) { throw new Error(j.error.message); });
        }
        if (!r.ok) throw new Error('That was not sent. Please try again.');
        return r.json().catch(function () { return {}; }).then(function (j) {
          rest();
          form.replaceWith(el('p', { role: 'status', text: P.thankYou + (j.estimate ? ' Your estimate: ' + j.estimate + '.' : '') }));
          close.focus();
        });
      }).catch(function (e) {
        send.disabled = false;
        error.textContent = e instanceof TypeError ? 'That was not sent. Please try again.' : e.message;
      });
    });
    dialog.showModal();
    dialog.focus();
  }
  if (P.when === 'seconds') setTimeout(show, P.amount * 1000);
  else if (P.when === 'scroll') {
    window.addEventListener('scroll', function onScroll() {
      var d = document.documentElement;
      if ((100 * window.scrollY) / (d.scrollHeight - window.innerHeight) < P.amount) return;
      window.removeEventListener('scroll', onScroll);
      show();
    }, { passive: true });
  } else {
    document.documentElement.addEventListener('mouseleave', function (e) {
      if (e.clientY <= 0) show();
    });
  }
})();
`;

/** The script for one pop-up, with its texts safely embedded. */
export function popupScript(popup: PopupData): string {
  // JSON is valid JavaScript; "<" is escaped so a text can never close the script tag.
  const data = JSON.stringify(popup).replace(/</g, '\\u003c');
  return SCRIPT.replace('__LOGIC__', () => FORM_LOGIC).replace('__POPUP__', () => data);
}
