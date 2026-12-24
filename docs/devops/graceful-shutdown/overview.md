---
sidebar_position: 1
title: "Health Checks & Graceful Shutdown: Zero-Error Deploys on Kubernetes"
description: "Liveness, readiness and startup probes done right, dependency checks with timeouts and caching, and a SIGTERM sequence (drain, wait for the load balancer, finish in-flight requests) so rolling deploys drop zero requests. Go 1.23, standard library only."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Health Checks & Graceful Shutdown

<BlueprintVerificationBadge blueprintId="devops-graceful-shutdown" />

If your service returns a burst of 502s or connection resets on every deploy, the cause is almost always one of these:

1. **Exiting on SIGTERM immediately**: in-flight requests are cut off mid-response.
2. **Shutting down before the load balancer notices**: Kubernetes removes the pod from Service endpoints *at the same time* as it sends SIGTERM. kube-proxy, ingress controllers and cloud load balancers keep routing to the pod for several seconds, and those requests hit a closed port.
3. **Liveness probes that check the database**: one database blip fails every pod's liveness at once, and Kubernetes restarts the whole fleet into a database that is already struggling.
4. **Probes with no timeout**: a hung dependency check hangs the probe, which then times out and marks a healthy pod dead.
5. **A grace period shorter than the drain**: the kubelet SIGKILLs the process half-way through shutting down cleanly.
6. **A shell as PID 1**: `sh -c "./app"` swallows SIGTERM, so the app never drains and is killed after the grace period.

This blueprint is a small Go service that gets all six right, with tests that drive the real server over HTTP, a distroless image, and Kubernetes manifests whose timings add up.

---

## 1. Architecture: Probes and the Shutdown Sequence

```mermaid
sequenceDiagram
    participant K as Kubernetes
    participant LB as kube-proxy / Ingress / LB
    participant P as Pod (app)
    participant C as Clients

    Note over K,P: Rolling deploy: new pod is Ready, old pod is terminated
    K->>P: SIGTERM (and endpoint removal starts, asynchronously)
    P->>P: draining = true: /readyz returns 503, /livez stays 200
    C->>LB: requests
    LB->>P: still routed here for a few seconds
    P-->>C: served normally during PRE_STOP_DELAY (5 s)
    LB-->>LB: endpoint removed everywhere
    P->>P: Shutdown(): stop accepting, keep-alives off
    P-->>C: in-flight requests finish (up to SHUTDOWN_TIMEOUT 20 s)
    P->>K: exit 0, before terminationGracePeriodSeconds (30 s)
```

| Probe | Question it answers | Checks dependencies? | Failure means |
| :--- | :--- | :--- | :--- |
| **`/startupz`** | Has warm-up finished? | No | Keep waiting (liveness is paused until it passes) |
| **`/readyz`** | Should this pod receive traffic now? | **Yes**, with timeouts and a cache | Removed from Service endpoints; not restarted |
| **`/livez`** | Is the process wedged beyond recovery? | **No, never** | Container is restarted |

---

## 2. Architectural Decision Record (ADR-021)

### Context
Services deploy many times a day with rolling updates. We want zero failed requests per deploy, and no restart storms when a shared dependency degrades.

### Options considered
1. **Default behaviour (exit on SIGTERM, one `/health` endpoint for everything)**: simple, but it drops requests on every deploy and couples restarts to dependency health.
2. **A `preStop: exec: sleep 5` hook**: delays SIGTERM, but needs a shell and `sleep` in the image, which distroless images don't have. The newer native `preStop: sleep` action needs Kubernetes 1.30 or later.
3. **A service mesh handles draining**: helps for proxied traffic, but the app must still finish in-flight work and handle SIGTERM.
4. **In-app drain sequence with separate probes (this blueprint)**: works on any cluster and any image, and is testable in a unit test.

### Decision
* **Three probes with distinct meanings**: liveness never checks dependencies, readiness does, and the startup probe protects slow starts.
* **Readiness checks are bounded and cached**: each check has a timeout (1 s), checks run concurrently, and results are cached (2 s), so probes from many kubelets can't overload a dependency.
* **The drain sequence lives in the app**: on SIGTERM, flip readiness, keep serving for `PRE_STOP_DELAY`, then `http.Server.Shutdown` with `SHUTDOWN_TIMEOUT`. Exit 1 if requests had to be cut off, so it shows up in metrics.
* **Timings must add up**: `terminationGracePeriodSeconds` (30) is greater than `PRE_STOP_DELAY` (5) + `SHUTDOWN_TIMEOUT` (20), plus margin.
* **The binary is PID 1 and its own probe**: an exec-form `ENTRYPOINT` on distroless, with `app -probe URL` for Docker health checks that have no `curl`.
* **Rollouts never reduce capacity**: `maxUnavailable: 0` and a `PodDisruptionBudget`.

---

## 3. Shutdown Budget

Every timer in the chain must fit inside the next one:

