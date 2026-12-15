---
sidebar_position: 1
title: "Zero-Downtime Schema Migrations: Expand/Contract, Lock Timeouts & a Migration Linter"
description: "Change a live PostgreSQL schema without downtime: expand/contract phases, advisory-locked runner, lock_timeout with retries, checksum drift detection, batched backfills, and a linter that blocks outage-causing DDL."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Zero-Downtime Schema Migrations

<BlueprintVerificationBadge
  blueprintId="data-zero-downtime-migrations"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + asyncpg 0.30 + PostgreSQL 16"
  dockerStatus="Postgres + one-shot migrate job: expand, backfill, validate, contract"
  testSuite="Linter rules, planning, advisory lock, lock_timeout, backfill, contract gating (25/25 on Postgres)"
  ciStatus="Passing"
/>

Schema changes are the most common cause of self-inflicted outages. The migration looks harmless in review and runs in milliseconds on a laptop, then takes production down:

1. **The lock queue**: `ALTER TABLE` needs an exclusive lock. If one long-running query holds the table, the `ALTER` waits, and **every query after it queues behind the `ALTER`**. A two-second migration becomes a five-minute outage.
2. **Table rewrites**: changing a column type or adding a column with a volatile default rewrites every row while holding an exclusive lock.
3. **Blocking index builds**: a plain `CREATE INDEX` blocks all writes until the build finishes.
4. **Breaking the running version**: during a rolling deploy the old and new app versions run side by side. Renaming or dropping a column the old version still uses breaks it instantly.
5. **Racing runners**: ten pods start together and all try to apply the same migration.
6. **Edited history**: someone edits an already-applied migration file, so production and fresh environments silently diverge.

This blueprint is a migration runner and linter that make those failures hard to ship. Every change is split into **expand** (backwards compatible) and **contract** (removal) phases. Every statement runs with a short `lock_timeout` and retries. A single advisory lock serialises runners, and a linter rejects the dangerous statements before review.

---

## 1. Architecture: Expand / Migrate / Contract

```mermaid
flowchart LR
    subgraph R1 ["Release 1: expand"]
        A1["0002 ADD COLUMN full_name\n(nullable, metadata only)"]
        A2["0003 CREATE INDEX CONCURRENTLY\n(no-transaction)"]
        App1["App v2 writes name AND full_name"]
    end

    subgraph BF ["Between releases"]
        B["Batched backfill\n1,000 rows per transaction"]
    end

    subgraph R2 ["Release 2: expand"]
        C1["0004 CHECK NOT VALID\n(brief lock, no scan)"]
        C2["0005 VALIDATE CONSTRAINT\n(scan without blocking writes)"]
        App2["App v3 reads and writes full_name only"]
    end

    subgraph R3 ["Release 3: contract"]
        D["0006 DROP COLUMN name\n(--allow-contract)"]
    end

    A1 --> A2 --> App1 --> B --> C1 --> C2 --> App2 --> D

    subgraph Runner ["Every migrate run"]
        L["lint: block unsafe DDL"] --> K["pg_advisory_lock\n(one runner)"] --> P["plan: checksums,\ncontract gating"] --> X["apply with\nlock_timeout + retry"]
    end
```

The worked example renames `users.name` to `users.full_name` across three releases, and at no point does a running app version see a schema it can't handle.

---

## 2. Architectural Decision Record (ADR-020)

### Context
Our services deploy several times a day with rolling updates, against a PostgreSQL primary serving live traffic. We need schema changes with no maintenance window. Options considered:

1. **Framework auto-migrations at app start (Rails, Django, Flyway on boot)**: convenient, but every pod races to migrate, and nothing stops unsafe DDL.
2. **Maintenance windows**: safe, but incompatible with continuous delivery and with users in every time zone.
3. **Online schema change tools (pg-osc, pgroll, gh-ost for MySQL)**: powerful for big rewrites, but a heavier operational tool than most changes need.
4. **Expand/contract discipline enforced by a runner and linter (this blueprint)**: plain SQL migrations, made safe by process and tooling.

### Decision
* **Expand/contract phases**: a migration declares `-- migrate:phase contract` if it removes or renames anything. Contract migrations are held, along with everything after them, until the deploy passes `--allow-contract`, after every app version has stopped using the old shape.
* **`lock_timeout` on every statement (default 3 s) with jittered retries**: a migration that can't get its lock quickly gives up and tries again later, instead of sitting at the head of the lock queue and stalling all traffic behind it.
* **One runner at a time**: `pg_try_advisory_lock` serialises runners. Planning happens after the lock is held, so racing pods apply each migration exactly once.
* **Checksums**: each applied migration's SHA-256 is recorded. An edited file is refused, and so is a database that has migrations the build doesn't know about (a rollback deploy).
* **Transactions by default, opt-out when required**: `-- migrate:no-transaction` runs statements individually, which `CREATE INDEX CONCURRENTLY` requires. Those statements must be idempotent (`IF NOT EXISTS`).
* **A linter in CI**: it rejects the statement classes in the next table before they reach review.
* **Backfills are code, not migrations**: data changes run as small committed batches, so they never hold long transactions on a hot table.

### What the linter blocks, and the safe alternative

