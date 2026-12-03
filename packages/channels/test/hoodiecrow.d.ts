declare module 'hoodiecrow-imap' {
  import type { AddressInfo } from 'node:net';

  interface StoredMessage {
    raw: string;
    uid?: number;
    flags?: string[];
    internaldate?: string | Date;
  }
  interface Options {
    storage?: Record<string, { uidvalidity?: number; messages?: StoredMessage[] }>;
    plugins?: string[];
    secureConnection?: boolean;
    credentials?: { key: string; cert: string };
  }
  interface Server {
    listen: (port: number, host: string, done: () => void) => void;
    close: (done: () => void) => void;
    address: () => AddressInfo;
  }
  export default function hoodiecrow(options?: Options): Server;
}
