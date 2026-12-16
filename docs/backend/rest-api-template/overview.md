---
sidebar_position: 1
title: "Production REST API Template: Problem Details, Cursor Pagination, Idempotency & ETags"
description: "A Go 1.23 REST API template with the conventions every API needs: RFC 9457 errors, strict JSON input, API-key auth with tenant isolation, cursor pagination, Idempotency-Key, ETag/If-Match concurrency, request IDs, panic recovery and an OpenAPI spec that CI keeps in sync with the routes."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Production REST API Template

<BlueprintVerificationBadge
  blueprintId="backend-rest-api"
  lastVerifiedDate="December 2026"
  runtimeVersion="Go 1.23 net/http + pgx v5 + PostgreSQL 16"
  dockerStatus="API (distroless) + Postgres; create, replay, validation, auth and listing verified over HTTP"
  testSuite="7 Go tests on memory and PostgreSQL stores, race detector clean"
  ciStatus="Passing"
/>

Every team writes CRUD endpoints, and almost every API ships the same gaps:

1. **Inconsistent errors**: `{"error": "bad"}` in one place and an HTML 500 page in another, so clients can't handle failures programmatically.
2. **Lenient input**: unknown JSON fields are silently ignored (`{"is_admin": true}` "works"), bodies are unbounded, any Content-Type is accepted.
3. **Offset pagination**: pages shift when rows are inserted, items are skipped or duplicated, and deep pages get slow.
4. **Duplicate creates**: a client times out, retries the POST, and gets two orders.
5. **Lost updates**: two people edit the same record and the last write silently wins.
6. **Undebuggable failures**: no request ID linking the client's error to a log line, and panics leaking internals.
7. **Docs that drift**: the OpenAPI file says one thing and the router does another.

This template fixes each one with a small, explicit convention. It uses `net/http` routing from Go 1.22 and later (method and path patterns), so the only dependency is the Postgres driver.

---

## 1. Request Pipeline

```mermaid
flowchart LR
    C["Client"] --> O["observe\nX-Request-Id, access log,\npanic -> 500 problem"]
    O --> R{"route"}
    R -->|"/healthz"| H["200"]
    R -->|"/v1/*"| A["authenticate\nBearer key -> tenant\n401 + WWW-Authenticate"]
    A --> M["ServeMux\nMETHOD /path/{id}"]
    M --> D["decode\nContent-Type, 1 MiB,\nunknown fields, one object"]
    D --> V["validate\n422 + field errors"]
    V --> S[("Store\ntenant-scoped queries")]
    S --> W["write JSON\nETag, Location, Link"]
```

| Concern | Convention | Status codes |
| :--- | :--- | :--- |
| Errors | RFC 9457 `application/problem+json` with `type`, `title`, `status`, `detail`, `request_id`, `errors[]` | all 4xx/5xx |
| Input | `DisallowUnknownFields`, single object, 1 MiB, `application/json` only | 400, 413, 415, 422 |
| Auth | `Authorization: Bearer <key>`; keys hashed; key resolves to a tenant | 401 |
| Isolation | every query has `tenant_id = ?`; other tenants' ids look missing | 404 |
| Pagination | `?limit=1..100&cursor=` with `next_cursor` + `Link: rel="next"` | 400 on bad cursor |
| Create retries | `Idempotency-Key`: same body replays (`Idempotent-Replayed: true`), different body | 201, 422 |
| Concurrency | `ETag: "version"`; `If-Match` required for PATCH/DELETE; `If-None-Match` on GET | 304, 412, 428 |

---

## 2. Architectural Decision Record (ADR-026)

### Options considered
1. **A full framework (Gin, Echo, Fiber)**: convenient, but adds dependencies and hides conventions in middleware you didn't write.
2. **Code generation from OpenAPI (oapi-codegen)**: strong contracts, but more tooling. A good next step for large APIs.
3. **GraphQL or gRPC**: great for specific needs, but most public and partner APIs are still REST and JSON.
4. **Standard library `net/http` with explicit conventions (this blueprint)**: zero framework, every behaviour visible in one file, and a contract test that keeps the docs honest.

### Decision
* **One error format everywhere**: RFC 9457 problem details. Field validation errors go in `errors[]`. The `request_id` in every problem lets support find the log line.
* **Strict input**: unknown fields are an error, not ignored. Mass-assignment bugs (`is_admin`) fail loudly.
* **Keyset pagination with opaque cursors**: stable under concurrent inserts and O(log n) per page. Clients can't build cursors, only follow them.
* **Idempotency-Key for creates**: the key and request-body hash are stored with the first response, and retries replay it. Reusing a key with a different body is a client bug, so 422.
* **Optimistic concurrency with ETags**: `version` increments on every write. PATCH and DELETE require `If-Match` (428 without it), so lost updates become 412s the client can resolve.
* **404 for other tenants' resources**, so ids can't be enumerated.
* **The OpenAPI spec is tested**: every documented operation must be routed, and every route must be documented.

---

## 3. Capacity & Sizing

```text
Per request          = 1 indexed query (+1 idempotency lookup on POST with a key)
List cost            = O(log n + limit) via (tenant_id, created_at DESC, id DESC); OFFSET would be O(offset)
Idempotency storage  = POST_with_key/s x retention_s x (~200 B + response size)
Connection pool      = pgxpool default max(4, NumCPU); size to DB max_connections / replicas
```

| Traffic | Idempotency rows (24 h retention, 1 KB responses) | Pool per replica (4 replicas, `max_connections` = 200) |
| :--- | :--- | :--- |
| 10 creates/s | ~0.9 M rows, ~1 GB | up to 45 |
| 100 creates/s | ~8.6 M rows, ~10 GB: prune hourly | up to 45 (add PgBouncer beyond this) |

---

## 4. Project Structure

```text
blueprints/backend-rest-api/
├── main.go             # domain, validation, problems, middleware, handlers, route table, server
├── store.go            # Store interface: MemoryStore (tests) + PostgresStore (pgx)
├── main_test.go        # 7 tests over HTTP, against memory and (with DATABASE_URL) Postgres
├── openapi.json        # OpenAPI 3.1, checked against the route table
├── go.mod / go.sum     # pgx v5 is the only dependency
├── schema.sql          # projects (tenant-scoped, versioned) + idempotency_keys
├── Dockerfile          # distroless, non-root
├── docker-compose.yml  # Postgres, API, test job
└── README.md
```

---

## 5. Production Implementation (`main.go`)

