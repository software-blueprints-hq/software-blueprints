---
sidebar_position: 3
title: "Observability Stack: OpenTelemetry, Prometheus, Tempo, Loki & Grafana with Correlated Signals"
description: "Instrument services with OpenTelemetry and run a complete local observability stack (Collector, Prometheus, Tempo, Loki, Grafana) where one trace id links a request's spans across services, its log lines and its metrics. RED dashboard, alert rules with runbooks, verified end to end."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# Observability Stack with OpenTelemetry

<BlueprintVerificationBadge
  blueprintId="devops-observability"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + OpenTelemetry SDK 1.46 + Collector 0.120 + Prometheus 3.1 + Tempo 2.6 + Loki 3.3 + Grafana 11.4"
  dockerStatus="2 instrumented services + full stack; trace, metrics and logs correlated by trace id"
  testSuite="Config consistency + live cross-signal correlation through each backend's API (21/21)"
  ciStatus="Passing"
/>

During an incident the question is never "do we have logs?" It's "what happened to **this** request, and how many others?" Most setups can't answer it:

1. **Three disconnected tools**: metrics in one place, logs in another, traces (if any) in a third, with nothing linking them.
2. **Logs without context**: `ERROR inventory unavailable`, but which request, which user, which downstream call?
3. **Traces that stop at the service boundary**: trace context isn't propagated over HTTP, so every service starts a new trace.
4. **Vendor lock-in in application code**: switching backends means re-instrumenting everything.
5. **Dashboards and alerts that drift**: the alert queries a metric name the dashboard doesn't use, or one that no longer exists.
6. **Alerts without runbooks**: a page at 3 am that says only `HighErrorRate`.

This blueprint wires everything through **OpenTelemetry**, the vendor-neutral standard:
- Apps send traces, metrics and logs over OTLP to a **Collector**, which routes them to **Tempo** (traces), **Prometheus** (metrics) and **Loki** (logs).
- **Grafana** links them both ways: from a trace to its logs, and from a log line to its trace.
- The verification suite checks actual correlation through each backend's API, not just that containers start.

---

## 1. Architecture

```mermaid
flowchart LR
    subgraph Apps ["Instrumented services (OTel SDK)"]
        F["frontend\n/checkout"] -->|"HTTP + traceparent"| B["backend\n/inventory/reserve"]
    end
    F -->|"OTLP/HTTP :4318"| C["OpenTelemetry Collector\nmemory_limiter -> batch"]
    B -->|"OTLP/HTTP :4318"| C
    C -->|"traces (OTLP gRPC)"| T[("Tempo")]
    C -->|"metrics (scrape :8889)"| P[("Prometheus\n+ alert rules")]
    C -->|"logs (OTLP)"| L[("Loki\ntrace_id as structured metadata")]
    T --- G["Grafana\nRED dashboard"]
    P --- G
    L --- G
    G -.->|"trace -> logs"| L
    G -.->|"log trace_id -> trace"| T
```

| Signal | What the app emits | Where it lands | How you join it |
| :--- | :--- | :--- | :--- |
| Traces | auto HTTP server/client spans + manual `checkout` span | Tempo | `trace_id` |
| Metrics | `http.server.request.duration` (stable semconv), `orders{result}` | Prometheus | `service_name` label, exemplars |
| Logs | stdlib `logging` through the OTel handler | Loki | `trace_id` / `span_id` structured metadata |

---

## 2. Architectural Decision Record (ADR-028)

### Options considered
1. **Vendor agents (APM SDKs)**: quick to start, but instrumentation is tied to one vendor and pricing scales with volume.
2. **Separate stacks per signal (ELK for logs, Prometheus for metrics, Jaeger for traces)**: mature, but correlation is manual, with three query languages and three agents.
3. **OpenTelemetry into an open-source LGTM stack (this blueprint)**: one SDK, one wire protocol and one Collector, with backends swappable without touching app code.

### Decision
* **Instrument with the OpenTelemetry SDK only**: application code never imports a vendor library. Auto-instrumentation covers HTTP server and client. Manual spans add business context (`order.items`).
* **Send everything to a Collector**, not straight to backends. It's the place to batch, limit memory, redact, sample and re-route. `memory_limiter` runs first in every pipeline, so a telemetry burst degrades gracefully instead of crashing it.
* **Propagate W3C `traceparent`** on every outgoing call (the httpx instrumentation does this), so a request stays one trace across services.
* **Logs carry trace context**: the OTel logging handler attaches `trace_id` and `span_id` to every record, and Loki stores them as structured metadata, which makes them queryable without high-cardinality labels.
* **Stable semantic conventions** (`OTEL_SEMCONV_STABILITY_OPT_IN=http`): metric and attribute names won't change under you.
* **Dashboards, alerts and Grafana links are provisioned as code**, and checked against each other in CI.

