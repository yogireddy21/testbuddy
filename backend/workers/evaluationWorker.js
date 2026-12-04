import env from "../config/env.js";
import { connectPostgres, getPostgresPool } from "../config/postgres.js";
import { connectRabbit, QUEUES } from "../queue/rabbitmq.js";
import { createJobStore } from "../services/jobStore.js";
import { createCodexEvaluator } from "../services/evaluatorService.js";

/**
 * Evaluation worker (separate process: `npm run worker`).
 *
 * Idempotent consumption contract:
 *  - The Postgres claim (QUEUED -> RUNNING, one conditional UPDATE) is the
 *    lock: a redelivered message for a job already RUNNING/SUCCEEDED gets
 *    claim=null and is acked without re-evaluating.
 *  - Crash while RUNNING: the message is redelivered (no ack), and after
 *    STALE_JOB_MS the claim succeeds again — crash recovery without loss.
 *  - Failure with attempts left: job -> FAILED, message republished to the
 *    TTL retry queue, original acked (no hot-loop requeue).
 *  - Failure at max attempts: job -> DEAD, message published to the DLQ;
 *    an admin replay (POST /api/submissions/:id/replay) can requeue it.
 */
export const createMessageHandler = ({ jobStore, evaluator, publishToRetry, publishToDlq }) => {
  if (!jobStore || !evaluator) {
    throw new TypeError("createMessageHandler requires jobStore and evaluator");
  }
  return async ({ content, raw }) => {
    let parsed;
    try {
      parsed = JSON.parse(content.toString());
    } catch (err) {
      console.error(`logName=malformedJobMessage, error=${err.message}`);
      if (publishToDlq) await publishToDlq(raw);
      return { outcome: "DLQ_MALFORMED" };
    }
    const { jobId } = parsed;
    const existing = await jobStore.getJob(jobId);
    if (!existing) {
      console.error(`logName=jobNotFound, jobId=${jobId}`);
      if (publishToDlq) await publishToDlq(raw);
      return { outcome: "DLQ_UNKNOWN_JOB" };
    }
    if (existing.status === "SUCCEEDED") {
      console.log(`logName=duplicateDeliverySkipped, jobId=${jobId}`);
      return { outcome: "DUPLICATE_SKIPPED" };
    }

    const claimed = await jobStore.claimJob(jobId);
    if (!claimed) return { outcome: "ALREADY_CLAIMED" };

    try {
      const result = await evaluator.evaluateSubmission(claimed.payload);
      await jobStore.succeedJob(jobId, result);
      console.log(
        `logName=jobEvaluated, jobId=${jobId}, passed=${result.passedCount}/${result.totalCount}`
      );
      return { outcome: "SUCCEEDED", result };
    } catch (err) {
      const failure = await jobStore.failJob(jobId, err.message);
      if (failure?.exhausted) {
        if (publishToDlq) await publishToDlq(raw);
        console.error(`logName=jobDead, jobId=${jobId}, error=${err.message}`);
        return { outcome: "DEAD" };
      }
      if (publishToRetry) await publishToRetry(raw);
      console.warn(`logName=jobRetryScheduled, jobId=${jobId}, error=${err.message}`);
      return { outcome: "RETRY_SCHEDULED" };
    }
  };
};

export const startWorker = async () => {
  await connectPostgres();
  const pool = getPostgresPool();
  if (!pool) {
    console.error("logName=workerRequiresPostgres, hint=POSTGRES_ENABLED=true");
    process.exit(1);
  }
  const jobStore = createJobStore({
    pool,
    staleMs: env.staleJobMs,
    maxAttempts: env.maxJobAttempts,
  });
  const evaluator = createCodexEvaluator();
  const { connection, channel } = await connectRabbit();
  const handle = createMessageHandler({
    jobStore,
    evaluator,
    publishToRetry: async (raw) =>
      channel.sendToQueue(QUEUES.retry, raw, { persistent: true }),
    publishToDlq: async (raw) =>
      channel.sendToQueue(QUEUES.dlq, raw, { persistent: true }),
  });

  await channel.prefetch(env.workerPrefetch);
  await channel.consume(QUEUES.main, async (msg) => {
    if (!msg) return;
    try {
      await handle({ content: msg.content, raw: msg.content });
      channel.ack(msg);
    } catch (err) {
      // Handler resolves business failures itself; an exception here means
      // infrastructure trouble — nack without requeue so Rabbit redelivers
      // after reconnect instead of spinning, and log it loudly.
      console.error(`logName=workerMessageFailed, error=${err.message}`);
      channel.nack(msg, false, false);
      try {
        channel.sendToQueue(QUEUES.dlq, msg.content, { persistent: true });
      } catch (dlqErr) {
        console.error(`logName=dlqPublishFailed, error=${dlqErr.message}`);
      }
    }
  });
  console.log(
    `logName=evaluationWorkerStarted, queue=${QUEUES.main}, prefetch=${env.workerPrefetch}`
  );

  const shutdown = async (signal) => {
    console.log(`logName=evaluationWorkerStopping, signal=${signal}`);
    await channel.close();
    await connection.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
};

if (import.meta.url === `file://${process.argv[1]}`) {
  startWorker().catch((err) => {
    console.error(`logName=evaluationWorkerFailed, error=${err.message}`);
    process.exit(1);
  });
}

export default { createMessageHandler, startWorker };
