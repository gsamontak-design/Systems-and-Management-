/** Words that say nothing about what a job is about. */
const COMMON = new Set(
  'about when with from that this them they their your have what which someone every customer customers contact contacts'.split(
    ' ',
  ),
);

/** A word without its ending, so "invoices" and "invoice", "chasing" and "chased" meet. */
function stem(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  const ending = ['ing', 'ed', 'es', 's'].find(
    (e) => word.endsWith(e) && word.length - e.length >= 3,
  );
  const bare = ending === undefined ? word : word.slice(0, -ending.length);
  return bare.endsWith('e') ? bare.slice(0, -1) : bare;
}

const stems = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((w) => w.length >= 4 && !COMMON.has(w))
      .map(stem),
  );

/** Whether a request is about what a skill is for: they share two words, or its only one. */
export function skillFits(request: string, useWhen: string): boolean {
  const asked = stems(request);
  const about = [...stems(useWhen)];
  const shared = about.filter((w) => asked.has(w)).length;
  return shared >= Math.min(2, Math.max(1, about.length));
}
