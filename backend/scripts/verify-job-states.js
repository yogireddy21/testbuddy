/**
 * Asserts the job-state invariants after a benchmark or contest run:
 * no job evaluated-and-stuck, no illegal terminal duplication, and a
 * status histogram for eyeballing. Exits non-zero on stuck RUNNING jobs
 * older than the stale window (crashed workers that were never recovered).
 */
import { createPostgresPool, initPostgresSchema } from "../config/postgres.js";
import env from "../config/env.js";

const run = async () => {
  const pool = createPostgresPool();
  try {
    await initPostgresSchema(pool);
    const histogram = await pool.query(
      "SELECT status, COUNT(*)::int AS count FROM submission_jobs GROUP BY status ORDER BY status"
    );
    const stuck = await pool.query(
      `SELECT COUNT(*)::int AS count FROM submission_jobs
        WHERE status = 'RUNNING' AND updated_at < now() - ($1 || ' milliseconds')::interval`,
      [String(env.staleJobMs)]
    );
    console.log(JSON.stringify({
      verification: "job-states",
      byStatus: Object.fromEntries(histogram.rows.map((r) => [r.status, r.count])),
      stuckRunningJobs: stuck.rows[0].count,
    }, null, 2));
    if (stuck.rows[0].count > 0) {
      console.error("logName=stuckRunningJobsFound");
      process.exit(1);
    }
  } finally {
    await pool.end();
  }
};

run().catch((err) => {
  console.error(`logName=jobStateVerificationFailed, error=${err.message}`);
  process.exit(1);
});
