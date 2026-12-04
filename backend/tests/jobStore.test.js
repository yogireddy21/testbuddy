import { test } from "node:test";
import assert from "node:assert/strict";
import { createJobStore } from "../services/jobStore.js";
import SCHEMA_SQL from "../db/postgres/schema.js";

/** Fake pg pool simulating the exact SQL semantics the store relies on. */
const makeFakePool = () => {
  const jobs = new Map();
  const byKey = new Map();
  return {
    jobs,
    query: async (sql, params) => {
      if (sql.includes("INSERT INTO submission_jobs")) {
        const [job_id, idempotency_key, student_id, room_id, question_id, language, max_attempts, payload] = params;
        if (byKey.has(idempotency_key)) return { rowCount: 0, rows: [] };
        const job = { job_id, idempotency_key, student_id, room_id, question_id, language, status: "QUEUED", attempts: 0, max_attempts, payload, result: null, last_error: null, updated_at: new Date() };
        jobs.set(job_id, job); byKey.set(idempotency_key, job);
        return { rowCount: 1, rows: [job] };
      }
      if (sql.includes("WHERE idempotency_key")) {
        const job = byKey.get(params[0]);
        return job ? { rowCount: 1, rows: [job] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET status = 'RUNNING'")) {
        const job = jobs.get(params[0]);
        if (!job) return { rowCount: 0, rows: [] };
        const stale = Date.now() - new Date(job.updated_at).getTime() > Number(params[1]);
        if (job.status === "QUEUED" || (job.status === "RUNNING" && stale)) {
          job.status = "RUNNING"; job.attempts += 1; job.updated_at = new Date();
          return { rowCount: 1, rows: [job] };
        }
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET status = 'SUCCEEDED'")) {
        const job = jobs.get(params[0]);
        if (!job || job.status !== "RUNNING") return { rowCount: 0, rows: [] };
        job.status = "SUCCEEDED"; job.result = params[1];
        return { rowCount: 1, rows: [job] };
      }
      if (sql.includes("SELECT attempts, max_attempts")) {
        const job = jobs.get(params[0]);
        return job ? { rowCount: 1, rows: [{ attempts: job.attempts, max_attempts: job.max_attempts }] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("SET status = $2")) {
        const job = jobs.get(params[0]);
        job.status = params[1]; job.last_error = params[2];
        return { rowCount: 1, rows: [job] };
      }
      if (sql.includes("status IN ('FAILED','DEAD')")) {
        const job = jobs.get(params[0]);
        if (!job || !["FAILED", "DEAD"].includes(job.status)) return { rowCount: 0, rows: [] };
        job.status = "QUEUED"; job.attempts = 0;
        return { rowCount: 1, rows: [job] };
      }
      if (sql.includes("SELECT * FROM submission_jobs WHERE job_id")) {
        const job = jobs.get(params[0]);
        return job ? { rowCount: 1, rows: [job] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("GROUP BY status")) {
        const counts = {};
        for (const j of jobs.values()) counts[j.status] = (counts[j.status] || 0) + 1;
        return { rowCount: 0, rows: Object.entries(counts).map(([status, count]) => ({ status, count })) };
      }
      throw new Error(`Unhandled SQL in fake: ${sql.slice(0, 60)}`);
    },
  };
};

const baseJob = { studentId: "s1", roomId: "room1", language: "Python", payload: { code: "x", testCases: [] } };

test("duplicate idempotency key returns the original job, no new work", async () => {
  const store = createJobStore({ pool: makeFakePool() });
  const first = await store.createJob({ ...baseJob, idempotencyKey: "k1" });
  const second = await store.createJob({ ...baseJob, idempotencyKey: "k1" });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(first.job.job_id, second.job.job_id);
});

test("two workers cannot claim the same job; second claim is null", async () => {
  const store = createJobStore({ pool: makeFakePool() });
  const { job } = await store.createJob(baseJob);
  const a = await store.claimJob(job.job_id);
  const b = await store.claimJob(job.job_id);
  assert.ok(a);
  assert.equal(b, null);
});

test("a stale RUNNING job (crashed worker) can be reclaimed", async () => {
  const pool = makeFakePool();
  const store = createJobStore({ pool, staleMs: 60000 });
  const { job } = await store.createJob(baseJob);
  await store.claimJob(job.job_id);
  pool.jobs.get(job.job_id).updated_at = new Date(Date.now() - 120000);
  const reclaimed = await store.claimJob(job.job_id);
  assert.ok(reclaimed);
  assert.equal(reclaimed.attempts, 2);
});

test("failures exhaust to DEAD at max_attempts; replay requeues", async () => {
  const store = createJobStore({ pool: makeFakePool(), maxAttempts: 1 });
  const { job } = await store.createJob(baseJob);
  await store.claimJob(job.job_id);
  const failure = await store.failJob(job.job_id, "judge down");
  assert.equal(failure.exhausted, true);
  assert.equal(failure.job.status, "DEAD");
  const replayed = await store.replayJob(job.job_id);
  assert.equal(replayed.status, "QUEUED");
  assert.equal(replayed.attempts, 0);
});

test("schema declares the state machine and unique idempotency key", () => {
  assert.match(SCHEMA_SQL, /idempotency_key TEXT NOT NULL UNIQUE/);
  assert.match(SCHEMA_SQL, /'QUEUED','RUNNING','SUCCEEDED','FAILED','DEAD'/);
});
