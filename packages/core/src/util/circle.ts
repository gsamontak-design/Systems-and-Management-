/**
 * Whether adding "`task` waits for `waitsFor`" would lead back to `task`, so that nothing in
 * the circle could ever start. Each pair [x, y] means "x waits for y".
 */
export function makesCircle(
  waits: readonly (readonly [string, string])[],
  task: string,
  waitsFor: string,
): boolean {
  const map = new Map<string, string[]>();
  for (const [x, y] of waits) {
    const list = map.get(x);
    if (list === undefined) map.set(x, [y]);
    else list.push(y);
  }
  const stack = [waitsFor];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === task) return true;
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const next of map.get(current) ?? []) stack.push(next);
  }
  return false;
}
