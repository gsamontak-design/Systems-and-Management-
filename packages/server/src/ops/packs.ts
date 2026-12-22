import { addPack, listPacks, removePack } from '@sam/core';
import { str, type Operation } from '../opkit.js';

/** Starter packs for different trades. */
export const packOps: Record<string, Operation> = {
  starterPacks: {
    permission: 'configure',
    reads: true,
    run: (c) => listPacks(c),
  },
  addStarterPack: {
    permission: 'configure',
    run: (c, a, { registry }) => addPack(c, registry, str(a, 'id')),
  },
  removeStarterPack: { permission: 'configure', run: (c, a) => removePack(c, str(a, 'id')) },
};
