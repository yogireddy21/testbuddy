import { test } from "node:test";
import assert from "node:assert/strict";
import { createCodexEvaluator } from "../services/evaluatorService.js";

test("evaluator marks per-case pass/fail from judge output", async () => {
  const evaluator = createCodexEvaluator({
    http: async (config) => {
      const input = new URLSearchParams(config.data).get("input");
      return { data: { output: input === "1" ? "42" : "0" } };
    },
  });
  const outcome = await evaluator.evaluateSubmission({
    code: "print(42)",
    language: "Python",
    testCases: [
      { input: "1", expectedOutput: "42" },
      { input: "2", expectedOutput: "42" },
    ],
  });
  assert.equal(outcome.passedCount, 1);
  assert.equal(outcome.totalCount, 2);
  assert.equal(outcome.allPassed, false);
});

test("judge down for every case throws JUDGE_UNAVAILABLE (retryable)", async () => {
  const evaluator = createCodexEvaluator({
    http: async () => { throw new Error("Request failed with status code 503"); },
  });
  await assert.rejects(
    () => evaluator.evaluateSubmission({
      code: "print(1)", language: "Python",
      testCases: [{ input: "", expectedOutput: "1" }],
    }),
    (err) => err.code === "JUDGE_UNAVAILABLE"
  );
});

test("evaluator rejects empty submissions at the boundary", async () => {
  const evaluator = createCodexEvaluator({ http: async () => ({ data: {} }) });
  await assert.rejects(
    () => evaluator.evaluateSubmission({ code: "", language: "Python", testCases: [] }),
    /required/
  );
});
