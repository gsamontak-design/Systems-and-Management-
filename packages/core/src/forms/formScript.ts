/**
 * `samForm(form)`: makes a form's extras work in the visitor's browser.
 *  - Questions that depend on an earlier answer show and hide; a hidden one is not sent.
 *  - A question that needs at least one tick asks for it.
 *  - A form with several pages shows one at a time, with Back and Next.
 * Without scripts everything shows on one page and still works.
 * Twin of FORM_LOGIC in relay/src/formLogic.ts (a relay test checks they are the same).
 */
export const FORM_LOGIC = String.raw`function samForm(f) {
  if (!f || !f.querySelectorAll) return;
  var began = Date.now();
  var rows = f.querySelectorAll('[data-sam-if]');
  var anys = f.querySelectorAll('[data-sam-any]');
  var steps = f.querySelectorAll('[data-sam-step]');
  var send = f.querySelector('button[type="submit"]');
  var at = 0;
  var bar = null;
  function answers(key) {
    var all = f.querySelectorAll('[name="' + key + '"],[name="' + key + '[]"]');
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var p = all[i];
      if (p.disabled) continue;
      if (p.type !== 'checkbox') out.push(p.value);
      else if (p.name !== key) { if (p.checked) out.push(p.value); }
      else out.push(p.checked ? 'yes' : 'no');
    }
    return out;
  }
  function inputs(box) { return box.querySelectorAll('input,select,textarea'); }
  function update() {
    var i, j, e;
    for (i = 0; i < rows.length; i++) {
      var on = answers(rows[i].getAttribute('data-sam-if')).indexOf(rows[i].getAttribute('data-sam-is')) >= 0;
      rows[i].style.display = on ? '' : 'none';
      e = inputs(rows[i]);
      for (j = 0; j < e.length; j++) {
        e[j].disabled = !on;
        if (e[j].hasAttribute('data-sam-required')) e[j].required = on;
      }
    }
    for (i = 0; i < anys.length; i++) {
      e = inputs(anys[i]);
      var ticked = false;
      for (j = 0; j < e.length; j++) if (e[j].checked) ticked = true;
      if (e.length) e[0].required = !ticked && !e[0].disabled;
    }
    if (bar) place();
  }
  function asks(step) {
    var e = inputs(step);
    for (var i = 0; i < e.length; i++) if (!e[i].disabled) return true;
    return false;
  }
  function near(from, by) {
    for (var i = from + by; i >= 0 && i < steps.length; i += by) if (asks(steps[i])) return i;
    return -1;
  }
  function place() {
    var n = 0, k = 0;
    for (var i = 0; i < steps.length; i++) {
      steps[i].style.display = i === at ? '' : 'none';
      if (asks(steps[i])) { n++; if (i <= at) k++; }
    }
    var last = near(at, 1) < 0;
    bar.say.textContent = 'Step ' + k + ' of ' + n;
    bar.back.style.display = near(at, -1) < 0 ? 'none' : '';
    bar.next.style.display = last ? 'none' : '';
    send.style.display = last ? '' : 'none';
  }
  function go(to) {
    if (to < 0) return;
    at = to;
    place();
    bar.say.focus();
  }
  function next() {
    var e = inputs(steps[at]);
    for (var i = 0; i < e.length; i++) if (!e[i].disabled && !e[i].checkValidity()) { e[i].reportValidity(); return; }
    go(near(at, 1));
  }
  function button(text, run) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.style.marginRight = '8px';
    b.addEventListener('click', run);
    return b;
  }
  if (steps.length > 1 && send) {
    bar = { say: document.createElement('p'), back: button('Back', function () { go(near(at, -1)); }), next: button('Next', next) };
    bar.say.tabIndex = -1;
    bar.say.setAttribute('role', 'status');
    f.insertBefore(bar.say, steps[0]);
    send.parentNode.insertBefore(bar.back, send);
    send.parentNode.insertBefore(bar.next, send);
    f.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' || near(at, 1) < 0 || !/^(INPUT|SELECT)$/.test(ev.target.tagName)) return;
      ev.preventDefault();
      next();
    });
  }
  f.addEventListener('change', update);
  f.addEventListener('submit', function () {
    var t = f.querySelector('[name="_took"]');
    if (!t) {
      t = document.createElement('input');
      t.type = 'hidden';
      t.name = '_took';
      f.appendChild(t);
    }
    t.value = String(Date.now() - began);
  }, true);
  window.addEventListener('pageshow', update);
  update();
}`;
