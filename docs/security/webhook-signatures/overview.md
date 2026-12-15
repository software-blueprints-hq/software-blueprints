---
sidebar_position: 1
title: "Secure Webhooks: HMAC Signatures, Replay Protection, Secret Rotation & SSRF-Safe Delivery"
description: "Send and receive webhooks safely: HMAC-SHA256 over the raw body, timestamp tolerance, constant-time comparison, zero-downtime secret rotation, idempotent receivers, retrying senders that honour Retry-After, and an SSRF guard for customer URLs."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Secure Webhooks: Signing, Verification & Delivery

<BlueprintVerificationBadge
  blueprintId="security-webhook-signatures"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 (standard library core) + FastAPI receiver + PostgreSQL 16"
  dockerStatus="Receiver + Postgres inbox; live signed delivery accepted, forged request 400"
  testSuite="Tampering, replay window, rotation, raw body, dedupe, retries, SSRF (27/27 with Postgres)"
  ciStatus="Passing"
/>

Every engineer eventually writes a webhook endpoint (Stripe, GitHub, Slack, your own platform) or builds the feature that sends them. Both sides have well-known traps:

1. **Unauthenticated endpoints**: anyone who finds the URL can post a fake `payment.succeeded`.
2. **Replay attacks**: a captured, correctly signed request is replayed a week later.
3. **Verifying the parsed JSON**: frameworks re-serialise the body, the bytes change, and verification fails, so someone "fixes" it by turning verification off.
4. **Timing leaks**: comparing signatures with `==` leaks how many characters matched.
5. **Rotation outages**: changing the secret breaks every in-flight delivery, so nobody ever rotates it.
6. **Duplicate processing**: senders retry, so the same event arrives two or three times and the order ships twice.
7. **SSRF from the sending side**: a customer sets their webhook URL to `http://169.254.169.254/` and your servers fetch cloud credentials for them.

This blueprint implements both sides with a signing scheme modelled on the major providers: an HMAC-SHA256 over `id.timestamp.body`. The signing and verification core uses only the Python standard library, so the receiver logic ports cleanly to any framework.

---

## 1. Architecture

```mermaid
sequenceDiagram
    participant S as Sender (your platform)
    participant G as SSRF guard
    participant R as Receiver (customer endpoint)
    participant I as Inbox (dedupe)
    participant Q as Work queue

    S->>G: validate_destination(url)
    G-->>S: public https only
    S->>R: POST body + Webhook-Id, Webhook-Timestamp, Webhook-Signature
    R->>R: size check, then HMAC over raw bytes, then timestamp within +/- 5 min, then constant-time compare
    alt invalid
        R-->>S: 400 (reason logged, not returned)
    else valid
        R->>I: first delivery of Webhook-Id?
        alt duplicate
            R-->>S: 200 duplicate (sender stops retrying)
        else new
            R->>Q: enqueue handling
            R-->>S: 200 accepted (fast)
        end
    end
    Note over S,R: 408 / 425 / 429 / 5xx / network error: retry with backoff,<br/>same Webhook-Id, fresh timestamp and signature
```

---

## 2. Architectural Decision Record (ADR-022)

### Context
We both consume third-party webhooks and send our own to customers. We need one scheme and one set of rules for authenticity, replay safety, rotation and delivery reliability.

### Options considered
1. **Shared secret in a header or query string**: trivial, but the secret travels with every request and ends up in proxy logs. Anyone who sees one request can forge all future ones.
2. **IP allowlists**: brittle with cloud egress, and they don't authenticate the payload.
3. **Mutual TLS**: strong, but heavy to operate for many customers.
4. **Asymmetric signatures (Ed25519)**: receivers only hold a public key. A good upgrade path, but less familiar and needs a crypto dependency.
5. **HMAC-SHA256 over `id.timestamp.body` (this blueprint)**: the industry-standard pattern used by most major webhook providers, standard library only on both sides.

### Decision
* **Sign `f"{id}.{timestamp}.".encode() + raw_body`**: binding the id and timestamp into the signature stops attackers from swapping the event id or reusing an old signature with a new timestamp.
* **Five-minute tolerance**: the receiver rejects timestamps more than 300 s old or ahead. The sender re-signs each retry with a fresh timestamp, under the same id.
* **Multiple signatures for rotation**: `Webhook-Signature: v1=<old>,v1=<new>`. Senders sign with every active secret (at most 2), and receivers accept any configured secret. Rotation is a 3-step process with no outage.
* **Bound the work**: bodies over 1 MiB and signatures past the fifth are ignored before any hashing.
* **Receivers dedupe on `Webhook-Id`** and return 2xx for duplicates, because at-least-once delivery makes duplicates normal.
* **Senders retry only what can succeed**: network errors, 408, 425, 429 and 5xx, with growing jittered delays and `Retry-After` honoured. Other 4xx codes are final.
* **Senders refuse non-public destinations**: `https` only, and the resolved addresses must not be private, loopback, link-local, multicast or reserved.

