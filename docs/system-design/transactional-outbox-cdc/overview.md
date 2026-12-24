---
sidebar_position: 1
title: "Transactional Outbox & Change Data Capture (CDC)"
description: "Production reliable event delivery: Solving the distributed dual-write problem with local Outbox tables, Debezium WAL streaming, and SKIP LOCKED polling."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Transactional Outbox & Change Data Capture (CDC)

<BlueprintVerificationBadge blueprintId="sys-outbox-cdc" />

In distributed microservices, the most prevalent architectural vulnerability is the **Dual-Write Anti-Pattern**: attempting to update an internal SQL database and publish an event to Apache Kafka, RabbitMQ, or Amazon SQS within the same application endpoint.

If the database transaction commits but the network to the message broker fails, the event is permanently lost. Conversely, if the message broker accepts the event but the database transaction rolls back, downstream systems process phantom mutations that never actually happened in the source of truth.

The **Transactional Outbox Pattern** eliminates dual-write anomalies by persisting events directly into an `outbox` table within the **same local ACID database transaction**, which is then reliably streamed to brokers via Change Data Capture (CDC) or a high-throughput polling worker.

---

## 01. Overview

### Problem Statement
Modern microservice architectures must broadcast domain state changes (e.g., `OrderPlaced`, `PaymentSettled`, `UserCreated`) to downstream notification services, search indexes, and data warehouses. When attempting dual-writes:
1. **Network Partitions**: TCP connections to brokers can terminate mid-flight after local database commits.
2. **Crash Inconsistencies**: The application process can crash or be SIGKILLed by Kubernetes between the SQL commit and the broker acknowledge.
3. **Ghost Events**: If the SQL transaction fails due to a foreign key or unique constraint violation, a previously dispatched message cannot be "un-sent" from Kafka.

### Functional Requirements
- **Guaranteed At-Least-Once Delivery**: 100.00% of committed domain mutations produce a corresponding message on the target broker.
- **Strict Ordering per Aggregate Root**: Events for a specific business entity (e.g., `order_id = 9283`) arrive in exact chronological creation sequence.
- **Zero Phantom Dispatches**: Uncommitted or rolled-back SQL transactions never emit events.

### Quantitative Production SLOs
| Metric | Production Target | Failure Boundary |
| :--- | :--- | :--- |
| **Event Loss Tolerance** | **0.00%** (Zero Drop) | Any dropped event breaks downstream accounting / workflows |
| **Replication Latency (P95)**| **&lt; 250 ms** | &gt; 2,000 ms indicates CDC consumer lag or replication slot stalls |
| **Replication Latency (P99)**| **&lt; 800 ms** | &gt; 5,000 ms triggers high-priority SRE on-call page |
| **Peak Event Throughput** | **25,000 Events/sec** | Sustained via log-based PostgreSQL WAL logical decoding |

---

## 02. Architecture & Request Lifecycle

```mermaid
flowchart TD
    subgraph ClientReq ["1. Ingress Request"]
        Client["API Client / Webhook Ingress"]
    end

    subgraph ServiceLayer ["2. Application Service (Atomic Ingestion)"]
        Service["Order Service (Go 1.23 / Node / Java)"]
    end

    subgraph LocalACID ["3. PostgreSQL 16 (Single Local ACID Transaction)"]
        Orders[("orders\n(State Mutation)")]
        Outbox[("outbox_events\n(Pending Event Payloads)")]
        WAL[("Write-Ahead Log (WAL)\nwal_level = logical")]
    end

    subgraph StreamingPipeline ["4. Change Data Capture Relay"]
        Debezium["Debezium CDC Connector\n(pgoutput plugin)"]
        Relay["High-Throughput Polling Daemon\n(SELECT ... FOR UPDATE SKIP LOCKED)"]
    end

    subgraph EventBackbone ["5. Enterprise Message Broker"]
        Kafka[("Apache Kafka Topic\norders.events.v1\nPartition Key = aggregate_id")]
    end

    subgraph Downstream ["6. Consumers"]
        Billing["Billing Service"]
        Notif["Notification Service"]
        Search["Elasticsearch Indexer"]
    end

    Client --> Service
    Service -->|BEGIN TX| Orders
    Service -->|INSERT Event| Outbox
    Orders & Outbox -->|COMMIT TX| WAL
    WAL -->|Log Streaming| Debezium
    Outbox -.->|Alternative: Batch Query| Relay
    Debezium -->|Publish Record| Kafka
    Relay -.->|Publish Record| Kafka
    Kafka --> Billing & Notif & Search
```