```go
// Production REST API template (Go 1.23, net/http + pgx).
//
// Conventions every endpoint follows:
//
//	errors        RFC 9457 application/problem+json, with per-field validation errors
//	input         strict JSON: known fields only, one object, 1 MiB max, Content-Type checked
//	auth          Bearer API keys (hashed at rest) resolve to a tenant; every query is tenant-scoped
//	pagination    opaque cursor over (created_at, id), limit 1..100, next link in body and Link header
//	idempotency   POST with Idempotency-Key replays the first response; a different body is 422
//	concurrency   ETag = version; PATCH and DELETE require If-Match (428 if missing, 412 if stale)
//	observability X-Request-Id in and out, one structured log line per request, panics become 500s
package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	maxBodyBytes = 1 << 20
	defaultLimit = 20
	maxLimit     = 100
)

// ---------------------------------------------------------------------------
// Domain
// ---------------------------------------------------------------------------

type Project struct {
	ID        string    `json:"id"`
	TenantID  string    `json:"-"`
	Name      string    `json:"name"`
	Status    string    `json:"status"` // active | archived
	Budget    int64     `json:"budget_cents"`
	Version   int64     `json:"version"`
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

type ProjectInput struct {
	Name   *string `json:"name"`
	Status *string `json:"status"`
	Budget *int64  `json:"budget_cents"`
}

type FieldError struct {
	Field   string `json:"field"`
	Message string `json:"message"`
}

func (in ProjectInput) validate(partial bool) []FieldError {
	var errs []FieldError
	if in.Name == nil {
		if !partial {
			errs = append(errs, FieldError{"name", "is required"})
		}
	} else if n := utf8.RuneCountInString(strings.TrimSpace(*in.Name)); n < 1 || n > 120 {
		errs = append(errs, FieldError{"name", "must be 1-120 characters"})
	}
	if in.Status != nil && *in.Status != "active" && *in.Status != "archived" {
		errs = append(errs, FieldError{"status", "must be one of: active, archived"})
	}
	if in.Budget != nil && (*in.Budget < 0 || *in.Budget > 1_000_000_000_00) {
		errs = append(errs, FieldError{"budget_cents", "must be between 0 and 100000000000"})
	}
	return errs
}

// Cursor is an opaque position in (created_at DESC, id DESC) order.
type Cursor struct {
	CreatedAt time.Time `json:"t"`
	ID        string    `json:"i"`
}

func encodeCursor(p Project) string {
	b, _ := json.Marshal(Cursor{p.CreatedAt, p.ID})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(s string) (*Cursor, error) {
	if s == "" {
		return nil, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	var c Cursor
	if err := json.Unmarshal(b, &c); err != nil || c.ID == "" {
		return nil, errors.New("bad cursor")
	}
	return &c, nil
}

var (
	ErrNotFound        = errors.New("not found")
	ErrVersionConflict = errors.New("version conflict")
)

// Store is implemented by MemoryStore (tests) and PostgresStore (production).
type Store interface {
	Create(ctx context.Context, p Project) (Project, error)
	Get(ctx context.Context, tenant, id string) (Project, error)
	List(ctx context.Context, tenant, status string, after *Cursor, limit int) ([]Project, error)
	Update(ctx context.Context, tenant, id string, version int64, in ProjectInput) (Project, error)
	Delete(ctx context.Context, tenant, id string, version int64) error
	// Idempotency: claim (tenant, key) for a request hash; returns a stored response if one exists.
	IdemGet(ctx context.Context, tenant, key string) (hash string, status int, body []byte, found bool, err error)
	IdemPut(ctx context.Context, tenant, key, hash string, status int, body []byte) error
}

// ---------------------------------------------------------------------------
// Problem details (RFC 9457)
// ---------------------------------------------------------------------------

type Problem struct {
	Type      string       `json:"type"`
	Title     string       `json:"title"`
	Status    int          `json:"status"`
	Detail    string       `json:"detail,omitempty"`
	Instance  string       `json:"instance,omitempty"`
	RequestID string       `json:"request_id,omitempty"`
	Errors    []FieldError `json:"errors,omitempty"`
}

func writeProblem(w http.ResponseWriter, r *http.Request, status int, slug, detail string, fields ...FieldError) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(Problem{
		Type: "https://api.example.com/problems/" + slug, Title: http.StatusText(status), Status: status,
		Detail: detail, Instance: r.URL.Path, RequestID: requestID(r.Context()), Errors: fields,
	})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

type ctxKey int

const (
	keyRequestID ctxKey = iota
	keyTenant
)

func requestID(ctx context.Context) string { s, _ := ctx.Value(keyRequestID).(string); return s }
func tenantID(ctx context.Context) string  { s, _ := ctx.Value(keyTenant).(string); return s }

func newID() string {
	var b [16]byte
	_, _ = io.ReadFull(rand.Reader, b[:])
	b[6] = (b[6] & 0x0f) | 0x40 // UUIDv4
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

type statusRecorder struct {
	http.ResponseWriter
	status int
	bytes  int
}

func (s *statusRecorder) WriteHeader(code int) { s.status = code; s.ResponseWriter.WriteHeader(code) }
func (s *statusRecorder) Write(b []byte) (int, error) {
	if s.status == 0 {
		s.status = http.StatusOK
	}
	n, err := s.ResponseWriter.Write(b)
	s.bytes += n
	return n, err
}

// observe: request id, access log, panic recovery.
func observe(log *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get("X-Request-Id")
		if id == "" || len(id) > 64 {
			id = newID()
		}
		w.Header().Set("X-Request-Id", id)
		r = r.WithContext(context.WithValue(r.Context(), keyRequestID, id))
		rec := &statusRecorder{ResponseWriter: w}
		start := time.Now()
		defer func() {
			if p := recover(); p != nil {
				log.Error("panic", "request_id", id, "panic", fmt.Sprint(p))
				if rec.status == 0 {
					writeProblem(rec, r, http.StatusInternalServerError, "internal", "unexpected error; quote the request id")
				}
			}
			log.Info("request", "request_id", id, "method", r.Method, "path", r.URL.Path, "status", rec.status,
				"bytes", rec.bytes, "duration_ms", time.Since(start).Milliseconds(), "tenant", tenantID(r.Context()))
		}()
		next.ServeHTTP(rec, r)
	})
}

// APIKeys maps sha256(key) -> tenant. Production: a table of hashed keys with scopes and expiry.
type APIKeys map[string]string

func HashKey(k string) string { s := sha256.Sum256([]byte(k)); return hex.EncodeToString(s[:]) }

func authenticate(keys APIKeys, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		tenant, known := keys[HashKey(strings.TrimSpace(token))]
		if !ok || !known {
			w.Header().Set("WWW-Authenticate", `Bearer realm="api"`)
			writeProblem(w, r, http.StatusUnauthorized, "unauthorized", "missing or invalid API key")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), keyTenant, tenant)))
	})
}

// decode enforces Content-Type, size, known fields and a single JSON object.
func decode(w http.ResponseWriter, r *http.Request, dst any) bool {
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" && ct != "application/merge-patch+json" {
		writeProblem(w, r, http.StatusUnsupportedMediaType, "unsupported-media-type", "send application/json")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeProblem(w, r, http.StatusRequestEntityTooLarge, "too-large", "body exceeds 1 MiB")
		} else {
			writeProblem(w, r, http.StatusBadRequest, "malformed-json", err.Error())
		}
		return false
	}
	if dec.More() {
		writeProblem(w, r, http.StatusBadRequest, "malformed-json", "body must be a single JSON object")
		return false
	}
	return true
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

type API struct {
	store Store
	clock func() time.Time
	// Striped locks: concurrent retries of one POST in this process create one resource, in bounded
	// memory. Across replicas, see "Idempotency across replicas" in the failure modes.
	idem [256]sync.Mutex
}

func (a *API) idemLock(tenant, key string) *sync.Mutex {
	sum := sha256.Sum256([]byte(tenant + "\x00" + key))
	return &a.idem[sum[0]]
}

func etag(p Project) string { return fmt.Sprintf(`"%d"`, p.Version) }

func ifMatch(w http.ResponseWriter, r *http.Request) (int64, bool) {
	h := r.Header.Get("If-Match")
	if h == "" {
		writeProblem(w, r, http.StatusPreconditionRequired, "precondition-required", "send If-Match with the ETag you read")
		return 0, false
	}
	v, err := strconv.ParseInt(strings.Trim(h, `"W/`), 10, 64)
	if err != nil {
		writeProblem(w, r, http.StatusPreconditionFailed, "precondition-failed", "If-Match is not a valid ETag")
		return 0, false
	}
	return v, true
}

