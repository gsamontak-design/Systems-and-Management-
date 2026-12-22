import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';
import { publicAddresses } from './publicFetch.js';

/**
 * A small WebSocket client (RFC 6455): an outgoing connection that stays open while the other
 * side sends messages. Like publicFetch, it only reaches the public internet and connects to
 * exactly the addresses that were checked. Too big or broken messages end the connection.
 */
export const MAX_LIVE_MESSAGE = 64 * 1024;
const CONNECT_MS = 15_000;
const PING_MS = 30_000;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface LiveSocket {
  send: (text: string) => void;
  close: () => void;
}
export interface LiveHandlers {
  onText: (text: string) => void;
  /** Called once, when an open connection ends, with why in plain words. */
  onClose: (why: string) => void;
}
export interface LiveOptions {
  headers?: Record<string, string>;
  pingMs?: number;
  /** Checks where the address leads (tests replace it). */
  addresses?: (url: URL) => Promise<string[]>;
}

/** One frame to the server; what a client sends is always masked. */
function frame(op: number, data: Buffer): Buffer {
  const mask = randomBytes(4);
  const n = data.length;
  const head =
    n < 126
      ? Buffer.from([0x80 | op, 0x80 | n])
      : n < 65_536
        ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255])
        : null;
  if (head === null) throw new Error('The message to send is too long');
  return Buffer.concat([head, mask, data.map((b, i) => b ^ (mask[i % 4] ?? 0))]);
}

function converse(socket: Duplex, first: Buffer, on: LiveHandlers, pingMs: number): LiveSocket {
  let waiting = first;
  let parts: Buffer[] | null = null;
  let heard = true;
  let over = false;
  const end = (why: string) => {
    if (over) return;
    over = true;
    clearInterval(timer);
    if (socket.writable) socket.write(frame(8, Buffer.alloc(0)));
    socket.end();
    socket.destroy();
    on.onClose(why);
  };
  const timer = setInterval(() => {
    if (!heard) {
      end('The other side stopped answering');
      return;
    }
    heard = false;
    socket.write(frame(9, Buffer.alloc(0)));
  }, pingMs);
  timer.unref();

  const take = (fin: boolean, op: number, data: Buffer) => {
    if (op === 8) end('The other side ended the connection');
    else if (op === 9) socket.write(frame(10, data));
    else if (op === 1 || (op === 0 && parts !== null)) {
      parts = [...(op === 1 ? [] : (parts ?? [])), data];
      if (parts.reduce((n, p) => n + p.length, 0) > MAX_LIVE_MESSAGE) {
        end('A message was too big');
      } else if (fin) {
        const text = Buffer.concat(parts).toString('utf8');
        parts = null;
        on.onText(text);
      }
    } else if (op !== 10) end('It sent something SAM can not read');
  };

  /** Takes every whole frame out of what has arrived. */
  const read = () => {
    while (!over && waiting.length >= 2) {
      const a = waiting[0] ?? 0;
      const b = waiting[1] ?? 0;
      let size = b & 127;
      let at = 2;
      if (size === 126) {
        if (waiting.length < 4) return;
        size = waiting.readUInt16BE(2);
        at = 4;
      }
      // Reserved bits, a masked answer and 64-bit sizes are never right here.
      if ((a & 0x70) !== 0 || (b & 128) !== 0 || size === 127 || ((a & 8) !== 0 && size > 125)) {
        end(size === 127 ? 'A message was too big' : 'It sent something SAM can not read');
        return;
      }
      if (waiting.length < at + size) return;
      const data = waiting.subarray(at, at + size);
      waiting = waiting.subarray(at + size);
      take((a & 128) !== 0, a & 15, data);
    }
  };
  socket.on('data', (chunk: Buffer) => {
    heard = true;
    waiting = Buffer.concat([waiting, chunk]);
    read();
  });
  socket.on('error', () => {
    end('The connection broke');
  });
  socket.on('close', () => {
    end('The connection ended');
  });
  // After the caller has its answer, so a message that came along isn't missed.
  setImmediate(read);
  return {
    send: (text) => {
      if (!over) socket.write(frame(1, Buffer.from(text)));
    },
    close: () => {
      end('Closed');
    },
  };
}

/** Opens a ws:// or wss:// address. Rejects with why, in plain words, when that fails. */
export async function openLiveSocket(
  url: URL,
  on: LiveHandlers,
  options: LiveOptions = {},
): Promise<LiveSocket> {
  const addresses = await (options.addresses ?? publicAddresses)(url);
  const answers = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup: LookupFunction = (_host, o, done) => {
    if (o.all === true) done(null, answers);
    else done(null, answers[0]?.address ?? '', answers[0]?.family);
  };
  const key = randomBytes(16).toString('base64');
  const secure = url.protocol === 'wss:';
  const target = new URL(url);
  target.protocol = secure ? 'https:' : 'http:';
  return new Promise((resolve, reject) => {
    const req = (secure ? httpsRequest : httpRequest)(target, {
      agent: false,
      lookup,
      signal: AbortSignal.timeout(CONNECT_MS),
      headers: {
        ...options.headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
    });
    req.on('error', () => {
      reject(new Error('The address could not be reached'));
    });
    req.on('response', (res) => {
      res.destroy();
      reject(
        new Error(
          res.statusCode === 401 || res.statusCode === 403
            ? 'The other side refused the key'
            : `This address did not open a live connection (status ${String(res.statusCode)})`,
        ),
      );
    });
    req.on('upgrade', (res, socket, head) => {
      const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64');
      if (res.headers['sec-websocket-accept'] !== accept) {
        socket.destroy();
        reject(new Error('This address did not open a live connection'));
        return;
      }
      resolve(converse(socket, head, on, options.pingMs ?? PING_MS));
    });
    req.end();
  });
}