---

## 03. Technology Decisions & Tradeoffs

```
┌────────────────────────────────────────────────────────────────────────┐
│ Architecture Decision Record: ADR-007                                  │
│ Selection of Log-Based CDC (Debezium) vs Polling Relay (SKIP LOCKED)   │
├────────────────────────────────────────────────────────────────────────┤
│ STATUS: ACCEPTED                                                       │
│ DRIVERS: Sub-second end-to-end event latency, minimal database CPU     │
│ overhead, zero query polling strain on primary tables.                 │
│                                                                        │
│ DECISION: Use Log-Based CDC with Debezium reading PostgreSQL pgoutput  │
│ for production event streaming; provide SKIP LOCKED polling worker     │
│ as an embedded lightweight fallback for simple environments.           │
│                                                                        │
│ TRADEOFF ANALYSIS:                                                     │
│ + Log-based CDC bypasses SQL query engine, reducing DB load by ~85%.  │
│ + Instant dispatch on WAL commit without sleep-poll latency gaps.      │
│ - Requires PostgreSQL logical replication slot monitoring. If Debezium │
│   stops, the replication slot retains WAL on disk until disk fills.    │
│                                                                        │
│ MITIGATION: Configure max_slot_wal_keep_size = 20GB and Prometheus     │
│ alerts on pg_replication_slots.wal_status = 'extended'.                │
└────────────────────────────────────────────────────────────────────────┘
```

### Architectural Tradeoff Comparison
| Dimension | Log-Based CDC (Debezium) | Table Polling (`SKIP LOCKED`) | Two-Phase Commit (2PC / XA) |
| :--- | :--- | :--- | :--- |
| **Database Overhead** | **Near Zero** (Reads WAL binary stream) | Moderate (Continuous indexing & polling queries) | **Extremely High** (Locks rows across network) |
| **End-to-End Latency** | **50 - 250 ms** (Real-time tailing) | 500 - 3,000 ms (Governed by polling interval) | 5 - 20 ms (Synchronous, but fragile) |
| **Operational Complexity** | Medium (Requires Kafka Connect cluster) | **Low** (Simple background worker process) | High (Deadlock recovery, coordinator failure) |
| **Table Bloat** | Low (Outbox table can be truncated) | High (Frequent `UPDATE` on processed rows causes MVCC bloat) | N/A |
| **Network Failure Tolerance** | **Infinite** (Resumes from saved LSN offset) | **Infinite** (Unprocessed rows remain untouched) | **Fails Fast** (Transactions abort on network drop) |

---

## 04. Database Design & DDL

Save this migration script into your PostgreSQL database:

```sql
-- Production Transactional Outbox Schema
-- Optimized for high-throughput append-only logical decoding

CREATE TABLE IF NOT EXISTS outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    aggregate_type VARCHAR(64) NOT NULL,   -- E.g., 'ORDER', 'INVOICE', 'USER'
    aggregate_id VARCHAR(128) NOT NULL,    -- Business partition key for Kafka ordering
    event_type VARCHAR(128) NOT NULL,      -- CloudEvents type (e.g., 'OrderPlaced.v1')
    payload JSONB NOT NULL,                -- Structured domain event body
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ,              -- Used if running polling worker
    retry_count INT NOT NULL DEFAULT 0,
    error_message TEXT
);

-- Index specifically tuned for SKIP LOCKED polling workers:
-- Uses partial indexing to keep B-Tree index extremely small and hot in RAM
CREATE INDEX IF NOT EXISTS idx_outbox_unprocessed 
ON outbox_events (created_at ASC) 
WHERE processed_at IS NULL;

-- Enable REPLICA IDENTITY FULL if CDC needs old tuple values during updates
ALTER TABLE outbox_events REPLICA IDENTITY FULL;
```

---

## 05. Production Implementation

Save this production Go service under `internal/outbox/publisher.go`:

