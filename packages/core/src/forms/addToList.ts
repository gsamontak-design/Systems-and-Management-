/** Adds answers to a comma-separated list, leaving out the ones already there. */
export function addToList(current: string, answers: readonly string[]): string {
  const list = new Set(
    current
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const added: string[] = [];
  for (const a of answers) {
    const trimmed = a.trim();
    if (!trimmed || list.has(trimmed.toLowerCase())) continue;
    list.add(trimmed.toLowerCase());
    added.push(trimmed);
  }
  if (added.length === 0) return current;
  const result = [...added].join(', ');
  return current.trim() ? `${current}, ${result}` : result;
}
