/** Constructs a UPI payment link from an object containing id, name, cents, and label. */
export function upiLink(p: { id: string; name: string; cents: number; label: string }): string {
  const amount = (p.cents / 100).toFixed(2);
  const tr = p.label.replace(/[^a-zA-Z0-9]/g, '');
  return `upi://pay?pa=${p.id}&pn=${encodeURIComponent(p.name)}&am=${amount}&cu=INR&tn=${encodeURIComponent(p.label)}&tr=${tr}`;
}
