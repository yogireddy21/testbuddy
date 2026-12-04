import env from "../config/env.js";
import { getPostgresPool, isPostgresEnabled } from "../config/postgres.js";
import { getRedisClient, isRedisEnabled } from "../config/redis.js";
import { connectRabbit, createPublisher } from "../queue/rabbitmq.js";
import { createJobStore } from "./jobStore.js";
import { createCodexEvaluator } from "./evaluatorService.js";
import { createSubmissionService } from "./submissionService.js";
import { createLeaderboardService } from "./leaderboardService.js";
import { createRateLimiter } from "./rateLimiterService.js";

/**
 * Composition root for the new services. Initialised once from index.js
 * after the optional Postgres/Redis connections exist. Every feature is
 * flag-gated: with all flags off, leaderboard falls back to Mongo and
 * submissions evaluate inline without Postgres persistence being required
 * by the legacy endpoints (the /api/submissions endpoints report 503
 * until Postgres is enabled, since durable job state is their point).
 */
let services = null;

export const initServices = async () => {
  const redis = isRedisEnabled() ? getRedisClient() : null;
  const leaderboardService = createLeaderboardService({ redis });
  const rateLimiter = createRateLimiter({
    redis,
    limit: env.submitRateLimitPerMinute,
    maxQueuedJobs: env.maxQueuedJobs,
  });

  let jobStore = null;
  let submissionService = null;
  if (isPostgresEnabled() && getPostgresPool()) {
    jobStore = createJobStore({
      pool: getPostgresPool(),
      staleMs: env.staleJobMs,
      maxAttempts: env.maxJobAttempts,
    });
    let publisher = null;
    if (env.rabbitEnabled) {
      const { channel } = await connectRabbit();
      publisher = createPublisher({ channel });
    }
    submissionService = createSubmissionService({
      jobStore,
      publisher,
      evaluator: createCodexEvaluator(),
      rateLimiter,
      leaderboardService,
    });
    console.log(
      `logName=submissionServicesReady, queued=${Boolean(publisher)}`
    );
  } else {
    console.log("logName=submissionServicesDisabled, hint=POSTGRES_ENABLED=true");
  }

  services = { leaderboardService, rateLimiter, jobStore, submissionService };
  return services;
};

export const getServices = () => services;
export default { initServices, getServices };
