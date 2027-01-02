import { AsyncLocalStorage } from 'node:async_hooks';
import { Socket } from 'node:net';

/**
 * The one gate everything that leaves this computer goes through. Every connection Node makes
 * (web requests, email, other programs' libraries too) starts with Socket.connect, so watching
 * that sees code that forgot to ask as well. Connections inside this computer are not counted.
 */
export interface WayOut {
  host: string;
  port: number;
  /** Why, when the code that asked said so. */
  reason: string | null;
  /** It carries something for or from an AI outside this computer. */
  ai: boolean;
  /** Since the last time this connection was reported. */
  opened: boolean;
  sent: number;
  received: number;
}
type Listener = (way: WayOut) => void;

const why = new AsyncLocalStorage<{ reason: string; ai: boolean }>();
/** Says why everything `work` sends out goes out. */
export const forReason = <T>(reason: string, work: () => T, ai = false): T =>
  why.run({ reason, ai }, work);
/** The same for what goes to an AI, or comes from the web for SAM's own. */
export const forOutsideAi = <T>(reason: string, work: () => T): T => forReason(reason, work, true);

const listeners = new Set<Listener>();
const open = new Map<Socket, { way: WayOut; sent: number; received: number }>();

const INSIDE = /^(localhost|127\.\d+\.\d+\.\d+|::1|0\.0\.0\.0|::|::ffff:127\.\d+\.\d+\.\d+)$/i;
const tell = (way: WayOut) => {
  for (const l of listeners) l(way);
};

/** Reports how much each open connection carried since the last time. */
export function countOpen(): void {
  for (const [socket, o] of open) {
    const sent = socket.bytesWritten - o.sent;
    const received = socket.bytesRead - o.received;
    if (sent <= 0 && received <= 0) continue;
    o.sent += sent;
    o.received += received;
    tell({ ...o.way, opened: false, sent, received });
  }
}

/** Something that leaves without a connection of SAM's own, such as a program SAM starts. */
export function noteWayOut(host: string, reason: string, ai = false): void {
  tell({ host, port: 0, reason, ai, opened: true, sent: 0, received: 0 });
}

function target(args: unknown[]): { host: string; port: number } | null {
  // Node's own modules hand the arguments on as one list.
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (typeof first === 'object' && first !== null) {
    const o = first as { host?: string; port?: number | string; path?: string };
    // A path is a pipe inside this computer, unless it comes with a port (a request's path).
    if (o.port === undefined) return null;
    return { host: o.host ?? 'localhost', port: Number(o.port) };
  }
  if (!/^\d+$/.test(String(first))) return null;
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) };
}

let watching = false;
function watch(): void {
  if (watching) return;
  watching = true;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own socket below
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
    const to = listeners.size === 0 ? null : target(args);
    if (to !== null && !INSIDE.test(to.host)) {
      const way = { ...to, reason: null, ai: false, ...why.getStore(), opened: true };
      const o = { way: { ...way, sent: 0, received: 0 }, sent: 0, received: 0 };
      tell(o.way);
      open.set(this, o);
      this.once('close', () => {
        countOpen();
        open.delete(this);
      });
    }
    return connect.apply(this, args);
  };
}

/** Hears of everything that goes out from now on. Returns how to stop listening. */
export function onWayOut(listener: Listener): () => void {
  watch();
  listeners.add(listener);
  return () => {
    countOpen();
    listeners.delete(listener);
  };
}
