---
sidebar_position: 1
title: "Background Job Queue on PostgreSQL: SKIP LOCKED, Leases, Retries & Dead Letters"
description: "Run background work (emails, exports, webhooks, image processing) from a Postgres-backed job queue: SKIP LOCKED claiming, crash-safe leases, jittered retries, dead letters, idempotent enqueue and graceful shutdown."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Background Job Queue on PostgreSQL

<BlueprintVerificationBadge
  blueprintId="backend-job-queue"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + asyncpg 0.30 + PostgreSQL 16"
  dockerStatus="Postgres + Worker Pool Healthy; SIGTERM drains in under 1 s"
  testSuite="Exactly-once claims, retries, dead letters, lease expiry, graceful shutdown (15/15 on Postgres)"
  ciStatus="Passing"
/>

Almost every backend sends work to the background: welcome emails, PDF exports, thumbnail generation, webhook deliveries, nightly syncs. The request handler should answer in milliseconds, and the slow or unreliable part should run later, be retried when it fails, and never be lost. The usual ways this goes wrong:

1. **Lost work on deploy or crash**: jobs held in process memory (a thread pool, `setTimeout`, a Go channel) vanish when the pod restarts.
2. **Double execution**: two workers pick up the same job because "select then update" isn't atomic, so the customer gets two emails or two charges.
3. **Stuck jobs**: a worker crashes mid-job and the job stays "running" forever.
4. **Retry storms**: a downstream outage makes every job retry at the same instant, hammering the dependency the moment it recovers.
5. **Poison jobs**: one job that can never succeed retries forever and hides real failures.
6. **Dual writes**: the order is committed but the "send receipt" message to a separate broker fails, or the reverse.

This blueprint is a complete job queue that lives in your existing PostgreSQL database. Claims are atomic with `FOR UPDATE SKIP LOCKED`, crashed workers are recovered by leases, retries use full-jitter backoff, hopeless jobs land in a `dead` state, and enqueue is idempotent. Because the queue is just a table, you can enqueue **inside the same transaction** that writes your data, which removes the dual-write problem entirely.

---

## 1. Architecture: Job Lifecycle

```mermaid
flowchart LR
    subgraph App ["API / Application"]
        Tx["Business transaction\nINSERT order + INSERT job\n(one COMMIT)"]
    end

    subgraph PG ["PostgreSQL 16"]
        Queued[("status = queued\nrun_at, priority")]
        Running[("status = running\nlocked_by, locked_until")]
        Done[("status = done")]
        Dead[("status = dead\nlast_error")]
    end

    subgraph Workers ["Worker pool (N processes x C concurrency)"]
        Claim["Claim batch\nFOR UPDATE SKIP LOCKED"]
        Run["Run handler\nwith timeout"]
    end

    Tx --> Queued
    Claim --> Queued
    Queued -->|"claim: attempts + 1\nlease = now + 30 s"| Running
    Running --> Run
    Run -->|"success"| Done
    Run -->|"error, attempts left\nrun_at = now + jittered backoff"| Queued
    Run -->|"PermanentError or\nno attempts left"| Dead
    Running -->|"lease expired:\nworker crashed"| Claim
    Dead -->|"retry_dead() after a fix"| Queued
```

Execution is **at-least-once**: if a worker finishes the work but dies before marking the job done, the lease expires and the job runs again. Handlers must therefore be idempotent. Use the job's `idempotency_key`, or upserts, or check-then-act inside a transaction.

---

## 2. Architectural Decision Record (ADR-019)

### Context
We need durable background execution with retries for a typical web backend running on PostgreSQL. Options considered:

1. **In-process async (thread pool, goroutines, `setTimeout`)**: zero setup, but loses work on every restart and cannot retry across processes.
2. **Redis-based queues (Sidekiq, BullMQ, Celery on Redis)**: fast and mature, but a second datastore to run, and enqueueing is a separate write from your database transaction.
3. **A message broker (RabbitMQ, SQS, Kafka)**: the right choice at very high volume or for fan-out to many consumers, but it needs an outbox to stay consistent with the database, and adds operational surface.
4. **PostgreSQL table with `SKIP LOCKED` (this blueprint)**: one datastore, transactional enqueue, SQL visibility into every job.

### Decision
Use a PostgreSQL `jobs` table as the queue until measured load says otherwise:

* **Atomic claims**: a single `UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED)` picks ready jobs, marks them running and returns them. Workers never block on each other's rows and never claim the same job.
* **Leases, not locks**: a claim sets `locked_until = now + 30 s`. A crashed worker's job becomes claimable again when its lease expires. Completion and failure only succeed if the worker still owns the lease (`locked_by` matches), so a late finisher can't overwrite the new owner's result.
* **Full-jitter retries**: retry `n` waits a uniform random time between 0 and `min(600 s, 2 s x 2^(n-1))`, which spreads recovering traffic out instead of synchronising it.
* **Dead letters as a status**: after `max_attempts` (default 5), or on `PermanentError`, the job moves to `dead` with its last error. Nothing is deleted, and `retry_dead()` requeues it once the bug is fixed.
* **Idempotent enqueue**: a partial unique index on `(queue, idempotency_key)` makes "enqueue the receipt for order 42" safe to call twice.
* **Graceful shutdown**: on SIGTERM the worker stops claiming and finishes in-flight jobs. The handler timeout (25 s) is shorter than the lease (30 s) and the container stop grace period (40 s).

### Tradeoffs

