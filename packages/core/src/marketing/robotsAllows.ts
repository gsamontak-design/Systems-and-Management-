import type { RobotsRule } from './robotsRules.js';

/** Whether a rule fits, without a regular expression: one with many * would make that slow. */
function fits(pattern: string, path: string): boolean {
  const ends = pattern.endsWith('$');
  const parts = (ends ? pattern.slice(0, -1) : pattern).split('*');
  const first = parts.shift() ?? '';
  if (!path.startsWith(first)) return false;
  let at = first.length;
  const last = ends ? parts.pop() : undefined;
  for (const part of parts) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  if (!ends) return true;
  if (last === undefined) return path.length === at;
  return path.endsWith(last) && path.length - last.length >= at;
}

/** The longest rule that fits decides; allow wins a tie, and without a rule all is open. */
export function robotsAllows(rules: readonly RobotsRule[], path: string): boolean {
  let best: RobotsRule | null = null;
  for (const r of rules) {
    if (!fits(r.path, path)) continue;
    if (
      best === null ||
      r.path.length > best.path.length ||
      (r.path.length === best.path.length && r.allow)
    ) {
      best = r;
    }
  }
  return best?.allow ?? true;
}
