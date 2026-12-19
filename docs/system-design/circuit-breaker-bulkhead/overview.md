---
sidebar_position: 8
title: "Circuit Breaker & Bulkhead Isolation"
description: "Production Level 3 reference: High-resilience distributed fault protection combining 3-state Circuit Breakers, Bulkhead counting semaphores, Exponential Backoff with Full Jitter, and Little's Law concurrency sizing."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Circuit Breaker & Bulkhead Isolation

<BlueprintVerificationBadge
  blueprintId="sys-circuit-breaker"
  lastVerifiedDate="December 2026"
  runtimeVersion="Go 1.23, standard library only"
  dockerStatus="Gateway + controllable upstream; outage, recovery and bulkhead verified end to end"
  testSuite="12 unit tests (race detector) + end-to-end chaos test against live containers"
  ciStatus="Passing"
/>

When a downstream microservice or database experiences latency degradation, socket timeouts, or complete outages, naive upstream clients continue retrying synchronously. This triggers a catastrophic **cascading collapse**: connection pools exhaust, OS thread workers lock up across the entire fleet, and an outage in a non-critical peripheral service (such as recommendation scoring) brings down core revenue-generating checkout flows.

This blueprint documents an enterprise **Level 3 Production Validated Architecture** combining two foundational resilience patterns:
1. **3-State Circuit Breaker**: Fast-fails requests to unhealthy dependencies in sub-millisecond time (`< 0.2ms`) without network overhead, giving struggling services breathing room to recover.
2. **Bulkhead Isolation**: Partitions concurrency resources via counting semaphores so that the total failure of one downstream service cannot starve or exhaust thread pools for other endpoints.

---

## 01. Overview & Operational Constraints

### Problem Statement
In microservice architectures with 20+ interconnected network hops, individual component failures are continuous and guaranteed. An enterprise resilience harness must:
1. **Prevent Cascading Outages**: Fast-fail traffic immediately upon dependency health deterioration.
2. **Resource Boundary Enforcement**: Hard-cap concurrency per external integration so slow responses cannot consume global thread pools.
3. **Harmonic Synchronization Defense**: Use uniform random jitter to prevent retrying clients from bombarding recovering services in synchronized harmonic bursts.

### Quantitative Production SLOs
| Metric / Parameter | Production Target | Failure Condition |
| :--- | :--- | :--- |
| **Fast-Fail Latency (Open State)** | **&lt; 0.2 milliseconds** | Network socket creation attempted |
| **Bulkhead Rejection Overhead** | **&lt; 50 nanoseconds** | Thread synchronization lock contention |
| **Canary Probe Success Threshold** | **90.0% Success** over 5 canary calls | Premature transition to Closed state |
| **Cascading Collapse Resistance** | **100.0% Isolation** | Global worker thread starvation |

---

## 02. Architecture & State Machine

```mermaid
stateDiagram-v2
    [*] --> Closed: Initial Operational State

    state Closed {
        [*] --> Monitoring
        Monitoring --> Monitoring: Success / Error metrics recorded in sliding window
    }

    Closed --> Open: Failure Rate >= Threshold (e.g. 50% over min 20 requests)
    
    state Open {
        [*] --> FastFail
        FastFail --> FastFail: Immediate ErrCircuitOpen returned in < 0.2ms without network I/O
    }

    Open --> HalfOpen: Cool-down duration elapsed (e.g. 10s sleep window)

    state HalfOpen {
        [*] --> ProbeCanary
        ProbeCanary --> ProbeCanary: Allow exactly N canary probe requests through
    }

    HalfOpen --> Closed: Probe success rate >= 90% (Dependency recovery verified!)
    HalfOpen --> Open: Any probe fails (Immediate trip back to Open)
```

---

## 03. Technology Decisions & Tradeoffs