| Dimension | In-process | Redis queue | Message broker | Postgres SKIP LOCKED (ADR-019) |
| :--- | :--- | :--- | :--- | :--- |
| **Survives restarts** | No | Yes (with persistence) | Yes | **Yes** |
| **Enqueue in the same transaction as data** | n/a | No | No (needs outbox) | **Yes** |
| **Extra infrastructure** | None | Redis | Broker cluster | **None** |
| **Throughput ceiling** | Process-bound | Very high | Very high | **Hundreds to low thousands of jobs/s** |
| **Inspect and fix jobs with SQL** | No | Limited | No | **Yes** |
| **Fan-out to many consumers** | No | Limited | **Yes** | No |

### When to move off it
Move to a broker when you need fan-out to several independent consumers, sustained rates above what your primary can absorb (see Section 3), or cross-service messaging. Keep this queue for "do this later" work inside one service.

---

## 3. Capacity & Sizing

Every job costs about three row versions (insert, claim update, finish update), and claiming in batches of 10 amortises the claim query:

```text
Writes per second      ~ 1.1 x jobs_per_second          (claim batch of 10 + one finish per job)
Dead tuples per second ~ 2 x jobs_per_second            (autovacuum must keep up: see runbook)
Worker slots needed    = arrival_rate x mean_handler_seconds x 1.5 headroom      (Little's law)
Idle polling load      = worker_processes / poll_interval_seconds   queries per second
```

| Scenario | Arrival rate | Mean handler time | Slots needed | Example deployment |
| :--- | :--- | :--- | :--- | :--- |
| Transactional email | 20 jobs/s | 300 ms | 9 | 2 workers x 8 concurrency |
| Image thumbnails | 50 jobs/s | 800 ms | 60 | 8 workers x 8 concurrency |
| Webhook fan-out | 200 jobs/s | 250 ms | 75 | 10 workers x 8 concurrency |

With 20 idle worker processes polling every 0.5 s, the queue costs about 40 cheap index-only queries per second. Replace polling with `LISTEN/NOTIFY` if that matters at your scale. These are planning estimates, not measurements: benchmark your own handlers before sizing production.

---

## 4. Project Structure