func (a *API) create(w http.ResponseWriter, r *http.Request) {
	tenant := tenantID(r.Context())
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
	if err != nil {
		writeProblem(w, r, http.StatusRequestEntityTooLarge, "too-large", "body exceeds 1 MiB")
		return
	}
	key := r.Header.Get("Idempotency-Key")
	if key != "" {
		lock := a.idemLock(tenant, key)
		lock.Lock()
		defer lock.Unlock()
		sum := sha256.Sum256(body)
		hash := hex.EncodeToString(sum[:])
		prevHash, status, prevBody, found, err := a.store.IdemGet(r.Context(), tenant, key)
		if err != nil {
			panic(err)
		}
		if found {
			if prevHash != hash {
				writeProblem(w, r, http.StatusUnprocessableEntity, "idempotency-key-reused",
					"this Idempotency-Key was used with a different request body")
				return
			}
			w.Header().Set("Idempotent-Replayed", "true")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = w.Write(prevBody)
			return
		}
	}
	r.Body = io.NopCloser(strings.NewReader(string(body)))
	var in ProjectInput
	if !decode(w, r, &in) {
		return
	}
	if errs := in.validate(false); len(errs) > 0 {
		writeProblem(w, r, http.StatusUnprocessableEntity, "validation", "request has invalid fields", errs...)
		return
	}
	now := a.clock().UTC()
	p := Project{ID: newID(), TenantID: tenant, Name: strings.TrimSpace(*in.Name), Status: "active",
		Version: 1, CreatedAt: now, UpdatedAt: now}
	if in.Status != nil {
		p.Status = *in.Status
	}
	if in.Budget != nil {
		p.Budget = *in.Budget
	}
	p, err = a.store.Create(r.Context(), p)
	if err != nil {
		panic(err)
	}
	resp, _ := json.Marshal(p)
	if key != "" {
		sum := sha256.Sum256(body)
		if err := a.store.IdemPut(r.Context(), tenant, key, hex.EncodeToString(sum[:]), http.StatusCreated, resp); err != nil {
			panic(err)
		}
	}
	w.Header().Set("Location", "/v1/projects/"+p.ID)
	w.Header().Set("ETag", etag(p))
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(resp)
}

func (a *API) get(w http.ResponseWriter, r *http.Request) {
	p, err := a.store.Get(r.Context(), tenantID(r.Context()), r.PathValue("id"))
	if errors.Is(err, ErrNotFound) {
		writeProblem(w, r, http.StatusNotFound, "not-found", "no project with this id") // also for other tenants' ids
		return
	} else if err != nil {
		panic(err)
	}
	if match := r.Header.Get("If-None-Match"); match == etag(p) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.Header().Set("ETag", etag(p))
	writeJSON(w, http.StatusOK, p)
}

func (a *API) list(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := defaultLimit
	if s := q.Get("limit"); s != "" {
		n, err := strconv.Atoi(s)
		if err != nil || n < 1 || n > maxLimit {
			writeProblem(w, r, http.StatusBadRequest, "validation", "", FieldError{"limit", "must be 1-100"})
			return
		}
		limit = n
	}
	status := q.Get("status")
	if status != "" && status != "active" && status != "archived" {
		writeProblem(w, r, http.StatusBadRequest, "validation", "", FieldError{"status", "must be active or archived"})
		return
	}
	after, err := decodeCursor(q.Get("cursor"))
	if err != nil {
		writeProblem(w, r, http.StatusBadRequest, "validation", "", FieldError{"cursor", "is invalid; use next_cursor from a previous page"})
		return
	}
	items, err := a.store.List(r.Context(), tenantID(r.Context()), status, after, limit+1) // one extra = "is there more?"
	if err != nil {
		panic(err)
	}
	resp := map[string]any{"data": items, "next_cursor": nil}
	if len(items) > limit {
		items = items[:limit]
		next := encodeCursor(items[len(items)-1])
		resp["data"], resp["next_cursor"] = items, next
		v := r.URL.Query()
		v.Set("cursor", next)
		w.Header().Set("Link", fmt.Sprintf(`</v1/projects?%s>; rel="next"`, v.Encode()))
	}
	if items == nil {
		resp["data"] = []Project{}
	}
	writeJSON(w, http.StatusOK, resp)
}

func (a *API) patch(w http.ResponseWriter, r *http.Request) {
	version, ok := ifMatch(w, r)
	if !ok {
		return
	}
	var in ProjectInput
	if !decode(w, r, &in) {
		return
	}
	if errs := in.validate(true); len(errs) > 0 {
		writeProblem(w, r, http.StatusUnprocessableEntity, "validation", "request has invalid fields", errs...)
		return
	}
	p, err := a.store.Update(r.Context(), tenantID(r.Context()), r.PathValue("id"), version, in)
	switch {
	case errors.Is(err, ErrNotFound):
		writeProblem(w, r, http.StatusNotFound, "not-found", "no project with this id")
	case errors.Is(err, ErrVersionConflict):
		writeProblem(w, r, http.StatusPreconditionFailed, "precondition-failed", "the project changed since you read it; GET it again")
	case err != nil:
		panic(err)
	default:
		w.Header().Set("ETag", etag(p))
		writeJSON(w, http.StatusOK, p)
	}
}

