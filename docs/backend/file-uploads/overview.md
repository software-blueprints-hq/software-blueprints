---
sidebar_position: 1
title: "File Uploads via Presigned URLs: Direct-to-S3, Policy Enforcement & Content Verification"
description: "Let clients upload straight to S3-compatible storage with presigned POST policies that make storage enforce size and type, verify magic bytes on completion, serve downloads as short-lived attachments, and clean up orphans. Python, boto3, Postgres, RustFS."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# File Uploads via Presigned URLs

<BlueprintVerificationBadge
  blueprintId="backend-file-uploads"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + boto3 + FastAPI + PostgreSQL 16 + RustFS 1.0.7 (S3 API)"
  dockerStatus="API + S3 storage + Postgres; browser-style upload, complete, download verified over HTTP"
  testSuite="Validation, sanitising, magic bytes, access, orphans + storage-side policy enforcement (23/23)"
  ciStatus="Passing"
/>

Avatars, invoices, CSV imports, attachments: almost every product accepts files, and the naive version (stream the upload through your API to disk or S3) causes real trouble:

1. **API servers carrying file bytes**: a 50 MB upload ties up a worker for the whole transfer, hits request timeouts and body limits, and costs bandwidth twice.
2. **Trusting the client**: the browser says `image/png` and the file is HTML with a script. Serve it back inline and you have stored XSS on your own domain.
3. **User input in storage keys**: `../../` in a filename, keys that collide across tenants, or names that leak personal data in URLs.
4. **Unbounded uploads**: no size limit enforced where the bytes actually land.
5. **Permanent public URLs**: links that work forever and can be shared without authorisation.
6. **Orphans**: uploads that were started and never finished, kept and paid for indefinitely.

This blueprint keeps file bytes out of your API entirely. The API issues a **presigned POST** whose policy makes the **storage itself** enforce size, type and expiry. The client uploads directly. On completion, the API checks what actually arrived, including the **magic bytes**, and only then marks the file ready. Downloads are short-lived presigned links that force `attachment`.

---

## 1. Architecture

```mermaid
sequenceDiagram
    participant C as Client (browser / app)
    participant A as Upload API
    participant DB as Postgres (uploads)
    participant S as S3-compatible storage

    C->>A: POST /uploads {filename, content_type, size}
    A->>A: allowlist type, per-type size limit
    A->>DB: INSERT status=pending, key=tenant/yyyy/mm/uuid
    A-->>C: presigned POST: url + fields (policy: exact type, 1..size bytes, 5 min)
    C->>S: multipart POST directly (API never sees the bytes)
    S-->>C: 204, or 400/403 if the policy is violated
    C->>A: POST /uploads/{id}/complete
    A->>S: HEAD (size, type) + first 512 bytes (magic)
    alt matches
        A->>DB: status=ready (enqueue malware scan)
    else mismatch
        A->>S: DELETE object
        A->>DB: status=rejected + reason
    end
    C->>A: GET /uploads/{id}/download
    A-->>C: presigned GET, 60 s, Content-Disposition: attachment
```

---

## 2. Architectural Decision Record (ADR-024)

### Options considered
1. **Proxy uploads through the API**: simple, and the API sees every byte, but it ties up workers, hits timeouts and limits, and pays bandwidth twice.
2. **Presigned PUT URLs**: direct upload, but a PUT URL can't enforce a maximum size, so the client can send any length.
3. **Presigned POST with a policy (this blueprint)**: direct upload, and the storage enforces exact Content-Type, a byte range and expiry before accepting anything.
4. **Resumable/multipart for very large files (tus, S3 multipart)**: needed above ~100 MB. Out of scope here, but the completion and verification design carries over.

### Decision
* **The storage enforces the policy**: `["content-length-range", 1, declared_size]`, an exact `Content-Type`, and a 5-minute expiry. Verified against real storage in scenario 7.
* **Keys are generated, never user input**: `tenant/yyyy/mm/uuid`. The original filename is sanitised and kept only for `Content-Disposition`.
* **Completion verifies reality**: the object exists, its size equals the declared size, its stored type matches, and the first bytes match the type's signature. HTML posing as PNG or SVG posing as CSV is **deleted**.
* **Downloads are attachments**: 60-second presigned GET with `Content-Disposition: attachment` and our own `Content-Type`. Nothing user-uploaded is ever rendered inline from your origin.
* **Not found means not found**: another user's upload id returns 404, not 403, so ids can't be probed.
* **Orphans expire**: pending uploads older than 24 h are deleted. Pair this with a bucket lifecycle rule as a backstop.

---

## 3. Capacity & Sizing

```text
API cost per upload   = 2 small JSON requests (create + complete) + 1 HEAD + 1 ranged GET (512 bytes)
Bandwidth through API = 0 bytes of file content
Storage               = ready files + pending uploads up to 24 h + rejected objects (deleted immediately)
Presigned URL validity: upload 5 min, download 60 s (raise for slow mobile networks, never to days)
```

