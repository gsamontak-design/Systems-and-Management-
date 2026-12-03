import { z } from 'zod';
import { SamError, type ActionRegistry, type Ctx, type Permission, type User } from '@sam/core';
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
    env: { user: User; options: AppOptions; registry: ActionRegistry },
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
