/**
 * Puts SAM's server, its MCP connector and its screens into one folder that runs with just a
 * Node binary: `node scripts/bundle-app.ts <out-folder>` after `npm run build`.
 * Everything is bundled into two files except better-sqlite3, whose native part is copied.
 */
/* eslint-disable no-console -- a command-line tool */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'dist-app'));

for (const need of [
  'packages/server/dist/main.js',
  'packages/mcp/dist/main.js',
  'packages/relay/dist/worker.js',
  'packages/web/dist/index.html',
]) {
  if (!existsSync(join(root, need))) {
    console.error(`${need} is missing: run npm run build first.`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// Bundled CommonJS packages (nodemailer, imapflow...) call require(), so give them one.
const banner =
  "import { createRequire as __samRequire } from 'node:module';\nconst require = __samRequire(import.meta.url);";

for (const [name, entry] of [
  ['server', 'packages/server/dist/main.js'],
  ['mcp', 'packages/mcp/dist/main.js'],
] as const) {
  await build({
    input: join(root, entry),
    platform: 'node',
    external: ['better-sqlite3'],
    logLevel: 'warn',
    output: { file: join(out, `${name}.mjs`), format: 'esm', banner, minify: false },
  });
}

// The relay, as the one file Cloudflare takes: the owner puts it online (Settings > Phones and other computers).
await build({
  input: join(root, 'packages/relay/dist/worker.js'),
  platform: 'browser',
  logLevel: 'warn',
  output: { file: join(out, 'sam-relay.js'), format: 'esm', minify: false },
});

cpSync(join(root, 'packages/web/dist'), join(out, 'web'), { recursive: true });

// better-sqlite3: its JavaScript and the ready-made native files for Macs.
const sqlite = join(root, 'node_modules/better-sqlite3');
const target = join(out, 'node_modules/better-sqlite3');
mkdirSync(join(target, 'prebuilds'), { recursive: true });
cpSync(join(sqlite, 'lib'), join(target, 'lib'), { recursive: true });
cpSync(join(sqlite, 'package.json'), join(target, 'package.json'));
cpSync(join(sqlite, 'LICENSE'), join(target, 'LICENSE'));
for (const file of ['darwin-arm64.node', 'darwin-x64.node', 'linux-x64.node', 'linux-arm64.node']) {
  const from = join(sqlite, 'prebuilds', file);
  if (existsSync(from)) cpSync(from, join(target, 'prebuilds', file));
}
writeFileSync(join(out, 'package.json'), `${JSON.stringify({ type: 'module', private: true })}\n`);
console.log(`SAM bundled into ${out}`);
