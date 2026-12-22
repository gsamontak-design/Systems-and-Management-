import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { owner, teammate } from './kit.js';

interface Line {
  id: string;
  path: string;
  on: boolean | null;
}

it('lists every connection once, with a screen that is there', async () => {
  const { ctx, ok, base } = await owner();
  const list = await ok<Line[]>('connectables');
  expect(new Set(list.map((l) => l.id)).size).toBe(list.length);
  const app = readFileSync(new URL('../../web/src/App.tsx', import.meta.url), 'utf8');
  for (const l of list) expect(app).toContain(`path: '${l.path}'`);
  // On a new SAM nothing is on.
  expect(list.filter((l) => l.on === true)).toEqual([]);
  // Every app automations can use, and nothing a line forgot.
  const apps = await ok<{ app: string }[]>('apps');
  for (const a of apps) expect(list.map((l) => l.id)).toContain(a.app);

  await ok('makeAddonKey', { name: 'Chrome' });
  await ok('saveApp', {
    app: 'slack',
    settings: { webhookUrl: 'https://hooks.slack.com/services/T/B/x' },
  });
  const after = await ok<Line[]>('connectables');
  expect(after.filter((l) => l.on === true).map((l) => l.id)).toEqual(['slack', 'browser-add-on']);
  expect(JSON.stringify(after)).not.toContain('hooks.slack.com');
  const staff = await teammate(ctx, base, 'staff');
  expect(await staff('connectables')).toBe(403);
});
