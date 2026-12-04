import amqplib from "amqplib";
import env from "../config/env.js";

/**
 * RabbitMQ topology for asynchronous evaluation:
 *
 *   publish -> [testbuddy.submissions] -> worker
 *                    | failure, attempts left
 *                    v
 *              [testbuddy.submissions.retry]  (TTL = SUBMISSION_RETRY_DELAY_MS,
 *                    |                            dead-letters back to main queue)
 *                    +-----> back to main queue after the delay
 *                    | failure, attempts exhausted
 *                    v
 *              [testbuddy.submissions.dlq]    (parked; admin replay requeues)
 *
 * Retry uses a TTL+DLX queue instead of nack-requeue so a failing job can
 * never hot-loop and starve the workers.
 */
export const QUEUES = {
  main: env.submissionQueue,
  retry: env.submissionRetryQueue,
  dlq: env.submissionDlq,
};

export const assertTopology = async (channel) => {
  await channel.assertQueue(QUEUES.dlq, { durable: true });
  await channel.assertQueue(QUEUES.retry, {
    durable: true,
    arguments: {
      "x-message-ttl": env.retryDelayMs,
      "x-dead-letter-exchange": "",
      "x-dead-letter-routing-key": QUEUES.main,
    },
  });
  await channel.assertQueue(QUEUES.main, { durable: true });
};

export const connectRabbit = async () => {
  const connection = await amqplib.connect(env.rabbitUrl);
  const channel = await connection.createChannel();
  await assertTopology(channel);
  console.log(
    `logName=rabbitConnected, queue=${QUEUES.main}, retryQueue=${QUEUES.retry}, dlq=${QUEUES.dlq}`
  );
  return { connection, channel };
};

/** Publisher wrapper. Injectable channel keeps this unit-testable. */
export const createPublisher = ({ channel }) => {
  if (!channel) throw new TypeError("createPublisher requires a channel");
  const publishJob = async (job) => {
    const body = Buffer.from(
      JSON.stringify({ jobId: job.job_id, idempotencyKey: job.idempotency_key })
    );
    const sent = channel.sendToQueue(QUEUES.main, body, {
      persistent: true,
      contentType: "application/json",
      messageId: job.job_id,
    });
    if (!sent) {
      console.warn(`logName=rabbitPublishBackpressure, jobId=${job.job_id}`);
    }
    return sent;
  };
  const publishToRetry = async (rawBody) =>
    channel.sendToQueue(QUEUES.retry, rawBody, { persistent: true });
  const publishToDlq = async (rawBody) =>
    channel.sendToQueue(QUEUES.dlq, rawBody, { persistent: true });
  return { publishJob, publishToRetry, publishToDlq };
};

export default { QUEUES, assertTopology, connectRabbit, createPublisher };