| Dangerous statement | Why it hurts | Safe pattern |
| :--- | :--- | :--- |
| `CREATE INDEX` | Blocks writes for the whole build | `CREATE INDEX CONCURRENTLY` in a no-transaction migration |
| `ADD COLUMN ... NOT NULL` without default | Fails on a non-empty table | Add nullable, backfill, enforce with a `NOT VALID` check |
| `ADD COLUMN ... DEFAULT now()` | Volatile default rewrites the table | Add the column, then set the default separately |
| `ALTER COLUMN ... TYPE` | Rewrites the table under an exclusive lock | New column, dual-write, backfill, switch, drop old |
| `ALTER COLUMN ... SET NOT NULL` | Full scan under an exclusive lock | `CHECK (col IS NOT NULL) NOT VALID`, then `VALIDATE` |
| `ADD CONSTRAINT` (FK or CHECK) | Validates every row under a lock | Add `NOT VALID`, then `VALIDATE` in a later migration |
| `VALIDATE` in the same migration as `NOT VALID` | Keeps the exclusive lock during the scan | Separate migrations |
| `DROP` or `RENAME` in an expand migration | Breaks the running app version | A contract migration in a later release |

Tables created in the same migration are exempt, because nothing else can be using them yet.

---

## 3. Capacity & Sizing: Lock Queues and Backfills

How much traffic stalls while a migration waits for its lock:

```text
Requests stalled  ~ queries_per_second_on_table x lock_wait
Without lock_timeout:  lock_wait = duration of the longest open transaction (unbounded)
With lock_timeout:     lock_wait <= lock_timeout per attempt
```

| Table traffic | Longest open transaction | Stalled without `lock_timeout` | Stalled with `lock_timeout = 3s` |
| :--- | :--- | :--- | :--- |
| 500 queries/s | 2 min analytics query | ~60,000 requests over 2 min | at most ~1,500 requests over 3 s per attempt |
| 2,000 queries/s | 30 s report | ~60,000 requests over 30 s | at most ~6,000 requests over 3 s per attempt |

Choose `lock_timeout` from your latency budget. For example, `300ms` keeps every stall inside a 300 ms tail at the cost of more retries.

Backfill duration for `R` rows:

```text
batches   = R / batch_size
duration ~ batches x (batch_time + pause)
WAL       ~ R x row_size    (replicas must keep up: watch replication lag)
```

10 million rows in batches of 1,000, at roughly 30 ms per batch plus a 50 ms pause, take about 13 minutes. These are planning estimates. Time a few batches on production-sized data first.

---

## 4. Project Structure