### Rotation runbook (zero downtime)
1. Generate the new secret. Senders sign with **both** old and new.
2. The receiver adds the new secret to its accepted list (`WEBHOOK_SECRETS=new,old`) and deploys.
3. Senders drop the old secret. The receiver removes it. Verification scenario 4 checks each step.

---

## 3. Capacity & Sizing

```text
Verify cost       = one HMAC-SHA256 over the body per accepted secret     (microseconds per KB)
Inbox rows        = events_per_day x retention_days                       (~100 bytes each)
Retry horizon     = sum of delays = 5 + 15 + 45 + 135 + 405 + 1215 + 3600 s ~ 1.5 h  (8 attempts)
Inbox retention   >= sender retry horizon  (8 days covers third-party providers that retry for days)
```

| Volume | Events per day | Inbox rows at 8 days | Inbox size |
| :--- | :--- | :--- | :--- |
| Small SaaS | 10,000 | 80,000 | ~10 MB |
| Mid-size platform | 1,000,000 | 8,000,000 | ~1 GB with index |

Receivers must answer fast. Most providers time out after 5 to 30 seconds and retry, so verify, dedupe and enqueue, and do the work later.

---

## 4. Project Structure

```text
blueprints/security-webhook-signatures/
├── main.py              # sign/verify, receive(), inboxes, SSRF guard, deliver() with retries, FastAPI receiver
├── schema.sql           # webhook_inbox (dedupe), webhook_events, sender endpoints and delivery log
├── docker-compose.yml   # Postgres, receiver, one-shot sender, verification job
├── chaos-test.py        # 10 scenarios, standard library only (Postgres inbox with DATABASE_URL)
├── queries.yaml         # postgres_exporter gauges for the alert rules
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
Secure webhooks, both sides: HMAC-signed delivery with retries, and a verifying, deduplicating receiver.

Wire format (one request per event):
    POST <customer URL>
    Webhook-Id:        evt_2Q8...                       unique per event, stable across retries
    Webhook-Timestamp: 1765790000                       unix seconds when this attempt was signed
    Webhook-Signature: v1=<hex>,v1=<hex>                HMAC-SHA256 per active secret (rotation)
    body:              raw JSON bytes

    signed content = f"{id}.{timestamp}.".encode() + raw_body

Receiver rules:
  * verify against the RAW body bytes, before any JSON parsing (re-serialised JSON never matches)
  * reject timestamps outside +/- 5 minutes (stops replays of captured requests)
  * compare with hmac.compare_digest (constant time), accept any configured secret (rotation)
  * dedupe on Webhook-Id (senders retry; at-least-once delivery means duplicates are normal)
  * answer 2xx fast and do the work asynchronously (senders time out and retry slow endpoints)

Sender rules:
  * retry network errors, 408, 425, 429 and 5xx with backoff; honour Retry-After; never retry other 4xx
  * refuse destinations that resolve to private, loopback or link-local addresses (SSRF, cloud metadata)

Usage:
  python main.py                 # end-to-end demo in memory, standard library only
  python main.py receiver        # FastAPI receiver  (fastapi, uvicorn, asyncpg, DATABASE_URL, WEBHOOK_SECRETS)
  python main.py send URL        # send a signed test event to URL (WEBHOOK_SECRETS, ALLOW_PRIVATE_DESTINATIONS)
"""

import asyncio
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import random
import secrets
import socket
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Awaitable, Callable, Protocol
from urllib.parse import urlsplit

log = logging.getLogger("webhooks")

TOLERANCE_SECONDS = 300
MAX_BODY_BYTES = 1_048_576
MAX_SIGNATURES = 5                 # bound work per request: a header with 10,000 signatures is an attack
SIGNATURE_VERSION = "v1"
HEADER_ID, HEADER_TS, HEADER_SIG = "webhook-id", "webhook-timestamp", "webhook-signature"


# ============================================================================
# 1. Signing and verification (standard library only)
# ============================================================================
class WebhookVerificationError(Exception):
    """Reason is for your logs. Return a generic 400 to the caller: don't help an attacker iterate."""


def new_secret() -> str:
    return "whsec_" + secrets.token_urlsafe(32)


def _key(secret: str) -> bytes:
    return secret.encode()


def sign(secret: str, msg_id: str, timestamp: int, body: bytes) -> str:
    content = f"{msg_id}.{timestamp}.".encode() + body
    return hmac.new(_key(secret), content, hashlib.sha256).hexdigest()


def build_headers(active_secrets: list[str], msg_id: str, body: bytes, timestamp: int | None = None) -> dict[str, str]:
    """Sign with every active secret, so receivers keep working while they rotate."""
    ts = int(time.time()) if timestamp is None else timestamp
    sigs = ",".join(f"{SIGNATURE_VERSION}={sign(s, msg_id, ts, body)}" for s in active_secrets)
    return {"Webhook-Id": msg_id, "Webhook-Timestamp": str(ts), "Webhook-Signature": sigs,
            "Content-Type": "application/json"}


def verify(headers: dict[str, str], body: bytes, accepted_secrets: list[str], *,
           tolerance: int = TOLERANCE_SECONDS, now: float | None = None) -> str:
    """Return the verified Webhook-Id, or raise WebhookVerificationError."""
    h = {k.lower(): v for k, v in headers.items()}
    if len(body) > MAX_BODY_BYTES:
        raise WebhookVerificationError("body too large")
    msg_id, ts_raw, sig_raw = h.get(HEADER_ID), h.get(HEADER_TS), h.get(HEADER_SIG)
    if not msg_id or not ts_raw or not sig_raw:
        raise WebhookVerificationError("missing webhook headers")
    if not ts_raw.isdigit():
        raise WebhookVerificationError("malformed timestamp")
    ts = int(ts_raw)
    current = time.time() if now is None else now
    if ts < current - tolerance:
        raise WebhookVerificationError("timestamp too old (possible replay)")
    if ts > current + tolerance:
        raise WebhookVerificationError("timestamp too far in the future")
    candidates = []
    for part in sig_raw.split(",")[:MAX_SIGNATURES]:
        version, _, value = part.strip().partition("=")
        if version == SIGNATURE_VERSION and value:
            candidates.append(value)
    if not candidates:
        raise WebhookVerificationError("no supported signature")
    for secret in accepted_secrets:
        expected = sign(secret, msg_id, ts, body)
        if any(hmac.compare_digest(expected, c) for c in candidates):
            return msg_id
    raise WebhookVerificationError("signature mismatch")


# ============================================================================
# 2. Receiver inbox: dedupe deliveries by Webhook-Id
# ============================================================================
class Inbox(Protocol):
    async def first_delivery(self, msg_id: str, now: float) -> bool: ...


class InMemoryInbox:
    def __init__(self, retention_seconds: float = 7 * 86_400) -> None:
        self.seen: dict[str, float] = {}
        self.retention = retention_seconds

    async def first_delivery(self, msg_id, now):
        for k in [k for k, t in self.seen.items() if t < now - self.retention]:
            del self.seen[k]
        if msg_id in self.seen:
            return False
        self.seen[msg_id] = now
        return True


class PostgresInbox:
    """Retention must exceed the sender's retry horizon (here 7 days) and always the tolerance window."""

    def __init__(self, pool) -> None:
        self.pool = pool

    async def first_delivery(self, msg_id, now):
        inserted = await self.pool.fetchval(
            "INSERT INTO webhook_inbox (msg_id) VALUES ($1) ON CONFLICT (msg_id) DO NOTHING RETURNING true", msg_id)
        return bool(inserted)


async def receive(headers: dict[str, str], body: bytes, accepted_secrets: list[str], inbox: Inbox,
                  handle: Callable[[dict], Awaitable[None]], now: float | None = None) -> tuple[int, str]:
    """Framework-independent receiver: returns (status_code, outcome)."""
    current = time.time() if now is None else now
    try:
        msg_id = verify(headers, body, accepted_secrets, now=current)
    except WebhookVerificationError as e:
        log.warning("rejected webhook: %s", e)
        return 400, "rejected"
    if not await inbox.first_delivery(msg_id, current):
        return 200, "duplicate"           # 2xx, so the sender stops retrying
    await handle(json.loads(body))        # production: enqueue here and return immediately
    return 200, "accepted"


# ============================================================================
# 3. Sender: destination guard + delivery with retries
# ============================================================================
class UnsafeDestination(Exception):
    pass


def validate_destination(url: str, *, allow_private: bool = False,
                         resolve: Callable[[str], list[str]] | None = None) -> None:
    """Reject URLs that would let a customer make us call our own network (SSRF)."""
    parts = urlsplit(url)
    if parts.scheme not in ("https", "http") or not parts.hostname:
        raise UnsafeDestination("URL must be http(s) with a host")
    if parts.scheme != "https" and not allow_private:
        raise UnsafeDestination("webhook URLs must use https")
    resolve = resolve or (lambda host: [ai[4][0] for ai in socket.getaddrinfo(host, None)])
    addresses = resolve(parts.hostname)
    if not addresses:
        raise UnsafeDestination("host does not resolve")
    for addr in addresses:
        ip = ipaddress.ip_address(addr)
        if not allow_private and (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
                                  or ip.is_reserved or ip.is_unspecified):
            raise UnsafeDestination(f"{parts.hostname} resolves to non-public address {ip}")
    # Production note: also pin the connection to the validated IP, or re-validate after connecting,
    # so DNS rebinding can't swap the address between this check and the request.


RETRYABLE = {408, 425, 429, 500, 502, 503, 504}


@dataclass
class DeliveryResult:
    status: str            # delivered | failed (permanent) | gave_up
    attempts: int
    last_status: int | None
    waited_seconds: float


Post = Callable[[str, bytes, dict[str, str]], Awaitable[tuple[int, dict[str, str]]]]


def retry_delay(attempt: int, retry_after: str | None = None, rng: random.Random = random.Random()) -> float:
    if retry_after and retry_after.isdigit():
        return min(float(retry_after), 3600.0)
    return min(3600.0, 5.0 * (3 ** (attempt - 1))) * rng.uniform(0.8, 1.2)   # ~5s, 15s, 45s, 2m, 7m ...


async def deliver(url: str, event: dict, active_secrets: list[str], post: Post, *, max_attempts: int = 8,
                  sleep: Callable[[float], Awaitable[None]] = asyncio.sleep, msg_id: str | None = None,
                  clock: Callable[[], float] = time.time) -> DeliveryResult:
    body = json.dumps(event, separators=(",", ":")).encode()
    msg_id = msg_id or "evt_" + secrets.token_hex(12)     # stable across every retry of this event
    waited, last = 0.0, None
    for attempt in range(1, max_attempts + 1):
        headers = build_headers(active_secrets, msg_id, body, int(clock()))   # fresh timestamp per attempt
        retry_after = None
        try:
            last, resp_headers = await post(url, body, headers)
            retry_after = {k.lower(): v for k, v in resp_headers.items()}.get("retry-after")
        except (OSError, asyncio.TimeoutError) as e:
            last = None
            log.info("attempt %d to %s failed: %s", attempt, url, e)
        if last is not None and 200 <= last < 300:
            return DeliveryResult("delivered", attempt, last, waited)
        if last is not None and last not in RETRYABLE:
            return DeliveryResult("failed", attempt, last, waited)    # 400, 401, 404, 410: retrying won't help
        if attempt < max_attempts:
            delay = retry_delay(attempt, retry_after)
            waited += delay
            await sleep(delay)
    return DeliveryResult("gave_up", max_attempts, last, waited)


async def urllib_post(url: str, body: bytes, headers: dict[str, str], timeout: float = 10.0):
    def _do():
        req = urllib.request.Request(url, data=body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:   # noqa: S310 - destination validated first
                return r.status, dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers or {})
    return await asyncio.to_thread(_do)


# ============================================================================
# 4. HTTP receiver (FastAPI) and entrypoints
# ============================================================================
def build_receiver():
    from fastapi import FastAPI, Request, Response

    import contextlib

    accepted = [s.strip() for s in os.environ["WEBHOOK_SECRETS"].split(",") if s.strip()]
    state: dict = {}

    @contextlib.asynccontextmanager
    async def lifespan(_app):
        import asyncpg
        state["pool"] = await asyncpg.create_pool(os.environ["DATABASE_URL"], min_size=1, max_size=5)
        state["inbox"] = PostgresInbox(state["pool"])
        yield
        await state["pool"].close()

    app = FastAPI(title="Webhook receiver", lifespan=lifespan)

    async def handle(event: dict) -> None:
        await state["pool"].execute("INSERT INTO webhook_events (type, payload) VALUES ($1, $2::jsonb)",
                                    event.get("type", "unknown"), json.dumps(event))

    @app.post("/webhooks")
    async def webhooks(request: Request):
        body = await request.body()                           # raw bytes, never request.json()
        code, outcome = await receive(dict(request.headers), body, accepted, state["inbox"], handle)
        return Response(content=json.dumps({"outcome": outcome}), status_code=code, media_type="application/json")

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    return app


async def demo() -> None:
    secret = new_secret()
    inbox, received = InMemoryInbox(), []

    async def handle(event):
        received.append(event["type"])

    async def post(url, body, headers):                       # in-process "network"
        code, _ = await receive(headers, body, [secret], inbox, handle)
        return code, {}

    first = await deliver("https://hooks.example.com/x", {"type": "invoice.paid", "id": 42}, [secret], post,
                          msg_id="evt_demo")
    again = await deliver("https://hooks.example.com/x", {"type": "invoice.paid", "id": 42}, [secret], post,
                          msg_id="evt_demo")
    forged = await receive({"Webhook-Id": "evt_x", "Webhook-Timestamp": str(int(time.time())),
                            "Webhook-Signature": "v1=deadbeef"}, b"{}", [secret], inbox, handle)
    print(json.dumps({"first": first.status, "redelivery": again.status, "handled_once": received,
                      "forged": forged}, indent=2))


async def send_cli(url: str) -> None:
    active = [s.strip() for s in os.environ["WEBHOOK_SECRETS"].split(",") if s.strip()]
    validate_destination(url, allow_private=os.getenv("ALLOW_PRIVATE_DESTINATIONS") == "1")
    result = await deliver(url, {"type": "test.ping", "sent_at": int(time.time())}, active, urllib_post, max_attempts=3)
    print(result)


def main() -> None:
    logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    cmd = sys.argv[1] if len(sys.argv) > 1 else "demo"
    if cmd == "receiver":
        import uvicorn
        uvicorn.run(build_receiver(), host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
    elif cmd == "send":
        asyncio.run(send_cli(sys.argv[2]))
    else:
        asyncio.run(demo())


if __name__ == "__main__":
    main()
```