func (a *API) delete(w http.ResponseWriter, r *http.Request) {
	version, ok := ifMatch(w, r)
	if !ok {
		return
	}
	err := a.store.Delete(r.Context(), tenantID(r.Context()), r.PathValue("id"), version)
	switch {
	case errors.Is(err, ErrNotFound):
		writeProblem(w, r, http.StatusNotFound, "not-found", "no project with this id")
	case errors.Is(err, ErrVersionConflict):
		writeProblem(w, r, http.StatusPreconditionFailed, "precondition-failed", "the project changed since you read it")
	case err != nil:
		panic(err)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// routeTable is the single list of API routes; main_test.go checks it against openapi.json both ways.
func (a *API) routeTable() map[string]http.HandlerFunc {
	return map[string]http.HandlerFunc{
		"POST /v1/projects":        a.create,
		"GET /v1/projects":         a.list,
		"GET /v1/projects/{id}":    a.get,
		"PATCH /v1/projects/{id}":  a.patch,
		"DELETE /v1/projects/{id}": a.delete,
	}
}

// Routes returns the full handler. The route table is also checked against openapi.json in tests.
func Routes(store Store, keys APIKeys, log *slog.Logger) http.Handler {
	a := &API{store: store, clock: time.Now}
	api := http.NewServeMux()
	for pattern, h := range a.routeTable() {
		api.HandleFunc(pattern, h)
	}

	root := http.NewServeMux()
	root.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { writeJSON(w, 200, map[string]bool{"ok": true}) })
	root.Handle("/v1/", authenticate(keys, api))
	root.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		writeProblem(w, r, http.StatusNotFound, "not-found", "no such endpoint")
	})
	return observe(log, root)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	var store Store = NewMemoryStore()
	if dsn := os.Getenv("DATABASE_URL"); dsn != "" {
		pg, err := NewPostgresStore(context.Background(), dsn)
		if err != nil {
			log.Error("postgres", "err", err)
			os.Exit(1)
		}
		store = pg
	}
	keys := APIKeys{}
	for _, pair := range strings.Split(os.Getenv("API_KEYS"), ",") { // "key:tenant,key2:tenant2" (dev only)
		if k, t, ok := strings.Cut(pair, ":"); ok {
			keys[HashKey(k)] = t
		}
	}
	srv := &http.Server{Addr: ":8080", Handler: Routes(store, keys, log), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 15 * time.Second, WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	ln, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		log.Error("listen", "err", err)
		os.Exit(1)
	}
	go func() { _ = srv.Serve(ln) }()
	log.Info("listening", "addr", srv.Addr)
	<-ctx.Done()
	sctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_ = srv.Shutdown(sctx)
}
```

```go title="store.go"
package main

