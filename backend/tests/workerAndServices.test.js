import { test } from "node:test";
import assert from "node:assert/strict";
import { createMessageHandler } from "../workers/evaluationWorker.js";
import { createSubmissionService } from "../services/submissionService.js";
import { createLeaderboardService, scoreFor } from "../services/leaderboardService.js";
import { createRateLimiter } from "../services/rateLimiterService.js";

const fakeJobStore = (overrides = {}) => {
  const state = { job: null, claimed: false };
  return {
    state,
    createJob: async (input) => {
      if (state.job && state.job.idempotency_key === (input.idempotencyKey || "h")) {
        return { job: state.job, duplicate: true };
      }
      state.job = { job_id: "job-1", status: "QUEUED", payload: input.payload, idempotency_key: input.idempotencyKey || "h" };
      return { job: state.job, duplicate: false };
    },
    getJob: async () => state.job,
    claimJob: async () => {
      if (state.claimed || !state.job || state.job.status === "SUCCEEDED") return null;
      state.claimed = true; state.job.status = "RUNNING";
      return state.job;
    },
    succeedJob: async (id, result) => { state.job.status = "SUCCEEDED"; state.job.result = result; return state.job; },
    failJob: async (id, message) => {
      state.job.attempts = (state.job.attempts || 0) + 1;
      const exhausted = state.job.attempts >= 1;
      state.job.status = exhausted ? "DEAD" : "FAILED";
      return { job: state.job, exhausted };
    },
    replayJob: async () => null,
    countByStatus: async () => ({ QUEUED: 0 }),
    ...overrides,
  };
};
const okEvaluator = { evaluateSubmission: async () => ({ passedCount: 3, totalCount: 3, allPassed: true, results: [] }) };

test("worker evaluates a claimed job exactly once; redelivery is skipped", async () => {
  const store = fakeJobStore();
  store.state.job = { job_id: "job-1", status: "QUEUED", payload: { code: "x", testCases: [{}] } };
  let evaluations = 0;
  const handle = createMessageHandler({
    jobStore: store,
    evaluator: { evaluateSubmission: async () => { evaluations += 1; return okEvaluator.evaluateSubmission(); } },
    publishToRetry: async () => {}, publishToDlq: async () => {},
  });
  const msg = { content: Buffer.from(JSON.stringify({ jobId: "job-1" })), raw: Buffer.from("{}") };
  assert.equal((await handle(msg)).outcome, "SUCCEEDED");
  assert.equal((await handle(msg)).outcome, "DUPLICATE_SKIPPED");
  assert.equal(evaluations, 1);
});

test("worker schedules retry on failure, then DLQs when exhausted", async () => {
  const store = fakeJobStore();
  store.state.job = { job_id: "job-9", status: "QUEUED", payload: { code: "x", testCases: [{}] } };
  const sent = [];
  const handle = createMessageHandler({
    jobStore: store,
    evaluator: { evaluateSubmission: async () => { throw new Error("judge unreachable"); } },
    publishToRetry: async () => sent.push("retry"),
    publishToDlq: async () => sent.push("dlq"),
  });
  const msg = { content: Buffer.from(JSON.stringify({ jobId: "job-9" })), raw: Buffer.from("{}") };
  const outcome = await handle(msg);
  assert.equal(outcome.outcome, "DEAD");
  assert.deepEqual(sent, ["dlq"]);
});

test("malformed messages go to the DLQ instead of crashing the worker", async () => {
  const sent = [];
  const handle = createMessageHandler({
    jobStore: fakeJobStore(), evaluator: okEvaluator,
    publishToRetry: async () => {}, publishToDlq: async () => sent.push("dlq"),
  });
  const outcome = await handle({ content: Buffer.from("not-json"), raw: Buffer.from("not-json") });
  assert.equal(outcome.outcome, "DLQ_MALFORMED");
  assert.deepEqual(sent, ["dlq"]);
});

test("submission service returns the original job for a duplicate submit", async () => {
  const service = createSubmissionService({ jobStore: fakeJobStore(), evaluator: okEvaluator });
  const input = { studentId: "s1", roomId: "r1", language: "Python", code: "print(1)", testCases: [{}], idempotencyKey: "same" };
  const first = await service.submit(input);
  const second = await service.submit(input);
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.job.job_id, first.job.job_id);
});

test("leaderboard ordering: marks desc, earlier finisher wins ties", async () => {
  const data = new Map();
  const fakeRedis = {
    zadd: async (key, score, member) => { data.set(member, score); },
    zrevrange: async (key, start, stop) => {
      const sorted = [...data.entries()].sort((a, b) => b[1] - a[1]);
      return sorted.flatMap(([m, s]) => [m, String(s)]);
    },
  };
  const lb = createLeaderboardService({ redis: fakeRedis });
  await lb.recordScore({ roomId: "r", rollnumber: "101", totalmarks: 80, achievedAt: 2000 });
  await lb.recordScore({ roomId: "r", rollnumber: "102", totalmarks: 80, achievedAt: 1000 });
  await lb.recordScore({ roomId: "r", rollnumber: "103", totalmarks: 90, achievedAt: 3000 });
  const board = await lb.getLeaderboard("r");
  assert.deepEqual(board.map((b) => b.rollnumber), ["103", "102", "101"]);
  assert.equal(scoreFor(90, 1000) > scoreFor(80, 1), true);
});

test("rate limiter blocks the (limit+1)th submit inside the window", async () => {
  const limiter = createRateLimiter({ limit: 3, windowMs: 60000 });
  for (let i = 0; i < 3; i += 1) assert.equal((await limiter.checkStudent("s1")).allowed, true);
  const blocked = await limiter.checkStudent("s1");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "RATE_LIMITED");
  assert.equal((await limiter.checkStudent("s2")).allowed, true);
});