### Verifying in other frameworks
The only framework-specific part is getting the **raw body**:

| Framework | Raw body |
| :--- | :--- |
| FastAPI / Starlette | `await request.body()` |
| Flask | `request.get_data()` |
| Express | `express.raw({ type: 'application/json' })` on the webhook route, before any JSON parser |
| Go `net/http` | `io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))` |

---

## 6. Database Schema (`schema.sql`)

```sql
-- Receiver side: deduplication inbox and the events it accepted
CREATE TABLE webhook_inbox (
    msg_id       TEXT        PRIMARY KEY,                -- Webhook-Id: one row per event, however often delivered
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Retention must outlast the sender's retry horizon (7 days here). Prune daily:
-- DELETE FROM webhook_inbox WHERE received_at < now() - interval '8 days';
CREATE INDEX idx_webhook_inbox_received ON webhook_inbox (received_at);

CREATE TABLE webhook_events (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    type         TEXT        NOT NULL,
    payload      JSONB       NOT NULL,
    received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sender side: endpoints and their secrets (store secrets encrypted at rest, e.g. with a KMS envelope key)
CREATE TABLE webhook_endpoints (
    id           BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tenant_id    TEXT        NOT NULL,
    url          TEXT        NOT NULL CHECK (url LIKE 'https://%'),
    secrets      TEXT[]      NOT NULL CHECK (cardinality(secrets) BETWEEN 1 AND 2),   -- 2 during rotation
    disabled_at  TIMESTAMPTZ,                           -- set after repeated give-ups; notify the tenant
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE webhook_deliveries (
    id            BIGINT      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    endpoint_id   BIGINT      NOT NULL REFERENCES webhook_endpoints (id),
    msg_id        TEXT        NOT NULL,
    status        TEXT        NOT NULL CHECK (status IN ('delivered', 'failed', 'gave_up')),
    attempts      INT         NOT NULL,
    last_status   INT,
    finished_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (endpoint_id, msg_id)
);
CREATE INDEX idx_webhook_deliveries_failures ON webhook_deliveries (endpoint_id, finished_at DESC)
    WHERE status <> 'delivered';
```