| Uploads per day | API requests | API bandwidth (proxy design, 5 MB average) | API bandwidth (this design) |
| :--- | :--- | :--- | :--- |
| 10,000 | 20,000 | ~50 GB in + out | ~20 MB of JSON |
| 1,000,000 | 2,000,000 | ~5 TB | ~2 GB of JSON |

---

## 4. Project Structure

```text
blueprints/backend-file-uploads/
├── main.py              # policy, sniffing, sanitising, S3Storage (boto3), UploadService, FakeS3, FastAPI app
├── schema.sql           # uploads table: status machine, owner index, pending index
├── requirements.txt     # boto3, psycopg, fastapi, uvicorn
├── docker-compose.yml   # RustFS (S3 API), Postgres, API, verification job
├── chaos-test.py        # offline checks (standard library) + real-storage scenarios
└── README.md
```

---

## 5. Production Implementation (`main.py`)

```python
#!/usr/bin/env python3
"""
File uploads via presigned URLs: clients upload straight to S3-compatible storage, never through your API.

Flow:
  1. POST /uploads            API validates type and size, records a pending upload, returns a
                               presigned POST whose POLICY makes S3 itself enforce size and type
  2. client -> S3             browser/mobile uploads the bytes directly (no API bandwidth, no timeouts)
  3. POST /uploads/{id}/complete
                               API checks the object really exists, its size, and its MAGIC BYTES
                               (the declared Content-Type is a claim, not a fact), then marks it ready
  4. GET /uploads/{id}/download
                               short-lived presigned GET, forced to download as an attachment
  5. cleanup                   pending uploads never completed are deleted after 24 h

Security rules baked in:
  * object keys never contain user input (tenant/yyyy/mm/uuid); the original name is metadata only
  * the browser never decides the Content-Type served back: downloads are attachments with our type
  * a file whose bytes don't match its declared type is deleted, not "fixed"

Usage:
  python main.py            # offline demo with an in-memory S3 fake (standard library only)
  python main.py serve      # FastAPI service (boto3, fastapi, uvicorn, asyncpg; see docker-compose.yml)
"""

import json
import os
import re
import time
import unicodedata
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Protocol
from urllib.parse import quote

# ============================================================================
# 1. Policy
# ============================================================================
ALLOWED_TYPES: dict[str, int] = {          # content type -> max bytes
    "image/png": 10 * 1024 * 1024,
    "image/jpeg": 10 * 1024 * 1024,
    "application/pdf": 25 * 1024 * 1024,
    "text/csv": 50 * 1024 * 1024,
}
UPLOAD_URL_TTL = 300                       # seconds a presigned POST stays valid
DOWNLOAD_URL_TTL = 60
ORPHAN_AFTER_SECONDS = 24 * 3600

MAGIC: dict[str, list[bytes]] = {
    "image/png": [b"\x89PNG\r\n\x1a\n"],
    "image/jpeg": [b"\xff\xd8\xff"],
    "application/pdf": [b"%PDF-"],
}


class UploadError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def sniff_matches(content_type: str, head: bytes) -> bool:
    """Check the first bytes of the stored object against the declared type."""
    if content_type in MAGIC:
        return any(head.startswith(sig) for sig in MAGIC[content_type])
    if content_type == "text/csv":
        if b"\x00" in head:
            return False
        try:
            text = head.decode("utf-8")
        except UnicodeDecodeError:
            return False
        return not re.match(r"\s*<", text)          # reject HTML/SVG/XML pretending to be CSV
    return False


def safe_filename(name: str, max_len: int = 120) -> str:
    """Keep a human-friendly name for Content-Disposition. Never used as a storage key."""
    name = unicodedata.normalize("NFKC", name).replace("\\", "/").split("/")[-1]
    name = re.sub(r"[\x00-\x1f\x7f\"';]", "", name).strip(" .")
    stem, dot, ext = name.rpartition(".")
    if not dot:
        stem, ext = name, ""
    stem = stem[: max_len - len(ext) - 1] or "file"
    return f"{stem}.{ext}" if ext else stem


def content_disposition(filename: str) -> str:
    ascii_name = filename.encode("ascii", "ignore").decode() or "download"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"


# ============================================================================
# 2. Storage and metadata contracts
# ============================================================================
class Storage(Protocol):
    def presign_post(self, key: str, content_type: str, max_bytes: int, ttl: int) -> dict: ...
    def head(self, key: str) -> dict | None: ...           # {"size": int, "content_type": str} or None
    def read_head(self, key: str, n: int = 512) -> bytes: ...
    def delete(self, key: str) -> None: ...
    def presign_get(self, key: str, filename: str, content_type: str, ttl: int) -> str: ...


@dataclass
class Upload:
    id: str
    tenant_id: str
    owner_id: str
    key: str
    filename: str
    content_type: str
    declared_size: int
    status: str = "pending"            # pending | ready | rejected | expired
    reason: str | None = None
    created_at: float = field(default_factory=time.time)


class MetadataStore(Protocol):
    def insert(self, u: Upload) -> None: ...
    def get(self, upload_id: str) -> Upload | None: ...
    def update(self, u: Upload) -> None: ...
    def pending_older_than(self, cutoff: float) -> list[Upload]: ...


class InMemoryMetadata:
    def __init__(self) -> None:
        self.rows: dict[str, Upload] = {}

    def insert(self, u):
        self.rows[u.id] = u

    def get(self, upload_id):
        return self.rows.get(upload_id)

    def update(self, u):
        self.rows[u.id] = u

    def pending_older_than(self, cutoff):
        return [u for u in self.rows.values() if u.status == "pending" and u.created_at < cutoff]


class PostgresMetadata:
    """Synchronous psycopg-style API kept tiny; see schema.sql. Uses a DB-API connection."""

    COLS = "id, tenant_id, owner_id, key, filename, content_type, declared_size, status, reason, created_at"

    def __init__(self, conn) -> None:
        self.conn = conn

    def _row(self, r) -> Upload:
        return Upload(str(r[0]), r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9].timestamp())

    def insert(self, u):
        with self.conn.cursor() as cur:
            cur.execute(f"INSERT INTO uploads ({self.COLS}) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                        (u.id, u.tenant_id, u.owner_id, u.key, u.filename, u.content_type, u.declared_size,
                         u.status, u.reason, datetime.fromtimestamp(u.created_at, timezone.utc)))
        self.conn.commit()

    def get(self, upload_id):
        with self.conn.cursor() as cur:
            cur.execute(f"SELECT {self.COLS} FROM uploads WHERE id = %s", (upload_id,))
            r = cur.fetchone()
        return self._row(r) if r else None

    def update(self, u):
        with self.conn.cursor() as cur:
            cur.execute("UPDATE uploads SET status = %s, reason = %s, updated_at = now() WHERE id = %s",
                        (u.status, u.reason, u.id))
        self.conn.commit()

    def pending_older_than(self, cutoff):
        with self.conn.cursor() as cur:
            cur.execute(f"SELECT {self.COLS} FROM uploads WHERE status = 'pending' AND created_at < %s",
                        (datetime.fromtimestamp(cutoff, timezone.utc),))
            return [self._row(r) for r in cur.fetchall()]


class S3Storage:
    """boto3 against AWS S3 or any S3-compatible store (MinIO, R2, GCS interop)."""

    def __init__(self, bucket: str, endpoint_url: str | None = None, public_endpoint_url: str | None = None) -> None:
        import boto3
        from botocore.config import Config
        cfg = Config(signature_version="s3v4", s3={"addressing_style": "path"})
        self.bucket = bucket
        self.s3 = boto3.client("s3", endpoint_url=endpoint_url, config=cfg)
        # Presigned URLs must use the hostname clients can reach (often different from the internal one).
        self.signer = boto3.client("s3", endpoint_url=public_endpoint_url or endpoint_url, config=cfg)

    def ensure_bucket(self) -> None:
        """Create the bucket if missing (local/dev). In production, provision it with Terraform."""
        from botocore.exceptions import ClientError
        try:
            self.s3.head_bucket(Bucket=self.bucket)
        except ClientError:
            self.s3.create_bucket(Bucket=self.bucket)

    def presign_post(self, key, content_type, max_bytes, ttl):
        return self.signer.generate_presigned_post(
            self.bucket, key,
            Fields={"Content-Type": content_type},
            Conditions=[{"Content-Type": content_type}, ["content-length-range", 1, max_bytes]],
            ExpiresIn=ttl)

    def head(self, key):
        from botocore.exceptions import ClientError
        try:
            r = self.s3.head_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response["Error"]["Code"] in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return {"size": r["ContentLength"], "content_type": r.get("ContentType", "")}

    def read_head(self, key, n=512):
        r = self.s3.get_object(Bucket=self.bucket, Key=key, Range=f"bytes=0-{n - 1}")
        return r["Body"].read()

    def delete(self, key):
        self.s3.delete_object(Bucket=self.bucket, Key=key)

    def presign_get(self, key, filename, content_type, ttl):
        return self.signer.generate_presigned_url("get_object", Params={
            "Bucket": self.bucket, "Key": key,
            "ResponseContentDisposition": content_disposition(filename),
            "ResponseContentType": content_type}, ExpiresIn=ttl)


# ============================================================================
# 3. Service
# ============================================================================
class UploadService:
    def __init__(self, storage: Storage, meta: MetadataStore, clock=time.time) -> None:
        self.storage, self.meta, self.clock = storage, meta, clock

    def create(self, tenant_id: str, owner_id: str, filename: str, content_type: str, size: int) -> dict:
        if content_type not in ALLOWED_TYPES:
            raise UploadError(415, f"content type {content_type!r} is not allowed")
        if size <= 0 or size > ALLOWED_TYPES[content_type]:
            raise UploadError(413, f"size must be between 1 and {ALLOWED_TYPES[content_type]} bytes")
        now = datetime.fromtimestamp(self.clock(), timezone.utc)
        upload_id = str(uuid.uuid4())
        key = f"{tenant_id}/{now:%Y/%m}/{upload_id}"          # no user input in the key
        u = Upload(upload_id, tenant_id, owner_id, key, safe_filename(filename), content_type, size,
                   created_at=self.clock())
        self.meta.insert(u)
        post = self.storage.presign_post(key, content_type, size, UPLOAD_URL_TTL)  # S3 enforces the declared size
        return {"upload_id": upload_id, "upload": post, "expires_in": UPLOAD_URL_TTL}

    def complete(self, upload_id: str, owner_id: str) -> Upload:
        u = self._owned(upload_id, owner_id)
        if u.status != "pending":
            return u                                          # idempotent: completing twice is fine
        obj = self.storage.head(u.key)
        if obj is None:
            raise UploadError(409, "nothing was uploaded for this upload id yet")
        reason = None
        if obj["size"] != u.declared_size:
            reason = f"size {obj['size']} does not match declared {u.declared_size}"
        elif obj["content_type"] != u.content_type:
            reason = f"stored content type {obj['content_type']!r} does not match {u.content_type!r}"
        elif not sniff_matches(u.content_type, self.storage.read_head(u.key)):
            reason = f"file contents are not {u.content_type}"
        if reason:
            self.storage.delete(u.key)
            u.status, u.reason = "rejected", reason
        else:
            u.status = "ready"                                # production: enqueue a malware scan here
        self.meta.update(u)
        return u

    def download_url(self, upload_id: str, owner_id: str) -> str:
        u = self._owned(upload_id, owner_id)
        if u.status != "ready":
            raise UploadError(409, f"upload is {u.status}")
        return self.storage.presign_get(u.key, u.filename, u.content_type, DOWNLOAD_URL_TTL)

    def cleanup_orphans(self) -> int:
        expired = self.meta.pending_older_than(self.clock() - ORPHAN_AFTER_SECONDS)
        for u in expired:
            self.storage.delete(u.key)                        # deleting a missing key is a no-op on S3
            u.status, u.reason = "expired", "never completed"
            self.meta.update(u)
        return len(expired)

    def _owned(self, upload_id: str, owner_id: str) -> Upload:
        u = self.meta.get(upload_id)
        if u is None or u.owner_id != owner_id:
            raise UploadError(404, "upload not found")        # same answer for "not yours": no id probing
        return u


# ============================================================================
# 4. In-memory S3 fake (enforces the same POST policy conditions S3 does)
# ============================================================================
class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.policies: dict[str, dict] = {}

    def presign_post(self, key, content_type, max_bytes, ttl):
        self.policies[key] = {"content_type": content_type, "max": max_bytes, "expires": time.time() + ttl}
        return {"url": "https://fake-s3.local/bucket", "fields": {"key": key, "Content-Type": content_type}}

    def client_upload(self, key: str, data: bytes, content_type: str) -> int:
        """What S3 does when the browser posts the form: returns the HTTP status."""
        p = self.policies.get(key)
        if p is None or time.time() > p["expires"]:
            return 403
        if content_type != p["content_type"] or not 1 <= len(data) <= p["max"]:
            return 403
        self.objects[key] = (data, content_type)
        return 204

    def head(self, key):
        o = self.objects.get(key)
        return {"size": len(o[0]), "content_type": o[1]} if o else None

    def read_head(self, key, n=512):
        return self.objects[key][0][:n]

    def delete(self, key):
        self.objects.pop(key, None)

    def presign_get(self, key, filename, content_type, ttl):
        return f"https://fake-s3.local/bucket/{key}?response-content-disposition={quote(content_disposition(filename))}"


# ============================================================================
# 5. HTTP API (FastAPI) and entrypoints
# ============================================================================
def build_app():
    import psycopg
    from fastapi import FastAPI, Header, HTTPException
    from pydantic import BaseModel, Field

    class CreateIn(BaseModel):
        filename: str = Field(min_length=1, max_length=255)
        content_type: str
        size: int = Field(gt=0)

    storage = S3Storage(os.environ["S3_BUCKET"], os.getenv("S3_ENDPOINT_URL"), os.getenv("S3_PUBLIC_ENDPOINT_URL"))
    storage.ensure_bucket()
    service = UploadService(storage, PostgresMetadata(psycopg.connect(os.environ["DATABASE_URL"])))
    app = FastAPI(title="Uploads")

    def call(fn, *args):
        try:
            return fn(*args)
        except UploadError as e:
            raise HTTPException(e.status, str(e))

    # X-Tenant-Id / X-User-Id come from your auth layer (gateway or middleware), never from the client.
    @app.post("/uploads", status_code=201)
    def create(body: CreateIn, x_tenant_id: str = Header(), x_user_id: str = Header()):
        return call(service.create, x_tenant_id, x_user_id, body.filename, body.content_type, body.size)

    @app.post("/uploads/{upload_id}/complete")
    def complete(upload_id: str, x_user_id: str = Header()):
        u = call(service.complete, upload_id, x_user_id)
        return {"upload_id": u.id, "status": u.status, "reason": u.reason}

    @app.get("/uploads/{upload_id}/download")
    def download(upload_id: str, x_user_id: str = Header()):
        return {"url": call(service.download_url, upload_id, x_user_id), "expires_in": DOWNLOAD_URL_TTL}

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    return app


def demo() -> None:
    s3 = FakeS3()
    svc = UploadService(s3, InMemoryMetadata())
    png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 100
    good = svc.create("acme", "u1", "../../Q3 report \"final\".png", "image/png", len(png))
    s3.client_upload(good["upload"]["fields"]["key"], png, "image/png")
    evil_bytes = b"<html><script>alert(1)</script></html>"
    evil = svc.create("acme", "u1", "avatar.png", "image/png", len(evil_bytes))
    s3.client_upload(evil["upload"]["fields"]["key"], evil_bytes, "image/png")
    print(json.dumps({
        "good": svc.complete(good["upload_id"], "u1").status,
        "good_key": good["upload"]["fields"]["key"],
        "good_filename": svc.meta.get(good["upload_id"]).filename,
        "evil": svc.complete(evil["upload_id"], "u1").reason,
        "download": svc.download_url(good["upload_id"], "u1")[:90] + "...",
    }, indent=2))


def main() -> None:
    import sys
    if len(sys.argv) > 1 and sys.argv[1] == "serve":
        import uvicorn
        uvicorn.run(build_app(), host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
    else:
        demo()


if __name__ == "__main__":
    main()
```