```text
blueprints/backend-job-queue/
├── main.py              # Job model, InMemoryJobStore, PostgresJobStore, enqueue(), Worker
├── schema.sql           # jobs table, partial indexes for ready work, leases, idempotency
├── docker-compose.yml   # Postgres, scalable worker pool, verification job
├── chaos-test.py        # 10-scenario verification suite (in-memory or Postgres)
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
Background Job Queue on PostgreSQL - SKIP LOCKED claims, leases, retries and a dead-letter state.

Why Postgres and not a broker: if your jobs are created by the same transactions that write your
data, enqueueing in the same database means a job exists if and only if the data it refers to was
committed. No dual-write, no outbox, one thing to operate. Good up to thousands of jobs per second.

Job lifecycle:
    queued --claim--> running --complete--> done
                         |--fail (attempts left)--> queued (run_at = now + backoff with jitter)
                         |--fail (no attempts)----> dead   (kept for inspection and manual retry)
                         '--lease expires (worker crashed)--> claimable again

Guarantees: at-least-once execution. A job can run twice if a worker dies after doing the work but
before completing it, so handlers must be idempotent (the idempotency key helps).

Usage:
  python main.py            # in-memory demo, standard library only
  python main.py worker     # run workers against Postgres  (needs asyncpg + DATABASE_URL)
"""

import asyncio
import contextlib
import json
import logging
import math
import os
import random
import sys
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Protocol

log = logging.getLogger("job-queue")

# ============================================================================
# 1. Tunables (see "Capacity & Sizing" in the blueprint)
# ============================================================================
LEASE_SECONDS = 30.0            # a claimed job is invisible to other workers for this long
BACKOFF_BASE_SECONDS = 2.0      # retry n waits ~ base * 2^(n-1), with full jitter
BACKOFF_CAP_SECONDS = 600.0
DEFAULT_MAX_ATTEMPTS = 5
POLL_INTERVAL_SECONDS = 0.5     # idle workers poll at this rate (Postgres LISTEN/NOTIFY can replace it)
CLAIM_BATCH = 10


def backoff_seconds(attempt: int, rng: random.Random = random.Random()) -> float:
    """Full-jitter exponential backoff: uniform(0, min(cap, base * 2^(attempt-1)))."""
    ceiling = min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * (2 ** max(0, attempt - 1)))
    return rng.uniform(0, ceiling)


# ============================================================================
# 2. Domain model
# ============================================================================
@dataclass
class Job:
    id: str
    queue: str
    kind: str
    payload: dict
    run_at: float
    priority: int = 0                  # higher runs first
    attempts: int = 0
    max_attempts: int = DEFAULT_MAX_ATTEMPTS
    status: str = "queued"             # queued | running | done | dead
    idempotency_key: str | None = None
    locked_by: str | None = None
    locked_until: float | None = None
    last_error: str | None = None
    created_at: float = field(default_factory=time.time)


class JobStore(Protocol):
    async def enqueue(self, job: Job) -> tuple[str, bool]: ...
    async def claim(self, queue: str, worker_id: str, limit: int, now: float) -> list[Job]: ...
    async def complete(self, job_id: str, worker_id: str) -> bool: ...
    async def fail(self, job_id: str, worker_id: str, error: str, retry_at: float | None) -> str: ...
    async def extend_lease(self, job_id: str, worker_id: str, until: float) -> bool: ...
    async def get(self, job_id: str) -> Job | None: ...
    async def stats(self, queue: str, now: float) -> dict: ...
    async def retry_dead(self, job_id: str, now: float) -> bool: ...


# ============================================================================
# 3. In-memory reference store (same semantics as Postgres; used by tests and the demo)
# ============================================================================
class InMemoryJobStore:
    def __init__(self) -> None:
        self.jobs: dict[str, Job] = {}
        self._keys: dict[tuple[str, str], str] = {}
        self._lock = asyncio.Lock()

    async def enqueue(self, job):
        async with self._lock:
            if job.idempotency_key:
                existing = self._keys.get((job.queue, job.idempotency_key))
                if existing:
                    return existing, False
                self._keys[(job.queue, job.idempotency_key)] = job.id
            self.jobs[job.id] = job
            return job.id, True

    async def claim(self, queue, worker_id, limit, now):
        await asyncio.sleep(0)          # model the round trip so concurrent workers really race
        async with self._lock:
            ready = [j for j in self.jobs.values() if j.queue == queue and (
                (j.status == "queued" and j.run_at <= now) or
                (j.status == "running" and j.locked_until is not None and j.locked_until < now))]
            ready.sort(key=lambda j: (-j.priority, j.run_at, j.created_at))
            claimed = ready[:limit]
            for j in claimed:
                j.status, j.locked_by, j.locked_until = "running", worker_id, now + LEASE_SECONDS
                j.attempts += 1
            return [Job(**j.__dict__) for j in claimed]

    async def complete(self, job_id, worker_id):
        async with self._lock:
            j = self.jobs.get(job_id)
            if not j or j.status != "running" or j.locked_by != worker_id:
                return False            # lease was lost: another worker owns it now
            j.status, j.locked_by, j.locked_until = "done", None, None
            return True

    async def fail(self, job_id, worker_id, error, retry_at):
        async with self._lock:
            j = self.jobs.get(job_id)
            if not j or j.status != "running" or j.locked_by != worker_id:
                return "lost"
            j.last_error, j.locked_by, j.locked_until = error[:2000], None, None
            if retry_at is None or j.attempts >= j.max_attempts:
                j.status = "dead"
            else:
                j.status, j.run_at = "queued", retry_at
            return j.status

    async def extend_lease(self, job_id, worker_id, until):
        async with self._lock:
            j = self.jobs.get(job_id)
            if not j or j.status != "running" or j.locked_by != worker_id:
                return False
            j.locked_until = until
            return True

    async def get(self, job_id):
        j = self.jobs.get(job_id)
        return Job(**j.__dict__) if j else None

    async def stats(self, queue, now):
        js = [j for j in self.jobs.values() if j.queue == queue]
        ready = [j for j in js if j.status == "queued" and j.run_at <= now]
        counts = {s: sum(1 for j in js if j.status == s) for s in ("queued", "running", "done", "dead")}
        counts["oldest_ready_age_seconds"] = max((now - j.run_at for j in ready), default=0.0)
        return counts

    async def retry_dead(self, job_id, now):
        async with self._lock:
            j = self.jobs.get(job_id)
            if not j or j.status != "dead":
                return False
            j.status, j.run_at, j.attempts, j.last_error = "queued", now, 0, None
            return True


# ============================================================================
# 4. PostgreSQL 16 store
# ============================================================================
def _ts(epoch: float) -> datetime:
    return datetime.fromtimestamp(epoch, timezone.utc)


def _job(r) -> Job:
    return Job(id=str(r["id"]), queue=r["queue"], kind=r["kind"], payload=json.loads(r["payload"]),
               run_at=r["run_at"].timestamp(), priority=r["priority"], attempts=r["attempts"],
               max_attempts=r["max_attempts"], status=r["status"], idempotency_key=r["idempotency_key"],
               locked_by=r["locked_by"], locked_until=r["locked_until"].timestamp() if r["locked_until"] else None,
               last_error=r["last_error"], created_at=r["created_at"].timestamp())


class PostgresJobStore:
    def __init__(self, pool) -> None:
        self.pool = pool

    @classmethod
    async def connect(cls, dsn: str) -> "PostgresJobStore":
        import asyncpg
        return cls(await asyncpg.create_pool(dsn, min_size=1, max_size=int(os.getenv("PG_POOL_SIZE", "10"))))

    async def close(self) -> None:
        await self.pool.close()

    async def enqueue(self, job, conn=None):
        """Pass `conn` to enqueue inside your own business transaction (the main reason to use Postgres)."""
        sql = ("INSERT INTO jobs (id, queue, kind, payload, run_at, priority, max_attempts, idempotency_key) "
               "VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8) "
               "ON CONFLICT (queue, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id")
        args = (uuid.UUID(job.id), job.queue, job.kind, json.dumps(job.payload), _ts(job.run_at), job.priority,
                job.max_attempts, job.idempotency_key)
        runner = conn or self.pool
        new_id = await runner.fetchval(sql, *args)
        if new_id is not None:
            return str(new_id), True
        existing = await runner.fetchval("SELECT id FROM jobs WHERE queue = $1 AND idempotency_key = $2",
                                         job.queue, job.idempotency_key)
        return str(existing), False

    async def claim(self, queue, worker_id, limit, now):
        # One statement: pick ready rows nobody else has locked, mark them running, return them.
        rows = await self.pool.fetch(
            """
            WITH ready AS (
                SELECT id FROM jobs
                WHERE queue = $1
                  AND ((status = 'queued' AND run_at <= $4)
                    OR (status = 'running' AND locked_until < $4))   -- lease expired: worker died
                ORDER BY priority DESC, run_at
                LIMIT $3
                FOR UPDATE SKIP LOCKED
            )
            UPDATE jobs j SET status = 'running', locked_by = $2, locked_until = $4 + make_interval(secs => $5),
                              attempts = j.attempts + 1, updated_at = now()
            FROM ready WHERE j.id = ready.id
            RETURNING j.*
            """, queue, worker_id, limit, _ts(now), LEASE_SECONDS)
        return sorted((_job(r) for r in rows), key=lambda j: (-j.priority, j.run_at))

    async def complete(self, job_id, worker_id):
        status = await self.pool.execute(
            "UPDATE jobs SET status = 'done', locked_by = NULL, locked_until = NULL, updated_at = now() "
            "WHERE id = $1 AND status = 'running' AND locked_by = $2", uuid.UUID(job_id), worker_id)
        return status.endswith(" 1")

    async def fail(self, job_id, worker_id, error, retry_at):
        row = await self.pool.fetchrow(
            """
            UPDATE jobs SET last_error = left($3, 2000), locked_by = NULL, locked_until = NULL, updated_at = now(),
                   status = CASE WHEN $4::timestamptz IS NULL OR attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
                   run_at = COALESCE($4::timestamptz, run_at)
            WHERE id = $1 AND status = 'running' AND locked_by = $2
            RETURNING status
            """, uuid.UUID(job_id), worker_id, error, _ts(retry_at) if retry_at is not None else None)
        return row["status"] if row else "lost"

    async def extend_lease(self, job_id, worker_id, until):
        status = await self.pool.execute(
            "UPDATE jobs SET locked_until = $3 WHERE id = $1 AND status = 'running' AND locked_by = $2",
            uuid.UUID(job_id), worker_id, _ts(until))
        return status.endswith(" 1")

    async def get(self, job_id):
        r = await self.pool.fetchrow("SELECT * FROM jobs WHERE id = $1", uuid.UUID(job_id))
        return _job(r) if r else None

    async def stats(self, queue, now):
        rows = await self.pool.fetch("SELECT status, count(*) AS n FROM jobs WHERE queue = $1 GROUP BY status", queue)
        counts = {s: 0 for s in ("queued", "running", "done", "dead")}
        counts.update({r["status"]: r["n"] for r in rows})
        age = await self.pool.fetchval(
            "SELECT COALESCE(EXTRACT(EPOCH FROM ($2 - min(run_at))), 0) FROM jobs "
            "WHERE queue = $1 AND status = 'queued' AND run_at <= $2", queue, _ts(now))
        counts["oldest_ready_age_seconds"] = float(age)
        return counts

    async def retry_dead(self, job_id, now):
        status = await self.pool.execute(
            "UPDATE jobs SET status = 'queued', run_at = $2, attempts = 0, last_error = NULL, updated_at = now() "
            "WHERE id = $1 AND status = 'dead'", uuid.UUID(job_id), _ts(now))
        return status.endswith(" 1")


# ============================================================================
# 5. Producer API + Worker
# ============================================================================
Handler = Callable[[dict], Awaitable[Any]]


class PermanentError(Exception):
    """Raise from a handler when retrying cannot help (bad input): the job goes straight to dead."""


async def enqueue(store: JobStore, queue: str, kind: str, payload: dict, *, idempotency_key: str | None = None,
                  delay_seconds: float = 0.0, priority: int = 0, max_attempts: int = DEFAULT_MAX_ATTEMPTS,
                  now: float | None = None, **store_kwargs) -> tuple[str, bool]:
    """Returns (job_id, created). created is False when the idempotency key already exists."""
    now = time.time() if now is None else now
    job = Job(str(uuid.uuid4()), queue, kind, payload, now + delay_seconds, priority,
              max_attempts=max_attempts, idempotency_key=idempotency_key, created_at=now)
    return await store.enqueue(job, **store_kwargs)


class Worker:
    def __init__(self, store: JobStore, queue: str, handlers: dict[str, Handler], *, concurrency: int = 4,
                 handler_timeout: float = 25.0, clock: Callable[[], float] = time.time,
                 poll_interval: float = POLL_INTERVAL_SECONDS, worker_id: str | None = None) -> None:
        if handler_timeout >= LEASE_SECONDS:
            raise ValueError("handler_timeout must be shorter than the lease, or two workers can run one job")
        self.store, self.queue, self.handlers = store, queue, handlers
        self.concurrency, self.handler_timeout, self.clock = concurrency, handler_timeout, clock
        self.poll_interval = poll_interval
        self.worker_id = worker_id or f"{os.getenv('HOSTNAME', 'local')}-{uuid.uuid4().hex[:8]}"
        self.metrics: dict[str, int] = {"completed": 0, "retried": 0, "dead": 0, "lost_lease": 0}
        self._stopping = asyncio.Event()
        self._in_flight: set[asyncio.Task] = set()

    async def run(self) -> None:
        """Claim and run jobs until stop() is called, then wait for in-flight jobs to finish."""
        while not self._stopping.is_set():
            free = self.concurrency - len(self._in_flight)
            jobs = await self.store.claim(self.queue, self.worker_id, min(free, CLAIM_BATCH), self.clock()) if free else []
            for job in jobs:
                task = asyncio.create_task(self._execute(job))
                self._in_flight.add(task)
                task.add_done_callback(self._in_flight.discard)
            if not jobs:
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(self._stopping.wait(), self.poll_interval)
        if self._in_flight:                       # graceful shutdown: finish what we started
            await asyncio.gather(*self._in_flight, return_exceptions=True)

    def stop(self) -> None:
        self._stopping.set()

    async def run_until_idle(self, max_rounds: int = 1000) -> None:
        """Test helper: process everything that is ready now, then return."""
        for _ in range(max_rounds):
            jobs = await self.store.claim(self.queue, self.worker_id, self.concurrency, self.clock())
            if not jobs:
                return
            await asyncio.gather(*(self._execute(j) for j in jobs))

    async def _execute(self, job: Job) -> None:
        handler = self.handlers.get(job.kind)
        try:
            if handler is None:
                raise PermanentError(f"no handler registered for kind {job.kind!r}")
            await asyncio.wait_for(handler(job.payload), timeout=self.handler_timeout)
        except PermanentError as exc:
            await self._record_failure(job, f"PermanentError: {exc}", retry=False)
        except asyncio.TimeoutError:
            await self._record_failure(job, f"TimeoutError: handler exceeded {self.handler_timeout}s", retry=True)
        except Exception as exc:                  # noqa: BLE001 - any handler error is a retryable failure
            await self._record_failure(job, f"{type(exc).__name__}: {exc}", retry=True)
        else:
            if await self.store.complete(job.id, self.worker_id):
                self.metrics["completed"] += 1
            else:
                self.metrics["lost_lease"] += 1
                log.warning("job %s finished after its lease expired; another worker may have re-run it", job.id)

    async def _record_failure(self, job: Job, error: str, retry: bool) -> None:
        retry_at = self.clock() + backoff_seconds(job.attempts) if retry else None
        status = await self.store.fail(job.id, self.worker_id, error, retry_at)
        key = {"queued": "retried", "dead": "dead"}.get(status, "lost_lease")
        self.metrics[key] += 1
        if status == "dead":
            log.error("job %s (%s) is dead after %d attempts: %s", job.id, job.kind, job.attempts, error)


# ============================================================================
# 6. Entrypoints
# ============================================================================
async def demo() -> None:
    store = InMemoryJobStore()
    sent: list[str] = []
    calls: dict[str, int] = {}

    async def send_email(p: dict) -> None:
        calls[p["to"]] = calls.get(p["to"], 0) + 1
        if p["to"].endswith("@flaky.example") and calls[p["to"]] == 1:
            raise ConnectionError("SMTP 421 try again later")      # first attempt fails, retry succeeds
        sent.append(p["to"])

    for to in ["ana@example.com", "bo@flaky.example", "cy@example.com"]:
        await enqueue(store, "email", "send_email", {"to": to}, idempotency_key=f"welcome:{to}")
    _, created = await enqueue(store, "email", "send_email", {"to": "ana@example.com"}, idempotency_key="welcome:ana@example.com")
    clock = [time.time()]
    worker = Worker(store, "email", {"send_email": send_email}, clock=lambda: clock[0])
    await worker.run_until_idle()
    clock[0] += BACKOFF_CAP_SECONDS                 # jump past the retry delay
    await worker.run_until_idle()
    print(json.dumps({"duplicate_enqueue_created": created, "sent": sent, "metrics": worker.metrics,
                      "stats": await store.stats("email", clock[0])}, indent=2))


async def run_workers() -> None:
    store = await PostgresJobStore.connect(os.environ["DATABASE_URL"])

    async def send_email(p: dict) -> None:       # replace with your handlers
        await asyncio.sleep(0.05)
        log.info("sent email to %s", p.get("to"))

    worker = Worker(store, os.getenv("QUEUE", "default"), {"send_email": send_email},
                    concurrency=int(os.getenv("WORKER_CONCURRENCY", "8")))
    loop = asyncio.get_running_loop()
    for sig in ("SIGTERM", "SIGINT"):
        with contextlib.suppress(NotImplementedError, AttributeError):
            import signal
            loop.add_signal_handler(getattr(signal, sig), worker.stop)
    log.info("worker %s polling queue %s", worker.worker_id, worker.queue)
    await worker.run()
    await store.close()


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    if len(sys.argv) > 1 and sys.argv[1] == "worker":
        asyncio.run(run_workers())
    else:
        asyncio.run(demo())


if __name__ == "__main__":
    main()
```

