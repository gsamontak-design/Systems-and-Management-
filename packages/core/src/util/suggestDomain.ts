/** Whether one edit (add, remove or change a character, or swap two neighbours) turns a into b. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  const restA = a.slice(i);
  const restB = b.slice(i);
  if (a.length > b.length) return restA === `${a.charAt(i)}${restB}`;
  if (a.length < b.length) return `${b.charAt(i)}${restA}` === restB;
  if (restA.slice(1) === restB.slice(1)) return true;
  return restA === `${restB.charAt(1)}${restB.charAt(0)}${restB.slice(2)}`;
}

/** The well-known email domain a mistyped one was meant to be, or null. */
export function suggestDomain(domain: string, known: readonly string[]): string | null {
  if (known.includes(domain)) return null;
  return known.find((k) => oneEditApart(domain, k)) ?? null;
}
