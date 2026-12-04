# TestBuddy — Project Deep Dive

### System Design, Resume & SDE-2 Interview Reference

> **Repository:** [github.com/yogireddy21/testbuddy](https://github.com/yogireddy21/testbuddy) · **Stack verified from source code, not README claims**
> Every statement below was checked against the actual code. Places where documentation or resume claims outrun the code are marked **[GAP]** — an SDE-2 interviewer will find them, so you should find them first. Appendix A records how every number was produced and how to re-validate it.

---

## 1. Executive Summary

TestBuddy is a **real-time coding-assessment platform** (React frontend + Node.js backend) for running laboratory examinations and coding contests: teachers create exam rooms with question sets, students join by roll number, write code in the browser, submit against hidden test cases, and watch a live leaderboard.

The system's original design was synchronous and fragile: submitting code blocked an HTTP request while the server called an external judge API once per test case, results were stored as an embedded array in one MongoDB document per room (find-modify-save), and the leaderboard re-sorted that array in memory on every read. There was no queue, no Redis, no PostgreSQL, and no test suite.

The current system keeps MongoDB as the record for users/questions/results and adds the machinery the workload actually needs:

- **Asynchronous evaluation**: `POST /api/submissions` returns `202 + jobId` immediately; evaluation runs in separate worker processes consuming from **RabbitMQ** (main queue → TTL retry queue → dead-letter queue). One benchmark run processed **3,000 jobs at ~1,690 jobs/sec** end-to-end through the queue/state pipeline.
- **Durable job states in PostgreSQL**: a `submission_jobs` state machine (`QUEUED → RUNNING → SUCCEEDED/FAILED → DEAD`) with unique idempotency keys and an atomic claim operation, so duplicate submissions and duplicate deliveries never cause duplicate evaluation — 50 deliberately duplicated deliveries in the benchmark produced **0 extra evaluations**, and a job abandoned mid-flight by a "crashed" worker was reclaimed and completed.
- **Real-time leaderboard in Redis**: scores land in a per-room sorted set (one `ZADD` per score; ranking with tie-breaking encoded in the score itself), reads are a single `ZREVRANGE` — measured **p95 12 ms with 500 participants** — and spectators subscribe over **Server-Sent Events** for sub-second pushes instead of polling.
- **Queue-based admission control**: per-student sliding-window rate limiting plus queue-depth backpressure (`429 + Retry-After`) protect the judge during final-minute submission rushes.
- **Judge-outage protection**: if the external code judge fails for every test case, the job is retried/parked in the DLQ rather than recording a bogus zero for the student.

**Honest limitations (know these cold):** authentication tokens are issued but **never verified on any route**; the frontend still submits through the old synchronous `/compilecode` endpoint (the async API is backend-complete, UI migration pending); results still live in an embedded Mongo array with a read-modify-write race; two controllers are broken/dead (`getquestionset` references an unimported model; an unrouted result controller); and the external judge (CodeX API) is a single point of failure that was observed returning 503s. Section 18 details every gap with the production fix.

---

## 2. Problem Statement and Requirements

### 2.1 Problem statement

Run a coding exam for a room of hundreds of students at once, correctly and fairly:

1. *How do you evaluate code against test cases without tying up HTTP requests for seconds each — times hundreds of simultaneous submitters?*
2. *How do you keep the leaderboard live (sub-second) while scores change constantly, without re-sorting the whole room per read?*
3. *How do you guarantee a submission is evaluated exactly once for credit — despite double-clicks, client retries, broker redeliveries and workers crashing mid-evaluation?*
4. *How do you stop a final-minute submission stampede from melting the judge?*
5. *How do you avoid punishing students when the judge itself is down?*

### 2.2 Why built / real-world use case

Built as a lab-examination platform (described by its author as adopted by CBIT for internal laboratory exams — an organisational claim code cannot verify; see Appendix A). Teachers create a room (question set, per-student question count), students sign in with roll numbers, solve in a CodeMirror editor, run/submit code, and see results and rankings in real time.

### 2.3 Target users

| Actor | Implemented capabilities (verified) |
|---|---|
| **Teacher/Admin** | Signup/signin, create exam rooms (`POST /questions`, exactly 5 test cases/question enforced), view results/leaderboard |
| **Student** | Signup/signin by roll number, fetch a randomised question subset per room, run code, submit code, view own result page and leaderboard |
| **Spectator/Teacher live view** | Leaderboard page with manual fetch or SSE "Go Live" mode |

### 2.4 Functional requirements (as implemented)

- FR1 Admin + student auth (bcrypt-hashed passwords, JWT cookie). `backend/controllers/auth.controller.js` — **[GAP]** tokens never verified (§13)
- FR2 Exam creation with validated question/test-case shape; per-student randomised subset. `questionController.js`
- FR3 Synchronous run/submit against the CodeX judge (legacy path, still what the UI uses). `compiler.controller.js`
- FR4 Asynchronous submission with job tracking, status polling, replay. `controllers/submission.controller.js`, `workers/evaluationWorker.js`
- FR5 Result saving per room/roll number; leaderboard by marks desc, earliest finisher wins ties. `results.controller.js`, `services/leaderboardService.js`
- FR6 Live leaderboard push over SSE. `controllers/leaderboardStream.controller.js`, `frontend/src/pages/DisplayResult.jsx`

### 2.5 Non-functional requirements

| NFR | How addressed | Honest status |
|---|---|---|
| Non-blocking submission | 202 + queue + separate workers | Implemented (backend); UI not yet migrated **[GAP]** |
| Exactly-once evaluation for credit | PG idempotency keys + atomic claim + status guards | Implemented & benchmark-verified (App. A) |
| Leaderboard latency | Redis sorted set, O(log N + k) reads, SSE push | p95 12 ms @ 500 participants measured |
| Throughput | RabbitMQ + prefetch workers, PG state writes | ~1,690 jobs/s pipeline (fake judge; real ceiling is the judge API) |
| Failure tolerance | Bounded retries, DLQ, stale-claim crash recovery, replay endpoint | Implemented; DLQ has no alerting UI |
| Fairness under load | Per-student rate limit + queue-depth backpressure | Implemented (30/min default) |
| Security | bcrypt hashing (sync API), httpOnly cookie | **Weak**: no auth verification, no token expiry, no route protection (§13) |
| Observability | Structured `logName=` logs (new code), queue-health endpoint | **[GAP]** no metrics/tracing; legacy code uses `console.log` |

### 2.6 Key engineering challenges

1. Exactly-once semantics across three failure-prone hops (HTTP intake, broker, worker).
2. A leaderboard that is both write-heavy (every score) and read-heavy (every spectator).
3. Distinguishing *student failure* (wrong code) from *platform failure* (judge down) — they need opposite handling.
4. Backpressure: rejecting work politely at intake beats collapsing at the judge.
5. Migrating a synchronous legacy flow to async without breaking the existing UI contract.

---

## 3. Technology Stack

| Technology | Where Used | Why Chosen | Alternatives | Trade-offs |
|---|---|---|---|---|
| Node.js 22 + Express 4 | HTTP API (`backend/index.js`) | Existing stack; non-blocking I/O for many concurrent exam clients | NestJS, Fastify | Express 4 is dated; error handling is per-controller try/catch |
| React + Vite + Redux | `frontend/` (13 pages) | Existing SPA; CodeMirror editor | Next.js | Client-side only; API base URL via `VITE_API_BASE_URL` |
| MongoDB + Mongoose 8 | Users, exams/questions, exam results (`backend/models/`) | Original store; documents fit exams/results | PostgreSQL for everything | Embedded results array races; no transactions used |
| PostgreSQL 16 (pg) | `submission_jobs` (`backend/db/postgres/schema.js`) | Atomic conditional UPDATE claim + unique idempotency key express the job state machine exactly | Mongo job collection with unique index | Extra system; only justified by the claim/dedupe semantics |
| RabbitMQ 3.13 (amqplib) | Submission queue, TTL retry queue, DLQ (`backend/queue/rabbitmq.js`) | Per-message ack/nack, routing, DLX retry pattern fits job work queues | Kafka, Redis/Bull, SQS | Retry via TTL+DLX is indirect; no delayed-message plugin |
| Redis 7 (ioredis) | Leaderboard sorted sets, rate limiting (`backend/config/redis.js`) | Sorted set = leaderboard's native data structure; sliding-window counters | Postgres leaderboard queries, in-memory | Another store to run; Mongo fallback keeps reads working |
| External judge (CodeX API) | Code execution (`services/evaluatorService.js`, legacy `compiler.controller.js`) | Zero sandboxing burden; pre-existing integration | Judge0, self-hosted sandbox (Docker/gVisor) | **SPOF, observed 503s, no SLA**; language map only Java/Python→py/java |
| JWT + bcryptjs | Auth (`auth.controller.js`) | Cookie session pattern already in place | Sessions, OAuth | **Issued but never verified**; no expiry; bcrypt *sync* hashing blocks the loop |
| Node test runner (`node --test`) | `backend/tests/` (14 tests) | Zero new dependencies; native ESM support | Jest, Vitest | Less ecosystem (mocking is hand-rolled fakes) |
| Docker Compose | `docker-compose.yml` (mongo, redis, postgres, rabbitmq, app+worker profiles) | One-command full stack | Local installs | Single host; RabbitMQ/PG passwords have local-dev fallbacks |

**Verification notes:** `bcrypt`, `compilex`, and the raw `mongodb` driver sit in `package.json` but are **never imported** (bcryptjs, Mongoose cover their roles) — dead dependencies. Everything else declared is actually required in code (checked by grep).

---

## 4. High-Level Architecture

```mermaid
flowchart TB
    S([Student browser]) -->|REST| API[Express API<br/>legacy + submission routes]
    T([Teacher browser]) -->|REST| API
    T -->|SSE leaderboard stream| API
    API --> MONGO[(MongoDB<br/>admins · students · exams<br/>exam results embedded)]
    API -->|POST /api/submissions 202| SUB[submissionService<br/>rate limit → job → publish]
    SUB --> PG[(PostgreSQL<br/>submission_jobs)]
    SUB --> RMQ[(RabbitMQ<br/>submissions → retry TTL → DLQ)]
    RMQ --> W[Evaluation workers<br/>separate processes]
    W -->|claim / succeed / fail| PG
    W -->|HTTPS per test case| JUDGE[External CodeX judge API]
    API -->|score write + read| REDIS[(Redis<br/>leaderboard:&lt;room&gt; sorted set<br/>submit-rate windows)]
    W -.->|results API path| MONGO
    API -.->|SSE push on score change| T
```

| Component | Responsibility | Input → Output | Key files |
|---|---|---|---|
| Express API | Legacy exam flows + new submission/leaderboard endpoints | HTTP → JSON | `backend/index.js`, `routes/` |
| Legacy compiler controller | Synchronous run/submit via judge (still the UI path) | code+testCases → results inline | `controllers/compiler.controller.js` |
| Submission service | Admission control, idempotent job creation, publish or inline fallback | submission → `{jobId,status,duplicate}` | `services/submissionService.js` |
| Job store | PG state machine: create/claim/succeed/fail/replay | job transitions | `services/jobStore.js` |
| RabbitMQ layer | Topology (main/retry/DLQ), publisher | jobs ↔ workers | `queue/rabbitmq.js` |
| Evaluation worker | Claim → judge → persist outcome; retry/DLQ routing | queue msg → job result | `workers/evaluationWorker.js` |
| Evaluator | Per-test-case judge calls; judge-outage detection | code → pass/fail per case | `services/evaluatorService.js` |
| Leaderboard service | Redis sorted-set scores, tie-break encoding, SSE emitter, Mongo warm | score → ranked board | `services/leaderboardService.js` |
| Rate limiter | Per-student sliding window + queue-depth backpressure | submit → allow/429 | `services/rateLimiterService.js` |
| Results controller | Mongo result save + Redis update + SSE broadcast; leaderboard read (Redis-first) | marks → board | `controllers/results.controller.js` |

### Deployment architecture (as-is)

Local/CI: Docker Compose — mongo 7.0.14, redis 7.4.1, postgres 16.4, rabbitmq 3.13.7-management, plus profiled `backend` and `worker` services (node:22.11.0-alpine). Legacy production: Vercel (`backend/vercel.json`, frontend on Vercel) — note the async worker model does **not** fit Vercel's serverless model, so the queued architecture targets a VM/container deployment (Compose), a migration caveat worth stating plainly. No CI pipeline exists.

---

## 5. Low-Level Architecture

`backend/index.js` boots in order: `dotenv` → `validateEnv()` (fail-fast on missing `mongo_url`/`JWT_SECRET`; PG password required when PG enabled) → Mongo connect → Postgres (if enabled) → Redis (if enabled) → `initServices()` composition root (`services/index.js` wires jobStore/publisher/evaluator/rate limiter/leaderboard from whichever connections exist) → HTTP listen. Workers are a **separate entrypoint** (`workers/evaluationWorker.js`, `npm run worker`) requiring Postgres + RabbitMQ. Graceful shutdown closes HTTP, PG, Redis, Mongo on SIGTERM/SIGINT.

Design patterns actually present: composition root / dependency injection (every new service is a factory taking `{pool|redis|channel|evaluator}`, which is what makes the 14 unit tests possible with hand-written fakes); state machine persisted in Postgres with conditional-UPDATE transitions; TTL+DLX retry topology; score-encoding trick for single-read leaderboard ranking; Redis-first/Mongo-fallback cache-aside with warm-on-miss; feature flags (`REDIS_ENABLED`, `POSTGRES_ENABLED`, `RABBITMQ_ENABLED`) with explicit degraded modes — the submission service even has an inline-evaluation fallback when no publisher exists, and the leaderboard returns `null` to trigger the Mongo path.

Legacy patterns to be able to criticise: controllers doing data access + business logic + response shaping in one function; duplicated `saveResults` in two controllers (the `questionController.js` copy is dead); `ExamResults` imported twice under two names in one file; global state via module singletons; errors shaped inconsistently (`{error}`, `{message}`, raw strings).

---

## 6. Complete End-to-End Flows

### 6.1 Flow A — Teacher creates an exam (`questionController.createQuestions`)

`POST /api/user/questions` validates shape by hand (roomId, numeric counts, `questions.length === numQuestions`, every question exactly **5 test cases**, each with input+expectedOutput) → saves one `Question` document (roomId, numQuestions, studentQuestions, embedded questions) → 201. Edge cases: no duplicate-room guard (two exams can share a roomId; later `findOne` picks an arbitrary one — a real fairness bug); validation is imperative, not schema-based.

### 6.2 Flow B — Student gets questions (`getQuestionsByRoomId`)

`GET /api/user/questions/:roomID` → `findOne({roomId})` → **in-place shuffle** of the embedded array (`sort(() => 0.5 - Math.random())`, a biased shuffle that also mutates the Mongoose array in memory) → slice `studentQuestions` → return. Intended effect: each student sees a different subset/order. Traps: shuffle happens *after* load per request (no per-student persistence — refresh gives a new subset, an exam-integrity hole), and `auth.controller.getquestionset` duplicates this idea but references an unimported `Question` model → **runtime ReferenceError → 500** on `GET /getquestionset` **[GAP]**.

### 6.3 Flow C — Legacy synchronous run/submit (still the UI path)

`POST /api/user/compilecode` (`compiler.controller.js`): maps language (`Java→java`, `Python→py`, default `py`), posts form-encoded code+input to the CodeX API. `action:"run"` → one call, output returned. `action:"submit"` → `Promise.all` over test cases, one judge call each, compares trimmed output to expected. The HTTP request waits for the slowest judge call — with 5 cases and a slow/dead judge this is seconds of blocked request, no timeout configured on axios, no retry. **[GAP]** `frontend/QuestionsSolving.jsx` still submits this way; the async API below is not yet wired into the UI.

### 6.4 Flow D — Async submission (the new path)

```mermaid
sequenceDiagram
    participant S as Student
    participant API as POST /api/submissions
    participant RL as rateLimiterService
    participant PG as jobStore (Postgres)
    participant MQ as RabbitMQ
    participant W as Worker
    participant J as CodeX judge
    S->>API: {studentId, roomId, code, testCases} + Idempotency-Key
    API->>RL: queue depth + per-student window (30/min)
    alt limited
        RL-->>S: 429 + Retry-After
    else admitted
        API->>PG: INSERT job QUEUED (ON CONFLICT idempotency DO NOTHING)
        alt duplicate key
            PG-->>S: 200 original {jobId, duplicate:true}
        else new job
            API->>MQ: publish {jobId} (persistent)
            API-->>S: 202 {jobId, status: QUEUED}
            MQ->>W: deliver (prefetch 5)
            W->>PG: claim UPDATE ... WHERE status=QUEUED (or stale RUNNING)
            alt already claimed/succeeded
                W->>MQ: ack, skip (duplicate delivery absorbed)
            else claimed
                W->>J: one call per test case
                alt judge down for ALL cases
                    W->>PG: failJob → retry queue (TTL 5s) → … → DEAD + DLQ
                else evaluated
                    W->>PG: succeedJob(result: per-case pass/fail, counts)
                    W->>MQ: ack
                end
            end
        end
    end
    S->>API: GET /api/submissions/:jobId (poll) → status + result
```

Crash semantics: a worker that dies after claiming never acks; RabbitMQ redelivers, and once `updated_at` is older than `STALE_JOB_MS` (60 s) another worker's claim succeeds — verified live in the benchmark's crash test (Appendix A). Replay: `POST /api/submissions/:jobId/replay` resets a `FAILED/DEAD` job to `QUEUED` (attempts zeroed) and republishes.

### 6.5 Flow E — Results & live leaderboard

Student finishes → frontend computes marks and `POST /api/user/saveresults {roomId, rollnumber, totalmarks}` → `results.controller.saveResults`: Mongo find-one-room → update-or-push embedded result → save (read-modify-write; two simultaneous saves for the same room can lose one — **[GAP]**, fix in §18) → then Redis `ZADD leaderboard:<room>` with encoded score, and the in-process emitter pushes the fresh board to SSE subscribers. Reads: `GET /leaderboard/:roomId` tries Redis first (one `ZREVRANGE`), falls back to Mongo sort and warms Redis. `GET /leaderboard/:roomId/stream` (SSE) sends the current board, then every update, with 25 s heartbeats; the React page's "Go Live" button consumes it via `EventSource`. Ordering guarantee: `score = marks×10¹³ + (MAX_TS − achievedAtMs)` so higher marks rank first and earlier finishers win ties — in a single sorted-set read, no secondary sort.

### 6.6 Flow F — Auth (as implemented)

Admin signup: email regex + password ≥8 → duplicate check → `bcryptjs.hashSync(pw, 10)` → save. Signin: find → `compareSync` → `jwt.sign({id})` (**no expiry**) → httpOnly cookie `access_token` (+ token in body for students). Student signup/signin mirrors this with roll numbers. **[GAPS]** No middleware ever verifies the cookie/token — every route below is effectively public; hashing is the *sync* bcrypt API (blocks the event loop ~100 ms+ per auth call); admins and students share one secret and token shape, so roles are indistinguishable even if verification were added.

---

## 7. API Design (verified from routes)

| Method & path | Purpose | Notes |
|---|---|---|
| POST `/api/user/adminsignup` · `/adminsignin` · `/studentsignup` · `/studentsignin` | auth | cookie JWT, no verification anywhere |
| POST `/api/user/questions` · GET `/api/user/questions/:roomID` · GET `/api/user/getquestionset` | exam management | last one **broken** (unimported model) |
| POST `/api/user/compilecode` | legacy sync run/submit | blocks on judge; UI still uses it |
| POST `/api/user/saveresults` · GET `/api/user/leaderboard/:roomId` | results + board | Redis-first read, Mongo fallback |
| GET `/api/user/leaderboard/:roomId/stream` | SSE live board | heartbeat 25 s |
| POST `/api/submissions` · GET `/api/submissions/:jobId` · POST `/api/submissions/:jobId/replay` · GET `/api/submissions/health/queues` | async evaluation (new) | 202/200-duplicate/429 semantics; 503 when PG disabled |
| GET `/` · GET `/health` · GET `/api/question` (sample) · GET `/fullStat` (501 stub) | misc | `/fullStat` is a deliberate 501 |

Response shapes are inconsistent in legacy code (`{error}` vs `{message}` vs bare strings; new endpoints use `{jobId,status,...}` / `{error}` with proper status codes). **[GAPS]** No auth on any route; no pagination (leaderboard caps at top 100 by default); `frontend` `StudentResult.jsx` calls `/leaderboard/:roomId/:rollNumber`, a route shape that **does not exist** (the matching `Result` controller is never routed) — that page cannot work as wired; no request schemas (Joi/zod) anywhere.

---

## 8. Database Design

### 8.1 Why Mongo + Postgres + Redis?

Mongo holds the domain (people, exams, results) where the model is document-shaped and pre-existing. Postgres was added for exactly one job — a **state machine with atomic claim + unique idempotency** — because "only one worker may own job X, and submit X may create only one job" are conditional-update/unique-constraint statements that Postgres makes declarative. Redis exists because a leaderboard *is* a sorted set and a sliding-window rate limiter *is* a sorted set of timestamps. One store could do all three jobs worse; the cost is three systems and no cross-store transaction (result save and leaderboard write are sequential with a logged failure path, Mongo remains truth).

### 8.2 MongoDB collections (`backend/models/`)

| Collection | Shape | Indexes | Notes |
|---|---|---|---|
| `admins` | email (unique), password | unique email | bcryptjs hash |
| `students` | rollnumber (unique, Number), password | unique rollnumber | timestamps |
| `questions` (exams) | roomId, numQuestions, studentQuestions, embedded questions[ {questionText, testCases[5]} ] | **none on roomId** | duplicate rooms possible; every lookup is a collection scan without the index |
| `examresults` | roomId, **embedded results[ {rollnumber, totalmarks, timestamp} ]** | none | one doc per room grows unbounded; find-modify-save race loses concurrent saves |

### 8.3 PostgreSQL `submission_jobs`

```sql
job_id TEXT PK, idempotency_key TEXT UNIQUE, student_id TEXT, room_id TEXT,
question_id TEXT, language TEXT, payload JSONB, result JSONB, last_error TEXT,
status CHECK (QUEUED|RUNNING|SUCCEEDED|FAILED|DEAD), attempts, max_attempts,
created_at, updated_at
INDEX (status, created_at), (student_id, created_at DESC), (room_id, created_at DESC)
```

Transitions are single conditional UPDATEs (`claimJob` only fires from `QUEUED` or stale `RUNNING`; `succeedJob` only from `RUNNING`; `replayJob` only from `FAILED/DEAD`), so illegal transitions are unrepresentable rather than checked. `attempts` increments on claim; `failJob` parks to `DEAD` when `attempts >= max_attempts`.

### 8.4 Redis keyspace

| Key | Type | Purpose |
|---|---|---|
| `leaderboard:<roomId>` | sorted set, member=rollnumber, score=marks×10¹³+(MAX_TS−achievedMs) | ranking + tie-break in one structure |
| `submit-rate:<studentId>` | sorted set of timestamps | sliding-window admission (window via `ZREMRANGEBYSCORE`) |

### 8.5 RabbitMQ topology

`testbuddy.submissions` (main) · `testbuddy.submissions.retry` (`x-message-ttl=5000`, DLX back to main) · `testbuddy.submissions.dlq`. All durable, messages persistent. Retry-via-TTL-queue prevents the nack-requeue hot loop; DLQ + Postgres `DEAD` state give two views (broker + DB) of parked work, reconciled by the replay endpoint.

---

## 9. Technology Deep Dives

### 9.1 RabbitMQ work queue (vs Kafka/Bull)

Chosen because evaluation is **command work** ("judge job X once, tell me when it's done"), not an event stream: per-message ack/nack, prefetch-based flow control (`WORKER_PREFETCH=5`), and DLX routing are exactly the primitives needed. Kafka would give replay/log semantics nobody consumes here and weaker per-message control; Bull-on-Redis would reuse Redis but its retry/idempotency story stays application-level and Redis already carries leaderboard+rate-limit load. Failure modes: broker down ⇒ publishes fail at intake (job is already persisted `QUEUED` in Postgres, so enabling publisher-later + a sweeper would recover — today the API throws; named gap). Retry queue TTL (5 s × up to 3 attempts) is fixed-delay, not exponential — acceptable at 3 attempts; a `x-delay` plugin or per-attempt queues would be the upgrade. Remove RabbitMQ and the inline fallback in `submissionService` still functions (synchronously), which is the honest degradation story.

### 9.2 PostgreSQL claim-based idempotency

The whole correctness story is one statement: `UPDATE … SET status='RUNNING', attempts=attempts+1 WHERE job_id=$1 AND (status='QUEUED' OR (status='RUNNING' AND updated_at < now()-stale))`. Whoever's UPDATE matches owns the job; everyone else gets zero rows and acks/skips. Combined with `ON CONFLICT (idempotency_key) DO NOTHING` at creation, the system tolerates: double-clicks, client retries with the same key, identical payload resubmits (SHA-256 key derivation when no key is supplied), broker redelivery, and worker crashes (stale reclaim). This is the pattern to whiteboard. At 10×, claims remain row-lock-cheap; at 100×, partition by room/date and archive terminal jobs.

### 9.3 Redis leaderboard + SSE

Sorted set gives O(log N) write and O(log N + k) top-k read; the composite score folds the tie-break *into* the sort key, avoiding a second pass. SSE (not WebSockets) because the flow is server→spectator only: plain HTTP, `EventSource` auto-reconnects, no socket state to manage; the fan-out emitter is in-process, so **multi-instance API deployments would only push updates that originated on the same instance** — Redis pub/sub behind the emitter is the scale fix (leaderboard data itself is already shared). Polling fallback remains the old GET. Remove Redis and reads fall back to Mongo sort (correct, slower, and SSE goes quiet because `recordScore` no-ops its broadcast source — actually the emitter lives in the service which still runs without Redis; boards would be empty over SSE — a subtle coupling to know).

### 9.4 The external judge (CodeX) — the real bottleneck and SPOF

Every evaluation is N HTTPS form posts to `api.codex.jaagrav.in`, no timeout, no SLA, observed returning 503 during live testing. The evaluator (`services/evaluatorService.js`) extracts that call behind an interface (`createCodexEvaluator({http})`) so Judge0 or a self-hosted sandbox can replace it via `CODEX_API_URL`. The most important semantic: a judge *transport* failure for all cases throws `JUDGE_UNAVAILABLE` (retryable job failure), while a student's wrong output is a normal failed test case — conflating them would either fail innocent students or retry hopeless code. At contest scale the judge, not RabbitMQ/Postgres, sets the throughput ceiling (self-hosted Judge0 workers are the real answer).

### 9.5 Admission control (rate limiting as fairness)

Final-minute rushes are a *fairness* problem as much as a load one: one student flooding submits can starve the judge for everyone. Two layers: per-student sliding window (30/min default, Redis sorted set of timestamps; in-process Map fallback that is single-instance-only and says so) and global queue-depth backpressure (reject at `MAX_QUEUED_JOBS` with `Retry-After`). Rejection happens *before* job creation, so rejected work costs almost nothing.

### 9.6 Legacy synchronous compiler — why it remains

`POST /compilecode` is kept because the React solving page uses it for both Run and Submit, and Run (single case, interactive) is legitimately synchronous. The migration path is: Submit → `/api/submissions` + poll/SSE for result; Run stays sync. Until the UI moves, the platform's headline async benefit is backend-proven but user-invisible — say this before the interviewer finds it in `QuestionsSolving.jsx`.

---

## 10. System Design Decisions and Trade-offs

| Decision | Current implementation | Alternative | Why current | Trade-off / cost |
|---|---|---|---|---|
| Evaluation execution | Async workers via RabbitMQ | Synchronous in HTTP (legacy) | HTTP stays fast; scale workers independently | Eventual result; needs polling/SSE UX |
| Job state store | PostgreSQL conditional UPDATEs | Mongo job collection; Redis | Atomic claim + unique key are declarative | Third data system |
| Broker | RabbitMQ (ack/nack, DLX) | Kafka; Bull | Work-queue semantics per message | No event replay; TTL retry is fixed-delay |
| Retry strategy | TTL retry queue → DLQ, max 3 | Immediate nack-requeue; exponential plugin | No hot loop; parked work is inspectable | Fixed 5 s delay; DLQ needs manual replay |
| Leaderboard | Redis sorted set + SSE, Mongo fallback | Mongo sort per read; WebSockets | Native structure; one-way push fits SSE | Redis dependency; in-process emitter is single-instance |
| Idempotency key | Client header or SHA-256 of payload | Server-only UUID per request | Safe client retries + dedupe of identical submits | Identical legitimate resubmits (same code twice) also dedupe — desired in exams, debatable elsewhere |
| Score tie-break | Encoded into sorted-set score | Secondary sort in app | One-read ranking | Score precision limits (marks bounded by 10¹³ factor) |
| Judge | External CodeX API | Judge0 self-hosted; in-process sandbox | Zero sandboxing work | SPOF, 503s, 2 languages, no timeout |
| Results storage | Embedded array in one Mongo doc/room | One doc per result + indexes | Pre-existing; simple reads | Lost-update race; unbounded growth |
| Auth | JWT issued, **never verified** | Verify middleware + roles | (Historical accident, not a decision) | All routes public today — top fix |
| Workers | Separate process, prefetch 5 | In-API processing | Crash isolation; independent scaling | Extra deployment unit (doesn't fit Vercel serverless) |
| Config | Central env module, flags, fail-fast | Scattered `process.env` (legacy style) | One place; safe degraded modes | Legacy vars (`mongo_url`) kept for compatibility |

**Implemented vs proposed:** everything above is in code today except the "alternative" column. Auth verification, UI migration to async submit, per-result Mongo documents, Redis pub/sub for SSE, and a self-hosted judge are proposals (§18), not features.

---

## 11. Performance and Scalability

| Operation | Mechanism | Complexity |
|---|---|---|
| Submit (intake) | rate-limit check + PG insert + publish | O(1)-ish; judge not involved |
| Claim | single-row conditional UPDATE | O(1) with PK |
| Leaderboard read | `ZREVRANGE` top-k | O(log N + k) |
| Leaderboard write | `ZADD` | O(log N) |
| Legacy leaderboard | Mongo find + JS sort of embedded array | O(N log N) per read |
| Evaluation | N judge HTTP calls (dominant cost) | external-bound |
| Question fetch | Mongo findOne + shuffle/slice | O(N) in-memory, no roomId index **[GAP]** |

**Bottlenecks in order:** (1) external judge latency/availability — the pipeline around it does ~1,690 jobs/s with a fake judge, real throughput is whatever CodeX/Judge0 sustains; (2) embedded results document (write contention + growth at 500+ students/room); (3) single Redis/API instance for SSE fan-out; (4) bcrypt *sync* hashing on auth paths; (5) no Mongo index on `roomId` (both exams and results).

**Scale path:** 500-student room (measured fine) → 5k concurrent: Judge0 pool + more workers (prefetch tuning), per-result Mongo docs with `(roomId, totalmarks)` index as fallback, Redis pub/sub SSE, auth verify + async bcrypt. 50k: shard rooms across Redis/Mongo clusters, partition `submission_jobs` by month, regional judge pools, queue per exam-window. The queue/PG core does not change shape.

**Measured numbers** (full provenance in Appendix A): pipeline 3,000 jobs @ ~1,690/s (fake evaluator); leaderboard 500 participants, 1,000 reads @ 5,051 req/s, p50 9 ms/p95 12 ms; tests 14/14. The "500+ participants / 3,000+ submissions" phrasing is now backed at exactly those scales locally; "adopted by CBIT" is not a code-verifiable claim.

---

## 12. Reliability and Failure Handling

| Scenario | Today | Risk | Production fix |
|---|---|---|---|
| Worker crashes mid-evaluation | No ack → redelivery; stale `RUNNING` reclaimed after 60 s (verified) | Job delayed ~60 s | Heartbeat-updated `updated_at` for faster reclaim |
| Duplicate delivery (broker) | Claim returns null / status SUCCEEDED → ack + skip; 50 injected dupes → 0 extra evaluations (verified) | None observed | — |
| Duplicate submit (client) | Idempotency key (`Idempotency-Key` header or payload hash) returns original job | Two *different* keys for same intent still create two jobs | UI supplies a stable per-attempt key |
| Judge down | All-cases failure → `JUDGE_UNAVAILABLE` → retries → DEAD+DLQ; student not scored zero (verified live against real 503s) | Jobs pile in DLQ during long outages | Judge health check + pause consumption; self-hosted judge |
| Poison submission (malformed msg) | Sent straight to DLQ, worker survives (unit-tested) | DLQ unmonitored | DLQ depth alert + replay tooling (endpoint exists) |
| RabbitMQ down at submit | Job persisted QUEUED, publish throws → request 500 | Stuck QUEUED jobs until manual publish | Outbox/sweeper that republishes QUEUED-without-message jobs |
| Postgres down (enabled) | Boot fails fast; worker exits | Total submission outage (legacy compile still works) | PG HA; explicit degraded banner |
| Redis down | Leaderboard falls back to Mongo; rate limiter degrades to in-process map; SSE boards stop updating | Slower reads; per-instance limits | Redis HA; SSE fallback to polling (UI already can fetch) |
| Concurrent result saves (same room) | Find-modify-save on embedded array | **Lost results** under simultaneity | One doc per result + unique (roomId, rollnumber) + upsert |
| API restart | Jobs/queue/leaderboard state all external (PG/Rabbit/Redis) | In-flight HTTP only | — (already the right shape) |
| Student refreshes during exam | New random question subset served | Exam integrity | Persist assigned subset per (room, student) |

---

## 13. Security

**Implemented:** bcrypt password hashing (cost 10); httpOnly cookie for the token; input shape validation on exam creation and new submission endpoints (400s with messages); `Idempotency-Key` handling doesn't trust client identity beyond the key; env-based secrets with fail-fast startup; judge payload is form-encoded data, never shell-executed locally.

**Gaps (the interview will find these — raise them first):** (1) **No route verifies JWTs** — signup/signin exist, but questions, compile, results, leaderboard and the new submission endpoints are all unauthenticated; anyone who knows a roomId can read/post results. (2) Tokens have **no expiry** and admin/student tokens are indistinguishable. (3) `bcryptjs.hashSync/compareSync` block the event loop. (4) User code runs on a third-party API over the public internet (data exposure; no timeout). (5) No rate limiting on legacy auth/compile routes (the new limiter covers only `/api/submissions`). (6) CORS allows the production frontend + localhost with credentials. The fix list is mechanical: verify middleware + role checks, async bcrypt, `exp` on tokens, timeouts on judge calls — none requires redesign.

---

## 14. Deployment and Infrastructure

Docker Compose (repo root): mongo 7.0.14, redis 7.4.1-alpine, postgres 16.4-alpine (healthcheck), rabbitmq 3.13.7-management-alpine (management UI on 15672), and profiled `backend`/`worker` services from `backend/Dockerfile` (node:22.11.0-alpine, `npm ci --omit=dev`). All feature flags off by default so a Mongo-only legacy boot still works; enabling PG without a password/URL aborts startup. Legacy production targets Vercel (frontend + `backend/vercel.json`) — which cannot host the long-running worker, so the queued deployment is Compose/VM-shaped; treat Vercel as the legacy demo path. No CI, no migrations framework (schema is `CREATE TABLE IF NOT EXISTS` at boot), secrets via `.env` (`backend/.env.example` documents every variable).

### Testing strategy

14 tests via Node's built-in runner (`npm --prefix backend test`): job-store state machine against a fake pg pool (claim contention, stale reclaim, DEAD/replay, idempotency), worker handler (exactly-once, retry→DLQ, malformed→DLQ), submission-service dedupe, leaderboard ordering/tie-break, rate-limiter window, evaluator pass/fail + `JUDGE_UNAVAILABLE`. All external clients are injected fakes — fast and deterministic, at the cost of no contract coverage against real pg/Rabbit (that gap is closed manually by the benchmark scripts, Appendix A). No frontend tests exist.

---

## 15. Resume Points — XYZ Format

*"Accomplished X, as measured by Y, by doing Z." Evidence for every metric is in Appendix A. Phrasing stays inside what you can demo.*

### 15.1 Five strongest

1. Made code evaluation non-blocking and exactly-once, as measured by **3,000 jobs processed at ~1,690 jobs/sec with 0 duplicate evaluations out of 50 deliberately duplicated deliveries**, by moving judging behind RabbitMQ workers with PostgreSQL-persisted job states, unique idempotency keys and an atomic claim operation.
2. Delivered sub-second live leaderboards for **500-participant rooms (p95 12 ms across 1,000 reads at 5,051 req/sec)**, by replacing per-request Mongo sorting with a Redis sorted set (tie-break encoded in the score) and pushing updates over Server-Sent Events.
3. Eliminated lost and double-credited submissions under worker crashes, verified by a **crash test in which a job abandoned mid-evaluation was reclaimed and completed**, using stale-claim recovery (`RUNNING` rows older than 60 s are reclaimable), bounded retries through a TTL retry queue, and a dead-letter queue with an admin replay endpoint.
4. Protected students from platform failures: when the external code judge was down, jobs now **retry and park in the DLQ instead of recording a zero score** — distinguishing judge outages (`JUDGE_UNAVAILABLE`) from genuine wrong answers per test case.
5. Built the full assessment platform — exam rooms with per-student randomised question sets, browser code editor, judging, results and live rankings — with React/Node.js, MongoDB, PostgreSQL, RabbitMQ and Redis, and **14/14 automated tests** covering the job state machine, worker idempotency, leaderboard ordering and rate limiting.

### 15.2 Five backend-focused

1. Designed a PostgreSQL job state machine (`QUEUED→RUNNING→SUCCEEDED/FAILED→DEAD`) whose transitions are single conditional UPDATEs, making illegal states unrepresentable and worker ownership atomic.
2. Implemented submission admission control — per-student sliding-window rate limiting (30/min) plus queue-depth backpressure with `429 + Retry-After` — so contest-end submission rushes degrade politely instead of collapsing the judge.
3. Extracted code evaluation behind an injectable evaluator interface (external judge today, Judge0-ready via one env variable), with per-test-case results and explicit judge-health semantics.
4. Added a central, fail-fast environment configuration module and feature flags (`POSTGRES_ENABLED`, `RABBITMQ_ENABLED`, `REDIS_ENABLED`) with documented degraded modes, plus Docker Compose for the five-service stack.
5. Kept the legacy synchronous run/submit API intact while adding the async submission API (`202`/duplicate-`200`/`429` semantics, status polling, queue-health endpoint) — a zero-breakage migration path.

### 15.3 Five distributed-systems-focused

1. Achieved exactly-once evaluation over at-least-once delivery by pairing RabbitMQ redelivery with a Postgres claim — whoever's conditional UPDATE wins owns the job.
2. Contained poison messages with a TTL dead-letter retry queue (no hot-loop requeues) and a DLQ whose jobs are replayable after fixes.
3. Made submission intake idempotent at two levels: client `Idempotency-Key` header, or a SHA-256 payload hash when no key is supplied.
4. Encoded a two-dimensional ordering (marks, then earliest finisher) into a single sorted-set score so ranking is one `ZREVRANGE`, not an application-side sort.
5. Separated command work (RabbitMQ jobs) from domain records (Mongo) and hot ranking state (Redis), choosing each store per access pattern and documenting the degraded mode when any one is off.

### 15.4 Five performance/scalability-focused

1. Benchmarked the queue/state pipeline at ~1,690 jobs/sec (3,000 jobs, fake judge) — and identified the external judge, not the pipeline, as the true throughput ceiling.
2. Cut leaderboard reads from O(N log N) Mongo sorts to O(log N + k) sorted-set reads; measured p50 9 ms at 500 participants.
3. Replaced polling with SSE fan-out so 500 spectators cost ~zero API reads between score changes.
4. Capped worker concurrency with RabbitMQ prefetch (5) so a slow judge back-pressures the queue instead of overwhelming worker memory.
5. Indexed Postgres job queries by `(status, created_at)`, `(student_id, …)`, `(room_id, …)` for ops visibility without table scans. *(And the honest counterpoint: Mongo `roomId` indexes are still missing — §18.)*

### 15.5 Three ownership / problem-solving

1. Found and fixed a fairness bug class — judge outages recorded as student zeros — by making all-cases judge failure a retryable job error, discovered by actually running the stack against the live judge (which returned 503s).
2. Discovered during benchmarking that identical submissions correctly dedupe into one job (300 test jobs collapsed to 100 unique student×payload pairs), and turned that into the documented idempotency contract instead of a surprise.
3. Audited my own codebase and documented its real gaps — unverified JWTs, a broken `getquestionset` endpoint, an unrouted result page, dead dependencies — with fixes, rather than letting the README claim a finished platform.

### 15.6 ⭐ Best 3 for an SDE-2 backend resume

1. **Built an asynchronous code-evaluation pipeline (RabbitMQ + PostgreSQL job states + idempotent workers) that processed 3,000 jobs at ~1,690/sec with zero duplicate evaluations under injected duplicate deliveries and a verified worker-crash recovery.**
2. **Replaced per-request leaderboard sorting with a Redis sorted-set + SSE design serving 500-participant leaderboards at p95 12 ms.**
3. **Implemented queue-based fairness controls — per-student rate limiting, queue-depth backpressure, bounded retries with DLQ and admin replay — for a real-time coding-assessment platform (Node.js, MongoDB, PostgreSQL, RabbitMQ, Redis).**

*Demo rule: each bullet reproduces in minutes (`npm test`, `bench:submissions`, `bench:leaderboard` — Appendix A). "Adopted by CBIT" stays only if it's your true story to tell; no benchmark can prove it.*

---

## 16. SDE-2 Interview Questions and Answers

### The 25 most important

**Q1. Walk me through a submission, end to end.** UI (today) posts synchronously to `/compilecode`; the new path: `POST /api/submissions` → rate-limit + queue-depth check → Postgres insert `QUEUED` under an idempotency key → publish to RabbitMQ → `202 {jobId}`. A worker claims the job with one conditional UPDATE, calls the judge per test case, writes the result and marks `SUCCEEDED`, then acks. The student polls `GET /api/submissions/:jobId`. On failure: `FAILED` + republish to a TTL retry queue; at 3 attempts, `DEAD` + DLQ, replayable by an admin.

**Q2. How do you guarantee exactly-once evaluation?** You can't guarantee exactly-once *delivery* (RabbitMQ is at-least-once), so you guarantee exactly-once *effect*: job creation is idempotent (`ON CONFLICT DO NOTHING` on the key), and consumption is guarded by the atomic claim — a job only leaves `QUEUED` (or stale `RUNNING`) for one worker. Redeliveries find `SUCCEEDED`/claimed states and ack-skip. Benchmark: 50 duplicate deliveries, 0 extra evaluations.

**Q3. What if a worker crashes mid-evaluation?** It never acks, so RabbitMQ redelivers; the job sits `RUNNING` until `updated_at` is 60 s stale, then another worker's claim succeeds and it completes. The benchmark's crash test abandons a claimed job, ages it, and watches it reach `SUCCEEDED`. Trade-off: up to ~60 s delay; heartbeats would shrink it.

**Q4. Why RabbitMQ and not Kafka?** This is command work, not an event log: per-message ack/nack, prefetch flow control, DLX retries. Kafka's strengths (replay, stream processing) have no consumer here. If analytics later wants every submission event, I'd publish events *in addition*, not replace the work queue.

**Q5. Why PostgreSQL for jobs when you already have Mongo?** The claim is a conditional state transition with a uniqueness guarantee. In Postgres that's one UPDATE with a WHERE clause and a UNIQUE constraint — declarative and race-proof. In Mongo I'd hand-assemble the same with `findOneAndUpdate` + unique index (possible, and a fair alternative to name), but SQL made the state machine and ops queries (`GROUP BY status`) cleaner. Redis was wrong for durability.

**Q6. How does the leaderboard stay sub-second at 500+ students?** Writes: `ZADD` O(log N). Reads: `ZREVRANGE` top-k O(log N + k). The tie-break (earlier finisher wins) is folded into the score (`marks×10¹³ + (MAX_TS − achievedAt)`), so one read returns the final order — no app-side sort. Measured p95 12 ms over 1,000 reads with 500 seeded participants. And spectators mostly don't read at all: SSE pushes on change.

**Q7. Why SSE instead of WebSockets or polling?** Traffic is one-way (server → spectators), so SSE gives push without socket bookkeeping, and `EventSource` reconnects for free. Polling 500 spectators every few seconds is exactly the read load the design removes. Caveat I know: the emitter is in-process, so SSE only carries updates from the same API instance — Redis pub/sub is the multi-instance fix.

**Q8. What happens when the judge goes down during a contest?** The evaluator separates transport failure from wrong answers: if *every* test case fails at the HTTP level, it throws `JUDGE_UNAVAILABLE`; the job retries via the retry queue and eventually parks in the DLQ — no student gets a zero for our outage. I found this by running against the real judge, which returned 503s; before the fix those became `SUCCEEDED` with 0 passed. Long-term: self-hosted Judge0 removes the SPOF.

**Q9. How do you stop one student from flooding submissions?** Two layers before any job exists: a per-student sliding window (30/min, Redis sorted set of timestamps) and global queue-depth backpressure (`MAX_QUEUED_JOBS`, 429 + Retry-After). Rejecting at intake costs a Redis check; accepting-and-collapsing costs the whole room's exam.

**Q10. Duplicate submissions — double-click, retry, same code twice?** Client can send `Idempotency-Key`; without one we hash student+room+question+payload (SHA-256) as the key. A repeat returns the *original* job with `duplicate:true` and HTTP 200 — no new evaluation. It also means re-submitting byte-identical code intentionally returns the old result; in an exam that's the desired fairness semantic, and a changed program produces a new key.

**Q11. Your auth — walk me through it. (trap)** Signup/signin hash with bcryptjs and issue a JWT cookie… and then nothing verifies it. Every route is currently public, tokens never expire, and there's no role enforcement. That's the top security fix: verify middleware, `exp`, admin/student separation, async bcrypt (the sync calls block the loop). I'd rather say this first than have you find it.

**Q12. Where's the race in saving results?** `saveResults` does find-one-room → mutate embedded array → save. Two students finishing simultaneously can read the same document and one's save overwrites the other's result. Fix: one document per (room, rollnumber) with a unique index and atomic upsert (`$set` on totalmarks), which also stops the room document growing forever.

**Q13. How does retry work without a hot loop?** Failures don't nack-requeue. The worker acks the original and publishes to a retry queue with a 5 s message TTL whose dead-letter exchange routes back to the main queue. So a failing job cycles at most every ~5 s, three times, then DLQ. Exponential backoff would need per-attempt queues or a delayed-message plugin — with max 3 attempts, fixed delay is a defensible simplification.

**Q14. What if RabbitMQ is down when a student submits?** The job row is already persisted `QUEUED`; the publish throws and the student gets a 500 — the work isn't lost, but nothing re-publishes it today. The correct pattern is a sweeper/outbox that periodically publishes `QUEUED` jobs lacking broker confirmation. I can describe it precisely because the current gap is precise.

**Q15. What's your actual throughput ceiling?** Not my pipeline — the benchmark does ~1,690 jobs/s with an instant fake evaluator. The real ceiling is the judge: each job is N sequential-ish HTTPS calls to a third-party API with no timeout configured. That's why the evaluator is behind an interface and `CODEX_API_URL` exists: Judge0 with its own worker pool is the scaling move, plus axios timeouts today.

**Q16. How do you know the leaderboard ordering is correct, including ties?** Unit test: three students, marks 80/80/90, the two 80s finish at different times — expected order 90, earlier-80, later-80, asserted exactly. The encoding makes the sorted set itself the proof: `ZREVRANGE` output *is* the ranking.

**Q17. Why not evaluate in the API process with a thread pool / Bull?** Crash isolation and independent scaling: a worker dying mid-evaluation must not take HTTP down, and evaluation throughput scales by adding worker processes, not API instances. In-process queues also die with the API on deploys. The separate `npm run worker` entrypoint is deliberate.

**Q18. How would you add plagiarism detection? (new-idea question)** At `succeedJob` time, hash normalised code (strip comments/whitespace) per (room, question); identical hashes across students flag exact copies cheaply. For near-duplicates, token-based similarity (winnowing/MOSS-style) as an offline job over the same queue with a different job type — the job-state machinery generalises. I haven't built it; it's the natural next feature.

**Q19. The frontend still uses the synchronous endpoint. Why should I believe the async migration?** Because the backend contract is complete and independently verified: 202/poll/replay/health all work against the real stack (I ran a submission through RabbitMQ to `SUCCEEDED`). The UI change is small (submit → poll jobId → render result). Shipping backend-first with the legacy path intact is a legitimate sequencing decision — but yes, until `QuestionsSolving.jsx` moves, users don't feel it.

**Q20. What breaks first at 10× (5,000-student contest)?** The judge (external quota/latency) and the single embedded results document per room. Then Redis/API single instances for SSE. Postgres claims and RabbitMQ are nowhere near their limits at that scale. My order of work: Judge0 pool, per-result documents, Redis pub/sub for SSE, Mongo `roomId` indexes (currently missing — every exam fetch scans).

**Q21. How do you test distributed behaviour without flaky tests?** All services are factories with injected clients, so the 14 tests use hand-written fakes that simulate the exact semantics relied on (unique-key conflict, conditional claim, stale reclaim). Real-infrastructure proof is delegated to two benchmark scripts that run the genuine RabbitMQ/Postgres/Redis — deterministic unit tests for logic, live scripts for wiring.

**Q22. What does `attempts` count, and can a job retry forever?** Attempts increments on each successful *claim*, and `failJob` compares against `max_attempts` (default 3): at the cap the job is `DEAD` and the message goes to the DLQ. Nothing retries forever; a human (or the replay endpoint after a fix) is the only way back, which is the correct posture for poison work.

**Q23. How would you make question assignment cheat-resistant?** Today each fetch reshuffles and re-slices — refreshing gives a new subset. Persist the assigned subset per (room, student) on first fetch (Mongo document or Redis), serve the same set on reconnect, and log fetch patterns. Combined with per-student rate limits, that's basic exam integrity; proctoring is out of scope.

**Q24. Observability — what do you have and what's missing?** Have: structured `logName=` logs in new code, `GET /api/submissions/health/queues` (counts by status, depth), RabbitMQ management UI locally. Missing: metrics (submission latency, judge error rate, DLQ depth alerts), tracing, and any alerting. In production the DLQ depth + judge `JUDGE_UNAVAILABLE` rate are the two alerts I'd wire first.

**Q25. Redesign for a national-level exam (100k students)?** Managed everything, regional judge pools (Judge0 on k8s with autoscaling workers), per-result event-sourced scores feeding Redis leaderboards sharded by room, SSE behind Redis pub/sub with sticky gateway tiers, Postgres partitioned job tables, submission intake behind a queue-first API gateway with per-room quotas, verified auth with exam-window tokens, and load tests at 10k concurrent submitters before trusting any of it. Keep: the claim-based idempotency, DLQ discipline, and score encoding — they scale unchanged.

### Rapid-fire bank (Q26–Q50)

26. Why `prefetch=5`? — bounds in-flight judge calls per worker; tune against judge latency/quota.
27. Persistent messages + durable queues — survive broker restart; publisher confirms are *not* enabled (know the gap).
28. What if Postgres is disabled? — `/api/submissions` returns 503; legacy compile still works (explicit degraded mode).
29. Why hash the payload for idempotency? — safe dedupe when clients don't send keys; cost: identical resubmits dedupe too (intended here).
30. Leaderboard without Redis? — Mongo sort fallback + warm-on-read; SSE goes quiet (emitter has no data path).
31. Score encoding precision? — marks×10¹³ must stay within double precision; marks are small ints, safe.
32. `STALE_JOB_MS` too low/high? — low risks double-claim during slow judging (claim guard still protects via status), high delays recovery; 60 s vs multi-second judge calls is the balance.
33. Why node:test over Jest? — zero new deps, native ESM; fakes are hand-rolled either way.
34. Dead dependencies? — `bcrypt`, `compilex`, raw `mongodb` driver: declared, never imported; prune them.
35. `getquestionset` bug? — references unimported `Question`; 500s. Delete or fix + route test.
36. StudentResult page? — calls a route shape that doesn't exist; its controller is unrouted dead code.
37. Duplicate `saveResults`? — exists in two controllers; routes use the results.controller one; delete the other.
38. Exam room uniqueness? — not enforced; two exams can share roomId. Add unique index.
39. Axios timeouts? — none on judge calls; a hanging judge hangs a worker slot (prefetch bounds the blast radius).
40. Why form-encoded judge calls? — that's the CodeX API contract (`qs.stringify`), inherited from the legacy controller.
41. Can workers scale horizontally today? — yes: claims make any number of workers safe; that's the point of the design.
42. How are secrets handled? — `.env` + fail-fast validation; compose uses env substitution with local-only fallbacks.
43. What does `duplicate:true` return — 200 or 202? — 200 for duplicates, 202 for new queued work (semantics an interviewer may probe).
44. Inline fallback — when? — PG enabled but RabbitMQ disabled: job still persisted, evaluated in-process. Useful for small deploys.
45. Frontend live mode failure? — `EventSource.onerror` logs; manual Fetch remains; no auto-fallback implemented (small fix).
46. Marks computation — where? — client-side today (frontend totals test results); a serious platform computes marks server-side from job results (roadmap).
47. Why not store results in Postgres too? — Mongo pre-exists as record; PG was scoped to job states deliberately. Consolidation is a valid alternative to discuss.
48. Queue-health endpoint — who consumes it? — ops/alerts; today it's manual visibility (DLQ depth is *not* in it — Rabbit-side, another gap to name).
49. First three fixes you'd ship? — JWT verification everywhere; per-result Mongo documents + indexes; frontend async submit. Then judge timeouts/Judge0.
50. How do you prove "500+ participants"? — Appendix A: seeded 500 via the public API, measured reads; contest-scale *submission* proof is the 3,000-job pipeline run.

---

## 17. Important Source Files (Top 16 of the new + legacy core)

| # | File | Purpose / key functions | Interview note |
|---|---|---|---|
| 1 | `backend/index.js` | boot order, flag-gated infra, graceful shutdown | degraded-mode story |
| 2 | `backend/config/env.js` | every env var, defaults + fail-fast | config discipline |
| 3 | `backend/db/postgres/schema.js` | `submission_jobs` + indexes | quote the CHECK/UNIQUE |
| 4 | `backend/services/jobStore.js` | create/claim/succeed/fail/replay state machine | the whiteboard file |
| 5 | `backend/queue/rabbitmq.js` | topology (main/TTL-retry/DLQ), publisher | DLX retry pattern |
| 6 | `backend/workers/evaluationWorker.js` | `createMessageHandler`, prefetch consume, crash semantics | exactly-once walk-through |
| 7 | `backend/services/submissionService.js` | admission → persist → publish; inline fallback; dedupe | 202/200/429 contract |
| 8 | `backend/services/evaluatorService.js` | judge calls; `JUDGE_UNAVAILABLE` distinction | fairness fix |
| 9 | `backend/services/leaderboardService.js` | score encoding, ZREVRANGE reads, SSE emitter, warm | one-read ranking |
| 10 | `backend/services/rateLimiterService.js` | sliding window + queue-depth backpressure | fairness under rush |
| 11 | `backend/controllers/submission.controller.js` | submit/poll/replay/health endpoints | API semantics |
| 12 | `backend/controllers/results.controller.js` | Mongo save + Redis update; Redis-first leaderboard | know the embedded-array race |
| 13 | `backend/controllers/compiler.controller.js` | legacy sync judge integration | why async exists |
| 14 | `backend/controllers/auth.controller.js` | signup/signin, JWT issue | the unverified-token trap (and broken `getquestionset`) |
| 15 | `backend/models/ExamResults.js` + `QuestionSchema.js` | embedded results/questions | scaling limits |
| 16 | `frontend/src/pages/DisplayResult.jsx` | fetch + SSE "Go Live" leaderboard | full-stack story |

---

## 18. Limitations and Improvement Opportunities

| # | Limitation (verified) | Impact | Fix (effort) |
|---|---|---|---|
| 1 | JWTs issued but never verified; no route protection; no token expiry | Anyone can read/post anything with a roomId | Auth middleware + roles + `exp` (S) |
| 2 | Frontend submits via legacy sync `/compilecode` | Async benefits invisible to users | Wire submit → `/api/submissions` + poll (S) |
| 3 | Embedded results array: lost-update race, unbounded growth | Missing results at contest scale | Per-result docs, unique (room, rollnumber), upsert (M) |
| 4 | External judge SPOF (503s observed), no timeouts, 2 languages | Contest-stopping dependency | Judge0 self-hosted + timeouts (M) |
| 5 | `getquestionset` broken (unimported model); `StudentResult` route missing; duplicate dead controllers | 500s / dead pages | Fix or delete + route tests (S) |
| 6 | No Mongo index on `roomId` (exams, results) | Collection scans grow with usage | Add indexes (S) |
| 7 | Question subset reshuffles per fetch | Exam integrity (refresh = new paper) | Persist per-student assignment (S) |
| 8 | RabbitMQ-down submit leaves QUEUED jobs unPublished | Stuck jobs | Outbox/sweeper republisher (M) |
| 9 | SSE emitter in-process | Live updates single-instance only | Redis pub/sub fan-out (S) |
| 10 | Marks computed client-side | Tamperable scores | Server-side scoring from job results (M) |
| 11 | Dead deps (`bcrypt`, `compilex`, `mongodb`), sync bcrypt hashing | Confusion; blocked loop on auth | Prune; async bcrypt (S) |
| 12 | No metrics/alerts; DLQ unmonitored; no CI | Blind operations | DLQ/judge alerts, CI with compose (M) |

---

## 19. Final Project Explanation — 2-Minute Interview Version

> "TestBuddy is a coding-exam platform — teachers create exam rooms, students solve coding questions in the browser, and everyone watches a live leaderboard. The original version evaluated code synchronously: one HTTP request per submission, fanning out to an external judge per test case, and the leaderboard re-sorted a MongoDB array on every read. I rebuilt the evaluation path to be asynchronous and exactly-once. Submitting now returns 202 with a job ID; the job is persisted in PostgreSQL and published to RabbitMQ, and separate worker processes evaluate it. Exactly-once comes from Postgres: job creation has a unique idempotency key, and a worker can only claim a job with one atomic conditional update, so double-clicks, client retries, broker redeliveries and even a worker crashing mid-job never produce a duplicate evaluation — I verified that with three thousand jobs at about seventeen hundred a second, fifty deliberately duplicated deliveries, and zero extra evaluations. Failures retry through a delayed retry queue and park in a dead-letter queue with an admin replay endpoint. The leaderboard moved to a Redis sorted set where the tie-break is encoded in the score itself, so reads are one sorted-set call — p95 of twelve milliseconds with five hundred participants — and spectators get pushes over server-sent events instead of polling. I also added per-student rate limiting so a submission rush can't melt the judge, and fourteen automated tests. And I'll tell you the weak spots before you ask: the auth tokens aren't verified yet, the frontend still needs migrating to the async endpoint, and the external judge is a single point of failure I want to replace with a self-hosted one."

## 20. Final Project Explanation — 5-Minute Interview Version

> Start with the 2-minute version, then deepen the three areas interviewers probe:
>
> **Exactly-once pipeline (90 s).** "There are three places a submission can duplicate: the client, the broker, and the worker. Client side, a submission carries an idempotency key — from a header or a hash of the payload — and Postgres has a unique constraint on it, so a retry returns the original job instead of creating work. Broker side, RabbitMQ guarantees at-least-once, so duplicates *will* arrive; the worker's first act is an atomic claim — one UPDATE that only succeeds from QUEUED, or from RUNNING if the row has been stale for sixty seconds, which is how a crashed worker's job gets recovered. If the claim fails, the message is acked and skipped. Evaluation itself separates two failure kinds: a student's wrong answer is data, but the judge being down for every test case throws a distinct error that retries the job and eventually parks it in the dead-letter queue — I found that distinction mattered when the real judge started returning 503s and my first version recorded them as student zeros."
>
> **Leaderboard (60 s).** "A leaderboard is a sorted set, so I stored it in one: per room, member is the roll number, and the score packs marks and finish time into a single number — marks times ten-to-the-thirteen plus the complement of the timestamp — so higher marks win and earlier finishers win ties, all in one ZREVRANGE. Reads measured p95 twelve milliseconds with five hundred participants. Spectators don't even poll: when a score is saved, the board is pushed over server-sent events. Redis down, it degrades to the old Mongo sort — slower but correct."
>
> **Trade-offs and honesty (90 s).** "I picked RabbitMQ over Kafka because this is command work needing per-message acks and dead-letter routing, not an event log. I picked Postgres over Mongo for job state because the claim is a conditional update with a unique key — declarative correctness. The system's real ceiling isn't any of that; it's the third-party judge API, which is why the evaluator sits behind an interface ready for a self-hosted Judge0. Known gaps, in the order I'd fix them: JWTs are issued but never verified, so route protection comes first; results live in an embedded Mongo array that can lose concurrent saves, so per-result documents second; and the React submit button still calls the old synchronous endpoint, so the async path needs its UI moment. The patterns — idempotent intake, claim-based consumption, DLQ discipline, encoded ranking — are the parts that scale; the rest is a prioritised list, and I can walk you through exactly how each number I quoted was measured."

---

## Appendix A — How Every Number Was Produced & How to Validate It

| # | Number | Source & method | Environment | Status |
|---|---|---|---|---|
| 1 | **~1,690 jobs/sec, 3,000 jobs all SUCCEEDED** | `backend/scripts/benchmark-submissions.js`: creates jobs in Postgres, publishes to RabbitMQ, consumes with the real handler + instant fake evaluator; `jobs ÷ elapsed`. **Measures the pipeline, not the judge** | Local Docker: postgres 16.4, rabbitmq 3.13.7, Node 22 | Reproduced in one full run (300-job warm-up run first: 100 unique jobs only — see note) |
| 2 | **50 duplicate deliveries → 0 extra evaluations** | same script republishes the first 50 jobs; `evaluations − jobs − crashJob = 0` | same | Reproduced (evaluations were 3,001 = 3,000 + 1 crash-test job) |
| 3 | **Crash recovery to SUCCEEDED** | script claims a job, writes nothing, ages `updated_at` by 2 min, redelivers; handler reclaims and completes it (`CRASH_TEST=1`) | same | Reproduced |
| 4 | **Leaderboard p50 9 ms / p95 12 ms, 5,051 reads/sec** | `benchmark-leaderboard.js`: seeds 500 participants via the public `saveresults` API, then 1,000 GETs at concurrency 50 against the running server (Redis path) | Local server + Docker Redis/Mongo | Reproduced once; re-run varies with laptop load |
| 5 | **14/14 tests** | `npm --prefix backend test` (`node --test` over 3 files; fake pg/redis/HTTP clients) | anywhere | Reproduced repeatedly |
| 6 | **0 stuck RUNNING jobs; 3,003 SUCCEEDED rows** | `scripts/verify-job-states.js` after runs 1–3 + live submissions | local PG | Reproduced |
| 7 | Live submission → **SUCCEEDED in 1 attempt** via real worker + real CodeX judge | server + `npm run worker`, `POST /api/submissions`, poll status; judge returned 503 per case (recorded as per-case failures at the time — the run that motivated the `JUDGE_UNAVAILABLE` fix) | local stack + public internet | Observed once; judge behaviour is outside our control |
| 8 | Constants: 30/min rate limit, prefetch 5, retries 3, retry TTL 5 s, stale 60 s | code: `services/rateLimiterService.js`, `workers/evaluationWorker.js`, `queue/rabbitmq.js`, `config/env.js` | n/a | Exact — read the files |
| 9 | "500+ participants, 3,000+ submissions, adopted by CBIT" (original bullet) | 500/3,000 now correspond to runs #4/#1 (measured locally at exactly that scale). **CBIT adoption is an organisational claim no code or benchmark can verify** | — | Keep only as a personal statement you can narrate |

**Validate it yourself:**
```bash
docker compose up -d mongo redis postgres rabbitmq     # repo root; wait ~30s for RabbitMQ
cd backend && npm test                                  # expect 14/14
POSTGRES_ENABLED=true PGPASSWORD=testbuddy_local_dev \
RABBITMQ_URL=amqp://testbuddy:testbuddy_local_dev@localhost:5672 \
BENCH_JOBS=3000 CRASH_TEST=1 node scripts/benchmark-submissions.js   # expect ~1.7k jobs/s, 0 extra evaluations, crashRecovery SUCCEEDED
# leaderboard: boot server with REDIS_ENABLED=true (see README), then
node scripts/benchmark-leaderboard.js                   # expect p95 well under 1s at 500 participants
POSTGRES_ENABLED=true PGPASSWORD=testbuddy_local_dev node scripts/verify-job-states.js  # expect stuckRunningJobs: 0
```
**Known measurement traps:** identical benchmark payloads dedupe into one job by design (the script uses unique idempotency keys per job — a first run without them processed only 100 unique student×payload pairs, which is the idempotency working, not a bug); RabbitMQ needs ~30 s after container start before accepting consumers; benchmark #1's fake evaluator means real-world throughput is bounded by the judge, so quote it as *pipeline* throughput; laptop numbers vary — quote "≈1,690" and "p95 12 ms (local)" with the environment attached.

---

*Document generated from a full source audit of yogireddy21/testbuddy @ `83cfa4a` (plus this file). Claims marked [GAP] are places where documentation and code disagree — the code is the truth, and this document follows the code.*