```text
handler_timeout (per request)  <  SHUTDOWN_TIMEOUT
PRE_STOP_DELAY                 >= endpoint propagation time (typically 2-5 s; measure yours)
PRE_STOP_DELAY + SHUTDOWN_TIMEOUT + margin  <  terminationGracePeriodSeconds
readiness detection time       =  periodSeconds x failureThreshold
```

| Setting | Value here | Why |
| :--- | :--- | :--- |
| `PRE_STOP_DELAY` | 5 s | Covers kube-proxy and ingress endpoint updates on most clusters |
| `SHUTDOWN_TIMEOUT` | 20 s | Longest normal request plus margin |
| `terminationGracePeriodSeconds` | 30 s | 5 + 20 + 5 s margin before SIGKILL |
| Readiness `periodSeconds x failureThreshold` | 2 s x 2 = 4 s | Out of rotation quickly when a dependency fails |
| Liveness `periodSeconds x failureThreshold` | 10 s x 3 = 30 s | Restart only when truly wedged, never on a blip |
| Check timeout / cache | 1 s / 2 s | Probes from N pods cost at most N / 2 dependency checks per second |

---

## 4. Probe Response Schema

`/readyz`, `/livez` and `/startupz` return the same JSON shape, so humans and dashboards can see *why* a pod is not ready:

```json
{ "status": "failing", "checks": { "dependency": "check timed out after 1s" }, "draining": false }
```

`status` is one of `ok`, `starting`, `draining` or `failing`. `checks` maps each dependency to `ok` or its error.

---

## 5. Project Structure

```text
blueprints/devops-graceful-shutdown/
├── main.go               # probes, dependency checks, drain sequence, `-probe` mode
├── main_test.go          # 9 tests driving the real server over HTTP
├── workerpool/           # bounded background jobs that finish before exit, with 5 tests
├── go.mod                # standard library only
├── Dockerfile            # static binary on distroless, exec-form ENTRYPOINT
├── docker-compose.yml    # app + Postgres dependency, health check via `/app -probe`
├── k8s/deployment.yaml   # Deployment (probes, grace period), Service, PodDisruptionBudget
└── README.md
```

---

## 6. Production Implementation (`main.go`)

```go
// Health checks and graceful shutdown for an HTTP service on Kubernetes (Go 1.23, standard library only).
//
// Probes:
//
//	/livez    "is the process alive?" Never checks dependencies: a database blip must not make
//	          Kubernetes restart every pod at once.
//	/readyz   "should I get traffic?" 503 while starting, while draining, or while a critical
//	          dependency check fails. Kubernetes removes the pod from Service endpoints.
//	/startupz "has warm-up finished?" Lets slow starters avoid being killed by the liveness probe.
//
// Shutdown on SIGTERM, in this order:
//  1. readiness flips to 503 immediately (stop being picked for new traffic)
//  2. keep serving for PRE_STOP_DELAY while endpoint removal propagates to every node and load balancer
//  3. http.Server.Shutdown: stop accepting, let in-flight requests finish (up to SHUTDOWN_TIMEOUT)
//  4. close background resources, exit 0 (or exit 1 if requests had to be cut off)
//
// Kubernetes terminationGracePeriodSeconds must exceed PRE_STOP_DELAY + SHUTDOWN_TIMEOUT.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// Config is read from the environment; tests construct it directly.
type Config struct {
	Addr            string
	PreStopDelay    time.Duration // keep serving after SIGTERM while endpoints update
	ShutdownTimeout time.Duration // max wait for in-flight requests
	CheckTimeout    time.Duration // per dependency check
	CheckCacheTTL   time.Duration // reuse a check result this long (probes run every few seconds per pod)
	WarmUp          time.Duration // simulated startup work (cache loading, migrations check, ...)
	DependencyAddr  string        // host:port that must accept TCP connections for readiness ("" = none)
}

func configFromEnv() Config {
	return Config{
		Addr:            env("ADDR", ":8080"),
		PreStopDelay:    envDuration("PRE_STOP_DELAY", 5*time.Second),
		ShutdownTimeout: envDuration("SHUTDOWN_TIMEOUT", 20*time.Second),
		CheckTimeout:    envDuration("CHECK_TIMEOUT", time.Second),
		CheckCacheTTL:   envDuration("CHECK_CACHE_TTL", 2*time.Second),
		WarmUp:          envDuration("WARM_UP", 2*time.Second),
		DependencyAddr:  os.Getenv("DEPENDENCY_ADDR"),
	}
}

// ---------------------------------------------------------------------------
// Health state and dependency checks
// ---------------------------------------------------------------------------

// Check returns nil when the dependency is usable. It must honour ctx.
type Check func(ctx context.Context) error

type cachedResult struct {
	err error
	at  time.Time
}

type Health struct {
	started  atomic.Bool
	draining atomic.Bool
	timeout  time.Duration
	ttl      time.Duration

	mu     sync.Mutex
	checks map[string]Check
	cache  map[string]cachedResult
}

func NewHealth(timeout, ttl time.Duration) *Health {
	return &Health{timeout: timeout, ttl: ttl, checks: map[string]Check{}, cache: map[string]cachedResult{}}
}

func (h *Health) AddCheck(name string, c Check) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.checks[name] = c
}

// runChecks evaluates every check concurrently, each bounded by the timeout and cached for ttl.
func (h *Health) runChecks(ctx context.Context) map[string]string {
	h.mu.Lock()
	names := make([]string, 0, len(h.checks))
	for n := range h.checks {
		names = append(names, n)
	}
	h.mu.Unlock()

	results := make(map[string]string, len(names))
	var wg sync.WaitGroup
	var rmu sync.Mutex
	for _, name := range names {
		wg.Add(1)
		go func(name string) {
			defer wg.Done()
			err := h.check(ctx, name)
			rmu.Lock()
			defer rmu.Unlock()
			if err != nil {
				results[name] = err.Error()
			} else {
				results[name] = "ok"
			}
		}(name)
	}
	wg.Wait()
	return results
}

func (h *Health) check(ctx context.Context, name string) error {
	h.mu.Lock()
	c, fn := h.cache[name], h.checks[name]
	h.mu.Unlock()
	if !c.at.IsZero() && time.Since(c.at) < h.ttl {
		return c.err
	}
	cctx, cancel := context.WithTimeout(ctx, h.timeout)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- fn(cctx) }()
	var err error
	select {
	case err = <-done:
	case <-cctx.Done():
		err = fmt.Errorf("check timed out after %s", h.timeout) // a hung check must not hang the probe
	}
	h.mu.Lock()
	h.cache[name] = cachedResult{err: err, at: time.Now()}
	h.mu.Unlock()
	return err
}

// TCPCheck is a cheap readiness check: can we open a connection to the dependency?
func TCPCheck(addr string) Check {
	return func(ctx context.Context) error {
		var d net.Dialer
		conn, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			return err
		}
		return conn.Close()
	}
}

// ProbeResponse is the JSON body of /readyz (also useful for humans and dashboards).
type ProbeResponse struct {
	Status   string            `json:"status"` // ok | starting | draining | failing
	Checks   map[string]string `json:"checks,omitempty"`
	Draining bool              `json:"draining"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (h *Health) livez(w http.ResponseWriter, _ *http.Request) {
	// Liveness stays 200 while draining: killing a draining pod would cut its in-flight requests.
	writeJSON(w, http.StatusOK, ProbeResponse{Status: "ok", Draining: h.draining.Load()})
}

