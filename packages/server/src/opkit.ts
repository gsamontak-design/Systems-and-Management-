import { z } from 'zod';
import {
  getRelayConnection,
  SamError,
  type ActionRegistry,
  type ChatModel,
  type Ctx,
  type Permission,
  type SmsTransport,
  type User,
  type Workspace,
} from '@sam/core';
import type { AppOptions } from './api.js';

/** Small helpers shared by the app API's operations. */
export type Args = Record<string, unknown>;

export interface Operation {
  permission: Permission;
  /** Read-only operations are not written to the activity log. */
  reads?: boolean;
  run: (
    ctx: Ctx,
    a: Args,
    env: {
      user: User;
      options: AppOptions;
      registry: ActionRegistry;
      /** The address SAM is open at in this browser (checked against the page that asks). */
      origin?: string;
      /** The ordinary connection, for SAM's own log when someone sees only part of the records. */
      whole?: Ctx;
      /** Set when the screen asked to hear how it is going before the answer is ready. */
      progress?: (p: unknown) => void;
      /** Ends when the screen that asked is closed. */
      signal?: AbortSignal;
    },
  ) => unknown;
}

export function str(a: Args, key: string): string {
  const v = a[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw new SamError('VALIDATION', `"${key}" is needed`);
  }
  return v;
}

export function optStr(a: Args, key: string): string | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new SamError('VALIDATION', `"${key}" must be text`);
  return v;
}

export function bool(a: Args, key: string): boolean {
  const v = a[key];
  if (typeof v !== 'boolean') throw new SamError('VALIDATION', `"${key}" must be true or false`);
  return v;
}

export function obj(a: Args, key: string): Args {
  const v = a[key];
  if (v === undefined) return {};
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new SamError('VALIDATION', `"${key}" must be an object`);
  }
  return v as Args;
}

/** Core functions check their own input; this only shapes it for the call. */
export const as = (v: unknown): never => v as never;

/** Checks input that core does not check itself. */
export function checked<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw new SamError(
      'VALIDATION',
      `Invalid ${what}: ${r.error.issues.map((i) => `${i.path.join('.') || 'value'} ${i.message}`).join('; ')}`,
    );
  }
  return r.data;
}

export function num(a: Args, key: string): number {
  const v = a[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new SamError('VALIDATION', `"${key}" must be a number`);
  }
  return v;
}

export function optNum(a: Args, key: string): number | undefined {
  return a[key] === undefined || a[key] === null ? undefined : num(a, key);
}

/**
 * Sends a change to the website relay at once when it is connected. If the relay can't be
 * reached now, the change is still saved here and the background job sends it later, so
 * this only reports whether it is live yet.
 */
export async function goLive(c: Ctx, push: (c: Ctx) => Promise<unknown>): Promise<boolean> {
  if (getRelayConnection(c) === null) return false;
  try {
    await push(c);
    return true;
  } catch {
    return false;
  }
}

/** The open workspace folder; only the running SAM app has one. */
export function workspaceOf(options: AppOptions, what = 'Backups can only be made'): Workspace {
  if (options.workspace === undefined) {
    throw new SamError('CONFLICT', `${what} in the SAM app`);
  }
  return options.workspace;
}

/** The connection texts go out by, or a plain error while there is none. */
export function smsOf(options: AppOptions): SmsTransport {
  if (options.channels?.sms === undefined) {
    throw new SamError('CONFLICT', 'Connect Twilio in Settings > Connections first');
  }
  return options.channels.sms;
}

/** The local AI, or a plain error while there is none. */
export function modelOf(options: AppOptions): ChatModel {
  if (options.model === undefined || options.model === null) {
    throw new SamError('CONFLICT', 'The local AI is not set up yet');
  }
  return options.model;
}

/** An operation's answer that is sent as a file download instead of JSON. */
export class Download {
  constructor(
    readonly name: string,
    readonly bytes: Buffer,
  ) {}
}

/** How the app reaches the internet; tests give their own. */
export const network = (options: { fetch?: typeof fetch }) =>
  options.fetch === undefined ? {} : { fetch: options.fetch };