```go title="internal/outbox/publisher.go"
package outbox

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"github.com/google/uuid"
	_ "github.com/jackc/pgx/v5/stdlib"
)

// DomainEvent represents a CloudEvents-compliant payload.
type DomainEvent struct {
	ID            string          `json:"id"`
	AggregateType string          `json:"aggregate_type"`
	AggregateID   string          `json:"aggregate_id"`
	EventType     string          `json:"event_type"`
	Payload       json.RawMessage `json:"payload"`
	CreatedAt     time.Time       `json:"created_at"`
}

// OrderRepository handles atomic order placement with outbox event.
type OrderRepository struct {
	db *sql.DB
}

func NewOrderRepository(db *sql.DB) *OrderRepository {
	return &OrderRepository{db: db}
}

// CreateOrderWithOutbox executes order mutation and outbox event in ONE ACID transaction.
func (r *OrderRepository) CreateOrderWithOutbox(
	ctx context.Context,
	customerID string,
	totalCents int64,
	items []string,
) (string, error) {
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", fmt.Errorf("failed to begin transaction: %w", err)
	}
	defer tx.Rollback() // Safe rollback if commit is not reached

	// 1. Business mutation
	orderID := uuid.New().String()
	_, err = tx.ExecContext(ctx, `
		INSERT INTO orders (id, customer_id, total_cents, status, created_at)
		VALUES ($1, $2, $3, 'PENDING', NOW());
	`, orderID, customerID, totalCents)
	if err != nil {
		return "", fmt.Errorf("failed to insert order: %w", err)
	}

	// 2. Prepare event payload
	payloadMap := map[string]interface{}{
		"order_id":    orderID,
		"customer_id": customerID,
		"total_cents": totalCents,
		"items_count": len(items),
	}
	payloadBytes, err := json.Marshal(payloadMap)
	if err != nil {
		return "", fmt.Errorf("failed to serialize event payload: %w", err)
	}

	// 3. Atomically write to outbox_events within THE EXACT SAME TX
	_, err = tx.ExecContext(ctx, `
		INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
		VALUES ('ORDER', $1, 'OrderPlaced.v1', $2);
	`, orderID, payloadBytes)
	if err != nil {
		return "", fmt.Errorf("failed to write to outbox: %w", err)
	}

	// 4. Commit transaction
	if err := tx.Commit(); err != nil {
		return "", fmt.Errorf("failed to commit atomic order transaction: %w", err)
	}

	return orderID, nil
}
```

### Redis Streams Instead of Kafka

If you already run Redis and don't need Kafka's long retention, a small relay can publish the same outbox table to a Redis stream. Redis keeps the stream in memory, so its length is capped here at about 1,000,000 events.

- **Relay:** locks a batch of rows, publishes them, marks them processed and commits. A crash before the commit publishes the batch again, so events can arrive twice but are never lost.
- **Consumer:** acknowledges an event only after your handler succeeds. Events left behind by a crashed consumer are picked up by another one. After five failed attempts, an event moves to a dead-letter stream.
- **Order:** run one relay if the order of events matters. Several relays are safe, but can publish out of order.

Your handler must accept duplicates, for example by storing each `event_id` in a table with a unique key, in the same transaction as its own changes.

```go title="internal/outbox/redis_streams.go"
package outbox

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	Stream      = "orders.events"
	DeadLetters = "orders.events.dead"
	maxLen      = 1_000_000 // older events are trimmed once the stream is longer than this
	maxAttempts = 5
)

// RelayBatch publishes up to limit pending events and returns how many it published.
// Call it in a loop, and wait briefly whenever it returns 0.
func RelayBatch(ctx context.Context, db *sql.DB, rdb *redis.Client, limit int) (int, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()

	// The row locks last until the commit below, so two relays never take the same event.
	rows, err := tx.QueryContext(ctx, `
		SELECT id, aggregate_id, event_type, payload
		FROM outbox_events
		WHERE processed_at IS NULL
		ORDER BY created_at, id
		LIMIT $1
		FOR UPDATE SKIP LOCKED`, limit)
	if err != nil {
		return 0, err
	}
	defer rows.Close()

	var ids []string
	pipe := rdb.TxPipeline()
	for rows.Next() {
		var id, aggregateID, eventType, payload string
		if err := rows.Scan(&id, &aggregateID, &eventType, &payload); err != nil {
			return 0, err
		}
		ids = append(ids, id)
		pipe.XAdd(ctx, &redis.XAddArgs{
			Stream: Stream, MaxLen: maxLen, Approx: true,
			Values: map[string]any{"event_id": id, "aggregate_id": aggregateID, "event_type": eventType, "payload": payload},
		})
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(ids) == 0 {
		return 0, nil
	}
	if _, err := pipe.Exec(ctx); err != nil {
		return 0, fmt.Errorf("publish to %s: %w", Stream, err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE outbox_events SET processed_at = now() WHERE id = ANY($1::uuid[])`, ids); err != nil {
		return 0, err
	}
	return len(ids), tx.Commit()
}