func (h *Health) startupz(w http.ResponseWriter, _ *http.Request) {
	if !h.started.Load() {
		writeJSON(w, http.StatusServiceUnavailable, ProbeResponse{Status: "starting"})
		return
	}
	writeJSON(w, http.StatusOK, ProbeResponse{Status: "ok"})
}

func (h *Health) readyz(w http.ResponseWriter, r *http.Request) {
	switch {
	case h.draining.Load():
		writeJSON(w, http.StatusServiceUnavailable, ProbeResponse{Status: "draining", Draining: true})
		return
	case !h.started.Load():
		writeJSON(w, http.StatusServiceUnavailable, ProbeResponse{Status: "starting"})
		return
	}
	checks := h.runChecks(r.Context())
	for _, v := range checks {
		if v != "ok" {
			writeJSON(w, http.StatusServiceUnavailable, ProbeResponse{Status: "failing", Checks: checks})
			return
		}
	}
	writeJSON(w, http.StatusOK, ProbeResponse{Status: "ok", Checks: checks})
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

// ErrForcedShutdown means in-flight requests were still running when SHUTDOWN_TIMEOUT expired.
var ErrForcedShutdown = errors.New("shutdown timeout exceeded: in-flight requests were cut off")

// App wires routes and health; tests use it with their own listener and context.
type App struct {
	Cfg      Config
	Health   *Health
	Log      *slog.Logger
	inFlight atomic.Int64
}

func NewApp(cfg Config, log *slog.Logger) *App {
	app := &App{Cfg: cfg, Health: NewHealth(cfg.CheckTimeout, cfg.CheckCacheTTL), Log: log}
	if cfg.DependencyAddr != "" {
		app.Health.AddCheck("dependency", TCPCheck(cfg.DependencyAddr))
	}
	return app
}

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /livez", a.Health.livez)
	mux.HandleFunc("GET /readyz", a.Health.readyz)
	mux.HandleFunc("GET /startupz", a.Health.startupz)
	mux.HandleFunc("GET /work", a.work) // example business endpoint with a configurable duration
	return a.track(mux)
}

func (a *App) track(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.inFlight.Add(1)
		defer a.inFlight.Add(-1)
		next.ServeHTTP(w, r)
	})
}

func (a *App) work(w http.ResponseWriter, r *http.Request) {
	ms, _ := strconv.Atoi(r.URL.Query().Get("ms"))
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		writeJSON(w, http.StatusOK, map[string]any{"done": true, "ms": ms})
	case <-r.Context().Done(): // client went away, or the server cut us off at the shutdown deadline
	}
}

