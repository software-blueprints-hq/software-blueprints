---
sidebar_position: 2
title: "PostgreSQL Query Tuning: pg_stat_statements, EXPLAIN Analysis & Index Design"
description: "A repeatable workflow to find and fix slow PostgreSQL queries: rank by total time with pg_stat_statements, read EXPLAIN (ANALYZE, BUFFERS) with an automated plan analyzer, fix with the right index or query shape, and prove the speedup. Five real cases on 1M rows."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# PostgreSQL Query Tuning Workflow

<BlueprintVerificationBadge
  blueprintId="data-query-tuning"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + asyncpg + PostgreSQL 16 (pg_stat_statements)"
  dockerStatus="Postgres with pg_stat_statements; 5-case lab on 1,000,000 orders"
  testSuite="Plan analyzer rules + measured before/after fixes + audit (21 checks)"
  ciStatus="Passing"
/>

"The database is slow" is the most common performance ticket, and the usual response (add an index on whatever column is in the `WHERE` clause, or raise the instance size) is often wrong. A slow query has a specific cause you can read from its plan:

1. **Reading far more rows than it returns**: a sequential scan filtering a million rows down to ten.
2. **An index that can't be used**: `WHERE lower(email) = ...` against a plain index on `email`.
3. **Deep pagination**: `OFFSET 500000` reads and throws away half a million rows on every request.
4. **Wrong row estimates**: the planner expected 400 rows, got 50,000, and picked a join built for 400.
5. **Sorts spilling to disk**, and **index-only scans that still visit the table** because the visibility map is stale.

This blueprint is a five-step workflow (find, explain, read, fix, prove) and the tools that make it routine:
- a view that ranks queries by **total** time
- a safe `EXPLAIN` helper that always rolls back
- a **plan analyzer** that names the problem and the usual fix
- an index audit
- a lab of five slow queries every application ships, each fixed and measured on a million rows

---

## 1. Workflow

```mermaid
flowchart LR
    F["1. FIND\npg_stat_statements\nrank by total time"] --> E["2. EXPLAIN\n(ANALYZE, BUFFERS)\nin a rolled-back tx"]
    E --> R["3. READ\nanalyze_plan():\nnamed findings + fix"]
    R --> X{"4. FIX"}
    X -->|"row filtering"| I["Composite / partial /\nexpression / covering index"]
    X -->|"query shape"| Q["Keyset pagination,\nsargable predicates"]
    X -->|"bad estimates"| S["ANALYZE,\nCREATE STATISTICS"]
    I --> P["5. PROVE\nplan node changed,\nfinding gone, time dropped"]
    Q --> P
    S --> P
    P -->|"next query"| F
```

Rank by **total time** (`calls x mean`), not by the slowest single call. A 2 ms query called 50,000 times an hour costs more than a 3 s report that runs twice a day.

---

## 2. Architectural Decision Record (ADR-023)

### Context
Teams tune queries ad hoc: someone reads a plan, guesses, adds an index, and nobody measures whether it helped or what it costs on writes. We want a workflow anyone on the team can follow and verify.

### Decision
* **Measure first with `pg_stat_statements`**: preload it in every environment, and judge by total time, rows per call and cache hit ratio.
* **Always `EXPLAIN (ANALYZE, BUFFERS)`**, never plain `EXPLAIN`: estimates are hypotheses and actual rows are facts. `ANALYZE` executes the statement, so the helper always runs it in a rolled-back transaction, which makes it safe for `UPDATE` and `DELETE` too.
* **Encode plan reading as rules** (the analyzer in `main.py`), so the same smells are caught consistently and the check can run in CI over saved plans.
* **Prefer the narrowest fix**, in this order:
  1. change the query shape (keyset pagination, sargable predicates)
  2. fix statistics
  3. add a precisely shaped index: composite in filter-then-sort order, partial for rare values, expression for functions, `INCLUDE` for index-only scans
  4. change configuration (`work_mem`) only for the queries that need it
* **Every index must pay for itself**: audit unused indexes and unindexed foreign keys, because each index slows every write.

### Index shape cheat sheet

| Query pattern | Index | Why |
| :--- | :--- | :--- |
| `WHERE a = ? ORDER BY b DESC LIMIT n` | `(a, b DESC)` | Equality columns first, then the sort column: no sort step |
| `WHERE lower(email) = ?` | `((lower(email)))` | The index must store exactly what the query compares |
| `WHERE status = 'pending'` (rare value) | `(created_at) WHERE status = 'pending'` | Tiny partial index, only the rows you ask for |
| `SELECT sum(total) WHERE customer_id = ?` | `(customer_id) INCLUDE (total)` | Index-only scan: the table is never read |
| Paging deep into a feed | `(created_at DESC, id DESC)` + keyset | Seek to the last row seen instead of counting past it |

---

## 3. Capacity & Sizing: What an Index Costs