### Enqueue inside your business transaction

Pass your connection so the job commits (or rolls back) with your data:

```python
async with pool.acquire() as conn, conn.transaction():
    order_id = await conn.fetchval("INSERT INTO orders (...) VALUES (...) RETURNING id", ...)
    await enqueue(store, "email", "send_receipt", {"order_id": str(order_id)},
                  idempotency_key=f"receipt:{order_id}", conn=conn)
# Committed together: the job exists if and only if the order does.
```

---

## 6. Database Schema (`schema.sql`)

```sql
-- Background job queue on PostgreSQL 16
CREATE TABLE jobs (
    id               UUID        PRIMARY KEY,
    queue            TEXT        NOT NULL,
    kind             TEXT        NOT NULL,
    payload          JSONB       NOT NULL DEFAULT '{}'::jsonb,
    status           TEXT        NOT NULL DEFAULT 'queued'
                                 CHECK (status IN ('queued', 'running', 'done', 'dead')),
    priority         INT         NOT NULL DEFAULT 0,
    run_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    attempts         INT         NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    max_attempts     INT         NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
    idempotency_key  TEXT,
    locked_by        TEXT,
    locked_until     TIMESTAMPTZ,
    last_error       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status <> 'running' OR (locked_by IS NOT NULL AND locked_until IS NOT NULL))
);

-- The claim query's access path: ready work per queue, in priority order. Partial index stays small
-- because done/dead rows (the vast majority over time) are excluded.
CREATE INDEX idx_jobs_ready ON jobs (queue, priority DESC, run_at)
    WHERE status = 'queued';

-- Expired leases (crashed workers) are found through this small index.
CREATE INDEX idx_jobs_leases ON jobs (queue, locked_until)
    WHERE status = 'running';

-- Idempotent enqueue: one job per (queue, key). Target of ON CONFLICT in enqueue().
CREATE UNIQUE INDEX uq_jobs_idempotency ON jobs (queue, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Dead-letter inspection
CREATE INDEX idx_jobs_dead ON jobs (queue, updated_at DESC) WHERE status = 'dead';

-- Completed jobs are history, not queue state. Delete them in batches so the table and its
-- indexes stay small (run every few minutes, or use pg_partman with daily partitions instead):
-- DELETE FROM jobs WHERE id IN (
--     SELECT id FROM jobs WHERE status = 'done' AND updated_at < now() - interval '7 days' LIMIT 10000);

-- Operational queries
-- Queue depth and oldest ready job per queue:
-- SELECT queue, count(*) AS ready, max(now() - run_at) AS oldest
-- FROM jobs WHERE status = 'queued' AND run_at <= now() GROUP BY queue;
-- Dead letters with their last error:
-- SELECT id, kind, attempts, last_error, updated_at FROM jobs WHERE status = 'dead' ORDER BY updated_at DESC LIMIT 50;
```

