/**
 * Measures the local AI on everyday requests: `npm run eval:ai` (needs Ollama running and
 * the model downloaded). Options: --model granite4.2:3b, --only id1,id2, --verbose.
 */
/* eslint-disable no-console -- a command-line report */
import {
  createCtx,
  createIdGenerator,
  createOllamaModel,
  migrateUp,
  migrations,
  openDatabase,
  runEvals,
} from '@sam/core';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const modelName = arg('model') ?? 'granite4.2:8b';
const only = arg('only')?.split(',');
const verbose = process.argv.includes('--verbose');

const url = arg('url');
const model = createOllamaModel({
  model: modelName,
  ...(url === undefined ? {} : { baseUrl: url }),
});
const makeCtx = () => {
  const db = openDatabase(':memory:');
  migrateUp(db, migrations);
  return createCtx(db, { now: () => new Date('2026-12-03T10:00:00Z'), newId: createIdGenerator() });
};

console.log(`Evaluating ${modelName}...`);
const { passed, total, results } = await runEvals(makeCtx, model, {
  ...(only === undefined ? {} : { only }),
  onResult: (r) => {
    console.log(
      `${r.passed ? 'PASS' : 'FAIL'} ${r.id} (${String(r.ms)} ms)${r.problems.length > 0 ? `: ${r.problems.join('; ')}` : ''}`,
    );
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
const ms = results.reduce((sum, r) => sum + r.ms, 0);
console.log(
  `\n${String(passed)}/${String(total)} passed (${String(Math.round((passed / total) * 100))}%), average ${String(Math.round(ms / total))} ms`,
);
