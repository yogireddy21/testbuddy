import { getServices } from "../services/index.js";

const requireSubmissionService = (res) => {
  const services = getServices();
  if (!services?.submissionService) {
    res.status(503).json({
      error:
        "Submission queue is not enabled. Set POSTGRES_ENABLED=true (and RABBITMQ_ENABLED=true for async workers).",
    });
    return null;
  }
  return services.submissionService;
};

/** POST /api/submissions — accepts work, returns 202 + jobId (never evaluates inline when queued). */
export const createSubmission = async (req, res) => {
  const submissionService = requireSubmissionService(res);
  if (!submissionService) return;
  try {
    const { studentId, rollnumber, roomId, questionId, language, lang, code, testCases } =
      req.body || {};
    const result = await submissionService.submit({
      studentId: studentId || (rollnumber ? String(rollnumber) : undefined),
      roomId,
      questionId,
      language: language || lang,
      code,
      testCases,
      idempotencyKey: req.headers["idempotency-key"],
    });
    res.status(result.duplicate ? 200 : 202).json({
      jobId: result.job.job_id,
      status: result.job.status,
      duplicate: result.duplicate,
      queued: result.queued,
    });
  } catch (err) {
    if (err.statusCode === 429 && err.retryAfterMs) {
      res.set("Retry-After", String(Math.ceil(err.retryAfterMs / 1000)));
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
};

/** GET /api/submissions/:jobId — poll job state/result. */
export const getSubmission = async (req, res) => {
  const submissionService = requireSubmissionService(res);
  if (!submissionService) return;
  try {
    const job = await submissionService.getSubmission(req.params.jobId);
    if (!job) return res.status(404).json({ error: "Submission job not found." });
    res.status(200).json({
      jobId: job.job_id,
      status: job.status,
      attempts: job.attempts,
      maxAttempts: job.max_attempts,
      result: job.result,
      lastError: job.last_error,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/** POST /api/submissions/:jobId/replay — requeue a FAILED/DEAD job (crash/fix recovery). */
export const replaySubmission = async (req, res) => {
  const submissionService = requireSubmissionService(res);
  if (!submissionService) return;
  try {
    const job = await submissionService.replay(req.params.jobId);
    if (!job) {
      return res
        .status(409)
        .json({ error: "Only FAILED or DEAD jobs can be replayed." });
    }
    res.status(202).json({ jobId: job.job_id, status: job.status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

/** GET /api/submissions/health/queues — queue depth visibility for ops/alerts. */
export const getQueueHealth = async (req, res) => {
  const services = getServices();
  if (!services?.jobStore) {
    return res.status(200).json({ enabled: false, counts: {} });
  }
  try {
    const counts = await services.jobStore.countByStatus();
    res.status(200).json({
      enabled: true,
      counts,
      depth: (counts.QUEUED || 0) + (counts.RUNNING || 0),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