// Run serves on ln until ctx is cancelled (SIGTERM), then performs the graceful shutdown sequence.
func (a *App) Run(ctx context.Context, ln net.Listener) error {
	srv := &http.Server{
		Handler:           a.routes(),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()

	go func() { // startup work happens while the server already answers probes
		time.Sleep(a.Cfg.WarmUp)
		a.Health.started.Store(true)
		a.Log.Info("startup complete", "addr", ln.Addr().String())
	}()

	select {
	case err := <-serveErr:
		return err
	case <-ctx.Done():
	}

	// 1. Stop being selected for new traffic.
	a.Health.draining.Store(true)
	a.Log.Info("SIGTERM: draining", "pre_stop_delay", a.Cfg.PreStopDelay, "in_flight", a.inFlight.Load())

	// 2. Endpoint removal is asynchronous: kube-proxy, ingress and cloud LBs keep sending
	//    requests for a few seconds. Keep serving them normally.
	time.Sleep(a.Cfg.PreStopDelay)
	srv.SetKeepAlivesEnabled(false) // clients reconnect elsewhere instead of reusing this pod

	// 3. Stop accepting and wait for in-flight requests.
	sctx, cancel := context.WithTimeout(context.Background(), a.Cfg.ShutdownTimeout)
	defer cancel()
	if err := srv.Shutdown(sctx); err != nil {
		_ = srv.Close()
		a.Log.Error("forced shutdown", "in_flight", a.inFlight.Load())
		return ErrForcedShutdown
	}

	// 4. Close background resources here (DB pools, consumers, tracers) before exiting.
	a.Log.Info("shutdown complete")
	return nil
}

// ---------------------------------------------------------------------------
// main: also usable as its own probe (`app -probe URL`) in images without curl
// ---------------------------------------------------------------------------

func main() {
	if len(os.Args) == 3 && os.Args[1] == "-probe" {
		client := http.Client{Timeout: 2 * time.Second}
		resp, err := client.Get(os.Args[2])
		if err != nil || resp.StatusCode != http.StatusOK {
			os.Exit(1)
		}
		os.Exit(0)
	}

	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	cfg := configFromEnv()
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		log.Error("listen", "err", err)
		os.Exit(1)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := NewApp(cfg, log).Run(ctx, ln); err != nil {
		log.Error("exit", "err", err)
		os.Exit(1)
	}
}

func env(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func envDuration(key string, def time.Duration) time.Duration {
	if v := os.Getenv(key); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			return d
		}
	}
	return def
}
```

```go title="go.mod"
module github.com/software-blueprints/health-graceful-shutdown

go 1.23
```

### Finish background work too

`http.Server.Shutdown` waits for requests, not for goroutines they started. A handler that runs `go sendEmail(order)` and returns loses that email on every deploy. It also has no limit, so a traffic spike can start enough goroutines to use up the memory or the database connections.

This pool fixes both. A fixed number of workers take jobs from a queue of fixed size, and `Shutdown` stops new jobs and waits for the accepted ones.

```go title="workerpool/pool.go"
// Package workerpool runs background jobs with a fixed number of goroutines and a bounded queue.
package workerpool

import (
	"context"
	"errors"
	"log/slog"
	"runtime/debug"
	"sync"
	"time"
)

var (
	ErrQueueFull = errors.New("worker pool: queue is full") // answer 503, or do the work inside the request
	ErrStopped   = errors.New("worker pool: shutting down")
)

// Job must return soon after ctx is cancelled.
type Job func(ctx context.Context) error

type Pool struct {
	log     *slog.Logger
	timeout time.Duration
	jobs    chan Job
	workers sync.WaitGroup
	ctx     context.Context
	cancel  context.CancelFunc

	mu      sync.RWMutex // guards stopped, and closing jobs while Submit is sending
	stopped bool
}

// New starts the workers. timeout limits each job.
func New(workers, queue int, timeout time.Duration, log *slog.Logger) *Pool {
	ctx, cancel := context.WithCancel(context.Background())
	p := &Pool{log: log, timeout: timeout, jobs: make(chan Job, queue), ctx: ctx, cancel: cancel}
	for range workers {
		p.workers.Add(1)
		go func() {
			defer p.workers.Done()
			for job := range p.jobs {
				p.run(job)
			}
		}()
	}
	return p
}

// Submit never blocks: it reports ErrQueueFull instead of letting work pile up.
func (p *Pool) Submit(job Job) error {
	p.mu.RLock()
	defer p.mu.RUnlock()
	if p.stopped {
		return ErrStopped
	}
	select {
	case p.jobs <- job:
		return nil
	default:
		return ErrQueueFull
	}
}

func (p *Pool) run(job Job) {
	defer func() { // a panic in one job must not stop the whole service
		if r := recover(); r != nil {
			p.log.Error("job panicked", "panic", r, "stack", string(debug.Stack()))
		}
	}()
	ctx, cancel := context.WithTimeout(p.ctx, p.timeout)
	defer cancel()
	if err := job(ctx); err != nil {
		p.log.Error("job failed", "err", err)
	}
}