```text title="requirements.txt"
boto3>=1.35,<2
psycopg[binary]>=3.2,<4
fastapi>=0.115,<1
uvicorn>=0.32,<1
```

### Browser side

```javascript
// 1. ask the API for an upload form
const res = await fetch('/uploads', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ filename: file.name, content_type: file.type, size: file.size }) });
const { upload_id, upload } = await res.json();
// 2. post the file straight to storage; the file field must come last
const form = new FormData();
Object.entries(upload.fields).forEach(([k, v]) => form.append(k, v));
form.append('file', file);
const s3 = await fetch(upload.url, { method: 'POST', body: form });   // 204 on success
// 3. tell the API it's done
await fetch(`/uploads/${upload_id}/complete`, { method: 'POST' });
```

Configure CORS on the bucket to allow `POST` from your web origin only.

---

## 6. Database Schema (`schema.sql`)

```sql
-- Upload metadata. The bytes live in object storage; this table is the source of truth for state.
CREATE TABLE uploads (
    id             UUID        PRIMARY KEY,
    tenant_id      TEXT        NOT NULL,
    owner_id       TEXT        NOT NULL,
    key            TEXT        NOT NULL UNIQUE,          -- tenant/yyyy/mm/uuid: never user input
    filename       TEXT        NOT NULL,                 -- sanitised display name, for Content-Disposition only
    content_type   TEXT        NOT NULL,
    declared_size  BIGINT      NOT NULL CHECK (declared_size > 0),
    status         TEXT        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'ready', 'rejected', 'expired')),
    reason         TEXT,                                 -- why it was rejected or expired
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_uploads_owner ON uploads (tenant_id, owner_id, created_at DESC);
-- Orphan cleanup scans only pending rows
CREATE INDEX idx_uploads_pending ON uploads (created_at) WHERE status = 'pending';

-- Storage per tenant (for quotas and billing):
-- SELECT tenant_id, count(*) AS files, pg_size_pretty(sum(declared_size)) AS bytes
-- FROM uploads WHERE status = 'ready' GROUP BY tenant_id ORDER BY sum(declared_size) DESC;
```