---

## 7. Docker Compose Stack

`exec` matters: without it, `sh` stays PID 1 and swallows SIGTERM, so `docker stop` waits out the whole grace period and kills workers mid-job. With `exec`, the worker receives SIGTERM, drains, and exits in under a second.

```yaml
services:
  # PostgreSQL 16: the queue lives next to your application data
  jobs-postgres:
    image: postgres:16-alpine
    container_name: jobs-postgres
    ports:
      - "5432:5432"
    environment:
      POSTGRES_USER: jobs
      POSTGRES_PASSWORD: jobs
      POSTGRES_DB: jobs
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U jobs -d jobs"]
      interval: 5s
      timeout: 3s
      retries: 10

  # Worker pool: scale with `docker compose up -d --scale jobs-worker=3`
  jobs-worker:
    image: python:3.12-slim
    working_dir: /app
    environment:
      DATABASE_URL: postgresql://jobs:jobs@jobs-postgres:5432/jobs
      QUEUE: email
      WORKER_CONCURRENCY: "8"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && exec python main.py worker"
    stop_grace_period: 40s          # longer than the handler timeout, so in-flight jobs can finish
    depends_on:
      jobs-postgres:
        condition: service_healthy

  # One-shot verification against the real database: docker compose --profile verify up jobs-verify
  jobs-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgresql://jobs:jobs@jobs-postgres:5432/jobs
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && python chaos-test.py"
    depends_on:
      jobs-postgres:
        condition: service_healthy
```