```text
blueprints/data-zero-downtime-migrations/
├── main.py                 # parser, linter, planner, advisory-locked runner, batched backfill, CLI
├── schema.sql              # schema_migrations ledger (created automatically) + diagnostic queries
├── migrations/
│   ├── 0001_create_users.sql
│   ├── 0002_add_full_name.sql       # release 1: expand
│   ├── 0003_index_full_name.sql     # release 1: CONCURRENTLY, no-transaction
│   ├── 0004_full_name_check.sql     # release 2: CHECK NOT VALID
│   ├── 0005_validate_full_name.sql  # release 2: VALIDATE (after the backfill)
│   └── 0006_drop_name.sql           # release 3: contract
├── docker-compose.yml      # Postgres, one-shot migrate job, verification job
├── chaos-test.py           # offline linter/planner checks + Postgres scenarios
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
Zero-downtime PostgreSQL migrations: expand/contract runner, safety linter and batched backfills.

The rule that makes deploys safe: every schema change must work with BOTH the old and the new
application version, because during a rolling deploy both run at once.

    expand    add things (nullable columns, new tables, indexes CONCURRENTLY, constraints NOT VALID)
    migrate   deploy app code that writes both shapes; backfill old rows in small batches
    contract  remove the old shape only after every running version stopped using it

What the runner guarantees:
  * one runner at a time (pg_advisory_lock), so ten pods starting together apply each migration once
  * lock_timeout on every statement: a migration that cannot get its lock fails fast and retries,
    instead of queueing behind a long query and blocking all traffic behind itself
  * checksums: an already-applied file that was edited is refused, not silently skipped
  * phases: contract migrations only run when explicitly allowed
  * the linter rejects statements that lock or rewrite big tables before they reach production

Migration files: migrations/NNNN_name.sql with optional header directives
    -- migrate:phase expand|contract     (default expand)
    -- migrate:no-transaction            (required for CREATE INDEX CONCURRENTLY)

Usage:
  python main.py lint                          # lint migrations/ (no database needed)
  python main.py plan                          # show pending migrations     (DATABASE_URL)
  python main.py migrate [--allow-contract]    # apply pending migrations    (DATABASE_URL)
  python main.py backfill                      # example batched backfill    (DATABASE_URL)
"""

import asyncio
import hashlib
import logging
import os
import random
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger("migrate")

LOCK_TIMEOUT = os.getenv("MIGRATION_LOCK_TIMEOUT", "3s")          # fail fast instead of queueing
STATEMENT_TIMEOUT = os.getenv("MIGRATION_STATEMENT_TIMEOUT", "15min")
LOCK_RETRIES = int(os.getenv("MIGRATION_LOCK_RETRIES", "8"))
ADVISORY_LOCK_KEY = 72_007_001                                     # any constant shared by all runners

# ============================================================================
# 1. Migration files
# ============================================================================
_NAME = re.compile(r"^(\d{4,})_([a-z0-9_]+)\.sql$")


@dataclass(frozen=True)
class Migration:
    version: int
    name: str
    sql: str
    phase: str = "expand"
    transactional: bool = True

    @property
    def checksum(self) -> str:
        return hashlib.sha256(self.sql.replace("\r\n", "\n").encode()).hexdigest()[:16]


def parse_migration(filename: str, sql: str) -> Migration:
    m = _NAME.match(filename)
    if not m:
        raise ValueError(f"{filename}: expected NNNN_snake_case_name.sql")
    phase = re.search(r"^--\s*migrate:phase\s+(expand|contract)\s*$", sql, re.M)
    no_tx = re.search(r"^--\s*migrate:no-transaction\s*$", sql, re.M)
    return Migration(int(m.group(1)), m.group(2), sql, phase.group(1) if phase else "expand", not no_tx)


def load_migrations(directory: str | Path) -> list[Migration]:
    files = sorted(p for p in Path(directory).glob("*.sql"))
    migrations = [parse_migration(p.name, p.read_text(encoding="utf-8")) for p in files]
    versions = [m.version for m in migrations]
    if len(versions) != len(set(versions)):
        raise ValueError(f"duplicate migration versions in {directory}")
    return migrations


# ============================================================================
# 2. Safety linter (pure: runs in CI and pre-commit, no database needed)
# ============================================================================
@dataclass
class Finding:
    rule: str
    severity: str          # error | warning
    message: str


def _statements(sql: str) -> list[str]:
    no_comments = re.sub(r"--[^\n]*", "", sql)
    no_comments = re.sub(r"/\*.*?\*/", "", no_comments, flags=re.S)
    return [" ".join(s.split()) for s in no_comments.split(";") if s.strip()]


def lint(m: Migration) -> list[Finding]:
    found: list[Finding] = []
    stmts = _statements(m.sql)
    created = {t.lower() for s in stmts for t in re.findall(r"(?i)^CREATE TABLE (?:IF NOT EXISTS )?([\w.]+)", s)}

    def on_new_table(stmt: str) -> bool:
        t = re.search(r"(?i)\b(?:ALTER TABLE(?: IF EXISTS)?(?: ONLY)?|ON(?: ONLY)?)\s+([\w.]+)", stmt)
        return bool(t and t.group(1).lower() in created)

    added_not_valid = False
    for s in stmts:
        up = s.upper()
        if up.startswith("CREATE") and " INDEX " in f" {up} " and "CONCURRENTLY" not in up and not on_new_table(s):
            found.append(Finding("index-not-concurrent", "error",
                                 "CREATE INDEX blocks writes for the whole build: use CREATE INDEX CONCURRENTLY "
                                 "in a `-- migrate:no-transaction` migration"))
        if "CONCURRENTLY" in up and m.transactional:
            found.append(Finding("concurrently-in-transaction", "error",
                                 "CONCURRENTLY cannot run inside a transaction: add `-- migrate:no-transaction`"))
        if "ADD COLUMN" in up and not on_new_table(s):
            if "NOT NULL" in up and "DEFAULT" not in up:
                found.append(Finding("add-column-not-null", "error",
                                     "ADD COLUMN ... NOT NULL without DEFAULT fails on a non-empty table: add it "
                                     "nullable, backfill, then enforce with a NOT VALID check"))
            if re.search(r"(?i)DEFAULT\s+(now\(\)|clock_timestamp\(\)|random\(\)|gen_random_uuid\(\)|uuid_generate)", s):
                found.append(Finding("add-column-volatile-default", "error",
                                     "a volatile DEFAULT rewrites the whole table under an exclusive lock: add the "
                                     "column without it, set the default separately, then backfill"))
        if re.search(r"(?i)ALTER COLUMN \S+ (SET DATA )?TYPE ", s) and not on_new_table(s):
            found.append(Finding("alter-column-type", "error",
                                 "changing a column type rewrites the table: add a new column, dual-write, backfill, "
                                 "then switch over and drop the old one in a contract migration"))
        if re.search(r"(?i)ALTER COLUMN \S+ SET NOT NULL", s) and not on_new_table(s):
            found.append(Finding("set-not-null", "error",
                                 "SET NOT NULL scans the table under an exclusive lock: first add "
                                 "CHECK (col IS NOT NULL) NOT VALID, then VALIDATE it in a later migration"))
        if re.search(r"(?i)ADD CONSTRAINT .*(FOREIGN KEY|CHECK)", s) and "NOT VALID" not in up and not on_new_table(s):
            found.append(Finding("constraint-not-valid", "error",
                                 "adding a CHECK or FOREIGN KEY validates every row under a lock: add it NOT VALID, "
                                 "then VALIDATE CONSTRAINT in a separate migration"))
        if "NOT VALID" in up:
            added_not_valid = True
        if "VALIDATE CONSTRAINT" in up and added_not_valid:
            found.append(Finding("validate-same-migration", "error",
                                 "VALIDATE CONSTRAINT in the same transaction as ADD ... NOT VALID keeps the "
                                 "exclusive lock during the scan: move it to its own migration"))
        destructive = re.search(r"(?i)\b(DROP COLUMN|DROP TABLE|RENAME COLUMN|RENAME TO)\b", s)
        if destructive and m.phase != "contract":
            found.append(Finding("destructive-in-expand", "error",
                                 f"{destructive.group(1).upper()} breaks the running app version: do it in a "
                                 "`-- migrate:phase contract` migration after every app version stopped using it"))
    if any(f.severity == "error" for f in found) and re.search(r"(?i)--\s*migrate:lint-ignore", m.sql):
        return [Finding(f.rule, "warning", f.message + " (ignored by migrate:lint-ignore)") for f in found]
    return found


# ============================================================================
# 3. Ledger + runner (PostgreSQL)
# ============================================================================
LEDGER_DDL = """
CREATE TABLE IF NOT EXISTS schema_migrations (
    version      BIGINT      PRIMARY KEY,
    name         TEXT        NOT NULL,
    checksum     TEXT        NOT NULL,
    phase        TEXT        NOT NULL CHECK (phase IN ('expand', 'contract')),
    applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    duration_ms  INT         NOT NULL
)"""


class MigrationError(Exception):
    pass


@dataclass
class Plan:
    pending: list[Migration] = field(default_factory=list)
    blocked_contract: list[Migration] = field(default_factory=list)


def plan(migrations: list[Migration], applied: dict[int, str], allow_contract: bool) -> Plan:
    """Pure planning: refuse edited history and gaps; hold contract migrations unless allowed."""
    for m in migrations:
        if m.version in applied and applied[m.version] != m.checksum:
            raise MigrationError(f"{m.version:04d}_{m.name}.sql was edited after it was applied "
                                 f"(checksum {applied[m.version]} -> {m.checksum}): add a new migration instead")
    known = {m.version for m in migrations}
    missing = sorted(set(applied) - known)
    if missing:
        raise MigrationError(f"database has migrations this build does not know about: {missing}")
    result = Plan()
    for m in migrations:
        if m.version in applied:
            continue
        if m.phase == "contract" and not allow_contract:
            result.blocked_contract.append(m)
            # Nothing after a held contract migration may run: order is part of correctness.
            result.blocked_contract.extend(x for x in migrations if x.version > m.version and x.version not in applied)
            break
        result.pending.append(m)
    return result


class Runner:
    def __init__(self, conn) -> None:
        self.conn = conn                  # an asyncpg connection (the advisory lock is per session)

    async def applied(self) -> dict[int, str]:
        await self.conn.execute(LEDGER_DDL)
        return {r["version"]: r["checksum"] for r in await self.conn.fetch("SELECT version, checksum FROM schema_migrations")}

    async def migrate(self, migrations: list[Migration], allow_contract: bool = False,
                      lock_wait_seconds: float = 120.0) -> list[str]:
        for m in migrations:
            errors = [f for f in lint(m) if f.severity == "error"]
            if errors:
                raise MigrationError(f"{m.version:04d}_{m.name}: {errors[0].rule}: {errors[0].message}")
        await self._advisory_lock(lock_wait_seconds)
        try:
            p = plan(migrations, await self.applied(), allow_contract)   # re-plan under the lock
            done = []
            for m in p.pending:
                await self._apply_with_retry(m)
                done.append(f"{m.version:04d}_{m.name}")
            if p.blocked_contract:
                log.info("holding %d contract migration(s); rerun with --allow-contract after the rollout",
                         len(p.blocked_contract))
            return done
        finally:
            await self.conn.execute("SELECT pg_advisory_unlock($1)", ADVISORY_LOCK_KEY)

    async def _advisory_lock(self, wait_seconds: float) -> None:
        deadline = time.monotonic() + wait_seconds
        while not await self.conn.fetchval("SELECT pg_try_advisory_lock($1)", ADVISORY_LOCK_KEY):
            if time.monotonic() > deadline:
                raise MigrationError("another migration runner holds the lock")
            await asyncio.sleep(0.25)

    async def _apply_with_retry(self, m: Migration) -> None:
        import asyncpg
        for attempt in range(1, LOCK_RETRIES + 1):
            try:
                await self._apply(m)
                return
            except asyncpg.exceptions.LockNotAvailableError:
                wait = min(30.0, 0.5 * 2 ** attempt) * random.uniform(0.5, 1.0)
                log.warning("%04d_%s: lock_timeout (%s) hit, attempt %d/%d, retrying in %.1fs",
                            m.version, m.name, LOCK_TIMEOUT, attempt, LOCK_RETRIES, wait)
                await asyncio.sleep(wait)
        raise MigrationError(f"{m.version:04d}_{m.name}: could not acquire locks after {LOCK_RETRIES} attempts")

    async def _apply(self, m: Migration) -> None:
        started = time.perf_counter()
        settings = f"SET lock_timeout = '{LOCK_TIMEOUT}'; SET statement_timeout = '{STATEMENT_TIMEOUT}';"
        record = ("INSERT INTO schema_migrations (version, name, checksum, phase, duration_ms) "
                  "VALUES ($1, $2, $3, $4, $5)")
        if m.transactional:
            async with self.conn.transaction():
                await self.conn.execute(settings.replace("SET ", "SET LOCAL "))
                await self.conn.execute(m.sql)
                await self.conn.execute(record, m.version, m.name, m.checksum, m.phase,
                                        int((time.perf_counter() - started) * 1000))
        else:
            # Each statement runs on its own (CONCURRENTLY requires it). Make these idempotent
            # (IF NOT EXISTS), because a failure part-way cannot be rolled back.
            await self.conn.execute(settings)
            try:
                for stmt in _statements(m.sql):
                    await self.conn.execute(stmt)
            finally:
                await self.conn.execute("RESET lock_timeout; RESET statement_timeout;")
            await self.conn.execute(record, m.version, m.name, m.checksum, m.phase,
                                    int((time.perf_counter() - started) * 1000))
        log.info("applied %04d_%s (%s) in %d ms", m.version, m.name, m.phase,
                 int((time.perf_counter() - started) * 1000))


# ============================================================================
# 4. Batched backfill: never one giant UPDATE on a live table
# ============================================================================
async def backfill(conn, table: str, set_sql: str, where_sql: str, batch_size: int = 1000,
                   pause_seconds: float = 0.05, key: str = "id") -> int:
    """Update rows matching where_sql in small committed batches. Returns rows updated.

    Small batches keep each transaction short (row locks released quickly, replicas keep up,
    autovacuum can reclaim space between batches), and the loop is safe to stop and resume.
    table/set_sql/where_sql/key are trusted code, not user input.
    """
    total = 0
    while True:
        n = await conn.fetchval(
            f"""WITH batch AS (
                    SELECT {key} FROM {table} WHERE {where_sql} LIMIT {int(batch_size)} FOR UPDATE SKIP LOCKED)
                , updated AS (
                    UPDATE {table} t SET {set_sql} FROM batch WHERE t.{key} = batch.{key} RETURNING 1)
                SELECT count(*) FROM updated""")
        total += n
        if n == 0:
            return total
        await asyncio.sleep(pause_seconds)


# ============================================================================
# 5. CLI
# ============================================================================
MIGRATIONS_DIR = Path(__file__).with_name("migrations")


def cmd_lint() -> int:
    problems = 0
    for m in load_migrations(MIGRATIONS_DIR):
        for f in lint(m):
            problems += f.severity == "error"
            print(f"{m.version:04d}_{m.name}.sql  {f.severity.upper():7} {f.rule}: {f.message}")
    print("lint: OK" if problems == 0 else f"lint: {problems} error(s)")
    return 1 if problems else 0


async def cmd_db(action: str, allow_contract: bool) -> int:
    import asyncpg
    conn = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        runner = Runner(conn)
        migrations = load_migrations(MIGRATIONS_DIR)
        if action == "plan":
            p = plan(migrations, await runner.applied(), allow_contract)
            for m in p.pending:
                print(f"pending  {m.version:04d}_{m.name} ({m.phase}{'' if m.transactional else ', no-transaction'})")
            for m in p.blocked_contract:
                print(f"held     {m.version:04d}_{m.name} ({m.phase}: needs --allow-contract)")
            if not p.pending and not p.blocked_contract:
                print("up to date")
        elif action == "migrate":
            applied = await runner.migrate(migrations, allow_contract)
            print(f"applied {len(applied)} migration(s): {', '.join(applied) or 'none'}")
        elif action == "backfill":
            n = await backfill(conn, "users", "full_name = t.name", "full_name IS NULL")
            print(f"backfilled {n} row(s)")
        return 0
    finally:
        await conn.close()


def main() -> int:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    action = sys.argv[1] if len(sys.argv) > 1 else "lint"
    if action == "lint":
        return cmd_lint()
    return asyncio.run(cmd_db(action, "--allow-contract" in sys.argv))


if __name__ == "__main__":
    sys.exit(main())
```