---

## 3. Capacity & Sizing

```text
Spans/s      = requests/s x spans_per_request (here ~4: server, client, server, manual)
Log volume   = requests/s x log_lines_per_request x ~400 bytes (OTLP, with resource attributes)
Series       = metrics x label_combinations   (keep high-cardinality ids OUT of metric labels)
Sampling     = keep 100% of errors + slow traces, ~10% of the rest (tail sampling in the Collector)
```

| Traffic | Spans/s | Trace storage per day (~1 KB/span, 10% sampled) | Logs per day (2 lines/request) |
| :--- | :--- | :--- | :--- |
| 50 requests/s | 200 | ~1.7 GB | ~3.5 GB |
| 1,000 requests/s | 4,000 | ~35 GB | ~70 GB |

These are planning estimates. Measure your own span and log sizes from the Collector's `otelcol_exporter_sent_*` metrics. The single-binary Tempo and Loki here are for development; production runs them with object storage (S3/GCS) and the retention set per signal.

---

## 4. Project Structure

```text
blueprints/devops-observability/
├── main.py                                  # instrumented service (runs as frontend and backend)
├── requirements.txt                         # OpenTelemetry SDK, exporters, instrumentations
├── docker-compose.yml                       # apps + collector + tempo + loki + prometheus + grafana + verify
├── otel/collector.yaml                      # receivers -> processors -> exporters, per signal
├── prometheus/prometheus.yml                # scrapes the collector, loads alert rules
├── prometheus/alerts.yml                    # RED + business + pipeline alerts with runbooks
├── tempo/tempo.yaml
├── loki/loki.yaml                           # OTLP ingestion with structured metadata
├── grafana/provisioning/datasources/datasources.yaml   # trace <-> log links
├── grafana/provisioning/dashboards/dashboards.yaml
├── grafana/dashboards/red.json              # rate, errors, duration + error logs
├── chaos-test.py                            # config checks + live correlation checks
└── README.md
```

---

## 5. Instrumented Service (`main.py`)

```python
#!/usr/bin/env python3
"""
An OpenTelemetry-instrumented service. The same code runs as `frontend` and `backend`
(SERVICE_NAME), so one request crosses a real network hop and shows up as one distributed trace.

Signals, all sent over OTLP to the Collector (OTEL_EXPORTER_OTLP_ENDPOINT):
  traces   automatic HTTP server/client spans + a manual `checkout` span with business attributes
  metrics  HTTP request duration (stable semantic conventions) + orders_total{result}
  logs     standard `logging` records, each carrying the active trace_id and span_id

Correlation is the point: a slow or failed request's trace id finds its spans in Tempo,
its log lines in Loki, and the metrics it contributed to in Prometheus.

Usage:
  SERVICE_NAME=frontend BACKEND_URL=http://backend:8000 python main.py
  SERVICE_NAME=backend python main.py
"""

import logging
import os
import random
import time

import httpx
from fastapi import FastAPI, HTTPException, Response
from opentelemetry import metrics, trace
from opentelemetry.logs import set_logger_provider
from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
from opentelemetry.instrumentation.logging.handler import LoggingHandler
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import Status, StatusCode

SERVICE = os.getenv("SERVICE_NAME", "frontend")
BACKEND_URL = os.getenv("BACKEND_URL", "http://backend:8000")


def setup_telemetry(service: str) -> None:
    """Exporters read OTEL_EXPORTER_OTLP_ENDPOINT; the resource names this process in every backend."""
    resource = Resource.create({
        "service.name": service,
        "service.version": os.getenv("SERVICE_VERSION", "1.0.0"),
        "deployment.environment.name": os.getenv("DEPLOY_ENV", "local"),
    })
    tracer_provider = TracerProvider(resource=resource)
    tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(tracer_provider)

    reader = PeriodicExportingMetricReader(OTLPMetricExporter(), export_interval_millis=5_000)
    metrics.set_meter_provider(MeterProvider(resource=resource, metric_readers=[reader]))

    logger_provider = LoggerProvider(resource=resource)
    logger_provider.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
    set_logger_provider(logger_provider)
    # Every stdlib log record now also goes out over OTLP with the current trace and span ids.
    logging.getLogger().addHandler(LoggingHandler(level=logging.INFO, logger_provider=logger_provider))
    logging.getLogger().setLevel(logging.INFO)


setup_telemetry(SERVICE)
log = logging.getLogger(SERVICE)
tracer = trace.get_tracer(SERVICE)
meter = metrics.get_meter(SERVICE)
orders = meter.create_counter("orders", unit="{order}", description="Checkout attempts by result")
reserve_latency = meter.create_histogram("inventory.reserve.duration", unit="s",
                                         description="Time to reserve stock")

app = FastAPI(title=SERVICE)
FastAPIInstrumentor.instrument_app(app, excluded_urls="healthz")
HTTPXClientInstrumentor().instrument()        # propagates traceparent on outgoing requests


def trace_id_hex() -> str:
    return format(trace.get_current_span().get_span_context().trace_id, "032x")


@app.get("/checkout")
async def checkout(response: Response, items: int = 1, fail: int = 0):
    with tracer.start_as_current_span("checkout") as span:
        span.set_attribute("order.items", items)
        response.headers["X-Trace-Id"] = trace_id_hex()        # lets clients and tests find the trace
        async with httpx.AsyncClient(timeout=5) as client:
            r = await client.get(f"{BACKEND_URL}/inventory/reserve", params={"items": items, "fail": fail})
        if r.status_code != 200:
            span.set_status(Status(StatusCode.ERROR, "inventory unavailable"))
            orders.add(1, {"result": "failed"})
            log.error("checkout failed: inventory returned %s", r.status_code)
            raise HTTPException(502, "inventory unavailable", headers={"X-Trace-Id": trace_id_hex()})
        orders.add(1, {"result": "success"})
        log.info("checkout complete for %d items", items)
        return {"status": "ok", "trace_id": trace_id_hex()}


@app.get("/inventory/reserve")
async def reserve(items: int = 1, fail: int = 0):
    started = time.perf_counter()
    time.sleep(random.uniform(0.005, 0.03))                   # simulated database call
    reserve_latency.record(time.perf_counter() - started, {"outcome": "error" if fail else "ok"})
    if fail:
        log.warning("reservation failed for %d items: warehouse timeout", items)
        raise HTTPException(503, "warehouse timeout")
    log.info("reserved %d items", items)
    return {"reserved": items}


@app.get("/healthz")
async def healthz():
    return {"ok": True}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=int(os.getenv("PORT", "8000")))
```