import (
	"context"
	"errors"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ---------------------------------------------------------------------------
// MemoryStore: reference implementation used by the tests (same semantics as Postgres)
// ---------------------------------------------------------------------------

type idemEntry struct {
	hash   string
	status int
	body   []byte
}

type MemoryStore struct {
	mu       sync.Mutex
	projects map[string]Project
	idem     map[string]idemEntry
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{projects: map[string]Project{}, idem: map[string]idemEntry{}}
}

func (m *MemoryStore) Create(_ context.Context, p Project) (Project, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.projects[p.ID] = p
	return p, nil
}

func (m *MemoryStore) Get(_ context.Context, tenant, id string) (Project, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok || p.TenantID != tenant {
		return Project{}, ErrNotFound
	}
	return p, nil
}

func before(p Project, c *Cursor) bool { // strictly after the cursor in (created_at DESC, id DESC) order
	if c == nil {
		return true
	}
	return p.CreatedAt.Before(c.CreatedAt) || (p.CreatedAt.Equal(c.CreatedAt) && p.ID < c.ID)
}

func (m *MemoryStore) List(_ context.Context, tenant, status string, after *Cursor, limit int) ([]Project, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []Project
	for _, p := range m.projects {
		if p.TenantID == tenant && (status == "" || p.Status == status) && before(p, after) {
			out = append(out, p)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.After(out[j].CreatedAt)
		}
		return out[i].ID > out[j].ID
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func apply(p Project, in ProjectInput, now time.Time) Project {
	if in.Name != nil {
		p.Name = strings.TrimSpace(*in.Name)
	}
	if in.Status != nil {
		p.Status = *in.Status
	}
	if in.Budget != nil {
		p.Budget = *in.Budget
	}
	p.Version++
	p.UpdatedAt = now
	return p
}

func (m *MemoryStore) Update(_ context.Context, tenant, id string, version int64, in ProjectInput) (Project, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok || p.TenantID != tenant {
		return Project{}, ErrNotFound
	}
	if p.Version != version {
		return Project{}, ErrVersionConflict
	}
	p = apply(p, in, time.Now().UTC())
	m.projects[id] = p
	return p, nil
}

func (m *MemoryStore) Delete(_ context.Context, tenant, id string, version int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	p, ok := m.projects[id]
	if !ok || p.TenantID != tenant {
		return ErrNotFound
	}
	if p.Version != version {
		return ErrVersionConflict
	}
	delete(m.projects, id)
	return nil
}

func (m *MemoryStore) IdemGet(_ context.Context, tenant, key string) (string, int, []byte, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.idem[tenant+"\x00"+key]
	return e.hash, e.status, e.body, ok, nil
}

func (m *MemoryStore) IdemPut(_ context.Context, tenant, key, hash string, status int, body []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.idem[tenant+"\x00"+key] = idemEntry{hash, status, body}
	return nil
}

// ---------------------------------------------------------------------------
// PostgresStore (pgx v5)
// ---------------------------------------------------------------------------

type PostgresStore struct{ pool *pgxpool.Pool }

func NewPostgresStore(ctx context.Context, dsn string) (*PostgresStore, error) {
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		return nil, err
	}
	return &PostgresStore{pool: pool}, pool.Ping(ctx)
}

const cols = "id, tenant_id, name, status, budget_cents, version, created_at, updated_at"

func scan(row pgx.Row) (Project, error) {
	var p Project
	err := row.Scan(&p.ID, &p.TenantID, &p.Name, &p.Status, &p.Budget, &p.Version, &p.CreatedAt, &p.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return Project{}, ErrNotFound
	}
	return p, err
}

func (s *PostgresStore) Create(ctx context.Context, p Project) (Project, error) {
	return scan(s.pool.QueryRow(ctx, "INSERT INTO projects ("+cols+") VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING "+cols,
		p.ID, p.TenantID, p.Name, p.Status, p.Budget, p.Version, p.CreatedAt, p.UpdatedAt))
}

func (s *PostgresStore) Get(ctx context.Context, tenant, id string) (Project, error) {
	return scan(s.pool.QueryRow(ctx, "SELECT "+cols+" FROM projects WHERE tenant_id = $1 AND id = $2", tenant, id))
}

func (s *PostgresStore) List(ctx context.Context, tenant, status string, after *Cursor, limit int) ([]Project, error) {
	sql := "SELECT " + cols + " FROM projects WHERE tenant_id = $1 AND ($2 = '' OR status = $2)"
	args := []any{tenant, status}
	if after != nil { // keyset pagination: served by (tenant_id, created_at DESC, id DESC)
		sql += " AND (created_at, id) < ($3, $4)"
		args = append(args, after.CreatedAt, after.ID)
	}
	sql += " ORDER BY created_at DESC, id DESC LIMIT " + strconv.Itoa(limit)
	rows, err := s.pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Project
	for rows.Next() {
		p, err := scan(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *PostgresStore) Update(ctx context.Context, tenant, id string, version int64, in ProjectInput) (Project, error) {
	p, err := scan(s.pool.QueryRow(ctx,
		"UPDATE projects SET name = COALESCE($4, name), status = COALESCE($5, status), "+
			"budget_cents = COALESCE($6, budget_cents), version = version + 1, updated_at = now() "+
			"WHERE tenant_id = $1 AND id = $2 AND version = $3 RETURNING "+cols,
		tenant, id, version, trimmed(in.Name), in.Status, in.Budget))
	if errors.Is(err, ErrNotFound) {
		if _, gerr := s.Get(ctx, tenant, id); gerr == nil {
			return Project{}, ErrVersionConflict // row exists: the version didn't match
		}
	}
	return p, err
}

func (s *PostgresStore) Delete(ctx context.Context, tenant, id string, version int64) error {
	tag, err := s.pool.Exec(ctx, "DELETE FROM projects WHERE tenant_id = $1 AND id = $2 AND version = $3", tenant, id, version)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		if _, gerr := s.Get(ctx, tenant, id); gerr == nil {
			return ErrVersionConflict
		}
		return ErrNotFound
	}
	return nil
}

func (s *PostgresStore) IdemGet(ctx context.Context, tenant, key string) (string, int, []byte, bool, error) {
	var hash string
	var status int
	var body []byte
	err := s.pool.QueryRow(ctx, "SELECT request_hash, status, body FROM idempotency_keys WHERE tenant_id = $1 AND key = $2",
		tenant, key).Scan(&hash, &status, &body)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, nil, false, nil
	}
	return hash, status, body, err == nil, err
}

func (s *PostgresStore) IdemPut(ctx context.Context, tenant, key, hash string, status int, body []byte) error {
	_, err := s.pool.Exec(ctx, "INSERT INTO idempotency_keys (tenant_id, key, request_hash, status, body) "+
		"VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", tenant, key, hash, status, body)
	return err
}

func trimmed(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	return &t
}
```

```text title="go.mod"
module github.com/software-blueprints/rest-api

go 1.23

require github.com/jackc/pgx/v5 v5.7.2

require (
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	golang.org/x/crypto v0.31.0 // indirect
	golang.org/x/sync v0.10.0 // indirect
	golang.org/x/text v0.21.0 // indirect
)
```

```text title="go.sum"
github.com/davecgh/go-spew v1.1.0/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/davecgh/go-spew v1.1.1 h1:vj9j/u1bqnvCEfJOwUhtlOARqs3+rkHYY13jYWTU97c=
github.com/davecgh/go-spew v1.1.1/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/jackc/pgpassfile v1.0.0 h1:/6Hmqy13Ss2zCq62VdNG8tM1wchn8zjSGOBJ6icpsIM=
github.com/jackc/pgpassfile v1.0.0/go.mod h1:CEx0iS5ambNFdcRtxPj5JhEz+xB6uRky5eyVu/W2HEg=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 h1:iCEnooe7UlwOQYpKFhBabPMi4aNAfoODPEFNiAnClxo=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761/go.mod h1:5TJZWKEWniPve33vlWYSoGYefn3gLQRzjfDlhSJ9ZKM=
github.com/jackc/pgx/v5 v5.7.2 h1:mLoDLV6sonKlvjIEsV56SkWNCnuNv531l94GaIzO+XI=
github.com/jackc/pgx/v5 v5.7.2/go.mod h1:ncY89UGWxg82EykZUwSpUKEfccBGGYq1xjrOpsbsfGQ=
github.com/jackc/puddle/v2 v2.2.2 h1:PR8nw+E/1w0GLuRFSmiioY6UooMp6KJv0/61nB7icHo=
github.com/jackc/puddle/v2 v2.2.2/go.mod h1:vriiEXHvEE654aYKXXjOvZM39qJ0q+azkZFrfEOc3H4=
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/stretchr/objx v0.1.0/go.mod h1:HFkY916IF+rwdDfMAkV7OtwuqBVzrE8GR6GFx+wExME=
github.com/stretchr/testify v1.3.0/go.mod h1:M5WIy9Dh21IEIfnGCwXGc5bZfKNJtfHm1UVUgZn+9EI=
github.com/stretchr/testify v1.7.0/go.mod h1:6Fq8oRcR53rry900zMqJjRRixrwX3KX962/h/Wwjteg=
github.com/stretchr/testify v1.8.1 h1:w7B6lhMri9wdJUVmEZPGGhZzrYTPvgJArz7wNPgYKsk=
github.com/stretchr/testify v1.8.1/go.mod h1:w2LPCIKwWwSfY2zedu0+kehJoqGctiVI29o6fzry7u4=
golang.org/x/crypto v0.31.0 h1:ihbySMvVjLAeSH1IbfcRTkD/iNscyz8rGzjF/E5hV6U=
golang.org/x/crypto v0.31.0/go.mod h1:kDsLvtWBEx7MV9tJOj9bnXsPbxwJQ6csT/x4KIN4Ssk=
golang.org/x/sync v0.10.0 h1:3NQrjDixjgGwUOCaF8w2+VYHv0Ve/vGYSbdkTa98gmQ=
golang.org/x/sync v0.10.0/go.mod h1:Czt+wKu1gCyEFDUtn0jG5QVvpJ6rzVqr5aXyt9drQfk=
golang.org/x/text v0.21.0 h1:zyQAAkrwaneQ066sspRyJaG9VNi/YJ1NfzcGB3hZ/qo=
golang.org/x/text v0.21.0/go.mod h1:4IBbMaMmOPCJ8SecivzSH54+73PCFmPWxNTLm+vZkEQ=
gopkg.in/check.v1 v0.0.0-20161208181325-20d25e280405/go.mod h1:Co6ibVJAznAaIkqp8huTwlJQCZ016jof/cbN4VW5Yz0=
gopkg.in/yaml.v3 v3.0.0-20200313102051-9f266ea9e77c/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
```

---

## 6. Database Schema (`schema.sql`)

```sql
-- REST API template: resources are always scoped by tenant_id
CREATE TABLE projects (
    id            UUID        PRIMARY KEY,
    tenant_id     TEXT        NOT NULL,
    name          TEXT        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    status        TEXT        NOT NULL CHECK (status IN ('active', 'archived')),
    budget_cents  BIGINT      NOT NULL DEFAULT 0 CHECK (budget_cents >= 0),
    version       BIGINT      NOT NULL DEFAULT 1,           -- ETag: bumped on every update
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Keyset pagination path: WHERE tenant_id = ? [AND status = ?] AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC
CREATE INDEX idx_projects_page ON projects (tenant_id, created_at DESC, id DESC);
CREATE INDEX idx_projects_status_page ON projects (tenant_id, status, created_at DESC, id DESC);

-- Idempotency-Key replay store. Keep keys at least as long as clients retry (24 h is typical).
CREATE TABLE idempotency_keys (
    tenant_id     TEXT        NOT NULL,
    key           TEXT        NOT NULL CHECK (char_length(key) <= 255),
    request_hash  TEXT        NOT NULL,                     -- same key + different body = 422
    status        INT         NOT NULL,
    body          BYTEA       NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, key)
);
-- DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours';   -- run hourly
```

---

## 7. OpenAPI 3.1 Contract

```json title="openapi.json"
{
  "openapi": "3.1.0",
  "info": { "title": "Projects API", "version": "1.0.0", "description": "REST API template: problem+json errors, cursor pagination, idempotent POST, ETag concurrency." },
  "servers": [{ "url": "http://localhost:8080" }],
  "security": [{ "apiKey": [] }],
  "paths": {
    "/v1/projects": {
      "get": {
        "operationId": "listProjects",
        "parameters": [
          { "name": "limit", "in": "query", "schema": { "type": "integer", "minimum": 1, "maximum": 100, "default": 20 } },
          { "name": "cursor", "in": "query", "schema": { "type": "string" }, "description": "next_cursor from the previous page" },
          { "name": "status", "in": "query", "schema": { "enum": ["active", "archived"] } }
        ],
        "responses": {
          "200": { "description": "A page of projects", "headers": { "Link": { "schema": { "type": "string" } } },
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ProjectPage" } } } },
          "400": { "$ref": "#/components/responses/Problem" },
          "401": { "$ref": "#/components/responses/Problem" }
        }
      },
      "post": {
        "operationId": "createProject",
        "parameters": [{ "name": "Idempotency-Key", "in": "header", "schema": { "type": "string", "maxLength": 255 } }],
        "requestBody": { "required": true, "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ProjectInput" } } } },
        "responses": {
          "201": { "description": "Created", "headers": { "Location": { "schema": { "type": "string" } }, "ETag": { "schema": { "type": "string" } } },
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Project" } } } },
          "400": { "$ref": "#/components/responses/Problem" },
          "401": { "$ref": "#/components/responses/Problem" },
          "413": { "$ref": "#/components/responses/Problem" },
          "415": { "$ref": "#/components/responses/Problem" },
          "422": { "$ref": "#/components/responses/Problem" }
        }
      }
    },
    "/v1/projects/{id}": {
      "parameters": [{ "name": "id", "in": "path", "required": true, "schema": { "type": "string", "format": "uuid" } }],
      "get": {
        "operationId": "getProject",
        "parameters": [{ "name": "If-None-Match", "in": "header", "schema": { "type": "string" } }],
        "responses": {
          "200": { "description": "The project", "headers": { "ETag": { "schema": { "type": "string" } } },
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Project" } } } },
          "304": { "description": "Not modified" },
          "404": { "$ref": "#/components/responses/Problem" }
        }
      },
      "patch": {
        "operationId": "updateProject",
        "parameters": [{ "name": "If-Match", "in": "header", "required": true, "schema": { "type": "string" } }],
        "requestBody": { "required": true, "content": { "application/merge-patch+json": { "schema": { "$ref": "#/components/schemas/ProjectInput" } } } },
        "responses": {
          "200": { "description": "Updated", "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Project" } } } },
          "404": { "$ref": "#/components/responses/Problem" },
          "412": { "$ref": "#/components/responses/Problem" },
          "422": { "$ref": "#/components/responses/Problem" },
          "428": { "$ref": "#/components/responses/Problem" }
        }
      },
      "delete": {
        "operationId": "deleteProject",
        "parameters": [{ "name": "If-Match", "in": "header", "required": true, "schema": { "type": "string" } }],
        "responses": {
          "204": { "description": "Deleted" },
          "404": { "$ref": "#/components/responses/Problem" },
          "412": { "$ref": "#/components/responses/Problem" },
          "428": { "$ref": "#/components/responses/Problem" }
        }
      }
    }
  },
  "components": {
    "securitySchemes": { "apiKey": { "type": "http", "scheme": "bearer" } },
    "responses": {
      "Problem": { "description": "RFC 9457 problem", "content": { "application/problem+json": { "schema": { "$ref": "#/components/schemas/Problem" } } } }
    },
    "schemas": {
      "Project": {
        "type": "object",
        "required": ["id", "name", "status", "budget_cents", "version", "created_at", "updated_at"],
        "properties": {
          "id": { "type": "string", "format": "uuid" },
          "name": { "type": "string", "minLength": 1, "maxLength": 120 },
          "status": { "enum": ["active", "archived"] },
          "budget_cents": { "type": "integer", "minimum": 0 },
          "version": { "type": "integer" },
          "created_at": { "type": "string", "format": "date-time" },
          "updated_at": { "type": "string", "format": "date-time" }
        }
      },
      "ProjectInput": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "name": { "type": "string", "minLength": 1, "maxLength": 120 },
          "status": { "enum": ["active", "archived"] },
          "budget_cents": { "type": "integer", "minimum": 0, "maximum": 100000000000 }
        }
      },
      "ProjectPage": {
        "type": "object",
        "required": ["data", "next_cursor"],
        "properties": {
          "data": { "type": "array", "items": { "$ref": "#/components/schemas/Project" } },
          "next_cursor": { "type": ["string", "null"] }
        }
      },
      "Problem": {
        "type": "object",
        "required": ["type", "title", "status"],
        "properties": {
          "type": { "type": "string", "format": "uri" },
          "title": { "type": "string" },
          "status": { "type": "integer" },
          "detail": { "type": "string" },
          "instance": { "type": "string" },
          "request_id": { "type": "string" },
          "errors": { "type": "array", "items": { "type": "object", "properties": { "field": { "type": "string" }, "message": { "type": "string" } } } }
        }
      }
    }
  }
}
```

---

## 8. Container & Compose Stack

```dockerfile title="Dockerfile"
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/api .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/api /api
EXPOSE 8080
USER nonroot
ENTRYPOINT ["/api"]
```

```yaml
services:
  api-postgres:
    image: postgres:16-alpine
    container_name: api-postgres
    environment:
      POSTGRES_USER: api
      POSTGRES_PASSWORD: api
      POSTGRES_DB: api
    volumes:
      - ./schema.sql:/docker-entrypoint-initdb.d/01_schema.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U api -d api"]
      interval: 5s
      timeout: 3s
      retries: 10

  api:
    build: .
    container_name: api
    ports:
      - "8080:8080"
    environment:
      DATABASE_URL: postgres://api:api@api-postgres:5432/api?sslmode=disable
      API_KEYS: sk_dev_acme:acme,sk_dev_globex:globex      # dev only: production keys live hashed in a table
    depends_on:
      api-postgres:
        condition: service_healthy

  # Go test suite against the real database: docker compose --profile verify up api-verify
  api-verify:
    image: golang:1.23
    working_dir: /src
    profiles: ["verify"]
    environment:
      DATABASE_URL: postgres://api:api@api-postgres:5432/api?sslmode=disable
    volumes:
      - ./:/src
    command: go test -race -count=1 -v ./...
    depends_on:
      api-postgres:
        condition: service_healthy