// Consumer reads events as one member of a consumer group.
type Consumer struct {
	Redis      *redis.Client
	Group      string        // one per service: each group gets every event
	Name       string        // unique per process
	RetryAfter time.Duration // must be longer than your slowest handler
	Handle     func(ctx context.Context, event map[string]any) error
}

// Run handles events until ctx is cancelled.
func (c *Consumer) Run(ctx context.Context) error {
	err := c.Redis.XGroupCreateMkStream(ctx, Stream, c.Group, "0").Err()
	if err != nil && !strings.HasPrefix(err.Error(), "BUSYGROUP") { // the group already exists
		return err
	}
	for ctx.Err() == nil {
		if err := c.poll(ctx); err != nil && ctx.Err() == nil {
			time.Sleep(time.Second) // Redis is unreachable: try again
		}
	}
	return ctx.Err()
}

func (c *Consumer) poll(ctx context.Context) error {
	// 1. Events that failed, or whose consumer crashed before acknowledging them
	stale, _, err := c.Redis.XAutoClaim(ctx, &redis.XAutoClaimArgs{
		Stream: Stream, Group: c.Group, Consumer: c.Name, MinIdle: c.RetryAfter, Start: "0", Count: 10,
	}).Result()
	if err != nil {
		return err
	}
	for _, m := range stale {
		if err := c.retry(ctx, m); err != nil {
			return err
		}
	}

	// 2. New events
	streams, err := c.Redis.XReadGroup(ctx, &redis.XReadGroupArgs{
		Group: c.Group, Consumer: c.Name, Streams: []string{Stream, ">"}, Count: 10, Block: time.Second,
	}).Result()
	if errors.Is(err, redis.Nil) {
		return nil // nothing new
	}
	if err != nil {
		return err
	}
	for _, m := range streams[0].Messages {
		if err := c.handle(ctx, m); err != nil {
			return err
		}
	}
	return nil
}

func (c *Consumer) handle(ctx context.Context, m redis.XMessage) error {
	if err := c.Handle(ctx, m.Values); err != nil {
		return nil // not acknowledged, so it is tried again after RetryAfter
	}
	return c.Redis.XAck(ctx, Stream, c.Group, m.ID).Err()
}