```text title="requirements.txt"
opentelemetry-sdk>=1.46,<2
opentelemetry-exporter-otlp-proto-http>=1.46,<2
opentelemetry-instrumentation-fastapi>=0.67b0
opentelemetry-instrumentation-httpx>=0.67b0
opentelemetry-instrumentation-logging>=0.67b0
fastapi>=0.115,<1
uvicorn>=0.32,<1
httpx>=0.27,<1
```

---

## 6. Docker Compose Stack

```yaml
x-app: &app
  image: python:3.12-slim
  working_dir: /app
  volumes:
    - ./:/app:ro
  command: sh -c "pip install --no-cache-dir -q -r requirements.txt && exec python main.py"
  depends_on:
    - otel-collector

services:
  # --- the two instrumented services ---------------------------------------------------
  frontend:
    <<: *app
    container_name: frontend
    ports:
      - "8000:8000"
    environment: &otel-env
      SERVICE_NAME: frontend
      BACKEND_URL: http://backend:8000
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
      OTEL_SEMCONV_STABILITY_OPT_IN: http        # stable HTTP metric names (http.server.request.duration)
      DEPLOY_ENV: local

  backend:
    <<: *app
    container_name: backend
    environment:
      <<: *otel-env
      SERVICE_NAME: backend

  # --- telemetry pipeline ---------------------------------------------------------------
  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.120.0
    container_name: otel-collector
    command: ["--config=/etc/otelcol/config.yaml"]
    volumes:
      - ./otel/collector.yaml:/etc/otelcol/config.yaml:ro
    ports:
      - "4318:4318"
    depends_on:
      - tempo
      - loki

  tempo:
    image: grafana/tempo:2.6.1
    container_name: tempo
    command: ["-config.file=/etc/tempo.yaml"]
    user: "0"                                   # local volume permissions; run as tempo user in production
    volumes:
      - ./tempo/tempo.yaml:/etc/tempo.yaml:ro
      - tempo-data:/var/tempo

  loki:
    image: grafana/loki:3.3.2
    container_name: loki
    command: ["-config.file=/etc/loki/config.yaml"]
    user: "0"
    volumes:
      - ./loki/loki.yaml:/etc/loki/config.yaml:ro
      - loki-data:/loki

  prometheus:
    image: prom/prometheus:v3.1.0
    container_name: prometheus
    command: ["--config.file=/etc/prometheus/prometheus.yml", "--web.enable-lifecycle"]
    volumes:
      - ./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./prometheus/alerts.yml:/etc/prometheus/alerts.yml:ro
    ports:
      - "9090:9090"

  grafana:
    image: grafana/grafana:11.4.0
    container_name: grafana
    environment:
      GF_SECURITY_ADMIN_PASSWORD: admin           # local only
      GF_AUTH_ANONYMOUS_ENABLED: "true"
      GF_AUTH_ANONYMOUS_ORG_ROLE: Viewer
    volumes:
      - ./grafana/provisioning:/etc/grafana/provisioning:ro
      - ./grafana/dashboards:/var/lib/grafana/dashboards:ro
    ports:
      - "3000:3000"
    depends_on:
      - prometheus
      - tempo
      - loki

  # --- verification: docker compose --profile verify up --exit-code-from obs-verify obs-verify ---
  obs-verify:
    image: python:3.12-slim
    working_dir: /app
    profiles: ["verify"]
    environment:
      OBS_LIVE: "1"
      PYTHONUNBUFFERED: "1"
    volumes:
      - ./:/app:ro
    command: sh -c "pip install --no-cache-dir -q 'pyyaml>=6,<7' && python chaos-test.py"
    depends_on:
      - frontend
      - backend
      - grafana

volumes:
  tempo-data:
  loki-data:
```