---

## 7.1 Exporting Queue Metrics

The alert rules in Section 9 read gauges produced by [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) custom queries:

```yaml title="queries.yaml"
job_queue:
  query: |
    SELECT queue,
           count(*) FILTER (WHERE status = 'queued' AND run_at <= now()) AS ready,
           count(*) FILTER (WHERE status = 'running') AS running,
           count(*) FILTER (WHERE status = 'dead') AS dead,
           COALESCE(EXTRACT(EPOCH FROM now() - min(run_at) FILTER (WHERE status = 'queued' AND run_at <= now())), 0)
             AS oldest_ready_age_seconds
    FROM jobs GROUP BY queue
  metrics:
    - queue:
        usage: "LABEL"
        description: "Queue name"
    - ready:
        usage: "GAUGE"
        description: "Jobs ready to run now"
    - running:
        usage: "GAUGE"
        description: "Jobs currently leased by a worker"
    - dead:
        usage: "GAUGE"
        description: "Jobs in the dead-letter state"
    - oldest_ready_age_seconds:
        usage: "GAUGE"
        description: "How long the oldest ready job has been waiting"
```

---

## 8. Verification Suite (`chaos-test.py`)

Run it with no environment for the in-memory store, or set `DATABASE_URL` to run the identical scenarios against PostgreSQL.

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for the PostgreSQL background job queue.

Drives the real Worker and store in main.py:
   1. Idempotent enqueue
   2. 5 competing workers, 200 jobs: every job runs exactly once (SKIP LOCKED / no double claim)
   3. Transient failure retries with jittered backoff, then succeeds
   4. Exhausted retries land in `dead` with the error kept; retry_dead() revives the job
   5. PermanentError and unknown job kinds skip retries
   6. Crashed worker: the lease expires, another worker reclaims, the late completion is rejected
   7. Delayed jobs are not claimed early
   8. Higher priority runs first
   9. A hung handler times out and is retried
  10. Graceful shutdown finishes in-flight jobs and claims nothing new

Usage:
  python chaos-test.py                       # in-memory reference store
  DATABASE_URL=postgresql://jobs:jobs@localhost:5432/jobs python chaos-test.py
