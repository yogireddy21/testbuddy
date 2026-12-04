/**
 * PostgreSQL schema for TestBuddy submission jobs.
 *
 * MongoDB stays the system of record for users/questions/results. Postgres
 * owns the evaluation job lifecycle because it needs what Mongo is weak at:
 * a durable, queryable state machine with an atomic claim operation and a
 * unique idempotency key, so a submission can be retried, replayed or
 * audited without ever being evaluated twice for credit.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS submission_jobs (
  job_id          TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  student_id      TEXT NOT NULL,
  room_id         TEXT NOT NULL,
  question_id     TEXT,
  language        TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'QUEUED'
                  CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','DEAD')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  payload         JSONB NOT NULL,
  result          JSONB,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_submission_jobs_status
  ON submission_jobs (status, created_at);
CREATE INDEX IF NOT EXISTS idx_submission_jobs_student
  ON submission_jobs (student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_submission_jobs_room
  ON submission_jobs (room_id, created_at DESC);
`;

export default SCHEMA_SQL;
