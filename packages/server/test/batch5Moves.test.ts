import { expect, it } from 'vitest';
import { owner, teammate } from './kit.js';

const files = [
  {
    name: 'subscribed_members_export.csv',
    csv: 'Email Address,First Name,OPTIN_TIME\nann@moved.example,Ann,2022-01-02 10:00:00\n',
  },
];

it('moves in after a look, and takes it back', async () => {
  const { ctx, ok, call, base } = await owner();
  const move = { source: 'mailchimp', files };
  expect(await ok('moveIn', { ...move, dryRun: true })).toMatchObject({ id: null, subscribed: 1 });
  expect(await ok('moves')).toEqual([]);
  const { id } = await ok<{ id: string }>('moveIn', move);
  expect(await ok('moves')).toMatchObject([{ id, by: 'Sam', undoneAt: null }]);
  expect((await call('moveIn', { source: 'other', files })).status).toBe(400);
  const staff = await teammate(ctx, base, 'staff');
  for (const op of ['moves', 'moveIn', 'undoMove'])
    expect(await staff(op, { ...move, id })).toBe(403);
  expect(await ok('undoMove', { id })).toEqual({ removed: 1, kept: 0 });
  // More than an ordinary request may hold.
  const big = `${files[0]?.csv ?? ''}${'x@y.example,Bo,\n'.repeat(120_000)}`;
  expect(
    (await call('moveIn', { source: 'hubspot', files: [{ name: 'b', csv: big }] })).status,
  ).toBe(400);
});
