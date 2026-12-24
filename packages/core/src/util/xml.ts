import { SamError } from '../errors.js';

/** One element. Names lose their prefix: banks write "ns2:Ntry" as well as "Ntry". */
export interface XmlNode {
  name: string;
  attributes: Record<string, string>;
  text: string;
  children: XmlNode[];
}

const bad = () =>
  new SamError('VALIDATION', 'This file is broken or cut off, so SAM can’t read it');
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Puts back the five letters XML writes in code, and numbered ones. There are no others. */
export const xmlText = (t: string): string =>
  t.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w+));/gi, (all, d?: string, h?: string, n?: string) => {
    const code = d !== undefined ? Number(d) : h !== undefined ? parseInt(h, 16) : null;
    if (code !== null) return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return NAMED[n ?? ''] ?? all;
  }); // prettier-ignore

/**
 * Reads a data file in XML. A document type is refused, and with it every way such a file has to
 * make its reader open other files or addresses, or to grow without end.
 */
export function readXml(text: string): XmlNode {
  if (/<!(DOCTYPE|ENTITY)/i.test(text)) {
    throw new SamError('VALIDATION', 'This file has parts SAM doesn’t open, to keep you safe');
  }
  const root: XmlNode = { name: '', attributes: {}, text: '', children: [] };
  const open = [root];
  const parts =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w.:-]+)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|</g;
  for (const m of text.matchAll(parts)) {
    const top = open.at(-1) ?? root;
    if (m[0] === '<') throw bad();
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += xmlText(m[6]);
    else if (m[3] !== undefined) {
      const name = m[3].slice(m[3].indexOf(':') + 1);
      if (m[2] === '/') {
        if (open.length < 2 || top.name !== name) throw bad();
        open.pop();
        continue;
      }
      const attributes = Object.fromEntries(
        [...(m[4] ?? '').matchAll(/([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [
          a[1] ?? '',
          xmlText(a[2] ?? a[3] ?? ''),
        ]),
      );
      const node: XmlNode = { name, attributes, text: '', children: [] };
      top.children.push(node);
      if (m[5] !== '/') open.push(node);
      if (open.length > 100) throw bad();
    }
  }
  const [first] = root.children;
  if (open.length !== 1 || first === undefined) throw bad();
  return first;
}

/** Every element at a path below this one, like "NtryDtls/TxDtls". */
export const all = (n: XmlNode, path: string): XmlNode[] =>
  path
    .split('/')
    .reduce<XmlNode[]>(
      (at, name) => at.flatMap((x) => x.children.filter((c) => c.name === name)),
      [n],
    );

/** The text of the first element at a path; '' when there is none. */
export const textAt = (n: XmlNode, path: string): string => all(n, path)[0]?.text.trim() ?? '';