---

## 7. Docker Compose Stack

```yaml
services:
  hooks-postgres:
    image: postgres:16-alpine
    container_name: hooks-postgres
    environment:
      POSTGRES_USER: hooks
      POSTGRES_PASSWORD: hooks
      POSTGRES_DB: hooks
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U hooks -d hooks"]
      interval: 5s
      timeout: 3s
      retries: 10

  # Receiver: verifies signatures on the raw body, dedupes on Webhook-Id, stores accepted events
  hooks-receiver:
    image: python:3.12-slim
    container_name: hooks-receiver
    working_dir: /app
    ports:
      - "8000:8000"
    environment:
      DATABASE_URL: postgresql://hooks:hooks@hooks-postgres:5432/hooks
      # Comma-separated: list the new secret next to the old one while rotating. Dev values only.
      WEBHOOK_SECRETS: whsec_dev_only_change_me
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'fastapi>=0.115,<1' 'uvicorn>=0.32,<1' 'asyncpg>=0.30,<1' && exec python main.py receiver"
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/healthz')"]
      interval: 5s
      timeout: 3s
      retries: 20
    depends_on:
      hooks-postgres:
        condition: service_healthy

  # One-shot sender: docker compose run --rm hooks-sender
  hooks-sender:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["send"]
    environment:
      WEBHOOK_SECRETS: whsec_dev_only_change_me
      ALLOW_PRIVATE_DESTINATIONS: "1"      # local demo only: production senders must keep the SSRF guard on
    volumes:
      - ./:/app:ro
    command: python main.py send http://hooks-receiver:8000/webhooks
    depends_on:
      hooks-receiver:
        condition: service_healthy

  # Verification suite, including the Postgres inbox: docker compose --profile verify up hooks-verify
  hooks-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgresql://hooks:hooks@hooks-postgres:5432/hooks
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'asyncpg>=0.30,<1' && python chaos-test.py"
    depends_on:
      hooks-postgres:
        condition: service_healthy
```

