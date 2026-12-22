/** Whether a text is an international bank account number (its check digits are right). */
export function isIban(text: string): boolean {
  const t = text.replace(/ /g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(t)) return false;
  let rest = 0;
  for (const c of t.slice(4) + t.slice(0, 4)) {
    const n = parseInt(c, 36);
    rest = (rest * (n > 9 ? 100 : 10) + n) % 97;
  }
  return rest === 1;
}