```
┌────────────────────────────────────────────────────────────────────────┐
│ Architecture Decision Record: ADR-010                                  │
│ Client-Side Breakers & Semaphores vs Service Mesh Outlier Detection    │
├────────────────────────────────────────────────────────────────────────┤
│ STATUS: ACCEPTED                                                       │
│ DRIVERS: Sub-millisecond fast-fail, granular fallback execution,       │
│ zero proxy hop overhead, and local degraded response generation.       │
│                                                                        │
│ DECISION: Implement in-process client-side Circuit Breakers and        │
│ Bulkheads in Go/Java with degraded fallback hooks; augment with Envoy  │
│ outlier detection at the infrastructure layer.                         │
│                                                                        │
│ TRADEOFF ANALYSIS:                                                     │
│ + Enables graceful fallbacks (e.g. return cached recommendations).     │
│ + Zero proxy hop serialization latency.                                │
│ - Requires resilience library integration within each service binary.  │
│                                                                        │
│ MITIGATION:                                                            │
│ Standardize on reusable Go resilience middleware and Java Resilience4j │
│ packages with shared Prometheus telemetry metrics.                     │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 04. Concurrency Sizing: Little's Law

To size bulkhead concurrency limits without guessing, apply **Little's Law**:

```
Bulkhead Capacity = (Target Throughput RPS * P99 Latency Seconds) * 1.5 Safety Headroom
```

### Real-World Example: Payment Gateway Integration
* Expected Peak Load: **500 requests / sec**
* Target P99 Latency: **80 milliseconds (0.080s)**
* Concurrency Calculation: `500 * 0.080 = 40 active requests`
* With 1.5x Headroom: `40 * 1.5 = 60 Semaphore Slots`

Setting the Bulkhead capacity to **60** guarantees that even during traffic spikes, the payment service will never consume more than 60 concurrent worker slots, leaving the remaining 940 slots on a 1,000-thread server available for other APIs.

---

## 05. Production Implementation

The package keeps outcomes in a **rolling window** of the last `WindowSize` calls. An earlier version of this blueprint used counters that only reset on state changes: after a long healthy stretch, an outage diluted into a tiny failure ratio and the breaker never tripped (`TestOldSuccessesDoNotDiluteANewOutage` covers this). Half-open probing is bounded to `HalfOpenCanaries` concurrent calls, and a generation counter discards results from calls admitted under an earlier state.

```go title="resilience/breaker.go"
// Package resilience: a 3-state circuit breaker with a bulkhead, per-call timeout and full-jitter backoff.
//
//	CLOSED     calls flow; outcomes go into a rolling window of the last WindowSize calls.
//	           Trips to OPEN when the window holds >= MinRequests outcomes and the failure ratio
//	           reaches FailureThreshold. (A rolling window, so old successes can't dilute a new outage.)
//	OPEN       calls fail fast with ErrCircuitOpen, without touching the dependency, for CoolDown.
//	HALF_OPEN  up to HalfOpenCanaries calls are let through at once; the rest fail fast.
//	           HalfOpenCanaries consecutive successes close the breaker; any failure re-opens it.
//
// The bulkhead caps concurrent calls (size it with Little's Law); excess calls fail fast with
// ErrBulkheadFull instead of queueing behind a slow dependency.
package resilience

import (
	"context"
	"errors"
	"math"
	"math/rand"
	"sync"
	"time"
)

var (
	ErrCircuitOpen  = errors.New("circuit breaker is open")
	ErrBulkheadFull = errors.New("bulkhead full: concurrency limit reached")
	ErrTimeout      = errors.New("call timed out")
)

type State int32

const (
	Closed State = iota
	HalfOpen
	Open
)

func (s State) String() string {
	return [...]string{"CLOSED", "HALF_OPEN", "OPEN"}[s]
}

type Config struct {
	Name             string
	MaxConcurrent    int           // bulkhead size
	WindowSize       int           // rolling window of outcomes evaluated in CLOSED
	MinRequests      int           // don't judge a dependency on fewer samples than this
	FailureThreshold float64       // e.g. 0.5 = trip at 50% failures in the window
	CoolDown         time.Duration // time spent OPEN before probing
	HalfOpenCanaries int           // probes allowed at once, and successes needed to close
	Timeout          time.Duration // per-call deadline; a timeout counts as a failure
	OnStateChange    func(name string, from, to State)
	Now              func() time.Time // injectable clock for tests
}

func (c *Config) defaults() {
	if c.MaxConcurrent <= 0 {
		c.MaxConcurrent = 50
	}
	if c.WindowSize <= 0 {
		c.WindowSize = 20
	}
	if c.MinRequests <= 0 || c.MinRequests > c.WindowSize {
		c.MinRequests = min(10, c.WindowSize)
	}
	if c.FailureThreshold <= 0 || c.FailureThreshold > 1 {
		c.FailureThreshold = 0.5
	}
	if c.CoolDown <= 0 {
		c.CoolDown = 10 * time.Second
	}
	if c.HalfOpenCanaries <= 0 {
		c.HalfOpenCanaries = 3
	}
	if c.Timeout <= 0 {
		c.Timeout = time.Second
	}
	if c.Now == nil {
		c.Now = time.Now
	}
}

type Breaker struct {
	cfg      Config
	bulkhead chan struct{}

	mu        sync.Mutex
	state     State
	window    []bool // ring buffer of outcomes, true = failure
	next      int
	filled    int
	failures  int
	openedAt  time.Time
	gen       uint64 // bumped on every transition: results from an earlier state are ignored
	probes    int    // in-flight HALF_OPEN calls
	successes int    // consecutive HALF_OPEN successes
}

func New(cfg Config) *Breaker {
	cfg.defaults()
	return &Breaker{cfg: cfg, bulkhead: make(chan struct{}, cfg.MaxConcurrent), window: make([]bool, cfg.WindowSize)}
}

func (b *Breaker) State() State {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.maybeHalfOpen()
	return b.state
}

// InFlight is the number of calls currently holding a bulkhead slot.
func (b *Breaker) InFlight() int { return len(b.bulkhead) }

// Capacity is the bulkhead size.
func (b *Breaker) Capacity() int { return cap(b.bulkhead) }

// Execute runs op under the bulkhead, breaker and timeout. If fallback is non-nil it receives
// the error (ErrCircuitOpen, ErrBulkheadFull, ErrTimeout or op's error) and its result is returned.
func (b *Breaker) Execute(ctx context.Context, op func(context.Context) error, fallback func(error) error) error {
	err := b.execute(ctx, op)
	if err != nil && fallback != nil {
		return fallback(err)
	}
	return err
}