---

## 7. Collector, Backends and Grafana

```yaml title="otel/collector.yaml"
# OpenTelemetry Collector: one OTLP endpoint for apps; fan-out to the storage backends.
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318

processors:
  memory_limiter:              # first: shed load instead of OOM-crashing under a telemetry burst
    check_interval: 1s
    limit_percentage: 80
    spike_limit_percentage: 20
  batch:
    send_batch_size: 8192
    timeout: 2s

exporters:
  otlp/tempo:
    endpoint: tempo:4317
    tls:
      insecure: true
  otlphttp/loki:
    endpoint: http://loki:3100/otlp
  prometheus:
    endpoint: 0.0.0.0:8889
    resource_to_telemetry_conversion:
      enabled: true            # service_name etc. become metric labels

extensions:
  health_check:
    endpoint: 0.0.0.0:13133

service:
  extensions: [health_check]
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlp/tempo]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [prometheus]
    logs:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlphttp/loki]
```

```yaml title="prometheus/prometheus.yml"
global:
  scrape_interval: 5s
  evaluation_interval: 5s

rule_files:
  - /etc/prometheus/alerts.yml

scrape_configs:
  - job_name: otel-collector
    static_configs:
      - targets: ["otel-collector:8889"]
```

```yaml title="tempo/tempo.yaml"
# Tempo single binary with local storage (production: object storage backend + retention).
server:
  http_listen_port: 3200

distributor:
  receivers:
    otlp:
      protocols:
        grpc:
          endpoint: 0.0.0.0:4317

storage:
  trace:
    backend: local
    local:
      path: /var/tempo/traces
    wal:
      path: /var/tempo/wal

compactor:
  compaction:
    block_retention: 24h
```

```yaml title="loki/loki.yaml"
# Loki single binary, filesystem storage, native OTLP ingestion (trace_id kept as structured metadata).
auth_enabled: false

server:
  http_listen_port: 3100

common:
  path_prefix: /loki
  replication_factor: 1
  ring:
    kvstore:
      store: inmemory
  storage:
    filesystem:
      chunks_directory: /loki/chunks
      rules_directory: /loki/rules

schema_config:
  configs:
    - from: "2024-01-01"
      store: tsdb
      object_store: filesystem
      schema: v13
      index:
        prefix: index_
        period: 24h

limits_config:
  allow_structured_metadata: true
  retention_period: 72h
```

```yaml title="grafana/provisioning/datasources/datasources.yaml"
# Datasources with cross-links: traces -> logs (by trace id) and logs -> traces (trace_id field).
apiVersion: 1
datasources:
  - name: Prometheus
    uid: prometheus
    type: prometheus
    url: http://prometheus:9090
    isDefault: true
  - name: Tempo
    uid: tempo
    type: tempo
    url: http://tempo:3200
    jsonData:
      tracesToLogsV2:
        datasourceUid: loki
        filterByTraceID: true
        spanStartTimeShift: "-5m"
        spanEndTimeShift: "5m"
      serviceMap:
        datasourceUid: prometheus
  - name: Loki
    uid: loki
    type: loki
    url: http://loki:3100
    jsonData:
      derivedFields:
        - name: TraceID
          matcherType: label
          matcherRegex: trace_id
          datasourceUid: tempo
          url: "$${__value.raw}"
```

```yaml title="grafana/provisioning/dashboards/dashboards.yaml"
apiVersion: 1
providers:
  - name: blueprints
    folder: Services
    type: file
    options:
      path: /var/lib/grafana/dashboards
```

