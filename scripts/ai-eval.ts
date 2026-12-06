/**
 * Measures the local AI on everyday requests: `npm run eval:ai` (needs Ollama running and
 * the model downloaded). Options: --model granite4.2:3b, --only id1,id2, --verbose.
 * SAM's own engine instead of Ollama: --engine <path to llama-server> --ai-dir <folder with
 * models/> (the model must be downloaded there).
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
} from '@sam/core';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
};
const modelName = arg('model') ?? 'granite4.2:8b';
const only = arg('only')?.split(',');
const verbose = process.argv.includes('--verbose');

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
await engine?.stop();