func (b *Breaker) execute(ctx context.Context, op func(context.Context) error) error {
	t, err := b.admit()
	if err != nil {
		return err
	}
	select {
	case b.bulkhead <- struct{}{}:
	default:
		b.release(t)
		return ErrBulkheadFull
	}
	defer func() { <-b.bulkhead }()

	callCtx, cancel := context.WithTimeout(ctx, b.cfg.Timeout)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- op(callCtx) }()
	var opErr error
	select {
	case opErr = <-done:
	case <-callCtx.Done():
		opErr = ErrTimeout
		if ctx.Err() != nil { // the caller gave up: not the dependency's fault
			b.release(t)
			return ctx.Err()
		}
	}
	b.record(t, opErr != nil)
	return opErr
}

type ticket struct {
	probe bool   // holds a HALF_OPEN canary slot
	gen   uint64 // state generation at admission
}

// admit decides whether a call may proceed.
func (b *Breaker) admit() (ticket, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.maybeHalfOpen()
	t := ticket{gen: b.gen}
	switch b.state {
	case Open:
		return t, ErrCircuitOpen
	case HalfOpen:
		if b.probes >= b.cfg.HalfOpenCanaries {
			return t, ErrCircuitOpen // probing capacity used: everyone else still fails fast
		}
		b.probes++
		t.probe = true
	}
	return t, nil
}

func (b *Breaker) release(t ticket) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if t.probe && t.gen == b.gen {
		b.probes--
	}
}

func (b *Breaker) record(t ticket, failed bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if t.gen != b.gen {
		return // admitted under an earlier state (e.g. started CLOSED, finished after a trip)
	}
	if t.probe {
		b.probes--
	}
	switch b.state {
	case HalfOpen:
		if failed {
			b.transition(Open)
			return
		}
		b.successes++
		if b.successes >= b.cfg.HalfOpenCanaries {
			b.transition(Closed)
		}
	case Closed:
		if b.filled == len(b.window) && b.window[b.next] {
			b.failures-- // the outcome falling out of the window
		}
		b.window[b.next] = failed
		if failed {
			b.failures++
		}
		b.next = (b.next + 1) % len(b.window)
		if b.filled < len(b.window) {
			b.filled++
		}
		if b.filled >= b.cfg.MinRequests && float64(b.failures)/float64(b.filled) >= b.cfg.FailureThreshold {
			b.transition(Open)
		}
	}
}

func (b *Breaker) maybeHalfOpen() {
	if b.state == Open && b.cfg.Now().Sub(b.openedAt) >= b.cfg.CoolDown {
		b.transition(HalfOpen)
	}
}

// transition must be called with mu held.
func (b *Breaker) transition(to State) {
	from := b.state
	if from == to {
		return
	}
	b.state = to
	b.gen++
	switch to {
	case Open:
		b.openedAt = b.cfg.Now()
	case HalfOpen:
		b.probes, b.successes = 0, 0
	case Closed:
		b.window = make([]bool, len(b.window))
		b.next, b.filled, b.failures = 0, 0, 0
	}
	if b.cfg.OnStateChange != nil {
		go b.cfg.OnStateChange(b.cfg.Name, from, to) // never block the hot path on a callback
	}
}

// Backoff returns a full-jitter delay for retry attempt n (0-based): uniform(0, min(max, base*2^n)).
// Full jitter spreads retries out, so recovering dependencies aren't hit by synchronised waves.
func Backoff(attempt int, base, max time.Duration) time.Duration {
	ceiling := math.Min(float64(max), float64(base)*math.Pow(2, float64(attempt)))
	return time.Duration(rand.Float64() * ceiling)
}
```

### Demo gateway and controllable upstream (`main.go`)

One binary, two roles. The gateway calls the upstream through the breaker, returns an explicit degraded response when it can't, and exposes the metrics in section 09.

```go title="main.go"
// Demo service for the circuit breaker: one binary, two roles (MODE).
//
//	MODE=upstream  a dependency you can break on demand:
//	               GET /work, POST /admin?fail_rate=0..1&delay_ms=N, GET /admin/stats
//	MODE=gateway   calls the upstream through resilience.Breaker:
//	               GET /quote (200, or 503/429 with a degraded fallback), GET /metrics
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/software-blueprints/circuit-breaker/resilience"
)

