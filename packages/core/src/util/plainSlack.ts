const SIGNS: Record<string, string> = { lt: '<', gt: '>', amp: '&' };

/** The words a person typed, from Slack's own markup: "<@U1>" goes, "<url|label>" becomes the label. */
export function plainSlack(text: string): string {
  return text
    .replace(/<([^<>]+)>/g, (_, inside: string) => {
      const bar = inside.indexOf('|');
      if (bar !== -1) return inside.slice(bar + 1);
      return /^[@!#]/.test(inside) ? '' : inside.replace(/^mailto:/, '');
    })
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&(lt|gt|amp);/g, (whole, name: string) => SIGNS[name] ?? whole);
}