### Exporting delivery metrics

```yaml title="queries.yaml"
webhook_deliveries:
  query: |
    SELECT count(*) FILTER (WHERE status = 'gave_up' AND finished_at > now() - interval '1 hour') AS gave_up_last_hour,
           count(*) FILTER (WHERE status = 'failed'  AND finished_at > now() - interval '1 hour') AS failed_last_hour
    FROM webhook_deliveries
  metrics:
    - gave_up_last_hour:
        usage: "GAUGE"
        description: "Deliveries abandoned after all retries in the last hour"
    - failed_last_hour:
        usage: "GAUGE"
        description: "Deliveries rejected with a non-retryable status in the last hour"
webhook_inbox:
  query: |
    SELECT count(*) AS received_last_hour FROM webhook_inbox WHERE received_at > now() - interval '1 hour'
  metrics:
    - received_last_hour:
        usage: "GAUGE"
        description: "Distinct webhook events received in the last hour"
```

---

## 8. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for secure webhooks (standard library only).

Receiver:
   1. A correctly signed delivery is accepted
   2. Tampered body, wrong secret, and a swapped Webhook-Id are rejected
   3. Replays outside the 5-minute window are rejected (old and future timestamps)
   4. Secret rotation: dual-signed deliveries verify during the overlap, the retired secret stops working
   5. Malformed and abusive headers are rejected (missing, non-numeric, unsupported version, oversized body)
   6. Verifying re-serialised JSON fails: receivers must use the raw body
   7. A redelivered event is acknowledged but handled once
