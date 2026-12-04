import axios from "axios";
import qs from "qs";
import env from "../config/env.js";

const LANGUAGE_MAP = { Java: "java", Python: "py" };

/**
 * Runs code against the external CodeX judge API — the exact call the old
 * synchronous controller made, extracted so workers (and tests, via an
 * injected evaluator) can use it without an HTTP request in the path.
 * Returns one result per test case; never throws for a single failing
 * test case (a compile/user error is a result, not a job failure).
 */
export const createCodexEvaluator = ({ http = axios, apiUrl = env.codexApiUrl } = {}) => {
  const runOne = async ({ code, language, input }) => {
    const data = qs.stringify({
      code,
      language: LANGUAGE_MAP[language] || "py",
      input: input || "",
    });
    const response = await http({
      method: "post",
      url: apiUrl,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      data,
    });
    return response.data.output || `Error: ${response.data.error}`;
  };

  const evaluateSubmission = async ({ code, language, testCases }) => {
    if (!code || !Array.isArray(testCases) || testCases.length === 0) {
      const error = new Error("code and a non-empty testCases array are required.");
      error.statusCode = 400;
      throw error;
    }
    const results = [];
    let judgeFailures = 0;
    for (const testCase of testCases) {
      try {
        const raw = await runOne({ code, language, input: testCase.input });
        const actualOutput = String(raw).trim();
        results.push({
          input: testCase.input,
          expectedOutput: testCase.expectedOutput,
          actualOutput,
          passed: actualOutput === String(testCase.expectedOutput).trim(),
        });
      } catch (err) {
        // Transport/HTTP failure of the judge itself (distinct from a
        // student's code erroring, which the judge returns as data).
        judgeFailures += 1;
        results.push({
          input: testCase.input,
          expectedOutput: testCase.expectedOutput,
          actualOutput: `Error: ${err.message}`,
          passed: false,
        });
      }
    }
    if (judgeFailures === testCases.length) {
      // The judge never answered: this is OUR failure, not the student's.
      // Throwing makes the worker retry with backoff and eventually park
      // the job in the DLQ instead of recording a bogus 0 score.
      const error = new Error("Code judge unavailable for all test cases.");
      error.code = "JUDGE_UNAVAILABLE";
      throw error;
    }
    const passedCount = results.filter((r) => r.passed).length;
    return {
      results,
      passedCount,
      totalCount: results.length,
      allPassed: passedCount === results.length,
    };
  };

  return { evaluateSubmission, runOne };
};

export default createCodexEvaluator;