```text
Index size        ~ rows x (key_bytes + 8 tuple id + 8 overhead) x 1.1-1.4 (page fill)
Write cost        = 1 extra index tuple per INSERT, and per UPDATE that changes an indexed column
OFFSET cost       = O(offset + limit) rows read per page;  keyset = O(log n + limit)
pg_stat_statements memory ~ pg_stat_statements.max (5,000) x ~2 KB  = ~10 MB shared memory
```

| Table | Index | Approximate size |
| :--- | :--- | :--- |
| 1M orders | `(customer_id, created_at DESC)` | ~30 MB |
| 1M orders | partial `(created_at) WHERE status = 'pending'` (0.1% of rows) | under 1 MB |
| 100M events | `(tenant_id, created_at)` | ~3 GB: check it fits in RAM with the rest of the working set |

These are estimates. Check real sizes with `pg_relation_size`, as the `unused_indexes` view does.

---

## 4. Project Structure

```text
blueprints/data-query-tuning/
├── main.py              # plan analyzer, safe EXPLAIN, top queries, index audit, 5-case lab, CLI
├── schema.sql           # pg_stat_statements + slow_queries, unused_indexes, seq_scan_heavy_tables views
├── docker-compose.yml   # Postgres with pg_stat_statements preloaded, lab job, verification job
├── chaos-test.py        # analyzer rules offline + measured lab cases against Postgres
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
PostgreSQL query tuning workflow: find the slow queries, read their plans, fix them, prove it.

    1. FIND     pg_stat_statements: which queries cost the most total time (not just the slowest once)
    2. EXPLAIN  EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON), run inside a rolled-back transaction
    3. READ     analyze_plan(): rules that name the problem in a plan, with the usual fix
    4. FIX      index shape, query shape, or statistics (see the five lab cases)
    5. PROVE    re-run EXPLAIN: the plan node changed and the time dropped

The analyzer is pure Python over EXPLAIN's JSON, so it runs anywhere (CI, notebooks, a pasted plan).

Usage:
  python main.py analyze plan.json        # analyze a saved EXPLAIN (FORMAT JSON) output, no database
  python main.py top                      # top queries by total time        (DATABASE_URL)
  python main.py explain "SELECT ..."     # explain + analyze one query      (DATABASE_URL)
  python main.py audit                    # unused indexes, unindexed foreign keys (DATABASE_URL)
  python main.py lab                      # seed the lab and run all five before/after cases (DATABASE_URL)
"""

import asyncio
import json
import os
import re
import statistics
import sys
import time
from dataclasses import dataclass, field

# ============================================================================
# 1. Plan analyzer (pure: works on any EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) output)
# ============================================================================
SEQ_SCAN_MIN_REMOVED = 10_000      # ignore small tables: a seq scan over 500 rows is fine
MISESTIMATE_FACTOR = 10
NESTED_LOOP_MIN_LOOPS = 1_000
HEAP_FETCH_RATIO = 0.10


@dataclass
class Finding:
    rule: str
    node: str
    message: str
    fix: str


@dataclass
class PlanSummary:
    total_ms: float
    planning_ms: float
    nodes: list[str] = field(default_factory=list)
    findings: list[Finding] = field(default_factory=list)


def _walk(node: dict, under_limit: bool = False):
    """Yield (node, under_limit). Nodes below a Limit stop early, so their row counts are partial."""
    yield node, under_limit
    for child in node.get("Plans", []) or []:
        yield from _walk(child, under_limit or node["Node Type"] == "Limit")


def _label(n: dict) -> str:
    rel = n.get("Relation Name")
    idx = n.get("Index Name")
    return n["Node Type"] + (f" on {rel}" if rel else "") + (f" using {idx}" if idx else "")


def analyze_plan(explain_json: list | dict, sql: str = "") -> PlanSummary:
    root = explain_json[0] if isinstance(explain_json, list) else explain_json
    plan = root["Plan"]
    summary = PlanSummary(root.get("Execution Time", 0.0), root.get("Planning Time", 0.0))
    for n, under_limit in _walk(plan):
        summary.nodes.append(_label(n))
        loops = max(1, n.get("Actual Loops", 1))
        actual_rows = n.get("Actual Rows", 0) * loops
        plan_rows = n.get("Plan Rows", 0) * loops
        removed = n.get("Rows Removed by Filter", 0) * loops

        if n["Node Type"] == "Seq Scan" and n.get("Filter") and removed >= SEQ_SCAN_MIN_REMOVED and removed > 10 * max(actual_rows, 1):
            cols = sorted(set(re.findall(r"\(?([a-z_][a-z0-9_]*)\)? (?:=|<|>|<=|>=|~~|IS)", n["Filter"])))
            func = re.search(r"(lower|upper|date_trunc|date|coalesce|\w+)\((\w+)", n["Filter"])
            if func and func.group(1) in ("lower", "upper", "date_trunc", "date", "coalesce"):
                summary.findings.append(Finding(
                    "function-on-column", _label(n),
                    f"filter applies {func.group(1)}() to {func.group(2)}, so a plain index on it can't be used",
                    f"CREATE INDEX CONCURRENTLY ... ON {n.get('Relation Name')} (({func.group(1)}({func.group(2)})))"))
            else:
                summary.findings.append(Finding(
                    "seq-scan-filter", _label(n),
                    f"read {removed + actual_rows:,} rows to return {actual_rows:,} (filter: {n['Filter']})",
                    f"index the filter columns {', '.join(cols) or ''} on {n.get('Relation Name')}; for a rare value, "
                    "a partial index (WHERE col = 'value') is smaller and faster"))

        if not under_limit and max(actual_rows, plan_rows) >= 100:
            ratio = (actual_rows + 1) / (plan_rows + 1)
            if ratio >= MISESTIMATE_FACTOR or ratio <= 1 / MISESTIMATE_FACTOR:
                summary.findings.append(Finding(
                    "row-misestimate", _label(n),
                    f"planner expected {plan_rows:,} rows, got {actual_rows:,} ({ratio:.1f}x): later choices are built on a wrong number",
                    "ANALYZE the table; for correlated columns, CREATE STATISTICS ... (dependencies, mcv) ON col_a, col_b"))

        if n["Node Type"] == "Sort" and "external" in str(n.get("Sort Method", "")):
            summary.findings.append(Finding(
                "sort-spill", _label(n),
                f"sort spilled to disk ({n.get('Sort Space Used', '?')} kB, {n.get('Sort Method')})",
                "add an index matching ORDER BY (with LIMIT this avoids sorting entirely), or raise work_mem for this query"))

        if n["Node Type"] == "Nested Loop":
            inner = (n.get("Plans") or [None, None])[-1]
            if inner and inner.get("Actual Loops", 0) >= NESTED_LOOP_MIN_LOOPS and inner["Node Type"] == "Seq Scan":
                summary.findings.append(Finding(
                    "nested-loop-seq-scan", _label(n),
                    f"inner side {_label(inner)} ran {inner['Actual Loops']:,} times",
                    f"index the join key on {inner.get('Relation Name')}"))

        if n["Node Type"] == "Index Only Scan" and actual_rows:
            fetches = n.get("Heap Fetches", 0)
            if fetches / actual_rows >= HEAP_FETCH_RATIO:
                summary.findings.append(Finding(
                    "index-only-heap-fetches", _label(n),
                    f"{fetches:,} of {actual_rows:,} rows still visited the table (visibility map out of date)",
                    f"VACUUM {n.get('Relation Name')}; tune autovacuum for this table if it recurs"))

        if n.get("Lossy Heap Blocks", 0) > 0:
            summary.findings.append(Finding(
                "bitmap-lossy", _label(n), f"{n['Lossy Heap Blocks']:,} lossy heap blocks: rows rechecked one by one",
                "raise work_mem so the bitmap stays exact"))

    m = re.search(r"(?i)\bOFFSET\s+(\d+)", sql)
    if m and int(m.group(1)) >= 1_000:
        summary.findings.append(Finding(
            "deep-offset", "Limit", f"OFFSET {int(m.group(1)):,} reads and discards that many rows on every page",
            "keyset pagination: WHERE (created_at, id) < ($last_created_at, $last_id) ORDER BY created_at DESC, id DESC LIMIT n"))
    return summary


# ============================================================================
# 2. Database helpers (asyncpg)
# ============================================================================
async def explain(conn, sql: str, *args) -> list:
    """EXPLAIN ANALYZE executes the statement, so it runs in a transaction that is always rolled back."""
    tr = conn.transaction()
    await tr.start()
    try:
        raw = await conn.fetchval(f"EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) {sql}", *args)
        return json.loads(raw) if isinstance(raw, str) else raw
    finally:
        await tr.rollback()


TOP_QUERIES_SQL = """
SELECT queryid, calls, round(total_exec_time::numeric, 1) AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms,
       rows, shared_blks_hit, shared_blks_read, left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC
LIMIT $1
"""

UNUSED_INDEXES_SQL = """
SELECT s.relname AS table, s.indexrelname AS index, s.idx_scan, pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC
"""

UNINDEXED_FK_SQL = """
SELECT c.conrelid::regclass AS table, c.conname AS constraint, a.attname AS column
FROM pg_constraint c
JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
WHERE c.contype = 'f' AND array_length(c.conkey, 1) = 1
  AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indkey[0] = c.conkey[1])
"""


async def top_queries(conn, n: int = 10):
    return await conn.fetch(TOP_QUERIES_SQL, n)


async def audit(conn) -> dict:
    return {"unused_indexes": [dict(r) for r in await conn.fetch(UNUSED_INDEXES_SQL)],
            "unindexed_foreign_keys": [dict(r) for r in await conn.fetch(UNINDEXED_FK_SQL)]}


async def timed(conn, sql: str, *args, runs: int = 5) -> float:
    """Median wall time in ms over warm runs."""
    await conn.fetch(sql, *args)
    samples = []
    for _ in range(runs):
        t0 = time.perf_counter()
        await conn.fetch(sql, *args)
        samples.append((time.perf_counter() - t0) * 1000)
    return statistics.median(samples)


# ============================================================================
# 3. The lab: five slow queries every application ships, and their fixes
# ============================================================================
SEED_SQL = """
DROP TABLE IF EXISTS orders, customers CASCADE;
CREATE TABLE customers (
    id     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email  TEXT NOT NULL,
    region TEXT NOT NULL
);
CREATE TABLE orders (
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_id  BIGINT NOT NULL REFERENCES customers (id),
    status       TEXT   NOT NULL,
    total_cents  INT    NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL
);
INSERT INTO customers (email, region)
SELECT 'User' || g || '@Example.com', (ARRAY['eu', 'us', 'apac'])[1 + g % 3] FROM generate_series(1, {customers}) g;
INSERT INTO orders (customer_id, status, total_cents, created_at)
SELECT 1 + (g::bigint * 7919) % {customers},
       CASE WHEN g % 1000 = 0 THEN 'pending' WHEN g % 10 = 0 THEN 'refunded' ELSE 'paid' END,
       100 + (g::bigint * 31) % 50000,
       timestamptz '2026-01-01' + (g || ' seconds')::interval
FROM generate_series(1, {orders}) g;
CREATE INDEX orders_region_unused ON customers (region);   -- deliberately never used by the lab queries
VACUUM ANALYZE customers, orders;
"""


@dataclass
class LabCase:
    name: str
    slow_sql: str
    fix_ddl: list[str]
    fast_sql: str
    args: tuple = ()
    expect_rule: str = ""


LAB = [
    LabCase("Recent orders for one customer",
            "SELECT id, total_cents, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20",
            ["CREATE INDEX orders_customer_created ON orders (customer_id, created_at DESC)"],
            "SELECT id, total_cents, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20",
            (4242,), "seq-scan-filter"),
    LabCase("Case-insensitive email lookup",
            "SELECT id FROM customers WHERE lower(email) = lower($1)",
            ["CREATE INDEX customers_email_lower ON customers (lower(email))", "ANALYZE customers"],
            "SELECT id FROM customers WHERE lower(email) = lower($1)",
            ("user77777@example.com",), "function-on-column"),
    LabCase("Admin page 25,000 of all orders",
            "SELECT id, created_at FROM orders ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 500000",
            ["CREATE INDEX orders_created_id ON orders (created_at DESC, id DESC)"],
            # keyset: the client sends the last row it saw instead of a page number
            "SELECT id, created_at FROM orders WHERE (created_at, id) < ($1, $2) ORDER BY created_at DESC, id DESC LIMIT 20",
            (), "deep-offset"),
    LabCase("Pending orders dashboard (rare status)",
            "SELECT id, customer_id FROM orders WHERE status = 'pending' ORDER BY created_at LIMIT 50",
            ["CREATE INDEX orders_pending ON orders (created_at) WHERE status = 'pending'"],
            "SELECT id, customer_id FROM orders WHERE status = 'pending' ORDER BY created_at LIMIT 50",
            (), "seq-scan-filter"),
    LabCase("Lifetime value of one customer",
            "SELECT sum(total_cents) FROM orders WHERE customer_id = $1",
            ["CREATE INDEX orders_customer_total ON orders (customer_id) INCLUDE (total_cents)", "VACUUM orders"],
            "SELECT sum(total_cents) FROM orders WHERE customer_id = $1",
            (1234,), "seq-scan-filter"),
]


async def seed_lab(conn, customers: int = 100_000, orders: int = 1_000_000) -> None:
    await conn.execute("SET maintenance_work_mem = '256MB'")
    for stmt in SEED_SQL.format(customers=customers, orders=orders).split(";"):
        if stmt.strip():
            await conn.execute(stmt)


async def run_case(conn, case: LabCase) -> dict:
    slow_args = case.args
    before_plan = analyze_plan(await explain(conn, case.slow_sql, *slow_args), case.slow_sql)
    before_ms = await timed(conn, case.slow_sql, *slow_args)
    for ddl in case.fix_ddl:
        await conn.execute(ddl)
    fast_args = case.args
    if "$1" in case.fast_sql and not case.args:              # keyset: start after the row OFFSET would reach
        row = await conn.fetchrow("SELECT created_at, id FROM orders ORDER BY created_at DESC, id DESC OFFSET 499999 LIMIT 1")
        fast_args = (row["created_at"], row["id"])
    after_plan = analyze_plan(await explain(conn, case.fast_sql, *fast_args), case.fast_sql)
    after_ms = await timed(conn, case.fast_sql, *fast_args)
    # Each case starts from the same baseline: drop what this fix created before the next case.
    for ddl in case.fix_ddl:
        m = re.match(r"(?i)CREATE INDEX (?:CONCURRENTLY )?(\w+)", ddl)
        if m:
            await conn.execute(f"DROP INDEX IF EXISTS {m.group(1)}")
    return {"case": case.name, "before_ms": round(before_ms, 2), "after_ms": round(after_ms, 2),
            "speedup": round(before_ms / max(after_ms, 0.001), 1),
            "before_rules": sorted({f.rule for f in before_plan.findings}),
            "after_rules": sorted({f.rule for f in after_plan.findings}),
            "before_nodes": before_plan.nodes, "after_nodes": after_plan.nodes}


# ============================================================================
# 4. CLI
# ============================================================================
def print_findings(summary: PlanSummary) -> None:
    print(f"execution {summary.total_ms:.2f} ms, planning {summary.planning_ms:.2f} ms")
    for node in summary.nodes:
        print(f"  {node}")
    for f in summary.findings or []:
        print(f"\n[{f.rule}] {f.node}\n  {f.message}\n  fix: {f.fix}")
    if not summary.findings:
        print("\nno findings")


async def db_command(cmd: str, arg: str | None) -> None:
    import asyncpg
    conn = await asyncpg.connect(os.environ["DATABASE_URL"])
    try:
        if cmd == "top":
            for r in await top_queries(conn):
                print(f"{r['total_ms']:>10} ms total  {r['calls']:>8} calls  {r['mean_ms']:>8} ms avg  {r['query']}")
        elif cmd == "explain":
            print_findings(analyze_plan(await explain(conn, arg), arg))
        elif cmd == "audit":
            print(json.dumps(await audit(conn), indent=2, default=str))
        elif cmd == "lab":
            await seed_lab(conn)
            for case in LAB:
                print(json.dumps(await run_case(conn, case), indent=2, default=str))
    finally:
        await conn.close()


def main() -> None:
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "analyze":
        with open(sys.argv[2], encoding="utf-8") as f:
            print_findings(analyze_plan(json.load(f)))
    elif cmd in ("top", "explain", "audit", "lab"):
        asyncio.run(db_command(cmd, sys.argv[2] if len(sys.argv) > 2 else None))
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
```