func env(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envDuration(k string, def time.Duration) time.Duration {
	if d, err := time.ParseDuration(os.Getenv(k)); err == nil {
		return d
	}
	return def
}

// ---------------------------------------------------------------------------
// upstream: a controllable dependency
// ---------------------------------------------------------------------------

type upstream struct {
	failRate atomic.Value // float64
	delay    atomic.Int64 // ms
	hits     atomic.Int64
	active   atomic.Int64
	peak     atomic.Int64
}

func (u *upstream) work(w http.ResponseWriter, _ *http.Request) {
	u.hits.Add(1)
	n := u.active.Add(1)
	defer u.active.Add(-1)
	for p := u.peak.Load(); n > p && !u.peak.CompareAndSwap(p, n); p = u.peak.Load() {
	}
	time.Sleep(time.Duration(u.delay.Load()) * time.Millisecond)
	if rand.Float64() < u.failRate.Load().(float64) {
		http.Error(w, "dependency unavailable", http.StatusServiceUnavailable)
		return
	}
	fmt.Fprint(w, `{"price": 42.0}`)
}

func (u *upstream) admin(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		if v, err := strconv.ParseFloat(r.URL.Query().Get("fail_rate"), 64); err == nil {
			u.failRate.Store(v)
		}
		if v, err := strconv.Atoi(r.URL.Query().Get("delay_ms")); err == nil {
			u.delay.Store(int64(v))
		}
		if r.URL.Query().Get("reset") == "1" {
			u.hits.Store(0)
			u.peak.Store(0)
		}
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"fail_rate": u.failRate.Load(), "delay_ms": u.delay.Load(),
		"hits": u.hits.Load(), "peak_concurrency": u.peak.Load()})
}

// ---------------------------------------------------------------------------
// gateway: calls the upstream through the breaker, exposes Prometheus metrics
// ---------------------------------------------------------------------------

type metrics struct {
	mu          sync.Mutex
	transitions map[string]int64 // "from|to"
	rejections  map[string]int64 // reason
}

func (m *metrics) inc(set map[string]int64, key string) {
	m.mu.Lock()
	set[key]++
	m.mu.Unlock()
}

type gateway struct {
	breaker *resilience.Breaker
	name    string
	url     string
	client  *http.Client
	m       *metrics
}

func (g *gateway) quote(w http.ResponseWriter, r *http.Request) {
	var body []byte
	err := g.breaker.Execute(r.Context(), func(ctx context.Context) error {
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, g.url+"/work", nil)
		resp, err := g.client.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 500 {
			return fmt.Errorf("upstream status %d", resp.StatusCode)
		}
		body, err = io.ReadAll(io.LimitReader(resp.Body, 64<<10))
		return err
	}, nil)

	w.Header().Set("X-Breaker-State", g.breaker.State().String())
	w.Header().Set("Content-Type", "application/json")
	switch {
	case err == nil:
		_, _ = w.Write(body)
	case errors.Is(err, resilience.ErrBulkheadFull):
		g.m.inc(g.m.rejections, "bulkhead_full")
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusTooManyRequests)
		fmt.Fprint(w, `{"error":"busy, retry shortly"}`)
	default:
		reason := "dependency_error"
		if errors.Is(err, resilience.ErrCircuitOpen) {
			reason = "circuit_open"
		} else if errors.Is(err, resilience.ErrTimeout) {
			reason = "timeout"
		}
		g.m.inc(g.m.rejections, reason)
		w.Header().Set("X-Fallback-Reason", reason)
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprint(w, `{"price": null, "degraded": true}`) // fallback: degraded but fast and explicit
	}
}

func (g *gateway) metricsHandler(w http.ResponseWriter, _ *http.Request) {
	var b strings.Builder
	state := g.breaker.State()
	b.WriteString("# HELP circuit_breaker_state 1 for the current state of the breaker.\n# TYPE circuit_breaker_state gauge\n")
	for _, s := range []resilience.State{resilience.Closed, resilience.HalfOpen, resilience.Open} {
		v := 0
		if s == state {
			v = 1
		}
		fmt.Fprintf(&b, "circuit_breaker_state{name=%q,state=%q} %d\n", g.name, s.String(), v)
	}
	g.m.mu.Lock()
	b.WriteString("# TYPE circuit_breaker_transitions_total counter\n")
	for k, v := range g.m.transitions {
		from, to, _ := strings.Cut(k, "|")
		fmt.Fprintf(&b, "circuit_breaker_transitions_total{name=%q,from=%q,to=%q} %d\n", g.name, from, to, v)
	}
	b.WriteString("# TYPE circuit_breaker_rejections_total counter\n")
	for k, v := range g.m.rejections {
		fmt.Fprintf(&b, "circuit_breaker_rejections_total{name=%q,reason=%q} %d\n", g.name, k, v)
	}
	g.m.mu.Unlock()
	fmt.Fprintf(&b, "# TYPE bulkhead_active_concurrency gauge\nbulkhead_active_concurrency{name=%q} %d\n", g.name, g.breaker.InFlight())
	fmt.Fprintf(&b, "# TYPE bulkhead_max_concurrency gauge\nbulkhead_max_concurrency{name=%q} %d\n", g.name, g.breaker.Capacity())
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	_, _ = w.Write([]byte(b.String()))
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, "ok") })

	if env("MODE", "gateway") == "upstream" {
		u := &upstream{}
		u.failRate.Store(0.0)
		mux.HandleFunc("GET /work", u.work)
		mux.HandleFunc("/admin", u.admin)
		mux.HandleFunc("/admin/stats", u.admin)
	} else {
		m := &metrics{transitions: map[string]int64{}, rejections: map[string]int64{}}
		name := env("BREAKER_NAME", "pricing")
		maxConc, _ := strconv.Atoi(env("BULKHEAD", "10"))
		g := &gateway{name: name, url: env("UPSTREAM_URL", "http://upstream:8080"), m: m,
			client: &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 100}},
			breaker: resilience.New(resilience.Config{
				Name: name, MaxConcurrent: maxConc, WindowSize: 20, MinRequests: 10, FailureThreshold: 0.5,
				CoolDown: envDuration("COOL_DOWN", 10*time.Second), HalfOpenCanaries: 3,
				Timeout: envDuration("CALL_TIMEOUT", 300*time.Millisecond),
				OnStateChange: func(n string, from, to resilience.State) {
					m.inc(m.transitions, from.String()+"|"+to.String())
					log.Warn("breaker transition", "breaker", n, "from", from.String(), "to", to.String())
				},
			})}
		mux.HandleFunc("GET /quote", g.quote)
		mux.HandleFunc("GET /metrics", g.metricsHandler)
	}
	addr := ":" + env("PORT", "8080")
	log.Info("listening", "addr", addr, "mode", env("MODE", "gateway"))
	srv := &http.Server{Addr: addr, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	if err := srv.ListenAndServe(); err != nil {
		log.Error("server", "err", err)
		os.Exit(1)
	}
}
```

```text title="go.mod"
module github.com/software-blueprints/circuit-breaker

