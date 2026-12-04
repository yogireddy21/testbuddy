import crypto from "crypto";

/**
 * PostgreSQL-persisted submission job states.
 *
 * State machine: QUEUED -> RUNNING -> SUCCEEDED
 *                       \-> FAILED (attempts left) -> QUEUED (replay/retry)
 *                       \-> DEAD   (attempts exhausted, parked in DLQ)
 *
 * The claim operation is the idempotency core: a job can only move
 * QUEUED -> RUNNING via one conditional UPDATE, so two workers (or a
 * redelivery after a crash) can never evaluate the same job concurrently.
 * A RUNNING job whose updated_at is older than staleMs is reclaimable —
 * that is the worker-crash recovery path.
 */
export const createJobStore = ({ pool, staleMs = 60000, maxAttempts = 3 }) => {
  if (!pool) throw new TypeError("createJobStore requires a pg pool");

  const createJob = async ({
    studentId,
    roomId,
    questionId = null,
    language,
    payload,
    idempotencyKey,
  }) => {
    if (!studentId || !roomId || !language || !payload) {
      const error = new Error(
        "studentId, roomId, language and payload are required."
      );
      error.statusCode = 400;
      throw error;
    }
    const jobId = crypto.randomUUID();
    const key =
      idempotencyKey ||
      crypto
        .createHash("sha256")
        .update(
          JSON.stringify({ studentId, roomId, questionId, payload })
        )
        .digest("hex");

    const inserted = await pool.query(
      `INSERT INTO submission_jobs
         (job_id, idempotency_key, student_id, room_id, question_id, language, status, max_attempts, payload)
       VALUES ($1,$2,$3,$4,$5,$6,'QUEUED',$7,$8)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [jobId, key, studentId, roomId, questionId, language, maxAttempts, payload]
    );
    if (inserted.rowCount === 1) {
      return { job: inserted.rows[0], duplicate: false };
    }
    const existing = await pool.query(
      "SELECT * FROM submission_jobs WHERE idempotency_key = $1",
      [key]
    );
    return { job: existing.rows[0], duplicate: true };
  };

  /** Atomically claim a job. Returns null when someone else owns it. */
  const claimJob = async (jobId) => {
    const result = await pool.query(
      `UPDATE submission_jobs
          SET status = 'RUNNING', attempts = attempts + 1, updated_at = now()
        WHERE job_id = $1
          AND (status = 'QUEUED'
               OR (status = 'RUNNING' AND updated_at < now() - ($2 || ' milliseconds')::interval))
        RETURNING *`,
      [jobId, String(staleMs)]
    );
    return result.rows[0] || null;
  };

  const succeedJob = async (jobId, result) => {
    const updated = await pool.query(
      `UPDATE submission_jobs
          SET status = 'SUCCEEDED', result = $2, last_error = NULL, updated_at = now()
        WHERE job_id = $1 AND status = 'RUNNING'
        RETURNING *`,
      [jobId, result]
    );
    return updated.rows[0] || null;
  };

  /** Records a failure. exhausted=true parks the job as DEAD. */
  const failJob = async (jobId, errorMessage) => {
    const current = await pool.query(
      "SELECT attempts, max_attempts FROM submission_jobs WHERE job_id = $1",
      [jobId]
    );
    if (current.rowCount === 0) return null;
    const { attempts, max_attempts } = current.rows[0];
    const exhausted = attempts >= max_attempts;
    const status = exhausted ? "DEAD" : "FAILED";
    const updated = await pool.query(
      `UPDATE submission_jobs
          SET status = $2, last_error = $3, updated_at = now()
        WHERE job_id = $1
        RETURNING *`,
      [jobId, status, String(errorMessage).slice(0, 1000)]
    );
    return { job: updated.rows[0], exhausted };
  };

  /** Requeue a FAILED/DEAD job (admin replay after a worker crash or fix). */
  const replayJob = async (jobId) => {
    const updated = await pool.query(
      `UPDATE submission_jobs
          SET status = 'QUEUED', attempts = 0, last_error = NULL, updated_at = now()
        WHERE job_id = $1 AND status IN ('FAILED','DEAD')
        RETURNING *`,
      [jobId]
    );
    return updated.rows[0] || null;
  };

  const getJob = async (jobId) => {
    const result = await pool.query(
      "SELECT * FROM submission_jobs WHERE job_id = $1",
      [jobId]
    );
    return result.rows[0] || null;
  };

  const countByStatus = async () => {
    const result = await pool.query(
      "SELECT status, COUNT(*)::int AS count FROM submission_jobs GROUP BY status"
    );
    return Object.fromEntries(result.rows.map((r) => [r.status, r.count]));
  };

  return { createJob, claimJob, succeedJob, failJob, replayJob, getJob, countByStatus };
};

export default createJobStore;