```

---

## 9. Verification Suite (`main_test.go`)

```go title="main_test.go"
// Verification suite for the REST API template: go test -v ./...
// Runs against MemoryStore, and also against PostgreSQL when DATABASE_URL is set.
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"testing"
)

const keyA, keyB = "sk_test_tenant_a", "sk_test_tenant_b"

func stores(t *testing.T) map[string]Store {
	out := map[string]Store{"memory": NewMemoryStore()}
	if dsn := os.Getenv("DATABASE_URL"); dsn != "" {
		pg, err := NewPostgresStore(context.Background(), dsn)
		if err != nil {
			t.Fatalf("postgres: %v", err)
		}
		out["postgres"] = pg
	}
	return out
}

type client struct {
	t   *testing.T
	srv *httptest.Server
	key string
}

func newServer(t *testing.T, store Store) *httptest.Server {
	tenant := fmt.Sprintf("%s-%p", t.Name(), store) // unique tenants per test: safe on a shared database
	keys := APIKeys{HashKey(keyA): tenant + "-a", HashKey(keyB): tenant + "-b"}
	srv := httptest.NewServer(Routes(store, keys, slog.New(slog.NewTextHandler(io.Discard, nil))))
	t.Cleanup(srv.Close)
	return srv
}

func (c client) do(method, path, body string, headers ...string) (*http.Response, map[string]any) {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.srv.URL+path, strings.NewReader(body))
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp, out
}

