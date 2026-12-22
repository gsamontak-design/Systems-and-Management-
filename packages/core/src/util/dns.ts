import type { MxRecord } from 'node:dns';
import { Resolver } from 'node:dns/promises';

/** The few DNS questions SAM asks (tests answer them without the internet). */
export interface Dns {
  resolveTxt: (name: string) => Promise<string[][]>;
  resolveMx: (name: string) => Promise<MxRecord[]>;
  resolve4: (name: string) => Promise<string[]>;
  resolve6: (name: string) => Promise<string[]>;
}

export const systemDns = (): Dns => new Resolver({ timeout: 3000, tries: 2 });

/** What DNS says: the records, an empty list when there are none, or null when it didn't answer. */
export async function records<T>(question: Promise<T[]>): Promise<T[] | null> {
  try {
    return await question;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === 'ENOTFOUND' || code === 'ENODATA' ? [] : null;
  }
}
