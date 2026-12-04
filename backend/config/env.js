/**
 * Central configuration for the TestBuddy backend.
 * Every environment variable the new services read is declared here with a
 * safe default or an explicit required check — never scattered process.env
 * reads through the codebase. Existing legacy variables (mongo_url,
 * JWT_SECRET, PORT) keep working unchanged.
 */
const required = (name, value) => {
  if (!value) {
    console.error(`logName=requiredEnvVarMissing, envVar=${name}`);
    return false;
  }
  return true;
};

const bool = (value, fallback) => {
  if (value === undefined) return fallback;
  return ["true", "1", "yes"].includes(String(value).toLowerCase());
};

const int = (value, fallback) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: int(process.env.PORT, 8080),
  mongoUrl: process.env.mongo_url || "",
  jwtSecret: process.env.JWT_SECRET || "",

  // Redis — leaderboard sorted sets + submission rate limiting.
  redisEnabled: bool(process.env.REDIS_ENABLED, false),
  redisUrl: process.env.REDIS_URL || "",
  redisHost: process.env.REDIS_HOST || "localhost",
  redisPort: int(process.env.REDIS_PORT, 6379),
  redisPassword: process.env.REDIS_PASSWORD || "",

  // PostgreSQL — durable submission job states.
  postgresEnabled: bool(process.env.POSTGRES_ENABLED, false),
  postgresUrl: process.env.POSTGRES_URL || "",
  pgHost: process.env.PGHOST || "localhost",
  pgPort: int(process.env.PGPORT, 5432),
  pgDatabase: process.env.PGDATABASE || "testbuddy",
  pgUser: process.env.PGUSER || "testbuddy",
  pgPassword: process.env.PGPASSWORD || "",
  pgPoolMax: int(process.env.PG_POOL_MAX, 10),

  // RabbitMQ — asynchronous evaluation queue.
  rabbitEnabled: bool(process.env.RABBITMQ_ENABLED, false),
  rabbitUrl: process.env.RABBITMQ_URL || "amqp://localhost:5672",
  submissionQueue: process.env.SUBMISSION_QUEUE || "testbuddy.submissions",
  submissionRetryQueue:
    process.env.SUBMISSION_RETRY_QUEUE || "testbuddy.submissions.retry",
  submissionDlq: process.env.SUBMISSION_DLQ || "testbuddy.submissions.dlq",
  retryDelayMs: int(process.env.SUBMISSION_RETRY_DELAY_MS, 5000),
  maxJobAttempts: int(process.env.SUBMISSION_MAX_ATTEMPTS, 3),
  workerPrefetch: int(process.env.WORKER_PREFETCH, 5),
  staleJobMs: int(process.env.STALE_JOB_MS, 60000),

  // Submission admission control.
  submitRateLimitPerMinute: int(process.env.SUBMIT_RATE_LIMIT_PER_MINUTE, 30),
  maxQueuedJobs: int(process.env.MAX_QUEUED_JOBS, 1000),

  // External code runner (CodeX API). Overridable for Judge0/self-hosted.
  codexApiUrl: process.env.CODEX_API_URL || "https://api.codex.jaagrav.in",
};

/** Fail-fast validation, run once at process start. */
export const validateEnv = () => {
  let ok = true;
  ok = required("mongo_url", env.mongoUrl) && ok;
  ok = required("JWT_SECRET", env.jwtSecret) && ok;
  if (env.postgresEnabled && !env.postgresUrl && !env.pgPassword) {
    console.error(
      "logName=requiredEnvVarMissing, envVar=PGPASSWORD (or POSTGRES_URL)"
    );
    ok = false;
  }
  if (!ok) {
    console.error("logName=startupAbortedMissingConfig");
    process.exit(1);
  }
};

export default env;
