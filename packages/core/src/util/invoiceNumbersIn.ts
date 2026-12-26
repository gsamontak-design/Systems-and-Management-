/** The invoices a payment names in its text, such as "INV-1001", each once. */
export function invoiceNumbersIn(text: string): number[] {
  const matches = [...text.matchAll(/(?<![\p{L}\p{N}])INV[ –-]?(\d{1,9})(?!\d)/giu)];
  return Array.from(new Set(matches.map((m) => Number(m[1]))));
}
