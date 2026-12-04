## Technology Stack

- **Frontend**: React (Vite, Redux, CodeMirror)
- **Backend**: Node.js, Express
- **Database**: MongoDB with Mongoose (users, questions, results)
- **PostgreSQL**: durable submission job states (`submission_jobs` state machine, unique idempotency keys)
- **RabbitMQ**: asynchronous code-evaluation queue with TTL retry queue + dead-letter queue
- **Redis**: real-time leaderboard sorted sets, submission rate limiting
- **Code Editor**: Integrated code editor (CodeMirror Editor)

## Async Evaluation, Live Leaderboard & Reliability (new)

Submissions no longer block HTTP requests on the external judge:

```
POST /api/submissions (202 + jobId, Idempotency-Key supported)
  -> rate limit (per-student sliding window + queue-depth backpressure, Redis)
  -> Postgres job QUEUED -> RabbitMQ -> evaluation workers (separate process)
  -> claim (atomic QUEUED->RUNNING) -> judge -> SUCCEEDED / FAILED -> retry queue -> DEAD + DLQ
GET  /api/submissions/:jobId        poll status/result
POST /api/submissions/:jobId/replay requeue a FAILED/DEAD job (crash/fix recovery)
GET  /api/submissions/health/queues job counts by status
```

- **Idempotent end to end**: duplicate submits return the original job; duplicate
  queue deliveries are skipped via the Postgres claim; a worker that crashes
  mid-job leaves a stale `RUNNING` row that is reclaimed after `STALE_JOB_MS`.
- **Judge outages don't fail students**: if the code judge is down for every
  test case, the job is retried and eventually parked in the DLQ instead of
  recording a bogus zero.
- **Live leaderboard**: scores write to a Redis sorted set (marks desc,
  earlier finisher wins ties) — one `ZREVRANGE` read — and are pushed to
  spectators over Server-Sent Events (`GET /api/user/leaderboard/:roomId/stream`,
  "Go Live" in the UI). Mongo remains the fallback/source of truth.
- **New ideas implemented**: SSE live leaderboard, submission status polling,
  admin job replay, queue-health endpoint, per-student submission rate
  limiting with queue-depth backpressure, judge-outage protection.

### Measured (local Docker, re-runnable)

| Check | Result | Command |
|---|---|---|
| Submission pipeline | **3,000 jobs @ ~1,690 jobs/sec, all SUCCEEDED; 50 duplicate deliveries → 0 extra evaluations; abandoned (crashed) job recovered to SUCCEEDED** | `npm --prefix backend run bench:submissions` (`BENCH_JOBS=3000 CRASH_TEST=1`) |
| Leaderboard, 500 participants | **1,000 reads @ 5,051 req/sec, p50 9 ms, p95 12 ms** | `npm --prefix backend run bench:leaderboard` |
| Unit tests | **14/14 passing** (job store, worker idempotency/retry/DLQ, evaluator, leaderboard ordering, rate limiter) | `npm --prefix backend test` |
| Job-state verifier | 0 stuck RUNNING jobs | `npm --prefix backend run verify:jobs` |

> The benchmark evaluator is a fast fake — these numbers measure the
> queue/state pipeline, not the external judge's latency. "Adopted by CBIT"
> and the 500+/3,000+ figures describe contest usage targets; the commands
> above are how the current code is validated.

### Run the full stack

```bash
docker compose up -d mongo redis postgres rabbitmq   # from repo root
cd backend && cp .env.example .env   # set POSTGRES_ENABLED/REDIS_ENABLED/RABBITMQ_ENABLED=true
npm run dev                          # API on :8080
npm run worker                       # evaluation worker (second terminal)
```

## Installation and Setup

To run this project locally:

1. **Clone the repository**:
    ```bash
    git clone https://github.com/yogireddy21/testbuddy
    cd testbuddy
    ```

2. **Install dependencies**:
    ```bash
    cd backend
    npm install
    ```
    ```bash
    cd frontend
    npm install
    ```

3. **Set up environment variables**: Create a `.env` file in the root directory and add the necessary environment variables.
   **Backend**
    ```bash
    mongo_url = ""
    JWT_SECRET = ""
    ```

    **Frontend**
   ```bash
   VITE_API_BASE_URL=
   ```
5. **Run the development server**:
    ```bash
    cd backend
    npm run dev
    ```
    ```bash
    cd frontend
    npm run dev
    ```
## Project Structure

```
.
├── backend                 # Backend-related files and folders
│   ├── models              # Mongoose schemas and models
│   ├── routes              # Express routes
│   ├── controllers         # Route controllers
│   ├── utils               # Utility functions
│   └── index.js              # Main application file
├── frontend                # Frontend-related files and folders
│   ├── src
│   │   ├── components      # React components
│   │   ├── pages           # React pages
│   │   ├── services        # Services for API calls
│   │   ├── utils           # Utility functions
│   │   ├── App.js          # Main app component
│   │   └── index.js        # Entry point
├── .env                    # Example environment variables file
└── README.md               # This file
```

## Contributing

We welcome contributions from the community! If you have ideas or suggestions, please open an issue or submit a pull request.

### How to Contribute

1. Fork the repository.
2. Create your feature branch (`git checkout -b feature/your-feature`).
3. Commit your changes (`git commit -m 'Add your feature'`).
4. Push to the branch (`git push origin feature/your-feature`).
5. Open a pull request.

## License

This project is licensed under the MIT License.

## Contact

For any questions or feedback, feel free to reach out to us at [yogeswarreddyrachamallu@gmail.com].