---

## 6. Migration Ledger (`schema.sql`)

```sql
-- Migration ledger. The runner creates it automatically; shown here for reference and reviews.
CREATE TABLE IF NOT EXISTS schema_migrations (
    version      BIGINT      PRIMARY KEY,
    name         TEXT        NOT NULL,
    checksum     TEXT        NOT NULL,            -- sha256 prefix of the file: edits are refused
    phase        TEXT        NOT NULL CHECK (phase IN ('expand', 'contract')),
    applied_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    duration_ms  INT         NOT NULL
);

-- Useful during and after a deploy:
-- Latest applied migrations:
--   SELECT version, name, phase, applied_at, duration_ms FROM schema_migrations ORDER BY version DESC LIMIT 5;
-- Invalid indexes left by a failed CREATE INDEX CONCURRENTLY (drop them, then rerun):
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- Who is blocking a migration right now:
--   SELECT pid, pg_blocking_pids(pid) AS blocked_by, wait_event_type, state, left(query, 80)
--   FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

---

## 7. Example Migrations: Renaming a Column Without Downtime

```sql title="migrations/0001_create_users.sql"
-- migrate:phase expand
CREATE TABLE users (
    id          BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email       TEXT        NOT NULL,
    name        TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));
```

```sql title="migrations/0002_add_full_name.sql"
-- migrate:phase expand
-- Release 1: nullable column, no default: a metadata-only change that takes milliseconds.
ALTER TABLE users ADD COLUMN full_name TEXT;
```

```sql title="migrations/0003_index_full_name.sql"
-- migrate:phase expand
-- migrate:no-transaction
-- Builds without blocking writes. IF NOT EXISTS keeps a retry safe; if a previous attempt failed,
-- drop the INVALID index first (see the runbook).
CREATE INDEX CONCURRENTLY IF NOT EXISTS users_full_name_idx ON users (full_name);
```

After Release 1 ships, the app writes both `name` and `full_name`. Then run the backfill (`python main.py backfill`), which copies `name` into `full_name` 1,000 rows at a time.

```sql title="migrations/0004_full_name_check.sql"
-- migrate:phase expand
-- Release 2 (after the backfill): NOT VALID skips the full-table scan, so the lock is brief.
-- New and updated rows are checked from now on.
ALTER TABLE users ADD CONSTRAINT users_full_name_not_null CHECK (full_name IS NOT NULL) NOT VALID;
```

```sql title="migrations/0005_validate_full_name.sql"
-- migrate:phase expand
-- Separate migration: VALIDATE scans existing rows under SHARE UPDATE EXCLUSIVE, which does not
-- block reads or writes. Fails (and rolls back) if the backfill missed any row.
ALTER TABLE users VALIDATE CONSTRAINT users_full_name_not_null;
```

```sql title="migrations/0006_drop_name.sql"
-- migrate:phase contract
-- Release 3: only after every running app version reads and writes full_name exclusively.
ALTER TABLE users DROP COLUMN name;
```

---

## 8. Docker Compose Stack

```yaml
services:
  # PostgreSQL 16 application database
  app-postgres:
    image: postgres:16-alpine
    container_name: app-postgres
    ports:
      - "5432:5432"
    environment:
      POSTGRES_USER: migrate
      POSTGRES_PASSWORD: migrate
      POSTGRES_DB: app
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U migrate -d app"]
      interval: 5s
      timeout: 3s
      retries: 10

  # One-shot migration job: run it before (or as an init container of) each deploy.
  # Set ALLOW_CONTRACT=--allow-contract only for the release that removes the old shape.
  migrate:
    image: python:3.12-slim
    working_dir: /app
    environment:
      DATABASE_URL: postgresql://migrate:migrate@app-postgres:5432/app
      MIGRATION_LOCK_TIMEOUT: 3s
      ALLOW_CONTRACT: ""
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && python main.py lint && exec python main.py migrate $$ALLOW_CONTRACT"
    depends_on:
      app-postgres:
        condition: service_healthy

  # Verification suite against the real database: docker compose --profile verify up migrate-verify
  migrate-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgresql://migrate:migrate@app-postgres:5432/app
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && python chaos-test.py"
    depends_on:
      app-postgres:
        condition: service_healthy