go 1.23
```

---

## 06. Exponential Backoff with Full Jitter

Standard exponential backoff without jitter causes synchronized retry waves where all failing clients hammer the recovering dependency simultaneously. **Full Jitter** eliminates correlation:

```
Sleep = UniformRandom(0, min(T_max, T_base * 2^attempt))
```

| Backoff Strategy | Formula | Thundering Herd Risk | Client Latency Spread |
| :--- | :--- | :--- | :--- |
| **Fixed Interval** | `t = interval` | **Extreme** (Clients synchronize perfectly) | Zero variance |
| **Pure Exponential** | `t = base * 2^attempt` | **High** (Clients retry in rigid bursts) | Harmonic waves |
| **Full Jitter** | `t = Uniform(0, base * 2^attempt)` | **None** (Retries distributed evenly) | Optimal smoothing |

---

## 07. Failure Engineering & Scenarios

| Failure Event | Detection Point | Automated Recovery Response | Residual Risk / Mitigation |
| :--- | :--- | :--- | :--- |
| **Downstream DB Outage** | 50% failure rate over 10 requests | Breaker trips to `OPEN`; fast-fails in &lt; 0.2ms | Fallback handler returns cached stale data or queued acknowledgement |
| **Slow Network Latency Spike** | Operations exceed 200ms deadline | `ErrTimeout` recorded; bulkhead limits queue depth | Bulkhead ensures slow sockets don't exhaust global connection pool |
| **Dependency Restored** | Cooldown window expires (10s) | State transitions to `HALF_OPEN`; 5 canaries tested | 1 failed canary immediately trips back to `OPEN` for another 10s |
| **Bulkhead Saturation** | 50 concurrent active requests | Rejects 51st request immediately with `ErrBulkheadExhaust` | Prevents caller thread pool depletion |

---

## 08. Observability, Metrics & Alerting

### Prometheus Alert Rules
Save these alert definitions under `monitoring/breaker_alerts.yml`:

```yaml
groups:
  - name: circuit_breaker_alerts
    rules:
      - alert: CircuitBreakerTrippedOpen
        expr: circuit_breaker_state{state="OPEN"} == 1
        for: 1m
        labels:
          severity: critical
        annotations:
          summary: "Circuit breaker {{ $labels.name }} is OPEN!"
          description: "Downstream dependency failure rate exceeded threshold. Requests are fast-failing."

      - alert: BulkheadSaturationHigh
        expr: (bulkhead_active_concurrency / bulkhead_max_concurrency) > 0.85
        for: 2m
        labels:
          severity: warning
        annotations:
          summary: "Bulkhead concurrency capacity near exhaustion."
          description: "Bulkhead {{ $labels.name }} is operating at > 85% capacity."
```

---

## 09. Testing & Chaos Verification

### Unit tests (`resilience/breaker_test.go`)

```go title="resilience/breaker_test.go"
package resilience

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var errDown = errors.New("503 from dependency")

type clock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *clock) now() time.Time      { c.mu.Lock(); defer c.mu.Unlock(); return c.t }
func (c *clock) add(d time.Duration) { c.mu.Lock(); c.t = c.t.Add(d); c.mu.Unlock() }

func newTest(cfg Config) (*Breaker, *clock) {
	c := &clock{t: time.Unix(1_700_000_000, 0)}
	cfg.Now = c.now
	if cfg.Timeout == 0 {
		cfg.Timeout = time.Second
	}
	return New(cfg), c
}

func ok(context.Context) error   { return nil }
func fail(context.Context) error { return errDown }

func run(b *Breaker, op func(context.Context) error, n int) {
	for i := 0; i < n; i++ {
		_ = b.Execute(context.Background(), op, nil)
	}
}