---

## 7. Docker Compose Stack

RustFS provides a local S3 API. MinIO's community images are no longer published on Docker Hub. In production, point `S3_ENDPOINT_URL` at AWS S3 (or leave it unset), Cloudflare R2, or GCS interoperability.

```yaml
services:
  # S3-compatible object storage (RustFS). Swap for AWS S3, R2 or GCS by changing S3_ENDPOINT_URL.
  uploads-s3:
    image: rustfs/rustfs:1.0.7
    container_name: uploads-s3
    command: ["/data"]
    ports:
      - "9000:9000"
    environment:
      RUSTFS_ACCESS_KEY: uploads-dev           # dev credentials only
      RUSTFS_SECRET_KEY: uploads-dev-secret
    volumes:
      - s3data:/data

  uploads-postgres:
    image: postgres:16-alpine
    container_name: uploads-postgres
    environment:
      POSTGRES_USER: uploads
      POSTGRES_PASSWORD: uploads
      POSTGRES_DB: uploads
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U uploads -d uploads"]
      interval: 5s
      timeout: 3s
      retries: 10

  uploads-api:
    image: python:3.12-slim
    container_name: uploads-api
    working_dir: /app
    ports:
      - "8000:8000"
    environment: &app-env
      DATABASE_URL: postgresql://uploads:uploads@uploads-postgres:5432/uploads
      S3_BUCKET: uploads
      S3_ENDPOINT_URL: http://uploads-s3:9000
      # Presigned URLs must point at a host the CLIENT can reach:
      S3_PUBLIC_ENDPOINT_URL: http://localhost:9000
      AWS_ACCESS_KEY_ID: uploads-dev
      AWS_SECRET_ACCESS_KEY: uploads-dev-secret
      AWS_DEFAULT_REGION: us-east-1
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q -r requirements.txt && exec python main.py serve"
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://localhost:8000/healthz')"]
      interval: 5s
      timeout: 3s
      retries: 30
    depends_on:
      uploads-postgres:
        condition: service_healthy
      uploads-s3:
        condition: service_started

  # Verification suite with real storage: docker compose --profile verify up uploads-verify
  uploads-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      <<: *app-env
      S3_PUBLIC_ENDPOINT_URL: http://uploads-s3:9000
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q -r requirements.txt && python chaos-test.py"
    depends_on:
      uploads-postgres:
        condition: service_healthy
      uploads-s3:
        condition: service_started

volumes:
  s3data:
```