// Shutdown refuses new jobs and waits for the accepted ones. If ctx ends first, it cancels
// the jobs still running and returns ctx's error.
func (p *Pool) Shutdown(ctx context.Context) error {
	p.mu.Lock()
	if !p.stopped {
		p.stopped = true
		close(p.jobs) // workers finish what is queued, then exit
	}
	p.mu.Unlock()

	defer p.cancel()
	done := make(chan struct{})
	go func() { p.workers.Wait(); close(done) }()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
```

Create the pool in `main`, then shut it down in step 4 of `Run`, after the HTTP server has stopped. No handler can submit a job by then:

```go
	// 4. Finish background jobs with the time that is left of SHUTDOWN_TIMEOUT.
	if err := a.Jobs.Shutdown(sctx); err != nil {
		return fmt.Errorf("background jobs were cut off: %w", err)
	}
```

Queued jobs live in memory, so a crash still loses them. For work that must happen, use the [Background Job Queue](/docs/backend/background-job-queue/overview).

---

## 7. Container Image & Compose Stack

```dockerfile title="Dockerfile"
# Static binary on distroless: no shell, so the binary is its own health probe (`/app -probe URL`)
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/app /app
EXPOSE 8080
USER nonroot
# The exec form makes /app PID 1, so it receives SIGTERM directly.
ENTRYPOINT ["/app"]
```

```yaml
services:
  # The dependency readiness depends on: stop it to watch /readyz go 503 while /livez stays 200
  app-db:
    image: postgres:16-alpine
    container_name: app-db
    environment:
      POSTGRES_PASSWORD: postgres
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 5s
      timeout: 3s
      retries: 10

  app:
    build: .
    container_name: app
    ports:
      - "8080:8080"
    environment:
      DEPENDENCY_ADDR: app-db:5432
      PRE_STOP_DELAY: 5s
      SHUTDOWN_TIMEOUT: 20s
      WARM_UP: 2s
    healthcheck:
      test: ["CMD", "/app", "-probe", "http://localhost:8080/readyz"]
      interval: 5s
      timeout: 3s
      retries: 3
      start_period: 10s
    stop_grace_period: 30s          # > PRE_STOP_DELAY + SHUTDOWN_TIMEOUT
    depends_on:
      app-db:
        condition: service_healthy
```

---

## 8. Kubernetes Manifests

```yaml title="k8s/deployment.yaml"
apiVersion: apps/v1
kind: Deployment
metadata:
  name: app
  labels: { app: app }
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 }   # never drop below desired capacity
  selector:
    matchLabels: { app: app }
  template:
    metadata:
      labels: { app: app }
    spec:
      # Must exceed PRE_STOP_DELAY + SHUTDOWN_TIMEOUT, or the kubelet SIGKILLs mid-drain.
      terminationGracePeriodSeconds: 30
      containers:
        - name: app
          image: registry.example.com/app:1.0.0
          ports:
            - { name: http, containerPort: 8080 }
          env:
            - { name: PRE_STOP_DELAY, value: "5s" }
            - { name: SHUTDOWN_TIMEOUT, value: "20s" }
            - { name: DEPENDENCY_ADDR, value: "postgres.default.svc:5432" }
          startupProbe:                      # up to 60 s to warm up before liveness applies
            httpGet: { path: /startupz, port: http }
            periodSeconds: 2
            failureThreshold: 30
          readinessProbe:                    # out of endpoints within ~4 s of failing
            httpGet: { path: /readyz, port: http }
            periodSeconds: 2
            timeoutSeconds: 2
            failureThreshold: 2
          livenessProbe:                     # restart only if the process is truly stuck
            httpGet: { path: /livez, port: http }
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          resources:
            requests: { cpu: 100m, memory: 64Mi }
            limits: { memory: 128Mi }
          securityContext:
            runAsNonRoot: true
            readOnlyRootFilesystem: true
            allowPrivilegeEscalation: false
---
apiVersion: v1
kind: Service
metadata:
  name: app
spec:
  selector: { app: app }
  ports:
    - { name: http, port: 80, targetPort: http }
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: app
spec:
  minAvailable: 2                    # node drains and upgrades never take more than one pod at a time
  selector:
    matchLabels: { app: app }
```

---

## 9. Verification Suite (`main_test.go`)

Each test starts the real `App` on a real TCP port. "SIGTERM" is the cancellation of the context that `signal.NotifyContext` provides in production.

```go title="main_test.go"
// Verification suite for health checks and graceful shutdown: run with `go test -v ./...`.
// Every test starts the real App on a real TCP port and drives it over HTTP.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"testing"
	"time"
)

func testConfig() Config {
	return Config{
		PreStopDelay:    300 * time.Millisecond,
		ShutdownTimeout: 2 * time.Second,
		CheckTimeout:    200 * time.Millisecond,
		CheckCacheTTL:   0,
		WarmUp:          0,
	}
}

