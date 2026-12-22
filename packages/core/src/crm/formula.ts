import { SamError } from '../errors.js';
import { workdaysBetween } from '../util/workdays.js';

/** Works out a calculated field from its inputs; null when one is missing or it can't be done. */
type Calc = (
  input: (key: string) => number | null,
  date: (key: string) => string | null,
) => number | null;

export interface Formula {
  /** The fields it uses, each once. */
  fields: string[];
  /** Those of them used as dates, in days({from}, {to}) or workdays({from}, {to}). */
  dates: string[];
  run: (input: Parameters<Calc>[0], date?: Parameters<Calc>[1]) => number | null;
}

const TOKEN =
  /\s*(?:(\d+(?:\.\d+)?|\.\d+)|\{\s*([a-z][a-z0-9_]*)\s*\}|(workdays|days)\b|([-+*/(),]))/y;

/** The days from one date to another; workdays leaves out Saturdays and Sundays. */
const BETWEEN: Record<string, (from: string, to: string) => number> = {
  days: (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000),
  workdays: workdaysBetween,
};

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
    else tokens.push({ op: m[3] ?? m[4] ?? '' });
  }
  return tokens;
}

/**
 * Reads a formula such as "{seats} * ({price} - 5)": numbers, {fields}, + - * / and
 * parentheses, and the days between two dates: "workdays({start}, {end}) * 8". It is parsed,
 * never run as code.
 */
export function parseFormula(text: string): Formula {
  const tokens = tokenize(text);
  const fields = new Set<string>();
  const dates = new Set<string>();
  let at = 0;
  const takeOp = (...ops: string[]): string | null => {
    const t = tokens[at];
    if (t === undefined || !('op' in t) || !ops.includes(t.op)) return null;
    at++;
    return t.op;
  };
  const both =
    (a: Calc, b: Calc, f: (x: number, y: number) => number): Calc =>
    (input, date) => {
      const x = a(input, date);
      const y = b(input, date);
      return x === null || y === null ? null : f(x, y);
    };
  const dateField = (after: string): string => {
    const t = tokens[at++];
    if (t === undefined || !('field' in t) || takeOp(after) === null) {
      throw bad('days and workdays need two date fields, like workdays({start}, {end})');
    }
    fields.add(t.field);
    dates.add(t.field);
    return t.field;
  };
  const value = (): Calc => {
    const between = BETWEEN[takeOp('days', 'workdays') ?? ''];
    if (between !== undefined) {
      if (takeOp('(') === null) throw bad('a "(" is missing after days or workdays');
      const from = dateField(',');
      const to = dateField(')');
      return (_, date) => {
        const a = date(from);
        const b = date(to);
        return a === null || b === null ? null : between(a, b);
      };
    }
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
    dates: [...dates],
    run: (input, date = () => null) => {
      const n = calc(input, date);
      // 15 digits hides binary rounding (0.1 + 0.2 is 0.3); dividing by zero gives no value.
      return n === null || !Number.isFinite(n) ? null : Number(n.toPrecision(15));
    },
  };
}