```

---

## 9. Verification Suite (`chaos-test.py`)

Scenarios 1–3 run anywhere, including CI, with no database. Scenarios 4–9 run against PostgreSQL when `DATABASE_URL` is set, each in its own schema.

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for the zero-downtime migration runner.

Offline (always runs, no database):
   1. The example migrations lint clean
   2. The linter catches each statement class that causes production outages
   3. Planning refuses edited history and unknown versions, and holds contract migrations

With DATABASE_URL (PostgreSQL 16), each run in its own schema:
   4. Release 1 applies, including CREATE INDEX CONCURRENTLY outside a transaction
   5. Five runners started at once apply each migration exactly once (advisory lock)
   6. lock_timeout: a blocked migration gives up fast, so readers queue behind it for at most that long
   7. Batched backfill of 5,000 rows; validating before the backfill fails and rolls back cleanly
   8. Contract migrations are held until explicitly allowed
   9. An edited, already-applied migration is refused against the real ledger

Usage:
  python chaos-test.py
  DATABASE_URL=postgresql://migrate:migrate@localhost:5432/app python chaos-test.py
"""

import asyncio
import os
import time
import uuid
from dataclasses import replace

import main
from main import MIGRATIONS_DIR, Migration, MigrationError, Runner, backfill, lint, load_migrations, plan

PASSED: list[str] = []
SKIPPED: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def mig(sql: str, phase: str = "expand", transactional: bool = True) -> Migration:
    return Migration(99, "test", sql, phase, transactional)


ALL = load_migrations(MIGRATIONS_DIR)


def release(n: int) -> list[Migration]:
    return [m for m in ALL if m.version <= n]


# ---------------------------------------------------------------- offline
def test_examples_lint_clean():
    print("\n▶ 1. Example migrations")
    findings = {f"{m.version:04d}": lint(m) for m in ALL}
    check("all 6 example migrations lint clean", len(ALL) == 6 and not any(findings.values()), str(findings))


def test_linter_rules():
    print("\n▶ 2. Linter catches outage-causing statements")
    cases = [
        ("CREATE INDEX orders_user_idx ON orders (user_id);", "index-not-concurrent", True),
        ("CREATE INDEX CONCURRENTLY orders_user_idx ON orders (user_id);", "concurrently-in-transaction", True),
        ("ALTER TABLE orders ADD COLUMN region TEXT NOT NULL;", "add-column-not-null", True),
        ("ALTER TABLE orders ADD COLUMN created TIMESTAMPTZ DEFAULT now();", "add-column-volatile-default", True),
        ("ALTER TABLE orders ALTER COLUMN amount TYPE NUMERIC(20,4);", "alter-column-type", True),
        ("ALTER TABLE orders ALTER COLUMN region SET NOT NULL;", "set-not-null", True),
        ("ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(id);", "constraint-not-valid", True),
        ("ALTER TABLE o ADD CONSTRAINT c CHECK (x > 0) NOT VALID; ALTER TABLE o VALIDATE CONSTRAINT c;",
         "validate-same-migration", True),
        ("ALTER TABLE orders DROP COLUMN legacy_status;", "destructive-in-expand", True),
        ("ALTER TABLE orders RENAME COLUMN amt TO amount;", "destructive-in-expand", True),
    ]
    for sql, rule, transactional in cases:
        rules = {f.rule for f in lint(mig(sql, transactional=transactional))}
        check(f"flags {rule}", rule in rules, sql[:60])
    safe = [
        mig("CREATE TABLE t (id INT PRIMARY KEY, v TEXT NOT NULL); CREATE INDEX t_v ON t (v);"),
        mig("ALTER TABLE orders ADD COLUMN note TEXT;"),
        mig("ALTER TABLE orders ADD COLUMN flags INT NOT NULL DEFAULT 0;"),
        mig("ALTER TABLE orders DROP COLUMN legacy_status;", phase="contract"),
    ]
    check("no false positives on safe patterns", all(not lint(m) for m in safe), str([lint(m) for m in safe]))


def test_planning():
    print("\n▶ 3. Planning rules")
    applied = {m.version: m.checksum for m in release(3)}
    edited = [replace(m, sql=m.sql + "\n-- tweak") if m.version == 2 else m for m in ALL]
    try:
        plan(edited, applied, allow_contract=False)
        check("edited applied migration refused", False)
    except MigrationError as e:
        check("edited applied migration refused", "edited after it was applied" in str(e))
    try:
        plan(release(2), applied, allow_contract=False)
        check("unknown applied version refused", False)
    except MigrationError as e:
        check("unknown applied version refused (build older than database)", "does not know about" in str(e))
    p = plan(ALL, applied, allow_contract=False)
    check("expand migrations pending, contract held",
          [m.version for m in p.pending] == [4, 5] and [m.version for m in p.blocked_contract] == [6])


# ---------------------------------------------------------------- Postgres
async def connect(dsn: str, schema: str):
    import asyncpg
    conn = await asyncpg.connect(dsn)
    await conn.execute(f"CREATE SCHEMA IF NOT EXISTS {schema}; SET search_path = {schema}")
    return conn


async def test_postgres(dsn: str):
    import asyncpg
    schema = f"t_{uuid.uuid4().hex[:8]}"
    conn = await connect(dsn, schema)
    runner = Runner(conn)

    print("\n▶ 4. Release 1: expand")
    applied = await runner.migrate(release(3))
    valid = await conn.fetchval("SELECT indisvalid FROM pg_index WHERE indexrelid = 'users_full_name_idx'::regclass")
    check("0001-0003 applied, CONCURRENTLY index built and valid", len(applied) == 3 and valid, str(applied))

    print("\n▶ 5. Five runners at once")
    schema2 = f"t_{uuid.uuid4().hex[:8]}"
    conns = [await connect(dsn, schema2) for _ in range(5)]
    results = await asyncio.gather(*(Runner(c).migrate(release(3)) for c in conns))
    rows = await conns[0].fetchval("SELECT count(*) FROM schema_migrations")
    check("each migration applied exactly once", sorted(len(r) for r in results) == [0, 0, 0, 0, 3] and rows == 3,
          f"per-runner counts {[len(r) for r in results]}")
    for c in conns:
        await c.close()

    print("\n▶ 6. lock_timeout protects live traffic")
    await conn.execute("INSERT INTO users (email, name) VALUES ('a@x.io', 'Ada')")
    blocker = await connect(dsn, schema)
    reader = await connect(dsn, schema)
    tx = blocker.transaction()
    await tx.start()
    await blocker.fetch("SELECT * FROM users")            # long-running transaction holds ACCESS SHARE
    main.LOCK_TIMEOUT, main.LOCK_RETRIES = "300ms", 2
    blocked = asyncio.create_task(Runner(conn).migrate(release(4)))   # 0004 needs ACCESS EXCLUSIVE
    await asyncio.sleep(0.1)
    t0 = time.perf_counter()
    await reader.fetchval("SELECT count(*) FROM users")   # would queue behind the ALTER without lock_timeout
    reader_wait = time.perf_counter() - t0
    try:
        await blocked
        check("blocked migration gives up", False)
    except MigrationError as e:
        check("blocked migration gives up after retries instead of waiting forever", "could not acquire" in str(e))
    await tx.rollback()
    # Without lock_timeout the reader would queue behind the ALTER until the blocker commits (here: forever).
    check("readers waited at most one lock_timeout, not until the blocker finished", reader_wait < 1.0,
          f"reader waited {reader_wait:.2f}s")
    main.LOCK_TIMEOUT, main.LOCK_RETRIES = "3s", 8
    for c in (blocker, reader):
        await c.close()

    print("\n▶ 7. Backfill, then validate")
    await conn.execute("INSERT INTO users (email, name) SELECT 'u' || g || '@x.io', 'User ' || g FROM generate_series(1, 4999) g")
    try:
        await Runner(conn).migrate(release(5))
        check("validating before the backfill fails", False)
    except asyncpg.exceptions.CheckViolationError:
        recorded = await conn.fetchval("SELECT max(version) FROM schema_migrations")
        check("validating before the backfill fails and is not recorded", recorded == 4, f"ledger at {recorded}")
    n = await backfill(conn, "users", "full_name = t.name", "full_name IS NULL", batch_size=1000, pause_seconds=0)
    check("backfill updated all 5,000 rows in batches", n == 5000, f"{n} rows")
    applied = await Runner(conn).migrate(release(5))
    check("validation succeeds after the backfill", applied == ["0005_validate_full_name"], str(applied))

    print("\n▶ 8. Contract phase")
    held = await Runner(conn).migrate(ALL)
    has_name = await conn.fetchval(
        "SELECT count(*) FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'users' AND column_name = 'name'", schema)
    check("contract migration held by default", held == [] and has_name == 1)
    dropped = await Runner(conn).migrate(ALL, allow_contract=True)
    check("contract migration runs when allowed", dropped == ["0006_drop_name"])

    print("\n▶ 9. Edited history against the real ledger")
    edited = [replace(m, sql=m.sql + "\n-- edited") if m.version == 1 else m for m in ALL]
    try:
        await Runner(conn).migrate(edited, allow_contract=True)
        check("edited migration refused", False)
    except MigrationError as e:
        check("edited applied migration refused", "edited after it was applied" in str(e))

    for s in (schema, schema2):
        await conn.execute(f"DROP SCHEMA {s} CASCADE")
    await conn.close()


async def run():
    dsn = os.getenv("DATABASE_URL")
    print(f"🧪 Migration runner verification suite ({'offline + PostgreSQL' if dsn else 'offline only'})")
    test_examples_lint_clean()
    test_linter_rules()
    test_planning()
    if dsn:
        await test_postgres(dsn)
    else:
        SKIPPED.append("scenarios 4-9")
        print("\n(scenarios 4-9 need DATABASE_URL: run `docker compose --profile verify up migrate-verify`)")
    print(f"\n✅ All {len(PASSED)} checks passed" + (f" ({', '.join(SKIPPED)} skipped)." if SKIPPED else "."))


if __name__ == "__main__":
    asyncio.run(run())
```