func expect(t *testing.T, resp *http.Response, status int, body map[string]any) {
	t.Helper()
	if resp.StatusCode != status {
		t.Fatalf("status %d, want %d: %v", resp.StatusCode, status, body)
	}
}

func eachStore(t *testing.T, fn func(t *testing.T, a, b client)) {
	for name, s := range stores(t) {
		t.Run(name, func(t *testing.T) {
			srv := newServer(t, s)
			fn(t, client{t, srv, keyA}, client{t, srv, keyB})
		})
	}
}

func TestCreateValidationAndProblems(t *testing.T) {
	eachStore(t, func(t *testing.T, a, _ client) {
		resp, body := a.do("POST", "/v1/projects", `{"name":"Apollo","budget_cents":5000}`)
		expect(t, resp, 201, body)
		if resp.Header.Get("Location") != "/v1/projects/"+body["id"].(string) || resp.Header.Get("ETag") != `"1"` {
			t.Fatalf("Location/ETag wrong: %v %v", resp.Header.Get("Location"), resp.Header.Get("ETag"))
		}
		resp, body = a.do("POST", "/v1/projects", `{"name":"","status":"deleted","budget_cents":-1}`)
		expect(t, resp, 422, body)
		if resp.Header.Get("Content-Type") != "application/problem+json" || len(body["errors"].([]any)) != 3 {
			t.Fatalf("want problem+json with 3 field errors, got %v", body)
		}
		resp, body = a.do("POST", "/v1/projects", `{"name":"x","is_admin":true}`)
		expect(t, resp, 400, body) // unknown fields are rejected, not silently ignored
		resp, body = a.do("POST", "/v1/projects", `{"name":"x"}{"name":"y"}`)
		expect(t, resp, 400, body)
		resp, body = a.do("POST", "/v1/projects", `{"name":"`+strings.Repeat("x", 2<<20)+`"}`)
		expect(t, resp, 413, body)
		req, _ := http.NewRequest("POST", a.srv.URL+"/v1/projects", strings.NewReader("name=x"))
		req.Header.Set("Authorization", "Bearer "+keyA)
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r, _ := http.DefaultClient.Do(req)
		if r.StatusCode != 415 {
			t.Fatalf("form body: status %d, want 415", r.StatusCode)
		}
	})
}

func TestAuthAndTenantIsolation(t *testing.T) {
	eachStore(t, func(t *testing.T, a, b client) {
		anon := client{t, a.srv, ""}
		resp, body := anon.do("GET", "/v1/projects", "")
		expect(t, resp, 401, body)
		if resp.Header.Get("WWW-Authenticate") == "" {
			t.Fatal("401 without WWW-Authenticate")
		}
		resp, body = client{t, a.srv, "sk_wrong"}.do("GET", "/v1/projects", "")
		expect(t, resp, 401, body)
		_, created := a.do("POST", "/v1/projects", `{"name":"Secret plans"}`)
		resp, body = b.do("GET", "/v1/projects/"+created["id"].(string), "")
		expect(t, resp, 404, body) // other tenant: 404, not 403, so ids can't be probed
		_, page := b.do("GET", "/v1/projects", "")
		if len(page["data"].([]any)) != 0 {
			t.Fatal("tenant B can list tenant A's projects")
		}
	})
}

func TestCursorPagination(t *testing.T) {
	eachStore(t, func(t *testing.T, a, _ client) {
		for i := 0; i < 45; i++ {
			resp, body := a.do("POST", "/v1/projects", fmt.Sprintf(`{"name":"p%02d"}`, i))
			expect(t, resp, 201, body)
		}
		seen, pages, cursor := map[string]bool{}, 0, ""
		for {
			resp, body := a.do("GET", "/v1/projects?limit=20&cursor="+cursor, "")
			expect(t, resp, 200, body)
			pages++
			for _, item := range body["data"].([]any) {
				id := item.(map[string]any)["id"].(string)
				if seen[id] {
					t.Fatalf("duplicate %s across pages", id)
				}
				seen[id] = true
			}
			if body["next_cursor"] == nil {
				break
			}
			if !strings.Contains(resp.Header.Get("Link"), `rel="next"`) {
				t.Fatal("next page without a Link header")
			}
			cursor = body["next_cursor"].(string)
		}
		if len(seen) != 45 || pages != 3 {
			t.Fatalf("saw %d items over %d pages; want 45 over 3", len(seen), pages)
		}
		for _, q := range []string{"limit=0", "limit=101", "cursor=not-a-cursor", "status=deleted"} {
			resp, body := a.do("GET", "/v1/projects?"+q, "")
			expect(t, resp, 400, body)
		}
	})
}

func TestIdempotencyKey(t *testing.T) {
	eachStore(t, func(t *testing.T, a, _ client) {
		r1, b1 := a.do("POST", "/v1/projects", `{"name":"Once"}`, "Idempotency-Key", "order-77")
		r2, b2 := a.do("POST", "/v1/projects", `{"name":"Once"}`, "Idempotency-Key", "order-77")
		expect(t, r1, 201, b1)
		expect(t, r2, 201, b2)
		if b1["id"] != b2["id"] || r2.Header.Get("Idempotent-Replayed") != "true" {
			t.Fatalf("retry created a second resource: %v vs %v", b1["id"], b2["id"])
		}
		r3, b3 := a.do("POST", "/v1/projects", `{"name":"Different"}`, "Idempotency-Key", "order-77")
		expect(t, r3, 422, b3)

		var wg sync.WaitGroup // 10 concurrent retries of one request create exactly one project
		ids := make(chan string, 10)
		for i := 0; i < 10; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				_, b := a.do("POST", "/v1/projects", `{"name":"Burst"}`, "Idempotency-Key", "burst-1")
				ids <- b["id"].(string)
			}()
		}
		wg.Wait()
		close(ids)
		unique := map[string]bool{}
		for id := range ids {
			unique[id] = true
		}
		if len(unique) != 1 {
			t.Fatalf("10 concurrent retries created %d projects", len(unique))
		}
	})
}

