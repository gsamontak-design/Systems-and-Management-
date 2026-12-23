import { createFirstOwner } from '../src/team/users.js';
import { saveSettings } from '../src/settings/settings.js';
import { initWorkspace } from '../src/config/workspace.js';
import { builtInActions } from '../src/workflows/actions.js';
export * from './batch3Calls.fakes.js';
import { makeCtx, tempDir } from './helpers.js';

/** Friday 4 December 2026 at 09:00, with an owner signed in. */
export function shop() {
  const base = makeCtx();
  base.advance(33 * 3_600_000);
  saveSettings(base, {
    businessName: 'Bloom',
    fromName: 'Bloom',
    fromEmail: 'hello@bloom.example',
    postalAddress: '1 Market St',
    timezone: 'Europe/London',
    defaultCurrency: 'GBP',
  });
  const owner = createFirstOwner(base, {
    email: 'sam@bloom.example',
    name: 'Sam',
    password: 'correct horse battery',
  });
  const ctx = { ...base, actor: { kind: 'user' as const, id: owner.id, name: owner.name } };
  return {
    ctx,
    owner,
    registry: builtInActions(),
    workspace: initWorkspace(tempDir('calls'), { name: 'Bloom' }),
  };
}