---

## 6. Tuning Views (`schema.sql`)

```sql
-- Query tuning toolkit for PostgreSQL 16. Requires shared_preload_libraries = 'pg_stat_statements'.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;

-- Where the database spends its time: total time matters more than the single slowest call.
CREATE OR REPLACE VIEW slow_queries AS
SELECT queryid,
       calls,
       round(total_exec_time::numeric, 1)                                   AS total_ms,
       round(mean_exec_time::numeric, 2)                                    AS mean_ms,
       round((100 * total_exec_time / sum(total_exec_time) OVER ())::numeric, 1) AS pct_of_total,
       rows / NULLIF(calls, 0)                                              AS rows_per_call,
       round((100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0))::numeric, 1) AS cache_hit_pct,
       left(regexp_replace(query, '\s+', ' ', 'g'), 200)                    AS query
FROM pg_stat_statements
WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY total_exec_time DESC;

-- Indexes that cost write amplification and memory but are never read
CREATE OR REPLACE VIEW unused_indexes AS
SELECT s.relname AS table_name, s.indexrelname AS index_name, s.idx_scan,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;

-- Tables read mostly by sequential scans (candidates for an index, if they are large)
CREATE OR REPLACE VIEW seq_scan_heavy_tables AS
SELECT relname AS table_name, seq_scan, seq_tup_read, idx_scan, n_live_tup,
       seq_tup_read / NULLIF(seq_scan, 0) AS avg_rows_per_seq_scan
FROM pg_stat_user_tables
WHERE n_live_tup > 10000
ORDER BY seq_tup_read DESC;

-- Typical session settings while investigating (not global):
--   SET track_io_timing = on;          -- I/O time inside EXPLAIN (ANALYZE, BUFFERS)
--   SET plan_cache_mode = force_custom_plan;  -- see the plan for these exact parameters
-- Reset statistics after a fix to measure cleanly:  SELECT pg_stat_statements_reset();
```