Verified output against PostgreSQL 16 (`docker compose --profile verify up migrate-verify`), scenarios 4–9:

```text
  ✔ 0001-0003 applied, CONCURRENTLY index built and valid
  ✔ each migration applied exactly once - per-runner counts [3, 0, 0, 0, 0]
  ✔ blocked migration gives up after retries instead of waiting forever
  ✔ readers waited at most one lock_timeout, not until the blocker finished - reader waited 0.21s
  ✔ validating before the backfill fails and is not recorded - ledger at 4
  ✔ backfill updated all 5,000 rows in batches - 5000 rows
  ✔ validation succeeds after the backfill - ['0005_validate_full_name']
  ✔ contract migration held by default
  ✔ contract migration runs when allowed
  ✔ edited applied migration refused

✅ All 25 checks passed.
```

---

## 10. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Migration keeps hitting lock_timeout** | `could not acquire locks after 8 attempts` | A long transaction or idle-in-transaction session holds the table | Find it with the `pg_blocking_pids` query in `schema.sql`. End the blocker or wait for a quieter window, then rerun. Set `idle_in_transaction_session_timeout` so this can't recur. |
| **2. Invalid index after a failed CONCURRENTLY build** | Index exists but `indisvalid = false`, and reruns skip it | The build failed (deadlock, unique violation, cancel) and left the index behind | `DROP INDEX CONCURRENTLY name`, then rerun the migration. `IF NOT EXISTS` alone would keep the broken index. |
| **3. VALIDATE fails** | `check constraint ... is violated by some row` | Backfill incomplete, or the app still writes the old shape | The transaction rolled back and nothing is recorded. Finish the backfill, confirm every app version dual-writes, rerun. |
| **4. Edited migration refused** | `was edited after it was applied` | A shipped file was changed | Revert the edit and add a new migration that makes the correction. |
| **5. Build older than database** | `migrations this build does not know about` | Rolling back the app after a newer release migrated | Expected and safe: expand migrations are backwards compatible. Deploy the old app without running `migrate`. |
| **6. Replica lag during backfill** | Replication lag climbs, stale reads | Backfill writes WAL faster than replicas apply it | Lower `batch_size` or raise `pause_seconds`. The loop is resumable, so stop it at any time. |
| **7. Old app breaks after contract** | Errors referencing the dropped column | `--allow-contract` passed while an old version was still running | Only pass it once the previous release is fully drained. Treat contract releases as their own deploy. |

