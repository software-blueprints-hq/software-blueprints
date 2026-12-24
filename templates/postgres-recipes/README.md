The examples use these two tables. Every query is tested on Postgres 18, and was also checked on 15, the oldest version still supported in December 2026.

```sql
CREATE TABLE customers (
  id    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name  text NOT NULL
);

CREATE TABLE orders (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers (id),
  status      text NOT NULL DEFAULT 'pending',
  total       numeric(10, 2) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
```

## Groups and totals

### Get the latest row in each group

`DISTINCT ON` keeps the first row for each customer, in the order you give. An index on `(customer_id, created_at DESC, id DESC)` can save the sort.

```sql
SELECT DISTINCT ON (customer_id) customer_id, id, total, created_at
FROM orders
ORDER BY customer_id, created_at DESC, id DESC;
```

### Get the top three rows in each group

```sql
SELECT customer_id, id, total
FROM (
  SELECT *, row_number() OVER (PARTITION BY customer_id ORDER BY total DESC, id) AS place
  FROM orders
) AS ranked
WHERE place <= 3
ORDER BY customer_id, place;
```

### Get several counts in one query

```sql
SELECT count(*) AS all_orders,
       count(*) FILTER (WHERE status = 'paid') AS paid,
       coalesce(sum(total) FILTER (WHERE status = 'paid'), 0) AS paid_total
FROM orders;
```

### Count per day, including days with nothing

A plain `GROUP BY` leaves out empty days. Days follow the time zone of your database session.

```sql
SELECT day::date, count(orders.id) AS orders
FROM generate_series(date '2026-01-01', date '2026-01-07', interval '1 day') AS day
LEFT JOIN orders ON orders.created_at >= day AND orders.created_at < day + interval '1 day'
GROUP BY day
ORDER BY day;
```

### Add a running total

```sql
SELECT customer_id, id, total,
       sum(total) OVER (PARTITION BY customer_id ORDER BY created_at, id) AS running_total
FROM orders
ORDER BY customer_id, created_at, id;
```

## Change data

### Insert a row, or update it if it exists

This needs a unique index or constraint on the column in `ON CONFLICT`.

```sql
INSERT INTO customers (email, name)
VALUES ('ada@example.com', 'Ada Lovelace')
ON CONFLICT (email) DO UPDATE SET name = excluded.name
RETURNING id, name;
```

### Find duplicates

```sql
SELECT lower(email) AS email, count(*) AS copies, array_agg(id ORDER BY id) AS ids
FROM customers
GROUP BY lower(email)
HAVING count(*) > 1;
```

### Delete duplicates and keep the oldest

Take a backup first. The query fails without deleting anything if another table still points to a duplicate.

```sql
DELETE FROM customers AS newer
USING customers AS older
WHERE lower(newer.email) = lower(older.email)
  AND newer.id > older.id;
```

Then stop new ones from appearing:

```sql
CREATE UNIQUE INDEX customers_email_lower ON customers (lower(email));
```

### Delete many rows in small batches

One huge delete holds its locks for a long time. Run this again until it deletes 0 rows, each time in its own transaction.

```sql
DELETE FROM orders
WHERE id IN (
  SELECT id FROM orders
  WHERE created_at < now() - interval '1 year'
  ORDER BY id
  LIMIT 1000
);
```

### Take the next job without two workers getting the same one

`SKIP LOCKED` passes over a row another worker is taking. For retries and crash handling, see the [Background Job Queue](/docs/backend/background-job-queue/overview).

```sql
UPDATE orders SET status = 'processing'
WHERE id = (
  SELECT id FROM orders
  WHERE status = 'pending'
  ORDER BY id
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
RETURNING id;
```

## Speed

### Page through a long list

`OFFSET` reads and throws away every row it skips. Instead, continue after the last row of the previous page, here order 42. An index on `(created_at DESC, id DESC)` makes every page equally fast.

```sql
SELECT id, total, created_at
FROM orders
WHERE (created_at, id) < ('2026-01-15 10:00:00+00', 42)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

### Add an index without blocking writes

It can't run inside a transaction. If it fails, it leaves an invalid index behind, so drop that before you try again.

```sql
CREATE INDEX CONCURRENTLY orders_customer_created ON orders (customer_id, created_at DESC, id DESC);
```

### Find the largest tables

The size includes indexes.

```sql
SELECT oid::regclass AS table_name, pg_size_pretty(pg_total_relation_size(oid)) AS size
FROM pg_class
WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace
ORDER BY pg_total_relation_size(oid) DESC
LIMIT 10;
```

### Find indexes that are never used

The counts cover only this server since its statistics were last reset. Check your replicas before you drop anything. Unique indexes are left out because they also protect your data.

```sql
SELECT relid::regclass AS table_name, indexrelid::regclass AS index_name,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
JOIN pg_index USING (indexrelid)
WHERE idx_scan = 0 AND NOT indisunique
ORDER BY pg_relation_size(indexrelid) DESC;
```

To find out why one query is slow, see [Query Tuning](/docs/data/query-tuning/overview).

## When something is stuck

### See which queries have run the longest

```sql
SELECT pid, now() - query_start AS running_for, state, left(query, 80) AS query
FROM pg_stat_activity
WHERE state <> 'idle' AND backend_type = 'client backend' AND pid <> pg_backend_pid()
ORDER BY query_start;
```

### See what is blocking a query

```sql
SELECT waiting.pid AS waiting_pid, left(waiting.query, 60) AS waiting_query,
       blocker.pid AS blocker_pid, blocker.state AS blocker_state, left(blocker.query, 60) AS blocker_query
FROM pg_stat_activity AS waiting
JOIN LATERAL unnest(pg_blocking_pids(waiting.pid)) AS blocked_by (pid) ON true
JOIN pg_stat_activity AS blocker ON blocker.pid = blocked_by.pid;
```

A blocker in the state `idle in transaction` is usually an application that forgot to commit.

### Stop a query

Use the `pid` from one of the queries above. The first line cancels the query. If that isn't enough, the second closes the whole connection.

```sql
SELECT pg_cancel_backend(12345);
SELECT pg_terminate_backend(12345);
```