// start runs an App on a free port and returns its base URL, a "SIGTERM" func and the Run result.
func start(t *testing.T, cfg Config, setup func(*App)) (*App, string, context.CancelFunc, <-chan error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	app := NewApp(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if setup != nil {
		setup(app)
	}
	ctx, sigterm := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.Run(ctx, ln) }()
	url := "http://" + ln.Addr().String()
	waitFor(t, func() bool { _, err := http.Get(url + "/livez"); return err == nil })
	return app, url, sigterm, done
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met within 3s")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func get(t *testing.T, url string) (int, ProbeResponse) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	var body ProbeResponse
	_ = json.NewDecoder(resp.Body).Decode(&body)
	return resp.StatusCode, body
}

func TestLivenessIgnoresDependencies(t *testing.T) {
	_, url, sigterm, _ := start(t, testConfig(), func(a *App) {
		a.Health.AddCheck("database", func(context.Context) error { return errors.New("connection refused") })
	})
	defer sigterm()
	if code, _ := get(t, url+"/livez"); code != http.StatusOK {
		t.Fatalf("livez = %d with a failing dependency; want 200 (a DB blip must not restart every pod)", code)
	}
	code, body := get(t, url+"/readyz")
	if code != http.StatusServiceUnavailable || body.Checks["database"] != "connection refused" {
		t.Fatalf("readyz = %d %+v; want 503 naming the failing check", code, body)
	}
}

func TestReadyWhenDependenciesHealthy(t *testing.T) {
	dep, _ := net.Listen("tcp", "127.0.0.1:0") // a real TCP dependency
	defer dep.Close()
	cfg := testConfig()
	cfg.DependencyAddr = dep.Addr().String()
	_, url, sigterm, _ := start(t, cfg, nil)
	defer sigterm()
	code, body := get(t, url+"/readyz")
	if code != http.StatusOK || body.Checks["dependency"] != "ok" {
		t.Fatalf("readyz = %d %+v; want 200 with dependency ok", code, body)
	}
}

func TestNotReadyUntilStartupCompletes(t *testing.T) {
	cfg := testConfig()
	cfg.WarmUp = 400 * time.Millisecond
	_, url, sigterm, _ := start(t, cfg, nil)
	defer sigterm()
	if code, body := get(t, url+"/readyz"); code != http.StatusServiceUnavailable || body.Status != "starting" {
		t.Fatalf("readyz during warm-up = %d %q; want 503 starting", code, body.Status)
	}
	if code, _ := get(t, url+"/startupz"); code != http.StatusServiceUnavailable {
		t.Fatalf("startupz during warm-up = %d; want 503", code)
	}
	waitFor(t, func() bool { c, _ := get(t, url+"/readyz"); return c == http.StatusOK })
}

func TestHungCheckDoesNotHangProbe(t *testing.T) {
	_, url, sigterm, _ := start(t, testConfig(), func(a *App) {
		a.Health.AddCheck("slow-cache", func(ctx context.Context) error { time.Sleep(5 * time.Second); return nil })
	})
	defer sigterm()
	began := time.Now()
	code, body := get(t, url+"/readyz")
	if took := time.Since(began); took > time.Second {
		t.Fatalf("readyz took %s; a hung check must be bounded by CHECK_TIMEOUT", took)
	}
	if code != http.StatusServiceUnavailable || body.Checks["slow-cache"] == "ok" {
		t.Fatalf("readyz = %d %+v; want 503 with a timeout for slow-cache", code, body)
	}
}

func TestSigtermFlipsReadinessButKeepsServing(t *testing.T) {
	cfg := testConfig()
	cfg.PreStopDelay = 500 * time.Millisecond
	_, url, sigterm, done := start(t, cfg, nil)
	sigterm()
	waitFor(t, func() bool { c, _ := get(t, url+"/readyz"); return c == http.StatusServiceUnavailable })
	_, body := get(t, url+"/readyz")
	if !body.Draining {
		t.Fatalf("readyz body %+v; want draining=true", body)
	}
	// Load balancers still route here for a few seconds: those requests must succeed.
	resp, err := http.Get(url + "/work?ms=10")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("request during pre-stop delay failed: %v", err)
	}
	if code, _ := get(t, url+"/livez"); code != http.StatusOK {
		t.Fatalf("livez while draining = %d; want 200 (don't kill a draining pod)", code)
	}
	if err := <-done; err != nil {
		t.Fatalf("Run returned %v; want clean shutdown", err)
	}
}

func TestInFlightRequestsFinish(t *testing.T) {
	app, url, sigterm, done := start(t, testConfig(), nil)
	var wg sync.WaitGroup
	codes := make([]int, 5)
	for i := range codes {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			resp, err := http.Get(url + "/work?ms=800") // longer than the pre-stop delay
			if err == nil {
				codes[i] = resp.StatusCode
				resp.Body.Close()
			}
		}(i)
	}
	waitFor(t, func() bool { return app.inFlight.Load() == 5 })
	sigterm()
	wg.Wait()
	for i, c := range codes {
		if c != http.StatusOK {
			t.Fatalf("in-flight request %d got %d; want 200", i, c)
		}
	}
	if err := <-done; err != nil {
		t.Fatalf("Run returned %v; want clean shutdown", err)
	}
}