---

## 11. Alert Rules

These use metrics that [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) exports by default.

```yaml
groups:
  - name: schema_migration_alerts
    rules:
      - alert: PostgresLongTransactionBlocksMigrations
        expr: pg_stat_activity_max_tx_duration{state=~"active|idle in transaction"} > 300
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "A transaction has been open for over 5 minutes"
          description: "Long transactions block DDL and make migrations hit lock_timeout. Find it in pg_stat_activity."

      - alert: PostgresReplicaLagDuringBackfill
        expr: pg_replication_lag_seconds > 30
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "Replica lag above 30 s"
          description: "If a backfill is running, lower batch_size or raise the pause between batches."
```

---

## 12. Scaffold & Run

```bash
npx software-blueprints add data-zero-downtime-migrations
cd blueprints/data-zero-downtime-migrations

# Lint and offline checks: no database needed (wire `python main.py lint` into CI)
python main.py lint
python chaos-test.py

# Against PostgreSQL
docker compose --profile verify up --exit-code-from migrate-verify migrate-verify
docker compose up migrate                                          # release migrations (expand)
docker compose run --rm -e ALLOW_CONTRACT=--allow-contract migrate # the contract release
```

---

## 13. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **Expand/contract phases**, with contract migrations held until explicitly allowed.
- [x] **`lock_timeout` with retries** on every migration statement.
- [x] **Single runner** through `pg_advisory_lock`: verified with 5 simultaneous runners.
- [x] **Checksums** refuse edited history and unknown versions.
- [x] **Linter** blocks the 8 outage-causing statement classes before review.
- [x] **Batched, resumable backfills** instead of one giant `UPDATE`.
- [ ] **Run `python main.py lint` in CI** on every pull request that touches `migrations/`.
- [ ] **Set `idle_in_transaction_session_timeout`** in production so abandoned sessions can't block DDL.
