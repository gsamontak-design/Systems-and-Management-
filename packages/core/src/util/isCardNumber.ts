/** Whether a text is a payment card number (its check digit is right). */
export function isCardNumber(text: string): boolean {
  const t = text.replace(/[ -]/g, '');
  if (!/^[2-6]\d{12,18}$/.test(t) || /^(\d)\1+$/.test(t)) return false;
  const sum = Array.from(t)
    .reverse()
    .reduce((total, d, i) => {
      const n = Number(d) * (i % 2 === 0 ? 1 : 2);
      return total + (n > 9 ? n - 9 : n);
    }, 0);
  return sum % 10 === 0;
}