```json title="grafana/dashboards/red.json"
{
  "uid": "red-overview",
  "title": "Services: RED overview",
  "schemaVersion": 39,
  "time": { "from": "now-15m", "to": "now" },
  "refresh": "10s",
  "panels": [
    {
      "id": 1, "type": "timeseries", "title": "Request rate by service",
      "gridPos": { "x": 0, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "targets": [{ "refId": "A", "expr": "sum by (service_name) (rate(http_server_request_duration_seconds_count[1m]))", "legendFormat": "{{service_name}}" }]
    },
    {
      "id": 2, "type": "timeseries", "title": "Error ratio (5xx)",
      "gridPos": { "x": 8, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "fieldConfig": { "defaults": { "unit": "percentunit" }, "overrides": [] },
      "targets": [{ "refId": "A", "expr": "sum by (service_name) (rate(http_server_request_duration_seconds_count{http_response_status_code=~\"5..\"}[1m])) / sum by (service_name) (rate(http_server_request_duration_seconds_count[1m]))", "legendFormat": "{{service_name}}" }]
    },
    {
      "id": 3, "type": "timeseries", "title": "p99 latency",
      "gridPos": { "x": 16, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "fieldConfig": { "defaults": { "unit": "s" }, "overrides": [] },
      "targets": [{ "refId": "A", "expr": "histogram_quantile(0.99, sum by (le, service_name) (rate(http_server_request_duration_seconds_bucket[1m])))", "legendFormat": "{{service_name}}" }]
    },
    {
      "id": 4, "type": "logs", "title": "Warnings and errors (open a trace_id to jump to the trace)",
      "gridPos": { "x": 0, "y": 8, "w": 24, "h": 10 },
      "datasource": { "type": "loki", "uid": "loki" },
      "targets": [{ "refId": "A", "expr": "{service_name=~\"frontend|backend\"} | severity_text=~\"ERROR|WARN.*\"" }]
    }
  ]
}
```

---

## 8. Telemetry Schema: Names and Labels

The contract dashboards and alerts depend on. Changing a name here breaks both, which is why CI checks that they agree.

| Prometheus series | From | Key labels |
| :--- | :--- | :--- |
| `http_server_request_duration_seconds_{count,sum,bucket}` | FastAPI instrumentation (stable semconv) | `service_name`, `http_route`, `http_request_method`, `http_response_status_code` |
| `http_client_request_duration_seconds_*` | httpx instrumentation | `service_name`, `server_address`, `http_response_status_code` |
| `orders_total` | `orders` counter | `service_name`, `result` (`success`, `failed`) |
| `inventory_reserve_duration_seconds_*` | `inventory.reserve.duration` histogram | `service_name`, `outcome` |

Never put user ids, order ids or trace ids in metric labels. That's what traces and logs are for.

---

## 9. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for the observability stack.

Offline (PyYAML; config consistency, runs in CI):
   1. Collector: every pipeline references defined components; memory_limiter runs first
   2. Alert rules: expr, for, severity, summary and runbook_url on every rule
   3. Grafana: datasource cross-links point at existing uids; dashboard panels use known datasources
   4. Every file docker-compose.yml mounts exists

Live (OBS_LIVE=1, inside the compose network):
   5. Traffic: 40 checkouts, every 5th failing in the backend
   6. Tempo: a failed checkout is ONE trace spanning frontend and backend, error status on `checkout`
   7. Prometheus: request rate per service, 5xx series, and the business counter orders_total{result}
   8. Loki: the frontend error and the backend warning carry the same trace_id as the trace
   9. Prometheus loaded all alert rules and they evaluate cleanly
  10. Grafana: provisioned datasources are reachable through Grafana; the RED dashboard exists

Usage:
  python chaos-test.py                                                        # offline
  docker compose --profile verify up --exit-code-from obs-verify obs-verify  # full stack
