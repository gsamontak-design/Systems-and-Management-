import { listMoves, moveIn, undoMove } from '@sam/core';
import { as, str, type Operation } from '../opkit.js';

/** Moving in from another program with the files it exports. */
export const moveOps: Record<string, Operation> = {
  moves: { permission: 'configure', reads: true, run: (c) => listMoves(c) },
  moveIn: { permission: 'configure', run: (c, a) => moveIn(c, as(a)) },
  undoMove: { permission: 'configure', run: (c, a) => undoMove(c, str(a, 'id')) },
};
