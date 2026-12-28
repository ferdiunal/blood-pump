// The same measurement as ../src/benchmark.blood, with BullMQ on Node.js:
//   npm install bullmq && node benchmark.mjs [JOBS] [CONCURRENCY] [JOB_MS]
import { Queue, Worker } from 'bullmq';

const jobs = Number(process.argv[2] ?? 10_000);
const concurrency = Number(process.argv[3] ?? 50);
const jobMs = Number(process.argv[4] ?? 0);
const connection = { url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' };
const BATCH = 1_000;

const report = (what, started) => {
  const ms = Math.max(Math.round(performance.now() - started), 1);
  console.log(`${jobs} jobs ${what} in ${ms} ms, ${Math.floor((jobs * 1000) / ms)} per second`);
};

const queue = new Queue('benchmark-node', { connection });
await queue.obliterate({ force: true });

let started = performance.now();
for (let left = jobs; left > 0; left -= BATCH) {
  const batch = Array.from({ length: Math.min(left, BATCH) }, (_, i) => ({ name: 'work', data: i }));
  await queue.addBulk(batch);
}
report('added in bulk', started);

started = performance.now();
let done = 0;
await new Promise((finished) => {
  const worker = new Worker(
    'benchmark-node',
    async () => {
      if (jobMs > 0) await new Promise((resume) => setTimeout(resume, jobMs));
      // Closing waits for the job that asks for it, so do it after this one.
      if (++done === jobs) setTimeout(() => worker.close().then(finished), 0);
      return null;
    },
    { connection, concurrency, removeOnComplete: { count: 0 } },
  );
});
report(`${jobMs > 0 ? `of ${jobMs} ms ` : ''}processed with concurrency ${concurrency}`, started);

await queue.obliterate({ force: true });
await queue.close();
