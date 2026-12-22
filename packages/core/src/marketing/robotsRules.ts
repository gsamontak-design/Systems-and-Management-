export interface RobotsRule {
  allow: boolean;
  path: string;
}

/** What a robots.txt says for one program (RFC 9309): its own groups, else those for everyone. */
export function robotsRules(
  text: string,
  agent: string,
): { rules: RobotsRule[]; delay: number | null } {
  const groups: { names: string[]; rules: RobotsRule[]; delay: number | null }[] = [];
  let naming = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const [, key = '', value = ''] = /^([^:]*):(.*)$/.exec(raw.replace(/#.*/, '')) ?? [];
    const what = key.trim().toLowerCase();
    const said = value.trim();
    if (what === 'user-agent') {
      if (!naming) groups.push({ names: [], rules: [], delay: null });
      groups.at(-1)?.names.push(said.toLowerCase());
      naming = true;
    } else if (what === 'allow' || what === 'disallow') {
      if (said !== '') groups.at(-1)?.rules.push({ allow: what === 'allow', path: said });
      naming = false;
    } else if (what === 'crawl-delay') {
      const group = groups.at(-1);
      if (group !== undefined && /^\d+(\.\d+)?$/.test(said)) group.delay ??= Number(said);
      naming = false;
    }
  }
  const of = (name: string) => groups.filter((g) => g.names.includes(name));
  const own = of(agent.toLowerCase());
  const used = own.length > 0 ? own : of('*');
  return {
    rules: used.flatMap((g) => g.rules),
    delay: used.find((g) => g.delay !== null)?.delay ?? null,
  };
}
