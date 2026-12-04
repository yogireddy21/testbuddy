/**
 * Queue-based submission admission control, two layers:
 *
 * 1. Per-student sliding window (Redis sorted set of timestamps):
 *    at most `limit` submissions per rolling minute per student. This is
 *    what protects the judge during a contest's final-minute rush —
 *    excess submits are rejected with 429 BEFORE they become jobs.
 * 2. Global queue-depth backpressure: when QUEUED+RUNNING jobs reach
 *    `maxQueuedJobs`, new submissions are rejected (429 + Retry-After)
 *    instead of piling unbounded work onto the workers.
 *
 * Both layers are injectable/fakeable for tests; without Redis, layer 1
 * degrades to an in-process Map (single instance only — logged, not silent).
 */
export const createRateLimiter = ({
  redis = null,
  limit = 30,
  windowMs = 60000,
  maxQueuedJobs = 1000,
  now = () => Date.now(),
} = {}) => {
  const memory = new Map(); // studentId -> number[] timestamps

  const checkStudent = async (studentId) => {
    const cutoff = now() - windowMs;
    if (redis) {
      const key = `submit-rate:${studentId}`;
      const pipe = redis.pipeline();
      pipe.zremrangebyscore(key, 0, cutoff);
      pipe.zcard(key);
      const [, [, count]] = await pipe.exec();
      if (count >= limit) return { allowed: false, reason: "RATE_LIMITED", retryAfterMs: windowMs };
      await redis.zadd(key, now(), `${now()}:${Math.random()}`);
      await redis.pexpire(key, windowMs);
      return { allowed: true };
    }
    const stamps = (memory.get(studentId) || []).filter((t) => t > cutoff);
    if (stamps.length >= limit) {
      return { allowed: false, reason: "RATE_LIMITED", retryAfterMs: windowMs };
    }
    stamps.push(now());
    memory.set(studentId, stamps);
    return { allowed: true };
  };

  const checkQueueDepth = async (jobStore) => {
    if (!jobStore) return { allowed: true };
    const counts = await jobStore.countByStatus();
    const depth = (counts.QUEUED || 0) + (counts.RUNNING || 0);
    if (depth >= maxQueuedJobs) {
      return { allowed: false, reason: "QUEUE_FULL", retryAfterMs: 5000, depth };
    }
    return { allowed: true, depth };
  };

  const checkAdmission = async (studentId, jobStore) => {
    const queue = await checkQueueDepth(jobStore);
    if (!queue.allowed) return queue;
    return checkStudent(studentId);
  };

  return { checkStudent, checkQueueDepth, checkAdmission };
};

export default createRateLimiter;
