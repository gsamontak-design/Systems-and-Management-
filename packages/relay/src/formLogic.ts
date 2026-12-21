/**
 * `samForm(form)`: shows and hides the questions that depend on an earlier answer. A hidden
 * question is not sent and not required. Used on landing pages and in pop-ups.
 * Twin of FORM_LOGIC in core/src/forms/forms.ts (for forms pasted on other websites).
 */
export const FORM_LOGIC = String.raw`function samForm(f) {
  var rows = f.querySelectorAll('[data-sam-if]');
  function update() {
    for (var i = 0; i < rows.length; i++) {
      var p = f.querySelector('[name="' + rows[i].getAttribute('data-sam-if') + '"]');
      var v = !p || p.disabled ? null : p.type === 'checkbox' ? (p.checked ? 'yes' : 'no') : p.value;
      var on = v === rows[i].getAttribute('data-sam-is');
      rows[i].style.display = on ? '' : 'none';
      var e = rows[i].querySelector('input,select,textarea');
      e.disabled = !on;
      e.required = on && e.hasAttribute('data-sam-required');
    }
  }
  f.addEventListener('change', update);
  window.addEventListener('pageshow', update);
  update();
}`;
