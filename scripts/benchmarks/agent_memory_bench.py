#!/usr/bin/env python3
"""
Agent Memory Engine (ADR-018) latency benchmark.

Seeds 200 users x 100 episodes (20,000 rows) plus 8 live turns per user, then measures
600 sequential assemble_context() calls and 200 record_turn() calls against PostgreSQL.
Run from a scaffolded `blueprints/agent-memory` directory (it imports main.py from /app or the cwd).
See the Benchmarks page for the exact docker command.
"""
import asyncio
import os
import random
import statistics
import sys
import time
import uuid

sys.path[:0] = ["/app", os.getcwd()]
from main import Episode, HashingEmbedder, MemoryEngine, PostgresStore  # noqa: E402

WORDS = ("kubernetes rollout ledger invoice postgres vacuum budget launch canary probe billing sprint search "
         "cluster refund tax payroll latency cache shard replica schema migration index deploy incident").split()
USERS, EPISODES_PER_USER, ROUNDS = 200, 100, 3


def pct(samples, p):
    return statistics.quantiles(samples, n=100)[p - 1]


async def main():
    random.seed(42)
    store = await PostgresStore.connect(os.environ["DATABASE_URL"])
    engine, emb, now = MemoryEngine(store), HashingEmbedder(), time.time()
    tenant = f"bench-{uuid.uuid4().hex[:6]}"
    users = [f"u{i}" for i in range(USERS)]

    t0 = time.perf_counter()
    for u in users:
        for j in range(EPISODES_PER_USER):
            text = "user: " + " ".join(random.choices(WORDS, k=40))
            await store.add_episode(Episode(str(uuid.uuid4()), tenant, u, "t", text, emb.embed(text), 0.4,
                                            now - j * 3600, now - j * 3600))
        for _ in range(8):
            await engine.record_turn(tenant, u, "live", "user",
                                     "My name is Bo. " + " ".join(random.choices(WORDS, k=30)))
    await engine.drain()
    print(f"seeded {USERS * EPISODES_PER_USER} episodes for {USERS} users in {time.perf_counter() - t0:.1f}s")

    assemble = []
    t0 = time.perf_counter()
    for _ in range(ROUNDS):
        for u in users:
            q = " ".join(random.choices(WORDS, k=6))
            s = time.perf_counter()
            await engine.assemble_context(tenant, u, "live", q)
            assemble.append((time.perf_counter() - s) * 1000)
    wall = time.perf_counter() - t0

    writes = []
    for u in users:
        s = time.perf_counter()
        await engine.record_turn(tenant, u, "live", "assistant", "ok " * 20)
        writes.append((time.perf_counter() - s) * 1000)

    print(f"assemble_context n={len(assemble)} p50={pct(assemble, 50):.1f}ms p90={pct(assemble, 90):.1f}ms "
          f"p95={pct(assemble, 95):.1f}ms p99={pct(assemble, 99):.1f}ms "
          f"throughput={len(assemble) / wall:.1f} ops/s (1 sequential client)")
    print(f"record_turn      n={len(writes)} p50={pct(writes, 50):.1f}ms p95={pct(writes, 95):.1f}ms "
          f"p99={pct(writes, 99):.1f}ms")
    await engine.close()
    await store.close()


if __name__ == "__main__":
    asyncio.run(main())