---

## 8. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for presigned-URL uploads.

Offline (standard library, in-memory S3 fake):
   1. Type allowlist and per-type size limits
   2. Storage keys contain no user input; display filenames are sanitised
   3. Completion rejects (and deletes) files whose bytes don't match the declared type or size
   4. Completion is idempotent; downloads need status=ready and the owner; others get 404
   5. Orphaned pending uploads are cleaned up

With S3_ENDPOINT_URL (RustFS, MinIO or AWS S3) and DATABASE_URL (Postgres), real HTTP:
   6. Full flow: presigned POST upload, complete, presigned GET returns the same bytes as an attachment
   7. The storage itself rejects a larger file than declared, a different Content-Type, and an expired form
   8. A disguised file is deleted from real storage; expired download links stop working

Usage:
  python chaos-test.py
  S3_ENDPOINT_URL=http://localhost:9000 S3_BUCKET=uploads AWS_ACCESS_KEY_ID=uploads-dev AWS_SECRET_ACCESS_KEY=uploads-dev-secret \
  DATABASE_URL=postgresql://uploads:uploads@localhost:5432/uploads python chaos-test.py
"""

import os
import time
import urllib.error
import urllib.request
import uuid

import main
from main import FakeS3, InMemoryMetadata, UploadError, UploadService, safe_filename

PASSED: list[str] = []
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 1000
PDF = b"%PDF-1.7\n" + b"x" * 500


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def status_of(fn) -> int:
    try:
        fn()
        return 200
    except UploadError as e:
        return e.status


def offline():
    s3, meta = FakeS3(), InMemoryMetadata()
    svc = UploadService(s3, meta)

    print("\n▶ 1. Validation before any URL is issued")
    check("disallowed type -> 415", status_of(lambda: svc.create("t", "u", "x.exe", "application/x-msdownload", 10)) == 415)
    check("over the per-type limit -> 413", status_of(lambda: svc.create("t", "u", "big.png", "image/png", 11 * 1024 * 1024)) == 413)
    check("zero bytes -> 413", status_of(lambda: svc.create("t", "u", "empty.csv", "text/csv", 0)) == 413)

    print("\n▶ 2. Keys and filenames")
    r = svc.create("acme", "u1", "../../etc/passwd.png", "image/png", len(PNG))
    key = r["upload"]["fields"]["key"]
    check("key is tenant/yyyy/mm/uuid with no user input", key.startswith("acme/") and "passwd" not in key and ".." not in key, key)
    cases = {"../../etc/passwd.png": "passwd.png", 'q3 "final";.pdf': "q3 final.pdf", "C:\\Users\\a\\cv.pdf": "cv.pdf",
             "\x00\x1fbad\x7f.csv": "bad.csv", "...": "file", "ﬁle.png": "file.png"}
    check("display filenames sanitised", all(safe_filename(k) == v for k, v in cases.items()),
          str({k: safe_filename(k) for k, v in cases.items() if safe_filename(k) != v}))

    print("\n▶ 3. Completion verifies the stored bytes")
    def upload(name, ctype, data, declared=None):
        res = svc.create("acme", "u1", name, ctype, declared or len(data))
        s3.client_upload(res["upload"]["fields"]["key"], data, ctype)
        return res["upload_id"], res["upload"]["fields"]["key"]

    good, _ = upload("logo.png", "image/png", PNG)
    check("real PNG -> ready", svc.complete(good, "u1").status == "ready")
    html_id, html_key = upload("avatar.png", "image/png", b"<html><script>alert(1)</script></html>")
    u = svc.complete(html_id, "u1")
    check("HTML posing as PNG -> rejected and deleted", u.status == "rejected" and s3.head(html_key) is None, u.reason)
    svg_id, _ = upload("data.csv", "text/csv", b"<svg onload=alert(1)>")
    check("SVG posing as CSV -> rejected", svc.complete(svg_id, "u1").status == "rejected")
    small_id, _ = upload("doc.pdf", "application/pdf", PDF, declared=len(PDF) + 100)
    check("size differs from declared -> rejected", "does not match declared" in (svc.complete(small_id, "u1").reason or ""))
    missing = svc.create("acme", "u1", "later.pdf", "application/pdf", 100)["upload_id"]
    check("complete before uploading -> 409", status_of(lambda: svc.complete(missing, "u1")) == 409)

    print("\n▶ 4. Idempotency and access")
    check("completing twice returns the same result", svc.complete(good, "u1").status == "ready")
    check("another user gets 404 (not 403: no id probing)", status_of(lambda: svc.download_url(good, "u2")) == 404)
    check("rejected upload can't be downloaded", status_of(lambda: svc.download_url(html_id, "u1")) == 409)
    check("download link forces attachment", "attachment" in __import__("urllib.parse").parse.unquote(svc.download_url(good, "u1")))

    print("\n▶ 5. Orphan cleanup")
    clock = [time.time()]
    svc2 = UploadService(s3, meta, clock=lambda: clock[0])
    orphan = svc2.create("acme", "u1", "abandoned.png", "image/png", len(PNG))
    s3.client_upload(orphan["upload"]["fields"]["key"], PNG, "image/png")
    clock[0] += main.ORPHAN_AFTER_SECONDS + 1
    n = svc2.cleanup_orphans()
    check("pending uploads older than 24 h are deleted and expired",
          n >= 1 and meta.get(orphan["upload_id"]).status == "expired" and s3.head(orphan["upload"]["fields"]["key"]) is None)


# ---------------------------------------------------------------- live S3 + Postgres
def multipart_post(url: str, fields: dict, data: bytes, content_type: str) -> int:
    boundary = uuid.uuid4().hex
    parts = []
    for k, v in {**fields, "Content-Type": content_type}.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="f"\r\n'
                 f"Content-Type: {content_type}\r\n\r\n".encode() + data + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    req = urllib.request.Request(url, data=b"".join(parts), method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def http_get(url: str):
    try:
        with urllib.request.urlopen(url) as r:
            return r.status, r.read(), {k.lower(): v for k, v in r.headers.items()}   # header names are case-insensitive
    except urllib.error.HTTPError as e:
        return e.code, b"", {}


def live():
    import psycopg
    storage = main.S3Storage(os.environ["S3_BUCKET"], os.environ["S3_ENDPOINT_URL"])
    storage.ensure_bucket()
    meta = main.PostgresMetadata(psycopg.connect(os.environ["DATABASE_URL"]))
    svc = UploadService(storage, meta)
    tenant = f"t{uuid.uuid4().hex[:6]}"

    print("\n▶ 6. Full flow against real storage")
    r = svc.create(tenant, "u1", "Quarterly report.pdf", "application/pdf", len(PDF))
    code = multipart_post(r["upload"]["url"], r["upload"]["fields"], PDF, "application/pdf")
    u = svc.complete(r["upload_id"], "u1")
    status, body, headers = http_get(svc.download_url(r["upload_id"], "u1"))
    check("browser-style POST accepted by storage", code == 204, f"HTTP {code}")
    check("completed as ready, persisted in Postgres", u.status == "ready" and meta.get(r["upload_id"]).status == "ready")
    check("presigned GET returns the same bytes as an attachment",
          status == 200 and body == PDF and headers.get("content-disposition", "").startswith("attachment"),
          f"HTTP {status}, {len(body)}/{len(PDF)} bytes, {headers.get('content-disposition', '')}")

    print("\n▶ 7. Storage enforces the policy (not just our API)")
    r = svc.create(tenant, "u1", "small.png", "image/png", 100)
    code = multipart_post(r["upload"]["url"], r["upload"]["fields"], PNG, "image/png")     # 1,008 bytes > 100
    check("larger file than declared rejected by storage", code in (400, 403), f"HTTP {code}")
    r = svc.create(tenant, "u1", "pic.png", "image/png", len(PNG))
    code = multipart_post(r["upload"]["url"], r["upload"]["fields"] | {"Content-Type": "text/html"}, PNG, "text/html")
    check("different Content-Type rejected by storage", code in (400, 403), f"HTTP {code}")
    main.UPLOAD_URL_TTL = 1
    r = svc.create(tenant, "u1", "late.png", "image/png", len(PNG))
    main.UPLOAD_URL_TTL = 300
    time.sleep(2.5)
    code = multipart_post(r["upload"]["url"], r["upload"]["fields"], PNG, "image/png")
    check("expired upload form rejected by storage", code == 403, f"HTTP {code}")

    print("\n▶ 8. Disguised files and expired links")
    evil = b"<html><script>steal()</script></html>"
    r = svc.create(tenant, "u1", "photo.png", "image/png", len(evil))
    multipart_post(r["upload"]["url"], r["upload"]["fields"], evil, "image/png")
    key = r["upload"]["fields"]["key"]
    existed = storage.head(key) is not None
    u = svc.complete(r["upload_id"], "u1")
    check("HTML uploaded as image/png is rejected and deleted from storage",
          existed and u.status == "rejected" and storage.head(key) is None, u.reason)
    ok = svc.create(tenant, "u1", "logo.png", "image/png", len(PNG))
    multipart_post(ok["upload"]["url"], ok["upload"]["fields"], PNG, "image/png")
    svc.complete(ok["upload_id"], "u1")
    main.DOWNLOAD_URL_TTL = 1
    link = svc.download_url(ok["upload_id"], "u1")
    main.DOWNLOAD_URL_TTL = 60
    time.sleep(2.5)
    check("expired download link returns 403", http_get(link)[0] == 403)


if __name__ == "__main__":
    live_mode = bool(os.getenv("S3_ENDPOINT_URL") and os.getenv("DATABASE_URL"))
    print(f"🧪 Presigned upload verification suite ({'offline + S3-compatible storage + Postgres' if live_mode else 'offline only'})")
    offline()
    if live_mode:
        live()
    else:
        print("\n(scenarios 6-8 need S3_ENDPOINT_URL and DATABASE_URL: docker compose --profile verify up uploads-verify)")
    print(f"\n✅ All {len(PASSED)} checks passed.")
```

Verified output against RustFS 1.0.7 + PostgreSQL 16 (`docker compose --profile verify up uploads-verify`), scenarios 6–8:

```text
  ✔ browser-style POST accepted by storage - HTTP 204
  ✔ completed as ready, persisted in Postgres
  ✔ presigned GET returns the same bytes as an attachment - HTTP 200, 509/509 bytes, attachment; filename="Quarterly report.pdf"; ...
  ✔ larger file than declared rejected by storage - HTTP 400
  ✔ different Content-Type rejected by storage - HTTP 400
  ✔ expired upload form rejected by storage - HTTP 403
  ✔ HTML uploaded as image/png is rejected and deleted from storage - file contents are not image/png
  ✔ expired download link returns 403
✅ All 23 checks passed.
```

---

## 9. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Browser upload blocked** | CORS error in the console | Bucket CORS doesn't allow your origin | Add a CORS rule for `POST` from your exact origin. Never use `*` with credentials. |
| **2. Presigned URL unreachable** | Client can't connect to storage | URL signed with an internal hostname | Sign with the public endpoint (`S3_PUBLIC_ENDPOINT_URL`). The signature covers the host. |
| **3. `SignatureDoesNotMatch`** | 403 on every upload | Clock skew, or the client changed a signed field | Sync clocks (NTP). Send fields exactly as returned, with the file field last. |
| **4. Legitimate files rejected** | `file contents are not image/jpeg` | Unusual encoder, or the client mislabelled the type | Inspect the rejected reason. Extend `MAGIC` only with a real signature, never by skipping the check. |
| **5. Malware stored** | Scanner flags a ready file | Magic bytes don't detect malicious content | Treat `ready` as "well-formed", not "safe". Enqueue a scan (ClamAV, a cloud scanner) and only serve after it passes, for risky types. |
| **6. Storage cost creeping up** | Bucket grows faster than ready files | Orphaned pending uploads | Run `cleanup_orphans()` hourly. Add a lifecycle rule that deletes objects with no metadata row after 2 days. |
| **7. Shared download links** | Files reachable by others | Long URL lifetimes | Keep download TTL short (60 s), and authorise on every `/download` call. |

---

## 10. Alert Rules

Export these from your API metrics (or with postgres_exporter queries over `uploads`):

```yaml
groups:
  - name: upload_alerts
    rules:
      - alert: UploadRejectionSpike
        expr: sum(rate(uploads_completed_total{status="rejected"}[15m])) / sum(rate(uploads_completed_total[15m])) > 0.05
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "More than 5% of completed uploads are rejected"
          description: "A client is sending mislabelled files, or someone is probing with disguised content. Check the reasons."

      - alert: UploadOrphansAccumulating
        expr: uploads_pending_older_than_1h > 1000
        for: 30m
        labels:
          severity: warning
        annotations:
          summary: "Over 1,000 uploads pending for more than an hour"
          description: "Clients aren't calling /complete (a frontend bug), or the cleanup job isn't running."
```

---

## 11. Scaffold & Run

```bash
npx software-blueprints add backend-file-uploads
cd blueprints/backend-file-uploads

python main.py           # offline demo (in-memory S3 fake)
python chaos-test.py     # offline checks

docker compose --profile verify up --exit-code-from uploads-verify uploads-verify
docker compose up -d --wait uploads-api
curl -s -X POST localhost:8000/uploads -H 'Content-Type: application/json' \
  -H 'X-Tenant-Id: acme' -H 'X-User-Id: u1' \
  -d '{"filename":"logo.png","content_type":"image/png","size":2048}'
```

---

## 12. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **No file bytes through the API**: direct-to-storage presigned POST.
- [x] **Storage-enforced policy**: exact type, size range, 5-minute expiry.
- [x] **Generated keys**, with sanitised display names.
- [x] **Magic-byte verification**, deleting disguised files.
- [x] **Short-lived attachment downloads**, owner-checked, 404 for others.
- [x] **Orphan cleanup** of pending uploads.
- [ ] **Malware scanning** before serving risky types.
- [ ] **Bucket hardening**: block public access, CORS for your origin only, lifecycle rule for stray objects, encryption at rest.
