/**
 * Measures the local AI on everyday requests: `npm run eval:ai` (needs Ollama running and
 * the model downloaded). Options: --model granite4.2:3b, --only id1,id2, --verbose.
 * SAM's own engine instead of Ollama: --engine <path to llama-server> --ai-dir <folder with
 * models/> (the model must be downloaded there).
 * --suite chat (requests typed in the chat), writing (emails, posts, replies, automation AI
 * steps and their guards) or all (the default).
 */
/* eslint-disable no-console -- a command-line report */
import {
  createCtx,
  createIdGenerator,
  createLocalEngine,
  createOllamaModel,
  migrateUp,
  migrations,
  openDatabase,
  runEvals,
  runWritingEvals,
} from '@sam/core';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const modelName = arg('model') ?? 'granite4.2:8b';
const only = arg('only')?.split(',');
const verbose = process.argv.includes('--verbose');
const suite = arg('suite') ?? 'all';
if (!['chat', 'writing', 'all'].includes(suite)) throw new Error('--suite is chat, writing or all');

const url = arg('url');
const enginePath = arg('engine');
const engine =
  enginePath === undefined
    ? null
    : createLocalEngine({ serverPath: enginePath, dir: arg('ai-dir') ?? '.', model: modelName });
const model =
  engine?.chatModel ??
  createOllamaModel({
    model: modelName,
    ...(url === undefined ? {} : { baseUrl: url }),
  });
const makeCtx = () => {
  const db = openDatabase(':memory:');
  migrateUp(db, migrations);
  return createCtx(db, { now: () => new Date('2026-12-03T10:00:00Z'), newId: createIdGenerator() });
};

console.log(`Evaluating ${modelName}${engine === null ? '' : ' on the built-in engine'}...`);
const line = (r: { passed: boolean; id: string; ms: number; problems: string[] }) =>
  `${r.passed ? 'PASS' : 'FAIL'} ${r.id} (${String(r.ms)} ms)${r.problems.length > 0 ? `: ${r.problems.join('; ')}` : ''}`;
const totals: { name: string; passed: number; total: number; ms: number }[] = [];

if (suite !== 'writing') {
  const { passed, total, results } = await runEvals(makeCtx, model, {
    ...(only === undefined ? {} : { only }),
    onResult: (r) => {
      console.log(line(r));
      if (verbose || !r.passed) {
        console.log(`     reply: ${r.answer?.reply.replace(/\s+/g, ' ').slice(0, 300) ?? '-'}`);
        for (const s of r.answer?.steps ?? []) {
          console.log(
            `     ${s.ok ? '+' : '!'} ${s.tool} ${JSON.stringify(s.args)} -> ${JSON.stringify(s.result).slice(0, 160)}`,
          );
        }
      }
    },
  });
  totals.push({ name: 'chat', passed, total, ms: results.reduce((sum, r) => sum + r.ms, 0) });
}

if (suite !== 'chat') {
  const { passed, total, results } = await runWritingEvals(makeCtx, model, {
    ...(only === undefined ? {} : { only }),
    onResult: (r) => {
      console.log(line(r));
      if (verbose || !r.passed)
        console.log(`     text: ${r.text.replace(/\s+/g, ' ').slice(0, 400)}`);
    },
  });
  totals.push({ name: 'writing', passed, total, ms: results.reduce((sum, r) => sum + r.ms, 0) });
}

console.log('');
for (const t of totals) {
  if (t.total === 0) continue;
  console.log(
    `${t.name}: ${String(t.passed)}/${String(t.total)} passed (${String(Math.round((t.passed / t.total) * 100))}%), average ${String(Math.round(t.ms / t.total))} ms`,
  );
}
await engine?.stop();