---

## 7. Docker Compose Stack

```yaml
services:
  # PostgreSQL 16 with pg_stat_statements preloaded and I/O timing on
  tuning-postgres:
    image: postgres:16-alpine
    container_name: tuning-postgres
    ports:
      - "5432:5432"
    environment:
      POSTGRES_USER: tuning
      POSTGRES_PASSWORD: tuning
      POSTGRES_DB: tuning
    command:
      - postgres
      - -c
      - shared_preload_libraries=pg_stat_statements
      - -c
      - pg_stat_statements.track=all
      - -c
      - track_io_timing=on
      - -c
      - shared_buffers=256MB
    shm_size: 512mb
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U tuning -d tuning"]
      interval: 5s
      timeout: 3s
      retries: 10

  # The five before/after cases on 1,000,000 orders: docker compose run --rm tuning-lab
  tuning-lab:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["lab"]
    environment:
      DATABASE_URL: postgresql://tuning:tuning@tuning-postgres:5432/tuning
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && exec python main.py lab"
    depends_on:
      tuning-postgres:
        condition: service_healthy

  # Verification suite: docker compose --profile verify up tuning-verify
  tuning-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgresql://tuning:tuning@tuning-postgres:5432/tuning
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && python chaos-test.py"
    depends_on:
      tuning-postgres:
        condition: service_healthy
```

