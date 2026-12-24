import ts from 'typescript';

/**
 * Finds SAM's own words in a screen's source, so they can be looked up in another language as
 * they are drawn. Screens keep being written in plain English; nothing in them changes.
 *
 * Only what is written out in the source counts: text between tags, and quoted text that is
 * shown (a label, a title, either side of "a ? b : c"). A value that comes from a variable is
 * never touched, so a customer called "Home" stays "Home" in every language.
 *
 * Text with something in the middle is one sentence with numbered places, "Remove {0} now?",
 * because other languages put the name somewhere else. "1 deal / 2 deals" (n === 1 ? a : b)
 * becomes one sentence with a count, because other languages have more forms or fewer.
 */

/** Things on a tag that people read. */
const SHOWN = new Set(
  `label title placeholder aria-label alt what hint submit confirm empty text about note help
   description heading add doing done message all`.split(/\s+/),
);
/** Tags whose text is a value or code, not a sentence. */
const LEFT_ALONE = new Set(['code', 'pre', 'kbd', 'style']);

export interface Found {
  /** The English sentence; for a count, the one for many. */
  key: string;
  /** The sentence for one, when it is about a count. */
  one?: string;
  line: number;
}

const hasWords = (s: string) => /\p{L}{2}/u.test(s.replace(/\{\d+\}/g, ''));

const NAMED: Record<string, string> = {
  nbsp: '\u00a0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  rsquo: '’',
  apos: "'",
};
const unescape = (s: string) => s.replace(/&(\w+);/g, (all, n: string) => NAMED[n] ?? all);

/** Text between tags as it shows: line breaks and the spaces around them fall away. */
function shownText(raw: string): string {
  const lines = raw.split('\n');
  const kept = lines
    .map((l, i) => {
      const start = i === 0 ? l : l.trimStart();
      return i === lines.length - 1 ? start : start.trimEnd();
    })
    .filter((l) => l !== '');
  return unescape(kept.join(' '));
}

const containsTag = (n: ts.Node): boolean =>
  ts.isJsxElement(n) ||
  ts.isJsxSelfClosingElement(n) ||
  ts.isJsxFragment(n) ||
  (ts.forEachChild(n, (c) => containsTag(c) || undefined) ?? false);

/** `n === 1 ? 'deal' : 'deals'`: what is counted and both words. */
function countOf(n: ts.Expression): { n: ts.Expression; one: string; many: string } | null {
  if (!ts.isConditionalExpression(n) || !ts.isBinaryExpression(n.condition)) return null;
  const { left, right, operatorToken } = n.condition;
  if (operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return null;
  if (!ts.isNumericLiteral(right) || right.text !== '1') return null;
  if (!ts.isStringLiteral(n.whenTrue) || !ts.isStringLiteral(n.whenFalse)) return null;
  return { n: left, one: n.whenTrue.text, many: n.whenFalse.text };
}

/** Looks like something to read, in a place where it can end up on screen. */
function isSentence(n: ts.Expression): boolean {
  const first = ts.isTemplateExpression(n)
    ? n.head.text
    : ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
      ? n.text
      : '';
  if (!/^(\p{Lu} ?\p{Ll}|AI \p{Ll})/u.test(first)) return false;
  const { parent } = n;
  if (ts.isPropertyAssignment(parent) && parent.name === n) return false;
  if (ts.isComputedPropertyName(parent) || ts.isElementAccessExpression(parent)) return false;
  if (ts.isImportDeclaration(parent) || ts.isLiteralTypeNode(parent)) return false;
  if (ts.isCaseClause(parent) || ts.isJsxAttribute(parent)) return false;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.getText() !== '??') return false;
  // What is sent to the server is kept there, so it stays as written.
  for (let p: ts.Node = parent; !ts.isSourceFile(p); p = p.parent) {
    if (ts.isFunctionLike(p) || ts.isJsxElement(p)) break;
    if (ts.isCallExpression(p) && /^(call|useLoad|fetch)$/.test(p.expression.getText()))
      return false;
  }
  return true;
}