func (c *Consumer) retry(ctx context.Context, m redis.XMessage) error {
	pending, err := c.Redis.XPendingExt(ctx, &redis.XPendingExtArgs{
		Stream: Stream, Group: c.Group, Start: m.ID, End: m.ID, Count: 1,
	}).Result()
	if err != nil {
		return err
	}
	if len(pending) == 0 || pending[0].RetryCount <= maxAttempts {
		return c.handle(ctx, m)
	}
	pipe := c.Redis.TxPipeline()
	pipe.XAdd(ctx, &redis.XAddArgs{Stream: DeadLetters, Values: m.Values})
	pipe.XAck(ctx, Stream, c.Group, m.ID)
	_, err = pipe.Exec(ctx)
	return err
}
```

<details>
<summary>Tests for the relay and consumer</summary>

These need an empty Postgres database and an empty Redis, and skip themselves without them.

```go title="internal/outbox/redis_streams_test.go"
package outbox

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// Each test starts with n pending events and an empty Redis.
func setup(t *testing.T, n int) (context.Context, *sql.DB, *redis.Client) {
	t.Helper()
	if os.Getenv("TEST_DATABASE_URL") == "" || os.Getenv("TEST_REDIS_ADDR") == "" {
		t.Skip("set TEST_DATABASE_URL and TEST_REDIS_ADDR: both are emptied by these tests")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	db, err := sql.Open("pgx", os.Getenv("TEST_DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	rdb := redis.NewClient(&redis.Options{Addr: os.Getenv("TEST_REDIS_ADDR")})
	t.Cleanup(func() { rdb.Close() })
	if err := rdb.FlushDB(ctx).Err(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `TRUNCATE outbox_events`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
		SELECT 'ORDER', n::text, 'OrderPlaced.v1', '{}' FROM generate_series(1, $1::int) AS n`, n); err != nil {
		t.Fatal(err)
	}
	return ctx, db, rdb
}

func TestConcurrentRelaysPublishEachEventOnce(t *testing.T) {
	ctx, db, rdb := setup(t, 200)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if n, err := RelayBatch(ctx, db, rdb, 10); err != nil || n == 0 {
					if err != nil {
						t.Error(err)
					}
					return
				}
			}
		}()
	}
	wg.Wait()
	seen := map[any]bool{}
	for _, m := range rdb.XRange(ctx, Stream, "-", "+").Val() {
		if seen[m.Values["event_id"]] {
			t.Fatalf("event %v was published twice", m.Values["event_id"])
		}
		seen[m.Values["event_id"]] = true
	}
	if len(seen) != 200 {
		t.Fatalf("published %d events, want 200", len(seen))
	}
}

func TestEventsStayPendingWhenRedisIsDown(t *testing.T) {
	ctx, db, _ := setup(t, 3)
	down := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", MaxRetries: -1})
	defer down.Close()
	if _, err := RelayBatch(ctx, db, down, 10); err == nil {
		t.Fatal("want an error while Redis is down")
	}
	var pending int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM outbox_events WHERE processed_at IS NULL`).Scan(&pending); err != nil || pending != 3 {
		t.Fatalf("%d events pending, want 3 (%v)", pending, err)
	}
}

func consume(t *testing.T, ctx context.Context, rdb *redis.Client, name string, handle func(context.Context, map[string]any) error) (stop func()) {
	t.Helper()
	cctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		c := Consumer{Redis: rdb, Group: "billing", Name: name, RetryAfter: 100 * time.Millisecond, Handle: handle}
		_ = c.Run(cctx)
	}()
	return func() { cancel(); <-done }
}

func waitFor(t *testing.T, ctx context.Context, what string, ok func() bool) {
	t.Helper()
	for !ok() {
		if ctx.Err() != nil {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func pending(ctx context.Context, rdb *redis.Client) int64 {
	p, err := rdb.XPending(ctx, Stream, "billing").Result()
	if err != nil {
		return -1
	}
	return p.Count
}

func TestAnotherConsumerTakesOverAfterACrash(t *testing.T) {
	ctx, db, rdb := setup(t, 1)
	if _, err := RelayBatch(ctx, db, rdb, 10); err != nil {
		t.Fatal(err)
	}
	// This consumer reads the event, then disappears without acknowledging it.
	rdb.XGroupCreateMkStream(ctx, Stream, "billing", "0")
	if err := rdb.XReadGroup(ctx, &redis.XReadGroupArgs{Group: "billing", Consumer: "crashed", Streams: []string{Stream, ">"}}).Err(); err != nil {
		t.Fatal(err)
	}
	handled := make(chan any, 10)
	defer consume(t, ctx, rdb, "healthy", func(_ context.Context, e map[string]any) error {
		handled <- e["aggregate_id"]
		return nil
	})()
	waitFor(t, ctx, "the takeover", func() bool { return len(handled) == 1 && pending(ctx, rdb) == 0 })
}

func TestAnEventThatKeepsFailingMovesToDeadLetters(t *testing.T) {
	ctx, db, rdb := setup(t, 2)
	if _, err := RelayBatch(ctx, db, rdb, 10); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	attempts := map[any]int{}
	defer consume(t, ctx, rdb, "a", func(_ context.Context, e map[string]any) error {
		mu.Lock()
		defer mu.Unlock()
		attempts[e["aggregate_id"]]++
		if e["aggregate_id"] == "1" {
			return errors.New("bad event")
		}
		return nil
	})()
	waitFor(t, ctx, "the dead letter", func() bool { return rdb.XLen(ctx, DeadLetters).Val() == 1 && pending(ctx, rdb) == 0 })
	mu.Lock()
	defer mu.Unlock()
	if attempts["1"] != maxAttempts || attempts["2"] != 1 {
		t.Fatalf("attempts = %v, want 5 for the bad event and 1 for the good one", attempts)
	}
}
```

</details>

```text title="go.mod"
module example.com/orders

go 1.25.0

require (
	github.com/google/uuid v1.6.0
	github.com/jackc/pgx/v5 v5.13.0
	github.com/redis/go-redis/v9 v9.24.1
)
```

Run `go mod tidy` once to download the packages and create `go.sum`.

---

## 06. Scalability & Quantitative Sizing

### WAL Generation & Disk Sizing Formula
When running high-throughput microservices, outbox events generate continuous Write-Ahead Logs:

```
Daily Outbox Volume = Daily Transactions * Outbox Record Footprint
Example: 10,000,000 Orders / Day

• Outbox Record Payload: ~512 Bytes (JSONB)
• PostgreSQL Tuple Overhead + Headers: ~100 Bytes
• Total Row Footprint: ~612 Bytes
• Daily Raw Data: 10M * 612 Bytes = 6.12 GB / Day
• Logical Decoding WAL Amplification: ~1.8x
• Total Daily WAL Generated: ~11.01 GB / Day

Replication Slot Retention Sizing:
If Kafka Connect or Debezium crashes for 12 hours during an outage:
Max Backlog Storage = 11.01 GB / 2 = 5.50 GB
Postgres Safety Parameter: Set max_slot_wal_keep_size = 25GB
```

---

## 07. Failure Engineering & Scenarios

| Failure Event | Detection Point | Automated Recovery Protocol | Residual Risk |
| :--- | :--- | :--- | :--- |
| **Kafka Broker Downtime** | Debezium connection drops; Kafka Connect emits `RetriableException` | Debezium pauses replication; WAL continues accumulating in Postgres | WAL disk space must have alerts; Debezium resumes from exact LSN on reconnect |
| **DB Crash Mid-Batch** | Application worker loses connection | Uncommitted transaction rolls back cleanly; no phantom event emitted | Zero data inconsistency |
| **Poison-Pill Event** | Malformed JSON or unmappable schema in payload | Routed to dead-letter table `outbox_poison_pill` | Downstream consumers never block; SRE receives alert |
| **Duplicate Delivery** | Debezium restarts after crash before committing consumer offset | Downstream consumers enforce idempotency via `event_id` | At-least-once delivery requires consumer idempotency keys |

---

## 08. Security & Data Governance

- **Sensitive Data Masking**: Strip credit card numbers, passwords, and private tokens before inserting into `outbox_events.payload`.
- **Replication Slot Security**: Restrict access to logical replication slots to a dedicated, unprivileged replication user:
  ```sql
  CREATE ROLE cdc_debezium_user WITH REPLICATION LOGIN PASSWORD 'vault_cdc_secret';
  GRANT SELECT ON outbox_events TO cdc_debezium_user;
  ```
- **In-Transit Encryption**: Enforce TLS 1.3 between PostgreSQL, Debezium, and Kafka brokers.

---

## 09. Observability, Metrics & Alerting

### Prometheus Alert Rules
```yaml
groups:
  - name: outbox_cdc_alerts
    rules:
      - alert: DebeziumReplicationSlotLagHigh
        expr: pg_replication_slots_retained_bytes{slot_name="debezium_outbox"} > 5368709120 # 5 GB
        for: 3m
        labels:
          severity: critical
        annotations:
          summary: "CRITICAL: CDC replication lag exceeds 5GB!"
          description: "Debezium is failing to consume PostgreSQL WAL. Disk is accumulating."

      - alert: OutboxUnprocessedEventsHigh
        expr: outbox_unprocessed_records_count > 1000
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "Outbox table queue backlog exceeding 1,000 unprocessed events."
```

---

## 10. Deployment & Infrastructure

Save this production Docker Compose stack as `docker-compose.outbox.yml`:

```yaml
version: '3.8'

services:
  postgres:
    image: debezium/postgres:16-alpine
    container_name: outbox-postgres
    restart: unless-stopped
    environment:
      POSTGRES_DB: orders_db
      POSTGRES_USER: db_user
      POSTGRES_PASSWORD: production_password
    command: >
      postgres 
      -c wal_level=logical 
      -c max_wal_senders=10 
      -c max_replication_slots=10 
      -c max_slot_wal_keep_size=20480
    ports:
      - "5432:5432"
    volumes:
      - outbox-pgdata:/var/lib/postgresql/data

  kafka:
    image: confluentinc/cp-kafka:7.6.0
    container_name: outbox-kafka
    restart: unless-stopped
    environment:
      KAFKA_NODE_ID: 1
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: 'CONTROLLER:PLAINTEXT,PLAINTEXT:PLAINTEXT'
      KAFKA_LISTENERS: 'PLAINTEXT://0.0.0.0:9092,CONTROLLER://0.0.0.0:9093'
      KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT://localhost:9092'
      KAFKA_PROCESS_ROLES: 'broker,controller'
      KAFKA_CONTROLLER_QUORUM_VOTERS: '1@localhost:9093'
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: 1
    ports:
      - "9092:9092"

  debezium:
    image: debezium/connect:2.6
    container_name: outbox-debezium
    restart: unless-stopped
    depends_on:
      - postgres
      - kafka
    environment:
      BOOTSTRAP_SERVERS: kafka:9092
      GROUP_ID: debezium_connect_cluster
      CONFIG_STORAGE_TOPIC: connect_configs
      OFFSET_STORAGE_TOPIC: connect_offsets
      STATUS_STORAGE_TOPIC: connect_statuses
    ports:
      - "8083:8083"

volumes:
  outbox-pgdata:
```

---

## 11. Testing & Verification

### Chaos Fault-Injection Test: Zero Dropped Events
Save this script under `tests/chaos-outbox-test.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail

echo "🔥 Starting Transactional Outbox Zero-Loss Verification Test..."

# 1. Start continuous order insertion in background
echo "▶ Generating 1,000 atomic order insertions..."
for i in {1..1000}; do
  curl -s -X POST http://localhost:8080/api/orders \
    -H "Content-Type: application/json" \
    -d "{\"customer_id\": \"cust_$i\", \"total_cents\": 9900}" > /dev/null &
done

# 2. Kill Kafka broker during active write stream!
sleep 1
echo "💥 SIMULATING OUTAGE: Killing Apache Kafka broker..."
docker stop outbox-kafka

echo "⏳ Waiting 10 seconds while application continues writing to Postgres Outbox..."
sleep 10

# 3. Recover Kafka broker
echo "🔄 RECOVERING: Restarting Apache Kafka..."
docker start outbox-kafka
sleep 8

# 4. Count messages received on Kafka topic vs database rows
DB_COUNT=$(docker exec -i outbox-postgres psql -U db_user -d orders_db -t -c "SELECT COUNT(*) FROM outbox_events;")
KAFKA_COUNT=$(docker exec -i outbox-kafka kafka-run-class kafka.tools.GetOffsetShell --broker-list localhost:9092 --topic orders.events.v1 --time -1 | awk -F ":" '{sum += $3} END {print sum}')

echo "📊 Verification Results:"
echo "  • PostgreSQL Outbox Committed Records: $DB_COUNT"
echo "  • Kafka Topic Emitted Records:        $KAFKA_COUNT"

if [ "$DB_COUNT" -eq "$KAFKA_COUNT" ]; then
  echo "✅ TEST PASSED: Zero events dropped during broker failure!"
else
  echo "❌ TEST FAILED: Event count mismatch!"
  exit 1
fi
```

---

## 12. Engineering Decisions & Production Checklist

<ReadinessChecklist initialPresetId="kafka" />

- [x] **Single Local ACID Transaction**: Orders and Outbox events always commit together.
- [x] **Partition Key Guarantees**: Kafka records use `aggregate_id` as the message key to maintain per-entity event ordering.
- [x] **Replication Slot Monitoring**: Prometheus alerts configured for `pg_replication_slots` disk accumulation.
- [x] **Consumer Idempotency**: Downstream services treat all events as potentially duplicated (`at-least-once` delivery).
- [x] **Automated Cleanup**: Nightly partitioning cron cleans up processed outbox rows older than 7 days.
