/**
 * Leaderboard benchmark: seeds 500 participants into the Redis sorted set
 * and hammers the real HTTP endpoint, reporting latency percentiles.
 * Claim under test: 500+ participants, sub-second leaderboard reads.
 *
 * Usage: server running with REDIS_ENABLED=true, then
 *   PARTICIPANTS=500 REQUESTS=1000 CONCURRENCY=50 node scripts/benchmark-leaderboard.js
 */
const BASE = process.env.BASE_URL || "http://localhost:8080";
const ROOM = process.env.BENCH_ROOM || "bench-room";
const participants = Number(process.env.PARTICIPANTS || 500);
const totalRequests = Number(process.env.REQUESTS || 1000);
const concurrency = Number(process.env.CONCURRENCY || 50);

const percentile = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

const run = async () => {
  // seed through the public save-results API (same path real scores take)
  for (let i = 0; i < participants; i += 1) {
    await fetch(`${BASE}/api/user/saveresults`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomId: ROOM, rollnumber: String(1000 + i), totalmarks: Math.floor(Math.random() * 100) }),
    });
  }

  const latencies = [];
  let failures = 0;
  let next = 0;
  const startedAt = Date.now();
  const worker = async () => {
    while (next < totalRequests) {
      next += 1;
      const t0 = Date.now();
      const res = await fetch(`${BASE}/api/user/leaderboard/${ROOM}`);
      latencies.push(Date.now() - t0);
      if (!res.ok) failures += 1;
      await res.json().catch(() => null);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const elapsedSec = (Date.now() - startedAt) / 1000;
  latencies.sort((a, b) => a - b);

  console.log(JSON.stringify({
    benchmark: "leaderboard-reads",
    participants,
    requests: totalRequests,
    concurrency,
    requestsPerSec: Math.round(totalRequests / elapsedSec),
    latencyMs: { p50: percentile(latencies, 50), p95: percentile(latencies, 95), p99: percentile(latencies, 99) },
    failures,
    subSecondP95: percentile(latencies, 95) < 1000,
  }, null, 2));
};

run().catch((err) => {
  console.error(`logName=leaderboardBenchmarkFailed, error=${err.message}`);
  process.exit(1);
});