type Part = string | ts.Expression | ts.JsxChild;

/** Rewrites one screen; `found` lists every sentence in it. */
export function findWords(
  source: string,
  file: string,
  options: { lists?: boolean } = {},
): { code: string; found: Found[] } {
  const kind = file.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.TSX;
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  const found: Found[] = [];
  const at = (n: ts.Node) => tree.getLineAndCharacterOfPosition(n.getStart()).line + 1;

  /** The source of a node with everything inside it rewritten. */
  function print(node: ts.Node): string {
    let out = '';
    let pos = node.pos;
    ts.forEachChild(node, (child) => {
      out += source.slice(pos, child.pos) + rewrite(child);
      pos = child.end;
    });
    return out + source.slice(pos, node.end);
  }

  /** A sentence made of text and values, as a call that looks it up. */
  function sentence(parts: Part[], node: ts.Node, tags: boolean): string | null {
    const values: string[] = [];
    let key = '';
    let one = '';
    let counted: string | null = null;
    for (const p of parts) {
      if (typeof p === 'string') {
        // Braces in the text itself would read as a place.
        if (/[{}]/.test(p)) return null;
        key += p;
        one += p;
        continue;
      }
      const inner = ts.isJsxExpression(p) ? p.expression : p;
      if (inner === undefined) continue;
      // {' '} and the like are part of the sentence.
      if (ts.isStringLiteral(inner)) {
        key += inner.text;
        one += inner.text;
        continue;
      }
      const count = ts.isExpression(inner) ? countOf(inner) : null;
      if (count !== null && counted === null) {
        counted = rewrite(count.n).trim();
        key += count.many;
        one += count.one;
        continue;
      }
      const place = `{${String(values.length)}}`;
      key += place;
      one += place;
      values.push(ts.isExpression(inner) ? drawn(inner) : rewrite(inner).trim());
    }
    if (!hasWords(key)) return null;
    // Spaces around it are for joining, not for translating.
    const [before = '', after = ''] = [/^\s+/.exec(key)?.[0], /\s+$/.exec(key)?.[0]];
    key = key.trim();
    one = one.trim();
    found.push({ key, line: at(node), ...(counted === null ? {} : { one }) });
    const list = values.map((v) => `, (${v})`).join('');
    const name = tags ? '__tx' : '__t';
    const call =
      counted === null
        ? `${name}(${JSON.stringify(key)}${list})`
        : `${name}n(${counted}, ${JSON.stringify(one)}, ${JSON.stringify(key)}${list})`;
    if (before === '' && after === '') return call;
    // Between tags the caller puts braces around it, and a sentence can hold tags.
    return tags
      ? `${JSON.stringify(before)}}{${call}}{${JSON.stringify(after)}`
      : `(${JSON.stringify(before)} + ${call} + ${JSON.stringify(after)})`;
  }

  /** An expression whose value is shown: its own quoted text is looked up. */
  function drawn(n: ts.Expression): string {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      return sentence([n.text], n, false) ?? print(n).trim();
    }
    if (ts.isTemplateExpression(n)) {
      const parts: Part[] = [n.head.text];
      for (const s of n.templateSpans) parts.push(s.expression, s.literal.text);
      return sentence(parts, n, false) ?? print(n).trim();
    }
    if (ts.isParenthesizedExpression(n)) return `(${drawn(n.expression)})`;
    if (ts.isConditionalExpression(n)) {
      return `${rewrite(n.condition).trim()} ? ${drawn(n.whenTrue)} : ${drawn(n.whenFalse)}`;
    }
    if (ts.isBinaryExpression(n)) {
      const kind = n.operatorToken.kind;
      const chooses =
        kind === ts.SyntaxKind.QuestionQuestionToken ||
        kind === ts.SyntaxKind.BarBarToken ||
        kind === ts.SyntaxKind.AmpersandAmpersandToken;
      if (chooses) {
        return `${rewrite(n.left).trim()} ${n.operatorToken.getText()} ${drawn(n.right)}`;
      }
    }
    return rewrite(n).trim();
  }

  /** What is between two tags, with each run of text and values as one sentence. */
  function children(node: ts.JsxElement | ts.JsxFragment): string {
    const kids = node.children;
    const isText = (k: ts.JsxChild | undefined) =>
      k !== undefined && ts.isJsxText(k) && hasWords(shownText(k.text));
    let first = kids.findIndex(isText);
    if (first === -1) return kids.map(rewrite).join('');
    let last = kids.length - 1;
    while (!isText(kids[last])) last -= 1;
    // A value right beside the text belongs to the sentence; a tag or an icon does not.
    const joins = (k: ts.JsxChild | undefined): boolean =>
      k !== undefined &&
      (ts.isJsxText(k)
        ? shownText(k.text) !== ''
        : ts.isJsxExpression(k) && k.expression !== undefined && !containsTag(k));
    while (joins(kids[first - 1])) first -= 1;
    while (joins(kids[last + 1])) last += 1;
    const run = kids.slice(first, last + 1);
    const parts = run.map((k): Part => (ts.isJsxText(k) ? shownText(k.text) : k));
    // Spaces at the ends sit outside the sentence.
    const edge = (s: Part | undefined, side: RegExp) =>
      typeof s === 'string' ? (side.exec(s)?.[0] ?? '') : '';
    const before = edge(parts[0], /^\s+/);
    const after = edge(parts.at(-1), /\s+$/);
    if (typeof parts[0] === 'string') parts[0] = parts[0].trimStart();
    const end = parts.at(-1);
    if (typeof end === 'string') parts[parts.length - 1] = end.trimEnd();
    const call = sentence(parts, run[0] ?? node, true);
    const middle =
      call === null
        ? run.map(rewrite).join('')
        : `${before === '' ? '' : `{${JSON.stringify(before)}}`}{${call}}${after === '' ? '' : `{${JSON.stringify(after)}}`}`;
    return (
      kids.slice(0, first).map(rewrite).join('') +
      middle +
      kids
        .slice(last + 1)
        .map(rewrite)
        .join('')
    );
  }

  function rewrite(node: ts.Node): string {
    if (ts.isJsxElement(node)) {
      const { openingElement: open, closingElement: close } = node;
      const tag = open.tagName.getText();
      const bare =
        tag === 'option' &&
        !open.attributes.properties.some(
          (p) => ts.isJsxSpreadAttribute(p) || p.name.getText() === 'value',
        );
      // An option without a value of its own sends its text, which must not change.
      if (bare || LEFT_ALONE.has(tag)) return source.slice(node.pos, node.end);
      return source.slice(node.pos, open.pos) + print(open) + children(node) + print(close);
    }
    if (ts.isJsxFragment(node)) {
      return print(node.openingFragment) + children(node) + print(node.closingFragment);
    }
    if (
      ts.isJsxExpression(node) &&
      node.expression !== undefined &&
      !ts.isJsxAttribute(node.parent)
    ) {
      return `{${drawn(node.expression)}}`;
    }
    if (ts.isJsxAttribute(node) && SHOWN.has(node.name.getText())) {
      const v = node.initializer;
      const name = source.slice(node.pos, node.name.end);
      if (v !== undefined && ts.isStringLiteral(v)) {
        const call = sentence([unescape(v.text)], v, false);
        if (call !== null) return `${name}={${call}}`;
      } else if (v !== undefined && ts.isJsxExpression(v) && v.expression !== undefined) {
        return `${name}={${drawn(v.expression)}}`;
      }
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'say') {
      // Asked for by hand, where a name from a list or the server is one of SAM's own.
      const [first] = node.arguments;
      if (first !== undefined && ts.isStringLiteral(first)) {
        found.push({ key: first.text, line: at(node) });
        return source.slice(node.pos, node.end);
      }
    }
    if (options.lists === true && ts.isExpression(node) && isSentence(node)) {
      return source.slice(node.pos, node.getStart()) + drawn(node);
    }
    return print(node);
  }

  return { code: print(tree), found };
}