---

## 8. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for the Postgres query tuning workflow.

Offline (always, no database): every analyzer rule on synthetic EXPLAIN plans
   1. seq-scan-filter fires on a big filtered scan, not on a small table
   2. function-on-column names the function and the expression index
   3. row-misestimate fires, but not for nodes cut short by a LIMIT
   4. sort-spill, nested-loop-seq-scan, index-only-heap-fetches, bitmap-lossy
   5. deep-offset from the SQL text; a healthy plan has no findings

With DATABASE_URL (PostgreSQL 16 + pg_stat_statements), on 1,000,000 real orders:
   6. Each of the 5 lab queries: the analyzer names the problem, the fix changes the plan,
      the finding disappears, and the query gets at least 5x faster
   7. EXPLAIN ANALYZE on a DELETE is rolled back
   8. pg_stat_statements ranks the deep-OFFSET query first by total time
   9. The audit finds the unused index and the unindexed foreign key

Usage:
  python chaos-test.py
  DATABASE_URL=postgresql://tuning:tuning@localhost:5432/tuning python chaos-test.py
"""

import asyncio
import os

from main import LAB, analyze_plan, audit, explain, run_case, seed_lab, top_queries

PASSED: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def plan(node: dict, ms: float = 10.0) -> list:
    return [{"Plan": node, "Execution Time": ms, "Planning Time": 0.1}]


def rules(p: list, sql: str = "") -> set[str]:
    return {f.rule for f in analyze_plan(p, sql).findings}


def seq(rel: str, filt: str, rows: int, removed: int, plan_rows: int | None = None, loops: int = 1) -> dict:
    return {"Node Type": "Seq Scan", "Relation Name": rel, "Filter": filt, "Actual Rows": rows,
            "Plan Rows": plan_rows if plan_rows is not None else rows, "Rows Removed by Filter": removed,
            "Actual Loops": loops}


def test_offline():
    print("\n▶ 1. Seq scans")
    check("big filtered seq scan flagged", "seq-scan-filter" in rules(plan(seq("orders", "(customer_id = 42)", 10, 999_990))))
    check("small table seq scan ignored", rules(plan(seq("countries", "(code = 'DE')", 1, 249))) == set())

    print("\n▶ 2. Function on column")
    f = analyze_plan(plan(seq("customers", "(lower(email) = 'a@x.io'::text)", 1, 99_999)))
    hit = [x for x in f.findings if x.rule == "function-on-column"]
    check("lower(email) flagged with an expression-index fix", bool(hit) and "lower(email)" in hit[0].fix, hit[0].fix if hit else "")

    print("\n▶ 3. Row estimates")
    check("100x misestimate flagged", "row-misestimate" in rules(plan(
        {"Node Type": "Hash Join", "Actual Rows": 50_000, "Plan Rows": 400, "Actual Loops": 1})))
    limited = {"Node Type": "Limit", "Actual Rows": 20, "Plan Rows": 20, "Plans": [
        {"Node Type": "Index Scan", "Relation Name": "orders", "Index Name": "orders_created", "Actual Rows": 20,
         "Plan Rows": 1_000_000, "Actual Loops": 1}]}
    check("scan stopped early by LIMIT is not a misestimate", "row-misestimate" not in rules(plan(limited)))

    print("\n▶ 4. Other plan smells")
    check("sort spilling to disk", "sort-spill" in rules(plan(
        {"Node Type": "Sort", "Sort Method": "external merge", "Sort Space Used": 81_000, "Actual Rows": 10, "Plan Rows": 10})))
    nl = {"Node Type": "Nested Loop", "Actual Rows": 5_000, "Plan Rows": 5_000, "Plans": [
        {"Node Type": "Index Scan", "Relation Name": "customers", "Actual Rows": 5_000, "Plan Rows": 5_000, "Actual Loops": 1},
        {"Node Type": "Seq Scan", "Relation Name": "addresses", "Actual Rows": 1, "Plan Rows": 1, "Actual Loops": 5_000}]}
    check("nested loop re-scanning a table", "nested-loop-seq-scan" in rules(plan(nl)))
    check("index-only scan visiting the heap", "index-only-heap-fetches" in rules(plan(
        {"Node Type": "Index Only Scan", "Relation Name": "orders", "Actual Rows": 1_000, "Plan Rows": 1_000, "Heap Fetches": 900})))
    check("lossy bitmap", "bitmap-lossy" in rules(plan(
        {"Node Type": "Bitmap Heap Scan", "Relation Name": "orders", "Actual Rows": 10, "Plan Rows": 10, "Lossy Heap Blocks": 4_000})))

    print("\n▶ 5. Query shape and healthy plans")
    check("OFFSET 500000 flagged", "deep-offset" in rules(plan({"Node Type": "Limit", "Actual Rows": 20, "Plan Rows": 20}),
                                                           "SELECT * FROM t ORDER BY id LIMIT 20 OFFSET 500000"))
    check("OFFSET 40 is fine", rules(plan({"Node Type": "Limit", "Actual Rows": 20, "Plan Rows": 20}),
                                     "SELECT * FROM t ORDER BY id LIMIT 20 OFFSET 40") == set())
    healthy = {"Node Type": "Limit", "Actual Rows": 20, "Plan Rows": 20, "Plans": [
        {"Node Type": "Index Scan", "Relation Name": "orders", "Index Name": "orders_customer_created",
         "Actual Rows": 20, "Plan Rows": 20, "Actual Loops": 1}]}
    check("healthy index plan has no findings", rules(plan(healthy)) == set())


EXPECTED_BEFORE = {
    "Recent orders for one customer": "seq-scan-filter",
    "Case-insensitive email lookup": "function-on-column",
    "Admin page 25,000 of all orders": "deep-offset",
    "Pending orders dashboard (rare status)": "seq-scan-filter",
    "Lifetime value of one customer": "seq-scan-filter",
}


async def test_live(dsn: str):
    import asyncpg
    conn = await asyncpg.connect(dsn)
    await conn.execute("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")
    print("\n▶ 6. Lab: 5 slow queries on 1,000,000 orders (seeding takes a few seconds)")
    await seed_lab(conn)
    await conn.execute("SELECT pg_stat_statements_reset()")
    for case in LAB:
        r = await run_case(conn, case)
        expected = EXPECTED_BEFORE[case.name]
        check(f"{case.name}: {r['before_ms']} ms -> {r['after_ms']} ms ({r['speedup']}x)",
              expected in r["before_rules"] and r["after_rules"] == [] and r["speedup"] >= 5
              and any("Index" in n for n in r["after_nodes"]),
              f"flagged {expected}; after: {r['after_nodes'][-1]}")

    print("\n▶ 7. EXPLAIN ANALYZE is side-effect free")
    before = await conn.fetchval("SELECT count(*) FROM orders WHERE id <= 10")
    await explain(conn, "DELETE FROM orders WHERE id <= 10")
    after = await conn.fetchval("SELECT count(*) FROM orders WHERE id <= 10")
    check("DELETE under EXPLAIN ANALYZE was rolled back", before == after == 10)

    print("\n▶ 8. pg_stat_statements")
    top = await top_queries(conn, 5)
    check("deep OFFSET query ranks first by total time", "OFFSET" in top[0]["query"], top[0]["query"][:70])

    print("\n▶ 9. Index audit")
    found = await audit(conn)
    unused = {r["index"] for r in found["unused_indexes"]}
    fks = {(str(r["table"]), r["column"]) for r in found["unindexed_foreign_keys"]}
    check("unused index found", "orders_region_unused" in unused, str(sorted(unused)))
    check("unindexed foreign key orders.customer_id found", ("orders", "customer_id") in fks, str(sorted(fks)))
    await conn.execute("DROP TABLE IF EXISTS orders, customers CASCADE")
    await conn.close()


async def main():
    dsn = os.getenv("DATABASE_URL")
    print(f"🧪 Query tuning verification suite ({'offline + PostgreSQL' if dsn else 'offline only'})")
    test_offline()
    if dsn:
        await test_live(dsn)
    else:
        print("\n(scenarios 6-9 need DATABASE_URL: run `docker compose --profile verify up tuning-verify`)")
    print(f"\n✅ All {len(PASSED)} checks passed.")


if __name__ == "__main__":
    asyncio.run(main())
```

### Measured results (1,000,000 orders, 100,000 customers, Docker Desktop on a laptop)

| Case | Before | Analyzer finding | Fix | After | Speedup |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Recent orders for one customer | 46.3 ms, parallel seq scan + sort | `seq-scan-filter` | `(customer_id, created_at DESC)` | 0.48 ms | **97x** |
| Case-insensitive email lookup | 42.8 ms, seq scan | `function-on-column` | `((lower(email)))` | 0.34 ms | **125x** |
| Page 25,000 of all orders | 395.7 ms, `OFFSET 500000` + sort | `deep-offset` | keyset + `(created_at DESC, id DESC)` | 0.79 ms | **501x** |
| Pending orders dashboard | 110.1 ms, seq scan | `seq-scan-filter` | partial `WHERE status = 'pending'` | 1.8 ms | **61x** |
| Lifetime value of one customer | 183.3 ms, seq scan | `seq-scan-filter` | `(customer_id) INCLUDE (total_cents)` | 0.42 ms (index-only) | **437x** |

Median of 5 warm runs each. After every fix the analyzer reports no findings. Timings are from one laptop run: expect different absolute numbers on your hardware, with similar orders of magnitude.

```text
  ✔ DELETE under EXPLAIN ANALYZE was rolled back
  ✔ deep OFFSET query ranks first by total time
  ✔ unused index found - ['orders_region_unused']
  ✔ unindexed foreign key orders.customer_id found - [('orders', 'customer_id')]

✅ All 21 checks passed.
```

---

## 9. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Index added, query still slow** | Plan unchanged | Column order wrong, a function on the column, or a type mismatch (for example `text` vs `varchar` casts) | Match the index to the predicate exactly. Check the plan's `Filter` vs `Index Cond`: only `Index Cond` uses the index. |
| **2. Fast in staging, slow in production** | Different plan | Different data distribution, or stale statistics | `ANALYZE` the table, compare `Plan Rows` vs `Actual Rows`, and add `CREATE STATISTICS` for correlated columns. |
| **3. Fast alone, slow with parameters** | Generic plan chosen after 5 executions | Prepared-statement plan cache | Test with `SET plan_cache_mode = force_custom_plan`. Consider it for skewed columns. |
| **4. Writes got slower** | Insert latency up after tuning | Too many indexes | Run the audit. Drop unused indexes (`DROP INDEX CONCURRENTLY`). Combine overlapping ones. |
| **5. Index-only scan still reads the table** | `Heap Fetches` high | Visibility map behind (autovacuum lagging) | `VACUUM` the table. Lower `autovacuum_vacuum_scale_factor` for hot tables. |
| **6. Disk sorts and spills** | `external merge` in the plan | `work_mem` too small for this query | Prefer an index that provides the order. Otherwise `SET LOCAL work_mem` for that query only; a global increase multiplies by connections. |
| **7. Creating the index caused an outage** | Writes blocked during the build | `CREATE INDEX` without `CONCURRENTLY` | Always build with `CONCURRENTLY` on live tables. See the Zero-Downtime Migrations blueprint. |

---

## 10. Alert Rules

These use [postgres_exporter](https://github.com/prometheus-community/postgres_exporter) default and `pg_stat_statements` collectors.

```yaml
groups:
  - name: query_performance_alerts
    rules:
      - alert: PostgresQueryTimeRegression
        expr: sum(rate(pg_stat_statements_seconds_total[10m])) > 1.5 * sum(rate(pg_stat_statements_seconds_total[10m] offset 1d))
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "Total query time is 50% above the same time yesterday"
          description: "Check the slow_queries view for the query whose total time grew, then EXPLAIN it."

      - alert: PostgresCacheHitRatioLow
        expr: sum(rate(pg_stat_database_blks_hit[5m])) / (sum(rate(pg_stat_database_blks_hit[5m])) + sum(rate(pg_stat_database_blks_read[5m]))) < 0.95
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "Buffer cache hit ratio below 95%"
          description: "The working set no longer fits in memory, or a new query scans a large table. Check seq_scan_heavy_tables."
```

---

## 11. Scaffold & Run

```bash
npx software-blueprints add data-query-tuning
cd blueprints/data-query-tuning

python chaos-test.py                       # analyzer checks, no database
python main.py analyze plan.json           # analyze a saved EXPLAIN (FORMAT JSON) from production

docker compose --profile verify up --exit-code-from tuning-verify tuning-verify
docker compose run --rm tuning-lab         # the five cases, with timings
DATABASE_URL=postgresql://tuning:tuning@localhost:5432/tuning python main.py top
```

---

## 12. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **`pg_stat_statements` preloaded**, ranking queries by total time.
- [x] **`EXPLAIN (ANALYZE, BUFFERS)`** in a rolled-back transaction, safe for writes.
- [x] **Plan analyzer** for the 7 most common plan smells, plus deep `OFFSET`.
- [x] **Every fix measured**: the plan node changed, the finding disappeared, the time dropped.
- [x] **Index audit**: unused indexes and unindexed foreign keys.
- [ ] **Save plans of critical queries** and run `python main.py analyze` on them in CI after schema changes.
- [ ] **Review `slow_queries` weekly**, and reset statistics after each fix to measure cleanly.
