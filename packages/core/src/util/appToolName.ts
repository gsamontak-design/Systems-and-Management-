const clean = (text: string, instead: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || instead;

/** A name the AI can call another app's tool by: letters, digits and _, not used yet. */
export function appToolName(app: string, tool: string, taken: ReadonlySet<string>): string {
  const base = `${clean(app, 'app').slice(0, 20)}_${clean(tool, 'tool')}`.slice(0, 56);
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}_${String(n)}`;
  return name;
}