func TestTripsAtThresholdAfterMinRequests(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 10, MinRequests: 5, FailureThreshold: 0.5})
	run(b, fail, 4)
	if b.State() != Closed {
		t.Fatal("tripped before MinRequests samples")
	}
	run(b, fail, 1)
	if b.State() != Open {
		t.Fatalf("state %v after 5/5 failures, want OPEN", b.State())
	}
}

// The bug this design fixes: with cumulative counters, a long healthy history dilutes an outage
// (10,000 successes then 100 failures is only a 1% failure rate) and the breaker never trips.
func TestOldSuccessesDoNotDiluteANewOutage(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 20, MinRequests: 10, FailureThreshold: 0.5})
	run(b, ok, 10_000)
	run(b, fail, 10)
	if b.State() != Open {
		t.Fatalf("state %v: 10 straight failures after 10,000 successes must trip a 20-call window", b.State())
	}
}

func TestOpenFailsFastWithoutCallingDependency(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 4, MinRequests: 4})
	run(b, fail, 4)
	var called atomic.Bool
	start := time.Now()
	err := b.Execute(context.Background(), func(context.Context) error { called.Store(true); return nil }, nil)
	if !errors.Is(err, ErrCircuitOpen) || called.Load() {
		t.Fatalf("err=%v called=%v; want ErrCircuitOpen without calling the dependency", err, called.Load())
	}
	if took := time.Since(start); took > time.Millisecond {
		t.Fatalf("fast-fail took %v", took)
	}
}

func TestHalfOpenLimitsCanariesAndClosesOnSuccess(t *testing.T) {
	b, c := newTest(Config{WindowSize: 4, MinRequests: 4, CoolDown: 10 * time.Second, HalfOpenCanaries: 2})
	run(b, fail, 4)
	c.add(10 * time.Second)
	if b.State() != HalfOpen {
		t.Fatalf("state %v after cool-down, want HALF_OPEN", b.State())
	}
	release := make(chan struct{})
	var started sync.WaitGroup
	started.Add(2)
	results := make(chan error, 2)
	for i := 0; i < 2; i++ { // two slow canaries occupy both probe slots
		go func() {
			results <- b.Execute(context.Background(), func(context.Context) error { started.Done(); <-release; return nil }, nil)
		}()
	}
	started.Wait()
	if err := b.Execute(context.Background(), ok, nil); !errors.Is(err, ErrCircuitOpen) {
		t.Fatalf("third call during probing: %v, want ErrCircuitOpen", err)
	}
	close(release)
	<-results
	<-results
	if b.State() != Closed {
		t.Fatalf("state %v after 2 successful canaries, want CLOSED", b.State())
	}
}

func TestHalfOpenFailureReopens(t *testing.T) {
	b, c := newTest(Config{WindowSize: 4, MinRequests: 4, CoolDown: 5 * time.Second})
	run(b, fail, 4)
	c.add(5 * time.Second)
	run(b, fail, 1)
	if b.State() != Open {
		t.Fatalf("state %v after a failed canary, want OPEN", b.State())
	}
	c.add(4 * time.Second)
	if b.State() != Open {
		t.Fatal("re-opened breaker must wait a full cool-down again")
	}
}

func TestBulkheadRejectsExcessConcurrency(t *testing.T) {
	b, _ := newTest(Config{MaxConcurrent: 3})
	release := make(chan struct{})
	var started sync.WaitGroup
	started.Add(3)
	for i := 0; i < 3; i++ {
		go b.Execute(context.Background(), func(context.Context) error { started.Done(); <-release; return nil }, nil)
	}
	started.Wait()
	err := b.Execute(context.Background(), ok, nil)
	close(release)
	if !errors.Is(err, ErrBulkheadFull) {
		t.Fatalf("4th concurrent call: %v, want ErrBulkheadFull", err)
	}
}

func TestTimeoutCountsAsFailure(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 2, MinRequests: 2, Timeout: 20 * time.Millisecond})
	hang := func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	if err := b.Execute(context.Background(), hang, nil); !errors.Is(err, ErrTimeout) {
		t.Fatalf("err %v, want ErrTimeout", err)
	}
	run(b, hang, 1)
	if b.State() != Open {
		t.Fatalf("state %v after 2 timeouts, want OPEN", b.State())
	}
}

func TestCallerCancellationIsNotADependencyFailure(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 2, MinRequests: 2})
	for i := 0; i < 2; i++ {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_ = b.Execute(ctx, func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }, nil)
	}
	if b.State() != Closed {
		t.Fatalf("state %v: clients giving up must not trip the breaker", b.State())
	}
}

func TestStaleResultIgnoredAfterTrip(t *testing.T) {
	b, c := newTest(Config{WindowSize: 4, MinRequests: 4, CoolDown: time.Second, HalfOpenCanaries: 1})
	release := make(chan struct{})
	started := make(chan struct{})
	done := make(chan struct{})
	go func() { // a slow call admitted while CLOSED
		_ = b.Execute(context.Background(), func(context.Context) error { close(started); <-release; return nil }, nil)
		close(done)
	}()
	<-started
	run(b, fail, 4)    // trips OPEN meanwhile
	c.add(time.Second) // and cools down to HALF_OPEN
	_ = b.State()
	close(release) // the old call's success arrives now
	<-done
	if b.State() != HalfOpen {
		t.Fatalf("state %v: a result admitted under CLOSED must not close a HALF_OPEN breaker", b.State())
	}
}