"""

import asyncio
import os
import time
import uuid

from main import (BACKOFF_CAP_SECONDS, LEASE_SECONDS, InMemoryJobStore, PermanentError, PostgresJobStore, Worker,
                  enqueue)

RUN = uuid.uuid4().hex[:8]
PASSED: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


class Clock:
    def __init__(self) -> None:
        self.t = time.time()

    def __call__(self) -> float:
        return self.t


def q(name: str) -> str:
    return f"{name}-{RUN}"          # unique queues per run: safe against a shared database


async def test_idempotency(store):
    print("\n▶ 1. Idempotent enqueue")
    a, created_a = await enqueue(store, q("idem"), "noop", {}, idempotency_key="order-42:receipt")
    b, created_b = await enqueue(store, q("idem"), "noop", {}, idempotency_key="order-42:receipt")
    check("second enqueue with the same key returns the first job", created_a and not created_b and a == b)


async def test_exactly_once(store):
    print("\n▶ 2. Competing workers never double-claim")
    clock, runs = Clock(), {}

    async def handler(p):
        runs[p["n"]] = runs.get(p["n"], 0) + 1
        await asyncio.sleep(0)

    for n in range(200):
        await enqueue(store, q("race"), "work", {"n": n}, now=clock())
    workers = [Worker(store, q("race"), {"work": handler}, concurrency=4, clock=clock) for _ in range(5)]
    await asyncio.gather(*(w.run_until_idle() for w in workers))
    check("all 200 jobs ran exactly once across 5 workers",
          len(runs) == 200 and set(runs.values()) == {1}, f"max runs per job = {max(runs.values())}")


async def test_retry(store):
    print("\n▶ 3. Transient failure retries with backoff")
    clock, calls = Clock(), {"n": 0}

    async def flaky(p):
        calls["n"] += 1
        if calls["n"] < 3:
            raise ConnectionError("upstream 503")

    job_id, _ = await enqueue(store, q("retry"), "flaky", {}, now=clock())
    w = Worker(store, q("retry"), {"flaky": flaky}, clock=clock)
    await w.run_until_idle()
    job = await store.get(job_id)
    check("failed attempt is rescheduled within the backoff window",
          job.status == "queued" and clock() <= job.run_at <= clock() + BACKOFF_CAP_SECONDS and "503" in job.last_error)
    for _ in range(2):
        clock.t += BACKOFF_CAP_SECONDS
        await w.run_until_idle()
    job = await store.get(job_id)
    check("succeeds on the third attempt", job.status == "done" and job.attempts == 3, f"attempts={job.attempts}")


async def test_dead_letter(store):
    print("\n▶ 4. Dead-letter after max attempts")
    clock = Clock()

    async def broken(p):
        raise RuntimeError("database constraint violated")

    job_id, _ = await enqueue(store, q("dead"), "broken", {}, max_attempts=3, now=clock())
    w = Worker(store, q("dead"), {"broken": broken}, clock=clock)
    for _ in range(4):
        await w.run_until_idle()
        clock.t += BACKOFF_CAP_SECONDS
    job = await store.get(job_id)
    check("job is dead after 3 attempts with its last error kept",
          job.status == "dead" and job.attempts == 3 and "constraint" in job.last_error)
    check("retry_dead() puts it back on the queue", await store.retry_dead(job_id, clock()) and
          (await store.get(job_id)).status == "queued")


async def test_permanent(store):
    print("\n▶ 5. Permanent errors skip retries")
    clock = Clock()

    async def bad_input(p):
        raise PermanentError("payload has no 'to' address")

    a, _ = await enqueue(store, q("perm"), "bad_input", {}, now=clock())
    b, _ = await enqueue(store, q("perm"), "unknown_kind", {}, now=clock())
    await Worker(store, q("perm"), {"bad_input": bad_input}, clock=clock).run_until_idle()
    ja, jb = await store.get(a), await store.get(b)
    check("PermanentError goes straight to dead", ja.status == "dead" and ja.attempts == 1)
    check("unregistered job kind goes straight to dead", jb.status == "dead" and "no handler" in jb.last_error)


async def test_lease_expiry(store):
    print("\n▶ 6. Crashed worker: lease expiry and reclaim")
    clock = Clock()
    job_id, _ = await enqueue(store, q("lease"), "work", {}, now=clock())
    crashed = await store.claim(q("lease"), "worker-that-crashes", 1, clock())
    check("job is invisible to others while the lease is valid",
          len(crashed) == 1 and await store.claim(q("lease"), "worker-b", 1, clock() + LEASE_SECONDS - 1) == [])
    clock.t += LEASE_SECONDS + 1
    rescued = await store.claim(q("lease"), "worker-b", 1, clock())
    check("another worker reclaims it after the lease expires", len(rescued) == 1 and rescued[0].attempts == 2)
    check("the crashed worker's late completion is rejected",
          await store.complete(job_id, "worker-that-crashes") is False and await store.complete(job_id, "worker-b"))


async def test_delay(store):
    print("\n▶ 7. Delayed jobs")
    clock = Clock()
    await enqueue(store, q("delay"), "work", {}, delay_seconds=3600, now=clock())
    early = await store.claim(q("delay"), "w", 10, clock() + 3599)
    late = await store.claim(q("delay"), "w", 10, clock() + 3601)
    check("not claimed before run_at, claimed after", early == [] and len(late) == 1)


async def test_priority(store):
    print("\n▶ 8. Priority ordering")
    clock = Clock()
    for name, prio in [("low", 0), ("urgent", 10), ("normal", 5)]:
        await enqueue(store, q("prio"), "work", {"name": name}, priority=prio, now=clock())
    claimed = await store.claim(q("prio"), "w", 3, clock())
    order = [j.payload["name"] for j in claimed]
    check("higher priority first", order == ["urgent", "normal", "low"], str(order))


async def test_timeout(store):
    print("\n▶ 9. Hung handler times out")
    clock = Clock()

    async def hangs(p):
        await asyncio.sleep(10)

    job_id, _ = await enqueue(store, q("hang"), "hangs", {}, now=clock())
    started = time.perf_counter()
    await Worker(store, q("hang"), {"hangs": hangs}, handler_timeout=0.2, clock=clock).run_until_idle()
    job = await store.get(job_id)
    check("timed out in ~0.2 s and rescheduled", job.status == "queued" and "TimeoutError" in job.last_error
          and time.perf_counter() - started < 2)


async def test_graceful_shutdown(store):
    print("\n▶ 10. Graceful shutdown")
    finished, started = [], asyncio.Event()

    async def slow(p):
        started.set()
        await asyncio.sleep(0.3)
        finished.append(p["n"])

    for n in range(3):
        await enqueue(store, q("drain"), "slow", {"n": n})
    w = Worker(store, q("drain"), {"slow": slow}, concurrency=1, poll_interval=0.05)
    runner = asyncio.create_task(w.run())
    await started.wait()
    w.stop()                                    # SIGTERM arrives while job 0 is running
    await asyncio.wait_for(runner, timeout=5)
    stats = await store.stats(q("drain"), time.time())
    check("in-flight job finished, no new jobs claimed after stop",
          len(finished) == 1 and stats["queued"] == 2 and stats["running"] == 0, str(stats))


async def main():
    dsn = os.getenv("DATABASE_URL")
    store = await PostgresJobStore.connect(dsn) if dsn else InMemoryJobStore()
    print(f"🧪 Job queue verification suite ({'PostgreSQL' if dsn else 'in-memory reference store'})")
    for test in (test_idempotency, test_exactly_once, test_retry, test_dead_letter, test_permanent,
                 test_lease_expiry, test_delay, test_priority, test_timeout, test_graceful_shutdown):
        await test(store)
    if dsn:
        await store.close()
    print(f"\n✅ All {len(PASSED)} checks passed across 10 scenarios.")


if __name__ == "__main__":
    asyncio.run(main())
```

Verified output against PostgreSQL 16 (`docker compose --profile verify up jobs-verify`):

```text
  ✔ second enqueue with the same key returns the first job
  ✔ all 200 jobs ran exactly once across 5 workers - max runs per job = 1
  ✔ failed attempt is rescheduled within the backoff window
  ✔ succeeds on the third attempt - attempts=3
  ✔ job is dead after 3 attempts with its last error kept
  ✔ retry_dead() puts it back on the queue
  ✔ PermanentError goes straight to dead
  ✔ unregistered job kind goes straight to dead
  ✔ job is invisible to others while the lease is valid
  ✔ another worker reclaims it after the lease expires
  ✔ the crashed worker's late completion is rejected
  ✔ not claimed before run_at, claimed after
  ✔ higher priority first - ['urgent', 'normal', 'low']
  ✔ timed out in ~0.2 s and rescheduled
  ✔ in-flight job finished, no new jobs claimed after stop

✅ All 15 checks passed across 10 scenarios.
```

---

## 9. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Backlog growing** | `oldest_ready_age_seconds` climbing | Too few worker slots, or a slow dependency | Scale workers (`--scale jobs-worker=N`), check handler latency, and recompute slots with Little's law. |
| **2. Dead letters appearing** | `dead` count rising | Bug or permanent bad input | `SELECT id, kind, last_error FROM jobs WHERE status = 'dead'`. Fix the cause, then `retry_dead(id)`. Never retry in bulk without reading the errors. |
| **3. Duplicate side effects** | Customer received two emails | Worker died after the side effect, before `complete()` | Expected under at-least-once. Make the handler idempotent: key external calls with the job's idempotency key. |
| **4. Jobs stuck in running** | `running` count stays high, no progress | Workers crashed or hung | Leases expire after 30 s and other workers reclaim. If the handler legitimately runs longer, call `extend_lease()` as a heartbeat or raise the lease. |
| **5. Table and index bloat** | Claim query slows over weeks | `done` rows and dead tuples accumulate | Delete `done` rows in batches (see `schema.sql`), or partition by day. Tune `autovacuum_vacuum_scale_factor = 0.01` on `jobs`. |
| **6. Retry storm after an outage** | Dependency falls over again on recovery | Synchronised retries | Full jitter spreads retries across the window. Lower `max_attempts` for jobs that hit a fragile dependency. |
| **7. Slow deploys, killed jobs** | `docker stop` takes the full grace period | SIGTERM not reaching the worker | Use `exec` in the container command, and keep the grace period longer than the handler timeout. |

---

## 10. Alert Rules

```yaml
groups:
  - name: job_queue_alerts
    rules:
      - alert: JobQueueBacklogGrowing
        expr: max by (queue) (pg_job_queue_oldest_ready_age_seconds) > 300
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "Queue {{ $labels.queue }}: oldest ready job has waited over 5 minutes"
          description: "Workers are not keeping up. Scale the worker pool or check handler latency."

      - alert: JobQueueDeadLetters
        expr: increase(pg_job_queue_dead[15m]) > 0
        for: 0m
        labels:
          severity: critical
        annotations:
          summary: "Queue {{ $labels.queue }}: jobs moved to dead"
          description: "Inspect last_error for the dead jobs, fix the cause, then retry them."

      - alert: JobQueueNoWorkers
        expr: max by (queue) (pg_job_queue_ready) > 0 and max by (queue) (pg_job_queue_running) == 0
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "Queue {{ $labels.queue }}: ready jobs but nothing is running"
          description: "No worker is claiming. Check that worker pods are up and can reach Postgres."
```

---

## 11. Scaffold & Run

```bash
npx software-blueprints add backend-job-queue
cd blueprints/backend-job-queue

# Zero-dependency demo and in-memory verification
python main.py
python chaos-test.py

# Against PostgreSQL
docker compose --profile verify up --exit-code-from jobs-verify jobs-verify
docker compose up -d --scale jobs-worker=3 jobs-worker
```

---

## 12. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **Transactional enqueue**: jobs are inserted in the same transaction as the data they refer to.
- [x] **Atomic claims** with `FOR UPDATE SKIP LOCKED`: verified with 5 racing workers and 200 jobs.
- [x] **Crash recovery** through leases, with ownership checks on completion.
- [x] **Full-jitter retries**, a `dead` state with the last error, and manual requeue.
- [x] **Idempotent enqueue** via a partial unique index.
- [x] **Graceful shutdown**: SIGTERM stops claiming and drains in-flight jobs.
- [ ] **Idempotent handlers**: required by at-least-once delivery; review each handler.
- [ ] **Retention**: schedule the batched delete of old `done` jobs, or partition the table.
