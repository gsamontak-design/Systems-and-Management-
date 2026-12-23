import { createUser, listUsers, saveSettings, type User } from '../src/index.js';
import type { TestCtx } from './helpers.js';

/** Business details and an owner, for tests that send documents. Returns the owner. */
export function ensureOwnerCtx(ctx: TestCtx): User {
  const found = listUsers(ctx)[0];
  if (found !== undefined) return found;
  saveSettings(ctx, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hi@bloom.example',
    postalAddress: '1 High Street',
    publicBaseUrl: 'https://bloom.example',
    defaultCurrency: 'GBP',
  });
  return createUser(ctx, {
    name: 'Sam',
    email: 'sam@bloom.example',
    password: 'correct horse battery',
    role: 'owner',
  });
}