func TestFallbackReceivesTheReason(t *testing.T) {
	b, _ := newTest(Config{WindowSize: 2, MinRequests: 2})
	run(b, fail, 2)
	var got error
	_ = b.Execute(context.Background(), ok, func(err error) error { got = err; return nil })
	if !errors.Is(got, ErrCircuitOpen) {
		t.Fatalf("fallback got %v", got)
	}
}

func TestStateChangeHook(t *testing.T) {
	var mu sync.Mutex
	var seen []string
	b, c := newTest(Config{WindowSize: 2, MinRequests: 2, CoolDown: time.Second, HalfOpenCanaries: 1,
		OnStateChange: func(_ string, from, to State) {
			mu.Lock()
			seen = append(seen, from.String()+">"+to.String())
			mu.Unlock()
		}})
	run(b, fail, 2)
	c.add(time.Second)
	run(b, ok, 1)
	time.Sleep(20 * time.Millisecond) // hooks run asynchronously
	mu.Lock()
	defer mu.Unlock()
	want := []string{"CLOSED>OPEN", "OPEN>HALF_OPEN", "HALF_OPEN>CLOSED"}
	if len(seen) != 3 {
		t.Fatalf("transitions %v, want %v", seen, want)
	}
}

func TestBackoffFullJitterBounds(t *testing.T) {
	for attempt := 0; attempt < 12; attempt++ {
		ceiling := min(30*time.Second, 100*time.Millisecond<<attempt)
		for i := 0; i < 200; i++ {
			if d := Backoff(attempt, 100*time.Millisecond, 30*time.Second); d < 0 || d > ceiling {
				t.Fatalf("attempt %d: %v outside [0, %v]", attempt, d, ceiling)
			}
		}
	}
}
```

### End-to-end chaos test (`e2e_test.go`)

Runs against the live gateway and upstream containers: it breaks the upstream, checks that the breaker opens and stops calling it, restores it, checks recovery through half-open, then slows it down to check the bulkhead.

```go title="e2e_test.go"
//go:build e2e

// End-to-end chaos verification against the running stack:
//
//	docker compose --profile verify up --exit-code-from breaker-verify breaker-verify
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	gatewayURL  = os.Getenv("GATEWAY_URL")
	upstreamURL = os.Getenv("UPSTREAM_URL")
)

func setUpstream(t *testing.T, q string) map[string]any {
	t.Helper()
	resp, err := http.Post(upstreamURL+"/admin?"+q, "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var st map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&st)
	return st
}

func quote(t *testing.T) (int, http.Header, time.Duration) {
	t.Helper()
	start := time.Now()
	resp, err := http.Get(gatewayURL + "/quote")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	resp.Body.Close()
	return resp.StatusCode, resp.Header, time.Since(start)
}

func metric(t *testing.T, line string) bool {
	resp, err := http.Get(gatewayURL + "/metrics")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return strings.Contains(string(b), line)
}

func TestBreakerLifecycleAgainstRealUpstream(t *testing.T) {
	if gatewayURL == "" {
		t.Skip("GATEWAY_URL not set")
	}
	setUpstream(t, "fail_rate=0&delay_ms=0&reset=1")

	t.Log("1. healthy: requests pass through")
	for i := 0; i < 20; i++ {
		if code, _, _ := quote(t); code != 200 {
			t.Fatalf("healthy request %d: status %d", i, code)
		}
	}

	t.Log("2. outage: the breaker opens and stops calling the upstream")
	setUpstream(t, "fail_rate=1")
	var opened bool
	for i := 0; i < 40 && !opened; i++ {
		_, h, _ := quote(t)
		opened = h.Get("X-Breaker-State") == "OPEN"
	}
	if !opened {
		t.Fatal("breaker never opened during a 100% outage")
	}
	before := setUpstream(t, "")["hits"].(float64)
	var slowest time.Duration
	for i := 0; i < 50; i++ {
		code, h, took := quote(t)
		if code != 503 || h.Get("X-Fallback-Reason") != "circuit_open" {
			t.Fatalf("while open: %d %q", code, h.Get("X-Fallback-Reason"))
		}
		slowest = max(slowest, took)
	}
	after := setUpstream(t, "")["hits"].(float64)
	if after != before {
		t.Fatalf("upstream received %v calls while the breaker was open", after-before)
	}
	t.Logf("   50 calls fast-failed, slowest %v, upstream untouched", slowest)
	if !metric(t, `circuit_breaker_state{name="pricing",state="OPEN"} 1`) {
		t.Fatal("metrics don't report OPEN")
	}

	t.Log("3. recovery: after the cool-down, canaries close the breaker")
	setUpstream(t, "fail_rate=0")
	time.Sleep(2500 * time.Millisecond) // COOL_DOWN=2s in the compose file
	for i := 0; i < 5; i++ {
		quote(t)
	}
	if code, h, _ := quote(t); code != 200 || h.Get("X-Breaker-State") != "CLOSED" {
		t.Fatalf("after recovery: %d %s", code, h.Get("X-Breaker-State"))
	}
	time.Sleep(100 * time.Millisecond)
	for _, tr := range []string{`from="CLOSED",to="OPEN"`, `from="OPEN",to="HALF_OPEN"`, `from="HALF_OPEN",to="CLOSED"`} {
		if !metric(t, tr) {
			t.Fatalf("transition %s missing from /metrics", tr)
		}
	}

	t.Log("4. slow dependency: the bulkhead caps concurrency, excess callers get 429 at once")
	setUpstream(t, "fail_rate=0&delay_ms=200&reset=1")
	var wg sync.WaitGroup
	codes := make(chan int, 40)
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); c, _, _ := quote(t); codes <- c }()
	}
	wg.Wait()
	close(codes)
	count := map[int]int{}
	for c := range codes {
		count[c]++
	}
	peak := setUpstream(t, "delay_ms=0")["peak_concurrency"].(float64)
	if count[429] == 0 || peak > 10 {
		t.Fatalf("bulkhead: statuses %v, upstream peak concurrency %v (limit 10)", count, peak)
	}
	t.Log(fmt.Sprintf("   40 concurrent: %d ok, %d rejected with 429; upstream peak concurrency %v", count[200], count[429], peak))
}
```

Verified output (`docker compose --profile verify up --build --exit-code-from breaker-verify breaker-verify`):

```text
ok  	github.com/software-blueprints/circuit-breaker/resilience	1.601s     # 12 unit tests, -race
    e2e_test.go: 1. healthy: requests pass through
    e2e_test.go: 2. outage: the breaker opens and stops calling the upstream
    e2e_test.go:    50 calls fast-failed, slowest 4.50613ms, upstream untouched
    e2e_test.go: 3. recovery: after the cool-down, canaries close the breaker
    e2e_test.go: 4. slow dependency: the bulkhead caps concurrency, excess callers get 429 at once
    e2e_test.go:    40 concurrent: 10 ok, 30 rejected with 429; upstream peak concurrency 10
