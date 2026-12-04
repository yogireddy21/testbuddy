/**
 * Submission intake: HTTP stops at "accepted", evaluation happens in workers.
 *
 * Flow: admission check (rate limit + queue depth) -> persist job in
 * Postgres (QUEUED, idempotency-keyed) -> publish to RabbitMQ -> 202.
 * A duplicate submit with the same Idempotency-Key (or identical payload
 * hash) returns the ORIGINAL job instead of creating new work — this is
 * what makes double-clicks and client retries safe during a contest.
 *
 * When the queue stack is disabled, the same job is evaluated inline
 * (still Postgres-persisted) so the endpoint works in minimal setups.
 */
export const createSubmissionService = ({
  jobStore,
  publisher = null,
  evaluator = null,
  rateLimiter = null,
  leaderboardService = null,
}) => {
  if (!jobStore) throw new TypeError("createSubmissionService requires a jobStore");

  const evaluateAndFinish = async (job) => {
    const claimed = await jobStore.claimJob(job.job_id);
    if (!claimed) return { job, duplicate: true };
    try {
      const outcome = await evaluator.evaluateSubmission(claimed.payload);
      await jobStore.succeedJob(job.job_id, outcome);
      return { job: await jobStore.getJob(job.job_id), duplicate: false };
    } catch (err) {
      const { job: failed, exhausted } = await jobStore.failJob(job.job_id, err.message);
      return { job: failed, duplicate: false, exhausted, error: err };
    }
  };

  const submit = async ({ studentId, roomId, questionId, language, code, testCases, idempotencyKey }) => {
    if (!studentId || !roomId || !language || !code || !Array.isArray(testCases)) {
      const error = new Error("studentId, roomId, language, code and testCases are required.");
      error.statusCode = 400;
      throw error;
    }
    if (rateLimiter) {
      const admission = await rateLimiter.checkAdmission(studentId, jobStore);
      if (!admission.allowed) {
        const error = new Error(
          admission.reason === "QUEUE_FULL"
            ? "Evaluation queue is full. Please retry shortly."
            : "Too many submissions. Please wait before submitting again."
        );
        error.statusCode = 429;
        error.retryAfterMs = admission.retryAfterMs;
        throw error;
      }
    }

    const { job, duplicate } = await jobStore.createJob({
      studentId,
      roomId,
      questionId,
      language,
      payload: { code, language, testCases },
      idempotencyKey,
    });
    if (duplicate) return { job, duplicate: true, queued: false };

    if (publisher) {
      await publisher.publishJob(job);
      return { job, duplicate: false, queued: true };
    }
    // Inline fallback (queue disabled): evaluate now, state still persisted.
    const finished = await evaluateAndFinish(job);
    return { ...finished, queued: false };
  };

  const getSubmission = async (jobId) => jobStore.getJob(jobId);

  const replay = async (jobId) => {
    const job = await jobStore.replayJob(jobId);
    if (!job) return null;
    if (publisher) await publisher.publishJob(job);
    return job;
  };

  return { submit, getSubmission, replay, evaluateAndFinish };
};

export default createSubmissionService;