"""

import base64
import json
import os
import re
import time
import urllib.parse
import urllib.request
from pathlib import Path

import yaml

ROOT = Path(__file__).parent
PASSED: list[str] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def load(rel: str):
    text = (ROOT / rel).read_text(encoding="utf-8")
    return json.loads(text) if rel.endswith(".json") else yaml.safe_load(text)


# ---------------------------------------------------------------- offline
def test_collector():
    print("\n▶ 1. Collector configuration")
    cfg = load("otel/collector.yaml")
    defined = {kind: set(cfg.get(kind, {})) for kind in ("receivers", "processors", "exporters")}
    missing = [f"{p}.{kind}:{c}" for p, pipe in cfg["service"]["pipelines"].items()
               for kind in ("receivers", "processors", "exporters") for c in pipe.get(kind, [])
               if c not in defined[kind]]
    check("every pipeline component is defined", not missing, str(missing))
    check("traces, metrics and logs pipelines exist", set(cfg["service"]["pipelines"]) == {"traces", "metrics", "logs"})
    check("memory_limiter runs first in every pipeline",
          all(p["processors"][0] == "memory_limiter" for p in cfg["service"]["pipelines"].values()))


def test_alert_rules():
    print("\n▶ 2. Alert rules")
    rules = [r for g in load("prometheus/alerts.yml")["groups"] for r in g["rules"]]
    incomplete = [r["alert"] for r in rules if not (r.get("expr") and r.get("for") and r.get("labels", {}).get("severity")
                  and r.get("annotations", {}).get("summary") and r.get("annotations", {}).get("runbook_url"))]
    check(f"{len(rules)} rules, each with expr, for, severity, summary and runbook_url", rules and not incomplete, str(incomplete))
    prom = load("prometheus/prometheus.yml")
    check("Prometheus loads the alert file", "/etc/prometheus/alerts.yml" in prom["rule_files"])


def test_grafana():
    print("\n▶ 3. Grafana provisioning")
    ds = load("grafana/provisioning/datasources/datasources.yaml")["datasources"]
    uids = {d["uid"] for d in ds}
    tempo = next(d for d in ds if d["type"] == "tempo")
    loki = next(d for d in ds if d["type"] == "loki")
    check("traces -> logs link targets Loki", tempo["jsonData"]["tracesToLogsV2"]["datasourceUid"] in uids)
    check("logs -> traces link targets Tempo", loki["jsonData"]["derivedFields"][0]["datasourceUid"] in uids)
    panels = load("grafana/dashboards/red.json")["panels"]
    check("every dashboard panel uses a provisioned datasource", all(p["datasource"]["uid"] in uids for p in panels))
    metric_names = set(re.findall(r"[a-z_]+_seconds_(?:count|bucket)", json.dumps(panels)))
    alert_text = (ROOT / "prometheus/alerts.yml").read_text(encoding="utf-8")
    check("dashboard and alerts use the same metric names", metric_names and all(m in alert_text for m in metric_names),
          str(sorted(metric_names)))


def test_compose_mounts():
    print("\n▶ 4. Compose mounts")
    compose = load("docker-compose.yml")
    sources = [v.split(":")[0] for s in compose["services"].values() for v in s.get("volumes", [])
               if isinstance(v, str) and v.startswith("./")]
    missing = [s for s in sources if s != "./" and not (ROOT / s).exists()]
    check(f"all {len(sources)} mounted paths exist", not missing, str(missing))


# ---------------------------------------------------------------- live
def get(url: str, headers: dict | None = None, timeout: int = 10):
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(), {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        return e.code, e.read(), {k.lower(): v for k, v in e.headers.items()}


def wait_for(fn, timeout=90, interval=2):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = fn()
            if last:
                return last
        except Exception as e:                     # noqa: BLE001 - backends start at different speeds
            last = e
        time.sleep(interval)
    return last


def prom(query: str) -> list:
    _, body, _ = get("http://prometheus:9090/api/v1/query?" + urllib.parse.urlencode({"query": query}))
    return json.loads(body)["data"]["result"]


def trace_services(trace_id: str):
    status, body, _ = get(f"http://tempo:3200/api/traces/{trace_id}")
    if status != 200:
        return None
    data = json.loads(body)
    services, spans = set(), []
    for batch in data.get("batches", data.get("resourceSpans", [])):
        attrs = {a["key"]: a["value"].get("stringValue") for a in batch["resource"]["attributes"]}
        for scope in batch.get("scopeSpans", batch.get("instrumentationLibrarySpans", [])):
            for s in scope["spans"]:
                services.add(attrs.get("service.name"))
                spans.append((attrs.get("service.name"), s))
    return services, spans


def test_live():
    print("\n▶ 5. Traffic")
    assert wait_for(lambda: get("http://frontend:8000/healthz")[0] == 200 and get("http://backend:8000/healthz")[0] == 200)
    results = []
    for i in range(40):
        status, _, headers = get(f"http://frontend:8000/checkout?items={1 + i % 3}&fail={1 if i % 5 == 0 else 0}")
        results.append((status, headers.get("x-trace-id")))
    failed = [t for s, t in results if s == 502]
    check("40 checkouts sent, 8 failed in the backend", len(failed) == 8 and all(t for _, t in results),
          f"{sum(s == 200 for s, _ in results)} ok, {len(failed)} failed")
    trace_id = failed[0]

    print("\n▶ 6. Tempo")
    found = wait_for(lambda: (r := trace_services(trace_id)) and {"frontend", "backend"} <= r[0] and r, timeout=60)
    check("failed checkout is one trace across frontend and backend",
          isinstance(found, tuple), f"trace {trace_id}: {sorted(found[0]) if isinstance(found, tuple) else found}")
    checkout = [s for svc, s in found[1] if svc == "frontend" and s["name"] == "checkout"]
    check("manual `checkout` span recorded with error status",
          checkout and checkout[0].get("status", {}).get("code") in ("STATUS_CODE_ERROR", 2),
          str(checkout[0].get("status") if checkout else "no span"))

    print("\n▶ 7. Prometheus")
    rates = wait_for(lambda: (r := prom("sum by (service_name) (rate(http_server_request_duration_seconds_count[1m]))"))
                     and {x["metric"].get("service_name") for x in r} >= {"frontend", "backend"} and r)
    check("request rate for both services", isinstance(rates, list), str([x["metric"] for x in rates] if isinstance(rates, list) else rates))
    errors = wait_for(lambda: prom('sum by (service_name) (http_server_request_duration_seconds_count{http_response_status_code=~"5.."})'))
    check("5xx series recorded per service", isinstance(errors, list) and len(errors) == 2,
          str({x["metric"].get("service_name"): x["value"][1] for x in errors} if isinstance(errors, list) else errors))
    orders = wait_for(lambda: (r := prom("sum by (result) (orders_total)")) and len(r) == 2 and r)
    check("business counter orders_total{result}", isinstance(orders, list),
          str({x["metric"]["result"]: x["value"][1] for x in orders} if isinstance(orders, list) else orders))

    print("\n▶ 8. Loki")
    def logs_for(service):
        q = f'{{service_name="{service}"}} | trace_id="{trace_id}"'
        start = int((time.time() - 900) * 1e9)
        _, body, _ = get("http://loki:3100/loki/api/v1/query_range?" + urllib.parse.urlencode({"query": q, "start": start, "limit": 50}))
        lines = [v[1] for s in json.loads(body)["data"]["result"] for v in s["values"]]
        return lines or None
    fe, be = wait_for(lambda: logs_for("frontend"), 60), wait_for(lambda: logs_for("backend"), 60)
    check("frontend error log carries the trace id", isinstance(fe, list) and any("checkout failed" in l for l in fe), str(fe))
    check("backend warning carries the same trace id", isinstance(be, list) and any("reservation failed" in l for l in be), str(be))

    print("\n▶ 9. Alert rules in Prometheus")
    _, body, _ = get("http://prometheus:9090/api/v1/rules")
    rules = [r for g in json.loads(body)["data"]["groups"] for r in g["rules"]]
    check(f"{len(rules)} rules loaded, all evaluating without errors",
          len(rules) == 4 and all(r.get("health") == "ok" for r in rules), str([(r["name"], r.get("health")) for r in rules]))

    print("\n▶ 10. Grafana")
    auth = {"Authorization": "Basic " + base64.b64encode(b"admin:admin").decode()}
    assert wait_for(lambda: get("http://grafana:3000/api/health")[0] == 200)
    health = {uid: json.loads(get(f"http://grafana:3000/api/datasources/uid/{uid}/health", auth)[1]).get("status")
              for uid in ("prometheus", "loki")}
    # The Tempo plugin has no health endpoint: prove Grafana reaches Tempo through its datasource proxy.
    status, body, _ = get("http://grafana:3000/api/datasources/proxy/uid/tempo/api/echo", auth)
    health["tempo"] = "OK" if status == 200 and body.strip() == b"echo" else f"HTTP {status}"
    check("Grafana reaches Prometheus, Loki and Tempo", set(health.values()) == {"OK"}, str(health))
    status, body, _ = get("http://grafana:3000/api/dashboards/uid/red-overview", auth)
    check("RED dashboard provisioned", status == 200 and json.loads(body)["dashboard"]["title"] == "Services: RED overview")


if __name__ == "__main__":
    print("🧪 Observability stack verification suite")
    test_collector()
    test_alert_rules()
    test_grafana()
    test_compose_mounts()
    if os.getenv("OBS_LIVE"):
        test_live()
    else:
        print("\n(scenarios 5-10 need the stack: docker compose --profile verify up --exit-code-from obs-verify obs-verify)")
    print(f"\n✅ All {len(PASSED)} checks passed.")
```

Verified against the full stack (`docker compose --profile verify up --exit-code-from obs-verify obs-verify`):

```text
✔ 40 checkouts sent, 8 failed in the backend - 32 ok, 8 failed
✔ failed checkout is one trace across frontend and backend - trace bdc5e03ecd0bdfbaa0c83210ea48f7e6: ['backend', 'frontend']
✔ manual `checkout` span recorded with error status - {'message': 'inventory unavailable', 'code': 'STATUS_CODE_ERROR'}
✔ request rate for both services - [{'service_name': 'frontend'}, {'service_name': 'backend'}]
✔ 5xx series recorded per service - {'frontend': '8', 'backend': '8'}
✔ business counter orders_total{result} - {'failed': '8', 'success': '32'}
✔ frontend error log carries the trace id - ['checkout failed: inventory returned 503', 'HTTP Request: GET http://backend:8000/inventory/reserve?items=1&fail=1 "HTTP/1.1 503 Service Unavailable"']
✔ backend warning carries the same trace id - ['reservation failed for 1 items: warehouse timeout']
✔ 4 rules loaded, all evaluating without errors - [('HighErrorRate', 'ok'), ('HighLatencyP99', 'ok'), ('CheckoutFailuresSpike', 'ok'), ('TelemetryPipelineDown', 'ok')]
✔ Grafana reaches Prometheus, Loki and Tempo - {'prometheus': 'OK', 'loki': 'OK', 'tempo': 'OK'}
✔ RED dashboard provisioned
✅ All 21 checks passed.
```

---

## 10. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Broken traces** | Each service shows a separate trace | `traceparent` not propagated (an uninstrumented client, a queue hop) | Instrument the HTTP client. For queues, inject and extract context in message headers manually. |
| **2. Logs without `trace_id`** | Can't jump from logs to traces | Logging outside a span, or the OTel handler isn't installed | Install `LoggingHandler`. Log inside request handling. Check that structured metadata is enabled in Loki. |
| **3. Collector OOM or dropped data** | Gaps in every signal at once | Telemetry burst, slow backend | `memory_limiter` refuses data instead of crashing. Scale collectors, add `batch`, and watch `otelcol_processor_refused_*` and `otelcol_exporter_send_failed_*`. |
| **4. Cardinality explosion** | Prometheus memory climbs, queries slow | An id-like value used as a metric attribute | Remove the attribute, or drop it in the Collector (`transform` or `attributes` processor). Keep ids in traces and logs. |
| **5. Trace storage grows too fast** | Tempo disk or bucket cost rising | 100% sampling at high volume | Tail sampling in the Collector: keep all errors and slow traces, sample the rest. |
| **6. Alert on a missing metric never fires** | Silent outage | Metric renamed (semconv change), so the expression matches nothing | Pin semantic conventions. CI checks dashboard and alert names. Add `absent()` alerts for critical series. |
| **7. Grafana links don't work** | Trace-to-logs button finds nothing | Datasource uids or the time shift misconfigured | Provision datasources with fixed uids (as here). `spanStartTimeShift` covers clock skew. |

---

## 11. Alert Rules (`prometheus/alerts.yml`)

```yaml title="prometheus/alerts.yml"
groups:
  - name: red_alerts
    rules:
      - alert: HighErrorRate
        expr: |
          sum by (service_name) (rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
            / sum by (service_name) (rate(http_server_request_duration_seconds_count[5m])) > 0.05
        for: 5m
        labels:
          severity: critical
        annotations:
          summary: "{{ $labels.service_name }}: more than 5% of requests failing"
          description: "Open the error traces in Tempo (status=error) and follow them to their logs in Loki."
          runbook_url: "https://runbooks.example.com/high-error-rate"

      - alert: HighLatencyP99
        expr: |
          histogram_quantile(0.99, sum by (le, service_name) (rate(http_server_request_duration_seconds_bucket[5m]))) > 0.5
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.service_name }}: p99 latency above 500 ms"
          description: "Use TraceQL ({ duration > 500ms }) to find slow traces and the span that dominates them."
          runbook_url: "https://runbooks.example.com/high-latency"

      - alert: CheckoutFailuresSpike
        expr: sum(rate(orders_total{result="failed"}[5m])) > 0.1
        for: 5m
        labels:
          severity: warning
        annotations:
          summary: "Checkout failures above 0.1/s"
          description: "Business-level signal: inventory reservations are failing. Check the backend service."
          runbook_url: "https://runbooks.example.com/checkout-failures"

      - alert: TelemetryPipelineDown
        expr: up{job="otel-collector"} == 0
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "Prometheus can't scrape the OpenTelemetry Collector"
          description: "All app metrics are missing. Check the collector container and its memory_limiter logs."
          runbook_url: "https://runbooks.example.com/telemetry-pipeline"
```

---

## 12. Scaffold & Run

```bash
npx software-blueprints add devops-observability
cd blueprints/devops-observability

python chaos-test.py                       # config consistency (needs pyyaml)
docker compose up -d                       # Grafana on http://localhost:3000 (admin / admin)
for i in $(seq 1 50); do curl -s "localhost:8000/checkout?items=2&fail=$((i % 7 == 0))" > /dev/null; done
docker compose --profile verify up --exit-code-from obs-verify obs-verify
```

In Grafana, open **Services: RED overview** and click an error log line's `trace_id` to open the trace. Then use **Logs for this span** to jump back to the logs.

---

## 13. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **One SDK (OpenTelemetry)** and one protocol (OTLP), with no vendor code in services.
- [x] **Collector with `memory_limiter` and `batch`** in every pipeline.
- [x] **Context propagation across services**: one trace per request.
- [x] **Logs carry `trace_id` and `span_id`**, with links both ways in Grafana.
- [x] **Stable semantic conventions**, and dashboards and alerts checked against each other.
- [x] **Alerts with severity, summary and runbook URL.**
- [ ] **Tail sampling** and object storage for Tempo and Loki before production volume.
- [ ] **Redact PII in the Collector** (`attributes` or `transform` processor) before anything is stored.