func TestNewConnectionsRefusedAfterShutdown(t *testing.T) {
	_, url, sigterm, done := start(t, testConfig(), nil)
	sigterm()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	client := http.Client{Timeout: 500 * time.Millisecond}
	if _, err := client.Get(url + "/livez"); err == nil {
		t.Fatal("server still accepting connections after shutdown")
	}
}

func TestShutdownTimeoutCutsOffStuckRequests(t *testing.T) {
	cfg := testConfig()
	cfg.ShutdownTimeout = 300 * time.Millisecond
	app, url, sigterm, done := start(t, cfg, nil)
	go func() { _, _ = http.Get(url + "/work?ms=10000") }() // a request that would outlive the grace period
	waitFor(t, func() bool { return app.inFlight.Load() == 1 })
	began := time.Now()
	sigterm()
	err := <-done
	if !errors.Is(err, ErrForcedShutdown) {
		t.Fatalf("Run returned %v; want ErrForcedShutdown", err)
	}
	if took := time.Since(began); took > 2*time.Second {
		t.Fatalf("shutdown took %s; want PRE_STOP_DELAY + SHUTDOWN_TIMEOUT (~0.6s)", took)
	}
}

func TestCheckResultsAreCached(t *testing.T) {
	cfg := testConfig()
	cfg.CheckCacheTTL = time.Minute
	calls := 0
	var mu sync.Mutex
	_, url, sigterm, _ := start(t, cfg, func(a *App) {
		a.Health.AddCheck("db", func(context.Context) error { mu.Lock(); calls++; mu.Unlock(); return nil })
	})
	defer sigterm()
	for i := 0; i < 20; i++ {
		get(t, url+"/readyz")
	}
	if calls != 1 {
		t.Fatalf("dependency checked %d times for 20 probes; want 1 (cached)", calls)
	}
}
```

```go title="workerpool/pool_test.go"
package workerpool

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func TestShutdownFinishesAcceptedJobs(t *testing.T) {
	p := New(2, 50, time.Second, quiet)
	var done atomic.Int32
	for range 50 {
		if err := p.Submit(func(context.Context) error { time.Sleep(time.Millisecond); done.Add(1); return nil }); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if done.Load() != 50 {
		t.Fatalf("%d of 50 jobs finished", done.Load())
	}
	if err := p.Submit(func(context.Context) error { return nil }); !errors.Is(err, ErrStopped) {
		t.Fatalf("Submit after Shutdown = %v, want ErrStopped", err)
	}
}

func TestFullQueueIsReported(t *testing.T) {
	p := New(1, 1, time.Minute, quiet)
	started, release := make(chan struct{}), make(chan struct{})
	_ = p.Submit(func(context.Context) error { close(started); <-release; return nil })
	<-started // the only worker is busy, so the next job fills the queue
	noop := func(context.Context) error { return nil }
	if err := p.Submit(noop); err != nil {
		t.Fatal(err)
	}
	if err := p.Submit(noop); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("got %v, want ErrQueueFull", err)
	}
	close(release)
	_ = p.Shutdown(context.Background())
}

func TestPanicDoesNotStopTheWorker(t *testing.T) {
	p := New(1, 2, time.Second, quiet)
	var ran atomic.Bool
	_ = p.Submit(func(context.Context) error { panic("bug") })
	_ = p.Submit(func(context.Context) error { ran.Store(true); return nil })
	if err := p.Shutdown(context.Background()); err != nil || !ran.Load() {
		t.Fatalf("the job after the panic did not run (%v)", err)
	}
}

func TestShutdownDeadlineCancelsRunningJobs(t *testing.T) {
	p := New(1, 1, time.Minute, quiet)
	started, cancelled := make(chan struct{}), make(chan struct{})
	_ = p.Submit(func(ctx context.Context) error { close(started); <-ctx.Done(); close(cancelled); return ctx.Err() })
	<-started
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := p.Shutdown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("got %v, want DeadlineExceeded", err)
	}
	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("the running job was not cancelled")
	}
}

