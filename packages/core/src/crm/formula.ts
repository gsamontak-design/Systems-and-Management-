import { SamError } from '../errors.js';

/** Works out a calculated field from its inputs; null when one is missing or it can't be done. */
type Calc = (input: (key: string) => number | null) => number | null;

export interface Formula {
  /** The fields it uses, each once. */
  fields: string[];
  run: Calc;
}

const TOKEN = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|\{\s*([a-z][a-z0-9_]*)\s*\}|([-+*/()]))/y;

type Token = { number: number } | { field: string } | { op: string };

const bad = (message: string) =>
  new SamError('VALIDATION', `The formula doesn't work: ${message}`, {
    details: { issues: [{ path: 'formula', message }] },
  });

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const from = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (m === null) throw bad(`SAM can't read "${text.slice(from).trim().slice(0, 20)}"`);
    if (m[1] !== undefined) tokens.push({ number: Number(m[1]) });
    else if (m[2] !== undefined) tokens.push({ field: m[2] });
    else tokens.push({ op: m[3] ?? '' });
  }
  return tokens;
}

/**
 * Reads a formula such as "{seats} * ({price} - 5)": numbers, {fields}, + - * / and
 * parentheses. It is parsed, never run as code.
 */
export function parseFormula(text: string): Formula {
  const tokens = tokenize(text);
  const fields = new Set<string>();
  let at = 0;
  const takeOp = (...ops: string[]): string | null => {
    const t = tokens[at];
    if (t === undefined || !('op' in t) || !ops.includes(t.op)) return null;
    at++;
    return t.op;
  };
  const both =
    (a: Calc, b: Calc, f: (x: number, y: number) => number): Calc =>
    (input) => {
      const x = a(input);
      const y = b(input);
      return x === null || y === null ? null : f(x, y);
    };
  const value = (): Calc => {
    if (takeOp('-') !== null)
      return both(
        () => 0,
        value(),
        (x, y) => x - y,
      );
    if (takeOp('(') !== null) {
      const inner = sum();
      if (takeOp(')') === null) throw bad('a ")" is missing');
      return inner;
    }
    const t = tokens[at++];
    if (t === undefined) throw bad('it stops too early');
    if ('op' in t) throw bad(`"${t.op}" is in the wrong place`);
    if ('number' in t) return () => t.number;
    fields.add(t.field);
    return (input) => input(t.field);
  };
  const product = (): Calc => {
    let left = value();
    for (let op = takeOp('*', '/'); op !== null; op = takeOp('*', '/')) {
      left = both(left, value(), op === '*' ? (x, y) => x * y : (x, y) => x / y);
    }
    return left;
  };
  const sum = (): Calc => {
    let left = product();
    for (let op = takeOp('+', '-'); op !== null; op = takeOp('+', '-')) {
      left = both(left, product(), op === '+' ? (x, y) => x + y : (x, y) => x - y);
    }
    return left;
  };
  const calc = sum();
  if (at < tokens.length) throw bad('there is a + - * or / missing between two parts');
  return {
    fields: [...fields],
    run: (input) => {
      const n = calc(input);
      // 15 digits hides binary rounding (0.1 + 0.2 is 0.3); dividing by zero gives no value.
      return n === null || !Number.isFinite(n) ? null : Number(n.toPrecision(15));
    },
  };
}
