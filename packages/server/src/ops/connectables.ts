import { listConnectables } from '@sam/core';
import type { Operation } from '../opkit.js';

/** Everything SAM can connect to, and what is on. */
export const connectableOps: Record<string, Operation> = {
  connectables: { permission: 'configure', reads: true, run: (c) => listConnectables(c) },
};