// Jobs that arrive during shutdown must be refused, not crash the process.
func TestSubmitDuringShutdown(t *testing.T) {
	for range 200 {
		p := New(4, 8, time.Second, quiet)
		var accepted, ran atomic.Int32
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 20 {
					if p.Submit(func(context.Context) error { ran.Add(1); return nil }) == nil {
						accepted.Add(1)
					}
				}
			}()
		}
		if err := p.Shutdown(context.Background()); err != nil {
			t.Fatal(err)
		}
		wg.Wait()
		if accepted.Load() != ran.Load() {
			t.Fatalf("accepted %d jobs but ran %d", accepted.Load(), ran.Load())
		}
	}
}
```

Verified with `go vet ./... && go test -race -count=3 ./...` (Go 1.23):

```text
--- PASS: TestLivenessIgnoresDependencies (0.01s)
--- PASS: TestReadyWhenDependenciesHealthy (0.00s)
--- PASS: TestNotReadyUntilStartupCompletes (0.41s)
--- PASS: TestHungCheckDoesNotHangProbe (0.21s)
--- PASS: TestSigtermFlipsReadinessButKeepsServing (0.51s)
--- PASS: TestInFlightRequestsFinish (0.85s)
--- PASS: TestNewConnectionsRefusedAfterShutdown (0.30s)
--- PASS: TestShutdownTimeoutCutsOffStuckRequests (0.61s)
--- PASS: TestCheckResultsAreCached (0.00s)
ok  	github.com/software-blueprints/health-graceful-shutdown	2.912s
```

End to end with Docker Compose:

```text
ready: 200  live: 200
db down -> ready: {"status":"failing","checks":{"dependency":"check timed out after 1s"},"draining":false}  live: 200
db back -> ready: 200
in-flight request during stop -> 200          # a 3 s request started just before `docker stop`
{"msg":"SIGTERM: draining","pre_stop_delay":5000000000,"in_flight":1}
{"msg":"shutdown complete"}                   # exit code 0
```

---

## 10. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. 502s during every deploy** | Errors cluster at rollout time | Pod stops before endpoints update | Raise `PRE_STOP_DELAY` to your measured propagation time. Check that readiness flips to 503 on SIGTERM. |
| **2. Restart storm** | Every pod restarts together | Liveness checks a shared dependency | Liveness must only fail when the process is wedged. Move dependency checks to readiness. |
| **3. SIGKILL mid-drain** | `Exit 137`, cut-off requests | Grace period shorter than delay + timeout | Recompute the budget in Section 3. Raise `terminationGracePeriodSeconds`. |
| **4. App never sees SIGTERM** | Every stop takes the full grace period | A shell is PID 1 | Use an exec-form `ENTRYPOINT`, or `exec` in shell scripts, or `init: true` / tini. |
| **5. Probe timeouts under load** | Ready pods flap, capacity drops | Slow dependency checks run on every probe | Keep the check timeout below the probe `timeoutSeconds`, and cache results. |
| **6. All pods unready, total outage** | Readiness fails everywhere | A non-critical dependency is in readiness | Only gate readiness on dependencies the pod truly cannot serve without. Degrade gracefully for the rest. |
| **7. Slow start killed in a loop** | `CrashLoopBackOff` during warm-up | Liveness starts before warm-up ends | Use the startup probe. Liveness is paused until it succeeds. |

---

## 11. Alert Rules

These use [kube-state-metrics](https://github.com/kubernetes/kube-state-metrics).

```yaml
groups:
  - name: pod_lifecycle_alerts
    rules:
      - alert: PodRestartingFrequently
        expr: increase(kube_pod_container_status_restarts_total[30m]) > 3
        for: 0m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.pod }} restarted more than 3 times in 30 minutes"
          description: "Check liveness probe failures and OOM kills (kubectl describe pod)."

      - alert: PodReadinessFlapping
        expr: changes(kube_pod_status_ready{condition="true"}[15m]) > 6
        for: 0m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.pod }} readiness changed more than 6 times in 15 minutes"
          description: "A dependency check is flapping or timing out. Inspect GET /readyz for the failing check."

      - alert: DeploymentBelowDesiredCapacity
        expr: kube_deployment_status_replicas_available < kube_deployment_spec_replicas
        for: 10m
        labels:
          severity: critical
        annotations:
          summary: "{{ $labels.deployment }} has fewer available replicas than desired for 10 minutes"
          description: "Pods are failing readiness or not scheduling. Check events and /readyz."
```

---

## 12. Scaffold & Run

```bash
npx software-blueprints add devops-graceful-shutdown
cd blueprints/devops-graceful-shutdown

go vet ./... && go test -race ./...          # verification suite

docker compose up -d --build --wait
curl -s localhost:8080/readyz
docker compose stop app-db && sleep 3 && curl -s localhost:8080/readyz   # 503, livez still 200
docker compose start app-db
docker stop app                                # watch: draining -> shutdown complete, exit 0
```

---

## 13. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **Liveness never checks dependencies**; readiness does, with timeouts and caching.
- [x] **Startup probe** for warm-up.
- [x] **Drain sequence**: readiness 503, keep serving through `PRE_STOP_DELAY`, finish in-flight requests, then exit.
- [x] **Timings add up**: grace period greater than delay plus shutdown timeout.
- [x] **Binary is PID 1** (exec-form entrypoint), with a built-in `-probe` mode for shell-less images.
- [x] **No capacity loss on rollout**: `maxUnavailable: 0` and a PodDisruptionBudget.
- [ ] **Measure endpoint propagation** on your cluster and set `PRE_STOP_DELAY` to match.
- [ ] **Finish background jobs** with a bounded pool, not bare `go` statements in handlers.
- [ ] **Close your own resources** (DB pools, consumers, tracers) in step 4 of `Run`.
