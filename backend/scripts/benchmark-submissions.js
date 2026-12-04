/**
 * Submission-pipeline benchmark + worker-crash/replay validation.
 *
 * Publishes N jobs straight through the Postgres job store + RabbitMQ,
 * consumes them with the real message handler (fast fake evaluator, so
 * this measures OUR pipeline, not the external judge), and reports
 * throughput, final job states, and duplicate-evaluation count.
 * With CRASH_TEST=1 it additionally abandons a claimed job mid-flight
 * (no succeed/fail written) and verifies stale-claim recovery completes it.
 *
 * Usage:
 *   POSTGRES_ENABLED=true PGPASSWORD=... RABBITMQ_ENABLED=true \
 *   BENCH_JOBS=3000 node scripts/benchmark-submissions.js
 */
import env from "../config/env.js";
import { createPostgresPool, initPostgresSchema } from "../config/postgres.js";
import { connectRabbit, QUEUES, createPublisher } from "../queue/rabbitmq.js";
import { createJobStore } from "../services/jobStore.js";
import { createMessageHandler } from "../workers/evaluationWorker.js";

const totalJobs = Number(process.env.BENCH_JOBS || 500);
const crashTest = process.env.CRASH_TEST === "1";

const run = async () => {
  const pool = createPostgresPool();
  await initPostgresSchema(pool);
  await pool.query("TRUNCATE submission_jobs");
  const jobStore = createJobStore({ pool, maxAttempts: env.maxJobAttempts });
  const { connection, channel } = await connectRabbit();
  await channel.purgeQueue(QUEUES.main).catch(() => {});
  const publisher = createPublisher({ channel });

  let evaluations = 0;
  const evaluator = {
    evaluateSubmission: async () => {
      evaluations += 1;
      return { passedCount: 2, totalCount: 2, allPassed: true, results: [] };
    },
  };
  let handled = 0;
  const handle = createMessageHandler({
    jobStore,
    evaluator,
    publishToRetry: async (raw) => channel.sendToQueue(QUEUES.retry, raw, { persistent: true }),
    publishToDlq: async (raw) => channel.sendToQueue(QUEUES.dlq, raw, { persistent: true }),
  });

  const startedAt = Date.now();
  const done = new Promise((resolve) => {
    channel.consume(QUEUES.main, async (msg) => {
      if (!msg) return;
      await handle({ content: msg.content, raw: msg.content });
      channel.ack(msg);
      handled += 1;
      if (handled >= totalJobs) resolve();
    });
  });

  const jobs = [];
  for (let i = 0; i < totalJobs; i += 1) {
    const { job } = await jobStore.createJob({
      studentId: `bench-student-${i % 100}`,
      roomId: "bench-room",
      language: "Python",
      // unique per job — identical payloads would (correctly) dedupe by
      // idempotency hash into a single job
      idempotencyKey: `bench-${i}-${Date.now()}`,
      payload: { code: `print(42)  # submission ${i}`, language: "Python", testCases: [{ input: "", expectedOutput: "42" }] },
    });
    jobs.push(job);
    await publisher.publishJob(job);
  }
  // duplicate delivery of the first 50 jobs (simulates broker redelivery)
  for (let i = 0; i < Math.min(50, jobs.length); i += 1) await publisher.publishJob(jobs[i]);

  await done;
  const elapsedSec = (Date.now() - startedAt) / 1000;
  const counts = await jobStore.countByStatus();

  let crashRecovery = null;
  if (crashTest) {
    const { job } = await jobStore.createJob({
      studentId: "crash-student", roomId: "bench-room", language: "Python",
      payload: { code: "print(1)", language: "Python", testCases: [{ input: "", expectedOutput: "1" }] },
    });
    await jobStore.claimJob(job.job_id); // worker "crashes" here: no succeed/fail
    await pool.query("UPDATE submission_jobs SET updated_at = now() - interval '2 minutes' WHERE job_id = $1", [job.job_id]);
    const result = await handle({ content: Buffer.from(JSON.stringify({ jobId: job.job_id })), raw: Buffer.from("{}") });
    const finalJob = await jobStore.getJob(job.job_id);
    crashRecovery = { outcome: result.outcome, finalStatus: finalJob.status };
  }

  await channel.close();
  await connection.close();
  await pool.end();

  console.log(JSON.stringify({
    benchmark: "submission-pipeline",
    jobs: totalJobs,
    jobsPerSec: Math.round(totalJobs / elapsedSec),
    evaluations,
    duplicateDeliveriesInjected: Math.min(50, totalJobs),
    extraEvaluationsFromDuplicates: evaluations - totalJobs - (crashTest ? 1 : 0),
    finalStates: counts,
    targetJobsPerRun: 3000,
    crashRecovery,
  }, null, 2));
};

run().catch((err) => {
  console.error(`logName=submissionBenchmarkFailed, error=${err.message}`);
  process.exit(1);
});