func TestOptimisticConcurrency(t *testing.T) {
	eachStore(t, func(t *testing.T, a, _ client) {
		_, p := a.do("POST", "/v1/projects", `{"name":"Draft"}`)
		path := "/v1/projects/" + p["id"].(string)
		resp, body := a.do("PATCH", path, `{"status":"archived"}`)
		expect(t, resp, 428, body)
		resp, body = a.do("PATCH", path, `{"name":"Final"}`, "If-Match", `"1"`)
		expect(t, resp, 200, body)
		if resp.Header.Get("ETag") != `"2"` || body["name"] != "Final" {
			t.Fatalf("after PATCH: ETag %s body %v", resp.Header.Get("ETag"), body)
		}
		resp, body = a.do("PATCH", path, `{"name":"Lost update"}`, "If-Match", `"1"`)
		expect(t, resp, 412, body) // a second writer with a stale ETag can't overwrite
		r, _ := a.do("GET", path, "", "If-None-Match", `"2"`)
		if r.StatusCode != 304 {
			t.Fatalf("conditional GET: %d, want 304", r.StatusCode)
		}
		resp, body = a.do("DELETE", path, "", "If-Match", `"1"`)
		expect(t, resp, 412, body)
		resp, body = a.do("DELETE", path, "", "If-Match", `"2"`)
		expect(t, resp, 204, body)
		resp, body = a.do("GET", path, "")
		expect(t, resp, 404, body)
	})
}

func TestRequestIDAndPanicRecovery(t *testing.T) {
	srv := httptest.NewServer(observe(slog.New(slog.NewTextHandler(io.Discard, nil)),
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("db password is hunter2") })))
	defer srv.Close()
	req, _ := http.NewRequest("GET", srv.URL+"/boom", nil)
	req.Header.Set("X-Request-Id", "trace-123")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 500 || resp.Header.Get("X-Request-Id") != "trace-123" ||
		!strings.Contains(string(raw), `"request_id":"trace-123"`) || strings.Contains(string(raw), "hunter2") {
		t.Fatalf("panic handling: %d %s", resp.StatusCode, raw)
	}
	resp2, _ := http.Get(srv.URL + "/boom")
	if !regexp.MustCompile(`^[0-9a-f-]{36}$`).MatchString(resp2.Header.Get("X-Request-Id")) {
		t.Fatalf("no generated request id: %q", resp2.Header.Get("X-Request-Id"))
	}
}

func TestOpenAPIMatchesRoutes(t *testing.T) {
	raw, err := os.ReadFile("openapi.json")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]json.RawMessage `json:"paths"`
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		t.Fatal(err)
	}
	var documented, implemented []string
	for path, ops := range spec.Paths {
		for method := range ops {
			if method != "parameters" {
				documented = append(documented, strings.ToUpper(method)+" "+path)
			}
		}
	}
	for route := range (&API{}).routeTable() {
		implemented = append(implemented, route)
	}
	sort.Strings(documented)
	sort.Strings(implemented)
	if strings.Join(documented, "\n") != strings.Join(implemented, "\n") {
		t.Fatalf("openapi.json and routes differ:\ndocumented:\n%s\nimplemented:\n%s",
			strings.Join(documented, "\n"), strings.Join(implemented, "\n"))
	}
}
```

Verified with `docker compose --profile verify up api-verify` (`go test -race`, memory and PostgreSQL stores):

```text
--- PASS: TestCreateValidationAndProblems (memory, postgres)
--- PASS: TestAuthAndTenantIsolation (memory, postgres)
--- PASS: TestCursorPagination (memory, postgres)       # 45 items, 3 pages, no duplicates or gaps
--- PASS: TestIdempotencyKey (memory, postgres)         # 10 concurrent retries -> 1 project
--- PASS: TestOptimisticConcurrency (memory, postgres)  # 428 without If-Match, 412 when stale, 304
--- PASS: TestRequestIDAndPanicRecovery                 # 500 problem with request id, no internals leaked
--- PASS: TestOpenAPIMatchesRoutes
ok  	github.com/software-blueprints/rest-api	2.673s
```

---

## 10. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Idempotency across replicas** | Rare duplicate on concurrent retries hitting different pods | The striped lock is per process | Claim the key first: `INSERT INTO idempotency_keys ... ON CONFLICT DO NOTHING` with a pending status, create, then store the response, all in one transaction. Or route by key at the gateway. |
| **2. Clients break on 412** | "Precondition failed" errors after deploy | Clients not sending `If-Match` correctly | Expected for stale writes. Clients re-GET, merge and retry. Document it in the SDK. |
| **3. Slow list endpoint** | Latency grows with data | Missing composite index for the filter | Every filter + sort combination needs `(tenant_id, filter, created_at DESC, id DESC)`. See the Query Tuning blueprint. |
| **4. Cursor errors after a deploy** | 400 invalid cursor | Cursor format changed | Version cursors (`v2:...`) and accept the previous format for one release. |
| **5. 413 for legitimate payloads** | Large batch requests rejected | 1 MiB body limit | Raise the limit per route, not globally, or move bulk work to an async import endpoint. |
| **6. Docs out of date** | CI fails `TestOpenAPIMatchesRoutes` | A route was added without a spec entry | Add the operation to `openapi.json`. That's the point of the test. |
| **7. Tenant data leak** | One tenant sees another's data | A query without `tenant_id` | Keep tenant scoping in the store layer only. For defence in depth, add Postgres RLS (see Multi-Tenant SaaS). |

---

## 11. Alert Rules

```yaml
groups:
  - name: rest_api_alerts
    rules:
      - alert: APIErrorRateHigh
        expr: sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > 0.01
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "More than 1% of API requests failing with 5xx"
          description: "Search logs by request_id from client reports. Panics are logged with the request id."

      - alert: APILatencyP99High
        expr: histogram_quantile(0.99, sum(rate(http_request_duration_seconds_bucket[5m])) by (le, route)) > 0.5
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "p99 latency above 500 ms on {{ $labels.route }}"
          description: "Check the slow_queries view for the route's query. Lists need a matching composite index."
```

Export `http_requests_total{route,status}` and `http_request_duration_seconds{route}` from the `observe` middleware (for example with OpenTelemetry; see the Observability Stack blueprint).

---

## 12. Scaffold & Run

```bash
npx software-blueprints add backend-rest-api
cd blueprints/backend-rest-api

go vet ./... && go test -race ./...                      # memory store
docker compose --profile verify up --exit-code-from api-verify api-verify   # + PostgreSQL

docker compose up -d --build api
curl -s -X POST localhost:8080/v1/projects -H 'Authorization: Bearer sk_dev_acme' \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: k1' -d '{"name":"Apollo"}'
```

---

## 13. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **RFC 9457 problem details** for every error, with request ids.
- [x] **Strict input**: content type, size, unknown fields, single object.
- [x] **Hashed API keys resolving to tenants**, and tenant-scoped queries returning 404 across tenants.
- [x] **Keyset cursor pagination** with `Link` headers.
- [x] **Idempotency-Key** on creates, replaying the first response.
- [x] **ETag / If-Match** optimistic concurrency, and `If-None-Match` caching.
- [x] **OpenAPI 3.1 spec verified against the routes** in CI.
- [ ] **Cross-replica idempotency**: claim keys in the database (failure mode 1).
- [ ] **Rate limiting per key** (see the Distributed Rate Limiter blueprint) and request metrics.