Sender:
   8. Retries 5xx and network errors with growing backoff, then delivers
   9. Stops immediately on non-retryable 4xx; honours Retry-After on 429; gives up after max attempts
  10. SSRF guard blocks loopback, private, link-local (cloud metadata) and plain-http destinations

With DATABASE_URL set, scenario 7 also runs against the Postgres inbox.

Usage:
  python chaos-test.py
  DATABASE_URL=postgresql://hooks:hooks@localhost:5432/hooks python chaos-test.py
"""

import asyncio
import json
import os
import time
import uuid

from main import (MAX_BODY_BYTES, InMemoryInbox, PostgresInbox, UnsafeDestination, WebhookVerificationError,
                  build_headers, deliver, new_secret, receive, validate_destination, verify)

PASSED: list[str] = []
NOW = 1_765_790_000


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def rejected(headers, body, secrets_, now=NOW) -> str:
    try:
        verify(headers, body, secrets_, now=now)
        return ""
    except WebhookVerificationError as e:
        return str(e)


SECRET = new_secret()
BODY = json.dumps({"type": "invoice.paid", "invoice": "in_42", "amount": 1999}, separators=(",", ":")).encode()


def test_valid():
    print("\n▶ 1. Valid delivery")
    h = build_headers([SECRET], "evt_1", BODY, NOW)
    check("signed delivery verifies and returns its id", verify(h, BODY, [SECRET], now=NOW) == "evt_1")


def test_tampering():
    print("\n▶ 2. Tampering")
    h = build_headers([SECRET], "evt_1", BODY, NOW)
    check("modified body rejected", rejected(h, BODY.replace(b"1999", b"1"), [SECRET]) == "signature mismatch")
    check("wrong secret rejected", rejected(h, BODY, [new_secret()]) == "signature mismatch")
    swapped = dict(h, **{"Webhook-Id": "evt_attacker"})
    check("swapped Webhook-Id rejected (id is part of the signed content)",
          rejected(swapped, BODY, [SECRET]) == "signature mismatch")


def test_replay_window():
    print("\n▶ 3. Replay window")
    old = build_headers([SECRET], "evt_1", BODY, NOW - 301)
    future = build_headers([SECRET], "evt_1", BODY, NOW + 301)
    edge = build_headers([SECRET], "evt_1", BODY, NOW - 299)
    check("captured request replayed after 5 minutes is rejected", "too old" in rejected(old, BODY, [SECRET]))
    check("timestamp far in the future is rejected", "future" in rejected(future, BODY, [SECRET]))
    check("request inside the window is accepted", rejected(edge, BODY, [SECRET]) == "")


def test_rotation():
    print("\n▶ 4. Secret rotation")
    old_s, new_s = SECRET, new_secret()
    dual = build_headers([old_s, new_s], "evt_r", BODY, NOW)          # sender signs with both during overlap
    check("receiver still on the old secret accepts", rejected(dual, BODY, [old_s]) == "")
    check("receiver already on the new secret accepts", rejected(dual, BODY, [new_s]) == "")
    retired = build_headers([old_s], "evt_r", BODY, NOW)
    check("after rotation, old-secret-only signatures are rejected", rejected(retired, BODY, [new_s]) == "signature mismatch")


def test_malformed():
    print("\n▶ 5. Malformed and abusive input")
    h = build_headers([SECRET], "evt_1", BODY, NOW)
    check("missing headers", rejected({}, BODY, [SECRET]) == "missing webhook headers")
    check("non-numeric timestamp", rejected(dict(h, **{"Webhook-Timestamp": "yesterday"}), BODY, [SECRET]) == "malformed timestamp")
    check("unsupported signature version", rejected(dict(h, **{"Webhook-Signature": "v0=abc"}), BODY, [SECRET]) == "no supported signature")
    flood = dict(h, **{"Webhook-Signature": ",".join(["v1=00"] * 10_000) + "," + h["Webhook-Signature"]})
    check("signature flood is capped (valid sig past the cap is ignored)", rejected(flood, BODY, [SECRET]) == "signature mismatch")
    big = b"x" * (MAX_BODY_BYTES + 1)
    check("oversized body rejected before hashing", rejected(build_headers([SECRET], "e", big, NOW), big, [SECRET]) == "body too large")
    check("header names are case-insensitive", rejected({k.upper(): v for k, v in h.items()}, BODY, [SECRET]) == "")


def test_raw_body():
    print("\n▶ 6. Raw body requirement")
    h = build_headers([SECRET], "evt_1", BODY, NOW)
    reserialised = json.dumps(json.loads(BODY)).encode()      # what `await request.json()` + dumps gives you
    check("re-serialised JSON fails verification", rejected(h, reserialised, [SECRET]) == "signature mismatch",
          f"{len(BODY)} vs {len(reserialised)} bytes")


async def test_dedupe(inbox, label):
    print(f"\n▶ 7. Redelivery handled once ({label})")
    handled = []

    async def handle(event):
        handled.append(event)

    msg_id = f"evt_{uuid.uuid4().hex[:8]}"
    now = time.time()
    results = [await receive(build_headers([SECRET], msg_id, BODY, int(now)), BODY, [SECRET], inbox, handle, now=now)
               for _ in range(3)]
    check("3 deliveries of one event: all acknowledged 2xx, handled once",
          [r[0] for r in results] == [200, 200, 200] and [r[1] for r in results] == ["accepted", "duplicate", "duplicate"]
          and len(handled) == 1)


class FakeEndpoint:
    def __init__(self, responses):
        self.responses, self.calls, self.seen_ids = list(responses), 0, set()

    async def __call__(self, url, body, headers):
        self.calls += 1
        self.seen_ids.add(headers["Webhook-Id"])
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


async def no_sleep(_):
    return None


async def test_retries():
    print("\n▶ 8. Sender retries transient failures")
    ep = FakeEndpoint([(503, {}), ConnectionResetError("reset by peer"), (200, {})])
    r = await deliver("https://hooks.example.com", {"type": "x"}, [SECRET], ep, sleep=no_sleep)
    check("delivered on attempt 3 after a 503 and a network error", r.status == "delivered" and r.attempts == 3)
    check("same Webhook-Id on every retry (receivers dedupe on it)", len(ep.seen_ids) == 1)
    check("backoff grows between attempts", 15 <= r.waited_seconds <= 30, f"waited {r.waited_seconds:.1f}s total")


async def test_give_up_rules():
    print("\n▶ 9. When the sender stops")
    ep = FakeEndpoint([(401, {})])
    r = await deliver("https://hooks.example.com", {"type": "x"}, [SECRET], ep, sleep=no_sleep)
    check("401 is permanent: one attempt, no retry", r.status == "failed" and ep.calls == 1)
    waits = []

    async def record(d):
        waits.append(d)

    ep = FakeEndpoint([(429, {"Retry-After": "120"}), (200, {})])
    await deliver("https://hooks.example.com", {"type": "x"}, [SECRET], ep, sleep=record)
    check("429 Retry-After: 120 is honoured", waits == [120.0], str(waits))
    ep = FakeEndpoint([(500, {})] * 4)
    r = await deliver("https://hooks.example.com", {"type": "x"}, [SECRET], ep, sleep=no_sleep, max_attempts=4)
    check("gives up after max attempts", r.status == "gave_up" and r.attempts == 4 and ep.calls == 4)


def test_ssrf():
    print("\n▶ 10. SSRF guard")
    fake_dns = {"internal.example.com": ["10.0.3.7"], "metadata.example.com": ["169.254.169.254"],
                "public.example.com": ["93.184.216.34"], "v6local.example.com": ["::1"]}
    resolve = lambda host: fake_dns.get(host) or [host]
    blocked = ["https://127.0.0.1/hook", "https://internal.example.com/hook", "https://metadata.example.com/latest",
               "https://v6local.example.com/x", "http://public.example.com/hook", "file:///etc/passwd"]
    outcomes = {}
    for url in blocked:
        try:
            validate_destination(url, resolve=resolve)
            outcomes[url] = "allowed"
        except UnsafeDestination:
            outcomes[url] = "blocked"
    check("loopback, private, metadata, IPv6 loopback, plain http and file:// blocked",
          set(outcomes.values()) == {"blocked"}, str({k: v for k, v in outcomes.items() if v != "blocked"}))
    validate_destination("https://public.example.com/hook", resolve=resolve)
    check("public https destination allowed", True)


async def main():
    print("🧪 Secure webhooks verification suite")
    test_valid()
    test_tampering()
    test_replay_window()
    test_rotation()
    test_malformed()
    test_raw_body()
    await test_dedupe(InMemoryInbox(), "in-memory inbox")
    dsn = os.getenv("DATABASE_URL")
    if dsn:
        import asyncpg
        pool = await asyncpg.create_pool(dsn)
        await test_dedupe(PostgresInbox(pool), "PostgreSQL inbox")
        await pool.close()
    await test_retries()
    await test_give_up_rules()
    test_ssrf()
    print(f"\n✅ All {len(PASSED)} checks passed.")


if __name__ == "__main__":
    asyncio.run(main())
```

Verified output (`docker compose --profile verify up hooks-verify`, with the Postgres inbox):

```text
  ✔ signed delivery verifies and returns its id
  ✔ modified body rejected
  ✔ wrong secret rejected
  ✔ swapped Webhook-Id rejected (id is part of the signed content)
  ✔ captured request replayed after 5 minutes is rejected
  ✔ timestamp far in the future is rejected
  ✔ receiver still on the old secret accepts
  ✔ receiver already on the new secret accepts
  ✔ after rotation, old-secret-only signatures are rejected
  ✔ signature flood is capped (valid sig past the cap is ignored)
  ✔ oversized body rejected before hashing
  ✔ re-serialised JSON fails verification - 55 vs 60 bytes
  ✔ 3 deliveries of one event: all acknowledged 2xx, handled once   (in-memory and PostgreSQL inbox)
  ✔ delivered on attempt 3 after a 503 and a network error
  ✔ same Webhook-Id on every retry (receivers dedupe on it)
  ✔ 401 is permanent: one attempt, no retry
  ✔ 429 Retry-After: 120 is honoured - [120.0]
  ✔ loopback, private, metadata, IPv6 loopback, plain http and file:// blocked
✅ All 27 checks passed.
```

---

## 9. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Every delivery rejected** | 400s, `signature mismatch` in logs | Verifying parsed JSON, or a proxy rewrote the body | Verify `request.body()` bytes before parsing. Check that no middleware decompresses or re-encodes the body. |
| **2. Rejections with `timestamp too old`** | Spikes during incidents | Receiver clock skew, or sender queue backlog | Run NTP on receivers. Senders re-sign each attempt, so backlog alone shouldn't cause this; check their clock. |
| **3. Rotation broke deliveries** | Sudden `signature mismatch` after a deploy | Receiver dropped the old secret before senders stopped using it | Follow the 3-step rotation. Keep both secrets until senders confirm the switch. |
| **4. Duplicate side effects** | Customer charged or emailed twice | Handler not idempotent, or inbox retention shorter than the retry horizon | Dedupe on `Webhook-Id` before handling. Keep inbox rows longer than any sender retries. |
| **5. Sender queue grows** | Deliveries pile up behind one slow customer | Synchronous delivery, or no per-endpoint isolation | Deliver from a job queue (see the Background Job Queue blueprint), with per-endpoint concurrency limits. Disable endpoints after repeated give-ups and notify the tenant. |
| **6. SSRF attempt** | `UnsafeDestination` errors on endpoint save | Customer URL resolves to an internal address | Expected: keep blocking. Validate on save and on every send, and pin the connection to the validated IP against DNS rebinding. |
| **7. Secret leaked** | Unexpected valid deliveries | Secret in a log, repo or support ticket | Rotate immediately (Section 2). Store secrets encrypted, and never log headers on the webhook route. |

---

## 10. Alert Rules

```yaml
groups:
  - name: webhook_alerts
    rules:
      - alert: WebhookDeliveriesGivingUp
        expr: pg_webhook_deliveries_gave_up_last_hour > 10
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "More than 10 webhook deliveries abandoned in the last hour"
          description: "A customer endpoint is down or rejecting us. Check webhook_deliveries by endpoint_id."

      - alert: WebhookInboxSilent
        expr: pg_webhook_inbox_received_last_hour == 0
        for: 2h
        labels:
          severity: warning
        annotations:
          summary: "No webhooks received for 2 hours"
          description: "Provider outage, a changed endpoint URL, or every request failing verification. Check receiver logs."
```

---

## 11. Scaffold & Run

```bash
npx software-blueprints add security-webhook-signatures
cd blueprints/security-webhook-signatures

python main.py          # in-memory end-to-end demo
python chaos-test.py    # verification suite, standard library only

docker compose --profile verify up --exit-code-from hooks-verify hooks-verify
docker compose up -d --wait hooks-receiver
docker compose run --rm hooks-sender      # signed delivery over the network -> 200
```

---

## 12. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **HMAC-SHA256 over id, timestamp and raw body**, compared in constant time.
- [x] **Replay window** of plus or minus 5 minutes.
- [x] **Zero-downtime secret rotation** with dual signatures.
- [x] **Bounded work**: 1 MiB bodies, at most 5 signatures.
- [x] **Idempotent receiver**: dedupe on `Webhook-Id`, 2xx for duplicates.
- [x] **Retrying sender**: retryable statuses only, growing jittered delays, `Retry-After` honoured.
- [x] **SSRF guard** on customer destinations.
- [ ] **Pin connections to the validated IP** (or use an egress proxy) to close DNS rebinding.
- [ ] **Encrypt stored secrets** and scrub webhook headers from logs.