--- PASS: TestBreakerLifecycleAgainstRealUpstream (3.05s)
```

---

## 10. Docker Compose Stack

```dockerfile title="Dockerfile"
FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY resilience ./resilience
COPY main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/app .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/app /app
USER nonroot
ENTRYPOINT ["/app"]
```

```yaml
services:
  # A dependency you can break on demand: POST /admin?fail_rate=1&delay_ms=200
  upstream:
    build: .
    container_name: breaker-upstream
    environment:
      MODE: upstream
    ports:
      - "8081:8080"

  # Calls the upstream through the circuit breaker + bulkhead; /metrics for Prometheus
  gateway:
    build: .
    container_name: breaker-gateway
    environment:
      MODE: gateway
      UPSTREAM_URL: http://upstream:8080
      BULKHEAD: "10"
      COOL_DOWN: 2s          # short for the demo; 10-30 s is typical in production
      CALL_TIMEOUT: 300ms
    ports:
      - "8080:8080"
    depends_on:
      - upstream

  # Unit tests + end-to-end chaos test against the running pair:
  # docker compose --profile verify up --exit-code-from breaker-verify breaker-verify
  breaker-verify:
    image: golang:1.23
    working_dir: /src
    profiles: ["verify"]
    environment:
      GATEWAY_URL: http://gateway:8080
      UPSTREAM_URL: http://upstream:8080
    volumes:
      - ./:/src
    command: sh -c "go vet ./... && go test -race -count=1 -v ./... && go test -tags e2e -count=1 -v -run Lifecycle ."
    depends_on:
      - gateway
```

---

## 11. Breaker Metrics Schema

The gateway's `/metrics` endpoint is the contract for the alert rules in section 08:

| Series | Type | Labels | Meaning |
| :--- | :--- | :--- | :--- |
| `circuit_breaker_state` | gauge | `name`, `state` (`CLOSED`, `HALF_OPEN`, `OPEN`) | 1 for the current state, 0 for the others |
| `circuit_breaker_transitions_total` | counter | `name`, `from`, `to` | State changes. A flapping breaker shows many `OPEN` to `HALF_OPEN` to `OPEN` cycles |
| `circuit_breaker_rejections_total` | counter | `name`, `reason` (`circuit_open`, `bulkhead_full`, `timeout`, `dependency_error`) | Calls answered by the fallback |
| `bulkhead_active_concurrency` | gauge | `name` | Calls currently holding a bulkhead slot |
| `bulkhead_max_concurrency` | gauge | `name` | Bulkhead size |

---

## 12. Production Hardening Checklist

<ReadinessChecklist initialPresetId="microservice" />

- [x] **Little's Law Sizing**: Bulkhead capacity sized to `RPS * P99 Latency * 1.5`.
- [x] **Full Jitter Implemented**: Uniform random jitter applied to prevent thundering herd retries.
- [x] **HTTP 4xx Excluded**: Client validation errors (400, 401, 404) do not trip the circuit breaker.
- [x] **Fallback Graceful Degradation**: Fallback handlers return cached data or queue operations.
- [x] **Canary Isolation**: Half-Open state strictly tested via limited canary calls before full reset.
