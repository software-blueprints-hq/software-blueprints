---
sidebar_position: 1
title: "LLM Agent Observability: OpenTelemetry GenAI Traces, Token Cost & Privacy-Safe Telemetry"
description: "Trace every agent run (invoke_agent, chat, execute_tool) with OpenTelemetry GenAI semantic conventions, measure tokens, latency and USD cost per model, alert on spend and context growth, and keep prompts out of telemetry by default. Zero-cost mock LLM, verified end to end."
---

import BlueprintVerificationBadge from '@site/src/components/BlueprintVerificationBadge';
import ReadinessChecklist from '@site/src/components/ReadinessChecklist';

# LLM Agent Observability

<BlueprintVerificationBadge
  blueprintId="agent-observability"
  lastVerifiedDate="December 2026"
  runtimeVersion="Python 3.12 + OpenTelemetry SDK 1.46 (GenAI semconv) + Collector 0.120 + Tempo, Prometheus, Loki, Grafana"
  dockerStatus="Agent + mock LLM + full telemetry stack; trace shape, token cost and privacy verified"
  testSuite="GenAI span hierarchy, tool errors, exact cost math, no prompt content in telemetry (15/15)"
/>

Agents fail quietly. There's no stack trace for a polite wrong answer, a tool that returned garbage, a loop that burned 40,000 tokens, or a prompt change that tripled the bill overnight. The questions you need answered in production:

1. **What did this run do?** Which LLM calls, which tools, in what order, how long each took.
2. **What did it cost?** Tokens and dollars per run, per model, per hour.
3. **Why did it fail?** Which tool errored, with what status, inside which run.
4. **Is it drifting?** Context getting longer, latency creeping up, spend rising.
5. **Is telemetry leaking user data?** Prompts are full of names, emails and order details.

This blueprint answers them with the same OpenTelemetry pipeline as the [Observability Stack](/docs/devops/observability-stack/overview), using the **OpenTelemetry GenAI semantic conventions**: standard span names and attributes for LLM calls and tool executions that many backends understand. A deterministic mock LLM keeps it free to run and makes the token and cost math exactly testable.

---

## 1. Architecture: One Trace per Agent Run

```mermaid
flowchart LR
    U["POST /ask"] --> A["invoke_agent support-agent"]
    A --> C1["chat mock-gpt-4o-mini\ninput/output tokens,\nfinish_reasons=tool_calls"]
    A --> T["execute_tool lookup_order\nerror status if it fails"]
    A --> C2["chat mock-gpt-4o-mini\nfinish_reasons=stop"]
    C1 -->|"OpenAI-compatible HTTP"| M["mock LLM\n(zero cost, deterministic)"]
    C2 --> M
    A -. "OTLP: spans, metrics, logs" .-> O["OTel Collector"]
    O --> TE[("Tempo")]
    O --> P[("Prometheus\ntokens, latency, cost")]
    O --> L[("Loki\nlogs with trace_id,\nno prompt content")]
```

| Span | Key attributes (GenAI semconv) |
| :--- | :--- |
| `invoke_agent support-agent` | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `agent.steps` |
| `chat <model>` | `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons` |
| `execute_tool <name>` | `gen_ai.tool.name`, `gen_ai.tool.call.id`, error status and exception event on failure |

---

## 2. Architectural Decision Record (ADR-029)

### Options considered
1. **An LLM-specific SaaS tracer (Langfuse, LangSmith, Helicone)**: purpose-built UIs and evals, but a second telemetry pipeline next to the rest of your services, and often prompts shipped to a third party by default.
2. **Log every prompt and response**: easy to debug, but it puts personal data and secrets into the log store.
3. **OpenTelemetry with GenAI semantic conventions on the existing pipeline (this blueprint)**: agent runs show up in the same traces as the HTTP and database calls around them, with standard attribute names, and backends stay swappable. Tools like Langfuse can ingest the same OTLP data if you want their UI too.

### Decision
* **One trace per run**, with `invoke_agent` as the root and `chat` and `execute_tool` children, following the GenAI semantic conventions.
* **Token metrics as histograms** (`gen_ai.client.token.usage` by `gen_ai.token.type`) and **latency** (`gen_ai.client.operation.duration`), both labelled by model.
* **Cost is a counter computed at call time** from a per-model price table (`llm.cost.usd`), so dashboards and budget alerts don't need to know prices.
* **Content capture is off by default** (`CAPTURE_CONTENT=0`): no prompts, completions or tool arguments in spans or logs. Turn it on only in non-production environments, or behind redaction in the Collector.
* **Tool errors go back to the model** as structured results, and are recorded on the `execute_tool` span with error status, so a run can recover while the failure stays visible.
* **Step budget**: a run that hits `MAX_STEPS` ends with an error status on `invoke_agent`, the signal for loops.

---

## 3. Capacity & Sizing: Telemetry and Cost

```text
Spans per run     = 1 (invoke_agent) + steps x (1 chat) + tool_calls x (1 execute_tool)
Cost per call     = input_tokens x price_in / 1e6 + output_tokens x price_out / 1e6
Cost per run      = sum over its chat spans  (matches llm_cost_usd_total exactly: verified)
Metric series     = models x token types x label values  (never label by user, run or prompt)
```

| Volume | Runs/day | Spans/day (4 per run) | Cost at 500 in + 50 out tokens per call, 2 calls, $0.15 / $0.60 per 1M |
| :--- | :--- | :--- | :--- |
| Internal tool | 5,000 | 20,000 | ~$1.05/day |
| Customer-facing | 500,000 | 2,000,000 | ~$105/day |

Prices change, and real models differ: keep `PRICES` in configuration and check them against your provider's billing export monthly.

---

## 4. Project Structure

```text
blueprints/agent-observability/
├── main.py                                   # instrumented agent + deterministic mock LLM (AGENT_MODE)
├── requirements.txt
├── docker-compose.yml                        # mock LLM, agent, collector, tempo, loki, prometheus, grafana, verify
├── otel/collector.yaml
├── prometheus/prometheus.yml
├── prometheus/alerts.yml                     # spend, context growth, latency, tool errors
├── tempo/tempo.yaml
├── loki/loki.yaml
├── grafana/provisioning/...                  # datasources with trace <-> log links
├── grafana/dashboards/llm.json               # tokens, spend, p95 latency, tool errors, agent logs
├── chaos-test.py
└── README.md
```

---

## 5. Instrumented Agent (`main.py`)

```python
#!/usr/bin/env python3
"""
An instrumented tool-calling agent, emitting OpenTelemetry GenAI semantic conventions.

Spans (one trace per agent run):
    invoke_agent support-agent              gen_ai.operation.name=invoke_agent, gen_ai.agent.name
      chat <model>                          gen_ai.request.model, gen_ai.usage.input_tokens/output_tokens,
                                            gen_ai.response.finish_reasons
      execute_tool <tool>                   gen_ai.tool.name, gen_ai.tool.call.id; error status on failure
      chat <model>                          final answer

Metrics:
    gen_ai.client.token.usage        histogram {token}  by gen_ai.token.type (input|output), model
    gen_ai.client.operation.duration histogram s        by operation, model
    llm.cost.usd                     counter            by model (from PRICES)
    agent.tool.calls                 counter            by tool, outcome

Privacy: prompts, completions and tool arguments are NOT recorded unless CAPTURE_CONTENT=1.

Usage (inside the compose stack):  AGENT_MODE=server python main.py   # POST /ask {"question": ...}
                                    AGENT_MODE=mock-llm python main.py # zero-cost OpenAI-compatible LLM
"""

import json
import logging
import os
import random
import time
import uuid

import httpx
from fastapi import FastAPI, Request, Response
from pydantic import BaseModel
from opentelemetry import metrics, trace
from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.logging.handler import LoggingHandler
from opentelemetry.logs import set_logger_provider
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.trace import SpanKind, Status, StatusCode

MODE = os.getenv("AGENT_MODE", "server")
MODEL = os.getenv("LLM_MODEL", "mock-gpt-4o-mini")
LLM_URL = os.getenv("LLM_URL", "http://mock-llm:8000/v1/chat/completions")
CAPTURE_CONTENT = os.getenv("CAPTURE_CONTENT") == "1"
MAX_STEPS = 5
# USD per 1M tokens (input, output). Keep in config, not code, for real models.
PRICES = {"mock-gpt-4o-mini": (0.15, 0.60)}


def setup_telemetry(service: str) -> None:
    resource = Resource.create({"service.name": service, "deployment.environment.name": os.getenv("DEPLOY_ENV", "local")})
    tp = TracerProvider(resource=resource)
    tp.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(tp)
    metrics.set_meter_provider(MeterProvider(resource=resource, metric_readers=[
        PeriodicExportingMetricReader(OTLPMetricExporter(), export_interval_millis=5_000)]))
    lp = LoggerProvider(resource=resource)
    lp.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
    set_logger_provider(lp)
    logging.getLogger().addHandler(LoggingHandler(level=logging.INFO, logger_provider=lp))
    logging.getLogger().setLevel(logging.INFO)


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------
ORDERS = {"A100": "shipped", "A200": "processing"}


def lookup_order(order_id: str) -> dict:
    if order_id not in ORDERS:
        raise KeyError(f"order {order_id} not found")
    return {"order_id": order_id, "status": ORDERS[order_id]}


TOOLS = {"lookup_order": lookup_order}


# ---------------------------------------------------------------------------
# Agent with GenAI spans and metrics
# ---------------------------------------------------------------------------
class Agent:
    def __init__(self) -> None:
        self.tracer = trace.get_tracer("support-agent")
        m = metrics.get_meter("support-agent")
        self.tokens = m.create_histogram("gen_ai.client.token.usage", unit="{token}",
                                         description="Tokens used per LLM call")
        self.duration = m.create_histogram("gen_ai.client.operation.duration", unit="s",
                                           description="LLM call duration")
        self.cost = m.create_counter("llm.cost.usd", unit="1", description="Estimated spend in USD")
        self.tool_calls = m.create_counter("agent.tool.calls", unit="{call}", description="Tool executions")
        self.log = logging.getLogger("support-agent")
        self.http = httpx.Client(timeout=10)

    def chat(self, messages: list[dict]) -> dict:
        with self.tracer.start_as_current_span(f"chat {MODEL}", kind=SpanKind.CLIENT) as span:
            span.set_attribute("gen_ai.operation.name", "chat")
            span.set_attribute("gen_ai.system", "openai")
            span.set_attribute("gen_ai.request.model", MODEL)
            if CAPTURE_CONTENT:
                span.set_attribute("gen_ai.prompt", json.dumps(messages)[:4000])
            started = time.perf_counter()
            resp = self.http.post(LLM_URL, json={"model": MODEL, "messages": messages, "tools": [
                {"type": "function", "function": {"name": "lookup_order",
                                                  "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}}}}]})
            resp.raise_for_status()
            body = resp.json()
            elapsed = time.perf_counter() - started
            usage, choice = body["usage"], body["choices"][0]
            attrs = {"gen_ai.operation.name": "chat", "gen_ai.request.model": MODEL}
            span.set_attribute("gen_ai.response.model", body.get("model", MODEL))
            span.set_attribute("gen_ai.usage.input_tokens", usage["prompt_tokens"])
            span.set_attribute("gen_ai.usage.output_tokens", usage["completion_tokens"])
            span.set_attribute("gen_ai.response.finish_reasons", [choice["finish_reason"]])
            self.tokens.record(usage["prompt_tokens"], {**attrs, "gen_ai.token.type": "input"})
            self.tokens.record(usage["completion_tokens"], {**attrs, "gen_ai.token.type": "output"})
            self.duration.record(elapsed, attrs)
            price_in, price_out = PRICES.get(MODEL, (0.0, 0.0))
            self.cost.add((usage["prompt_tokens"] * price_in + usage["completion_tokens"] * price_out) / 1_000_000,
                          {"gen_ai.request.model": MODEL})
            return choice["message"]

    def run_tool(self, call: dict) -> str:
        name = call["function"]["name"]
        with self.tracer.start_as_current_span(f"execute_tool {name}") as span:
            span.set_attribute("gen_ai.operation.name", "execute_tool")
            span.set_attribute("gen_ai.tool.name", name)
            span.set_attribute("gen_ai.tool.call.id", call["id"])
            try:
                result = TOOLS[name](**json.loads(call["function"]["arguments"]))
                self.tool_calls.add(1, {"gen_ai.tool.name": name, "outcome": "ok"})
                return json.dumps(result)
            except Exception as e:                      # noqa: BLE001 - errors go back to the model
                span.record_exception(e)
                span.set_status(Status(StatusCode.ERROR, type(e).__name__))
                self.tool_calls.add(1, {"gen_ai.tool.name": name, "outcome": "error"})
                self.log.warning("tool %s failed: %s", name, type(e).__name__)   # no arguments in logs
                return json.dumps({"error": type(e).__name__})

    def ask(self, question: str) -> dict:
        with self.tracer.start_as_current_span("invoke_agent support-agent") as span:
            span.set_attribute("gen_ai.operation.name", "invoke_agent")
            span.set_attribute("gen_ai.agent.name", "support-agent")
            messages = [{"role": "system", "content": "You are a support agent."},
                        {"role": "user", "content": question}]
            for step in range(1, MAX_STEPS + 1):
                msg = self.chat(messages)
                messages.append(msg)
                if not msg.get("tool_calls"):
                    span.set_attribute("agent.steps", step)
                    self.log.info("agent answered in %d steps", step)
                    return {"answer": msg["content"], "steps": step,
                            "trace_id": format(span.get_span_context().trace_id, "032x")}
                for call in msg["tool_calls"]:
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": self.run_tool(call)})
            span.set_status(Status(StatusCode.ERROR, "step budget exhausted"))
            self.log.error("agent exhausted its step budget")
            return {"answer": None, "steps": MAX_STEPS, "trace_id": format(span.get_span_context().trace_id, "032x")}


# ---------------------------------------------------------------------------
# Deterministic mock LLM (zero cost): asks for lookup_order once, then answers
# ---------------------------------------------------------------------------
def mock_completion(body: dict) -> dict:
    messages = body["messages"]
    prompt_tokens = sum(len(str(m.get("content") or "")) // 4 + 4 for m in messages)
    tool_msgs = [m for m in messages if m.get("role") == "tool"]
    if not tool_msgs:
        order = next((w.strip("?.,") for w in messages[-1]["content"].split() if w.startswith("A")), "A100")
        msg = {"role": "assistant", "content": None, "tool_calls": [{"id": f"call_{uuid.uuid4().hex[:8]}", "type": "function",
               "function": {"name": "lookup_order", "arguments": json.dumps({"order_id": order})}}]}
        finish, completion_tokens = "tool_calls", 18
    else:
        msg = {"role": "assistant", "content": f"Here is what I found: {tool_msgs[-1]['content']}"}
        finish, completion_tokens = "stop", 30
    time.sleep(random.uniform(0.02, 0.08))
    return {"id": f"chatcmpl-{uuid.uuid4().hex[:8]}", "model": body.get("model"), "choices": [
        {"index": 0, "message": msg, "finish_reason": finish}],
        "usage": {"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens,
                  "total_tokens": prompt_tokens + completion_tokens}}


app = FastAPI()

if MODE == "mock-llm":
    @app.post("/v1/chat/completions")
    async def completions(request: Request):
        return mock_completion(await request.json())
else:
    setup_telemetry("support-agent")
    agent = Agent()

    class Question(BaseModel):
        question: str

    @app.post("/ask")
    def ask(q: Question, response: Response):          # sync: FastAPI runs it in a worker thread
        result = agent.ask(q.question)
        response.headers["X-Trace-Id"] = result["trace_id"]
        return result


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
x-py: &py
  image: python:3.12-slim
  working_dir: /app
  volumes:
    - ./:/app:ro
  command: sh -c "pip install --no-cache-dir -q -r requirements.txt && exec python main.py"

services:
  # Deterministic OpenAI-compatible LLM: zero cost, same tokens every run
  mock-llm:
    <<: *py
    container_name: mock-llm
    environment:
      AGENT_MODE: mock-llm

  agent:
    <<: *py
    container_name: agent
    ports:
      - "8000:8000"
    environment:
      AGENT_MODE: server
      LLM_URL: http://mock-llm:8000/v1/chat/completions
      LLM_MODEL: mock-gpt-4o-mini
      CAPTURE_CONTENT: "0"                 # prompts/completions stay out of telemetry
      OTEL_EXPORTER_OTLP_ENDPOINT: http://otel-collector:4318
    depends_on:
      - mock-llm
      - otel-collector

  otel-collector:
    image: otel/opentelemetry-collector-contrib:0.120.0
    container_name: otel-collector
    command: ["--config=/etc/otelcol/config.yaml"]
    volumes:
      - ./otel/collector.yaml:/etc/otelcol/config.yaml:ro
    depends_on:
      - tempo
      - loki

  tempo:
    image: grafana/tempo:2.6.1
    container_name: tempo
    command: ["-config.file=/etc/tempo.yaml"]
    user: "0"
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
    command: ["--config.file=/etc/prometheus/prometheus.yml"]
    volumes:
      - ./prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./prometheus/alerts.yml:/etc/prometheus/alerts.yml:ro
    ports:
      - "9090:9090"

  grafana:
    image: grafana/grafana:11.4.0
    container_name: grafana
    environment:
      GF_SECURITY_ADMIN_PASSWORD: admin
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

  # docker compose --profile verify up --exit-code-from llm-obs-verify llm-obs-verify
  llm-obs-verify:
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
      - agent
      - grafana

volumes:
  tempo-data:
  loki-data:
```

---

## 7. Telemetry Pipeline and Dashboard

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

```json title="grafana/dashboards/llm.json"
{
  "uid": "llm-agent-overview",
  "title": "LLM agents: tokens, cost, latency, tools",
  "schemaVersion": 39,
  "time": { "from": "now-30m", "to": "now" },
  "refresh": "10s",
  "panels": [
    {
      "id": 1, "type": "timeseries", "title": "Tokens per second by type",
      "gridPos": { "x": 0, "y": 0, "w": 8, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "targets": [{ "refId": "A", "expr": "sum by (gen_ai_token_type, gen_ai_request_model) (rate(gen_ai_client_token_usage_sum[5m]))", "legendFormat": "{{gen_ai_request_model}} {{gen_ai_token_type}}" }]
    },
    {
      "id": 2, "type": "stat", "title": "Spend, last hour (USD)",
      "gridPos": { "x": 8, "y": 0, "w": 4, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "fieldConfig": { "defaults": { "unit": "currencyUSD", "decimals": 4 }, "overrides": [] },
      "targets": [{ "refId": "A", "expr": "sum(increase(llm_cost_usd_total[1h]))" }]
    },
    {
      "id": 3, "type": "timeseries", "title": "p95 LLM call latency",
      "gridPos": { "x": 12, "y": 0, "w": 6, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "fieldConfig": { "defaults": { "unit": "s" }, "overrides": [] },
      "targets": [{ "refId": "A", "expr": "histogram_quantile(0.95, sum by (le, gen_ai_request_model) (rate(gen_ai_client_operation_duration_seconds_bucket[5m])))", "legendFormat": "{{gen_ai_request_model}}" }]
    },
    {
      "id": 4, "type": "timeseries", "title": "Tool error ratio",
      "gridPos": { "x": 18, "y": 0, "w": 6, "h": 8 },
      "datasource": { "type": "prometheus", "uid": "prometheus" },
      "fieldConfig": { "defaults": { "unit": "percentunit" }, "overrides": [] },
      "targets": [{ "refId": "A", "expr": "sum by (gen_ai_tool_name) (rate(agent_tool_calls_total{outcome=\"error\"}[5m])) / sum by (gen_ai_tool_name) (rate(agent_tool_calls_total[5m]))", "legendFormat": "{{gen_ai_tool_name}}" }]
    },
    {
      "id": 5, "type": "logs", "title": "Agent warnings and errors (open trace_id for the full run)",
      "gridPos": { "x": 0, "y": 8, "w": 24, "h": 10 },
      "datasource": { "type": "loki", "uid": "loki" },
      "targets": [{ "refId": "A", "expr": "{service_name=\"support-agent\"} | severity_text=~\"ERROR|WARN.*\"" }]
    }
  ]
}
```

---

## 8. Metrics Schema

Verified names, as they appear in Prometheus:

| Series | Type | Labels |
| :--- | :--- | :--- |
| `gen_ai_client_token_usage_{bucket,sum,count}` | histogram | `gen_ai_token_type` (`input`, `output`), `gen_ai_request_model`, `gen_ai_operation_name` |
| `gen_ai_client_operation_duration_seconds_{bucket,sum,count}` | histogram | `gen_ai_request_model`, `gen_ai_operation_name` |
| `llm_cost_usd_total` | counter | `gen_ai_request_model` |
| `agent_tool_calls_total` | counter | `gen_ai_tool_name`, `outcome` (`ok`, `error`) |

---

## 9. Verification Suite (`chaos-test.py`)

```python
#!/usr/bin/env python3
"""
Chaos & verification suite for LLM agent observability (OpenTelemetry GenAI conventions).

Offline (PyYAML): collector pipelines, alert completeness, dashboard/alert metric names agree,
                  Grafana cross-links, compose mounts.
Live (OBS_LIVE=1, inside the compose network):
   1. 15 agent runs: 10 successful lookups, 5 with a failing tool
   2. Tempo: one trace per run, invoke_agent -> chat -> execute_tool -> chat, GenAI attributes set
   3. Tool failure: execute_tool span has error status; the run still answers
   4. Prometheus: token usage by type, and llm_cost_usd_total equals the token math exactly
   5. Privacy: the question text (with a unique marker) appears in neither Tempo nor Loki
   6. Alert rules loaded and healthy; Grafana reaches all datasources; dashboard provisioned
"""

import base64
import json
import os
import re
import time
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import yaml

ROOT = Path(__file__).parent
PASSED: list[str] = []
PRICE_IN, PRICE_OUT = 0.15, 0.60          # USD per 1M tokens, must match PRICES in main.py


def check(name: str, ok: bool, detail: str = "") -> None:
    if not ok:
        raise AssertionError(f"FAILED: {name} {detail}")
    PASSED.append(name)
    print(f"  ✔ {name}{(' - ' + detail) if detail else ''}")


def load(rel: str):
    text = (ROOT / rel).read_text(encoding="utf-8")
    return json.loads(text) if rel.endswith(".json") else yaml.safe_load(text)


def offline():
    print("\n▶ Configuration")
    cfg = load("otel/collector.yaml")
    defined = {k: set(cfg.get(k, {})) for k in ("receivers", "processors", "exporters")}
    missing = [c for p in cfg["service"]["pipelines"].values() for k in defined for c in p.get(k, []) if c not in defined[k]]
    check("collector pipelines reference defined components", not missing, str(missing))
    rules = [r for g in load("prometheus/alerts.yml")["groups"] for r in g["rules"]]
    check(f"{len(rules)} alert rules with severity, summary and runbook_url",
          len(rules) == 4 and all(r["labels"].get("severity") and r["annotations"].get("summary")
                                  and r["annotations"].get("runbook_url") for r in rules))
    dash = json.dumps(load("grafana/dashboards/llm.json")["panels"])
    alerts = (ROOT / "prometheus/alerts.yml").read_text(encoding="utf-8")
    names = set(re.findall(r"\b(gen_ai_client_[a-z_]+?|llm_cost_usd_total|agent_tool_calls_total)(?:_bucket|_sum|_count)?\b", dash))
    check("dashboard metrics are the ones the alerts use", names and all(n in alerts for n in names), str(sorted(names)))
    compose = load("docker-compose.yml")
    mounts = [v.split(":")[0] for s in compose["services"].values() for v in s.get("volumes", [])
              if isinstance(v, str) and v.startswith("./") and v.split(":")[0] != "./"]
    check("all compose mounts exist", all((ROOT / m).exists() for m in mounts), str(mounts))


def get(url, headers=None, data=None):
    req = urllib.request.Request(url, headers=headers or {}, data=data)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def wait_for(fn, timeout=90):
    end, last = time.time() + timeout, None
    while time.time() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception as e:                 # noqa: BLE001
            last = e
        time.sleep(2)
    return last


def prom(q):
    return json.loads(get("http://prometheus:9090/api/v1/query?" + urllib.parse.urlencode({"query": q}))[1])["data"]["result"]


def spans_of(trace_id):
    status, body = get(f"http://tempo:3200/api/traces/{trace_id}")
    if status != 200:
        return None
    out = []
    for batch in json.loads(body).get("batches", []):
        for scope in batch.get("scopeSpans", []):
            for s in scope["spans"]:
                attrs = {a["key"]: next(iter(a["value"].values())) for a in s.get("attributes", [])}
                out.append({"name": s["name"], "id": s["spanId"], "parent": s.get("parentSpanId"), "attrs": attrs,
                            "status": s.get("status", {}).get("code")})
    return out, body.decode()


def live():
    print("\n▶ 1. Agent runs")
    assert wait_for(lambda: get("http://agent:8000/healthz")[0] == 200)
    marker = f"secret-{uuid.uuid4().hex[:10]}"
    runs = []
    for i in range(15):
        order = "A999" if i % 3 == 0 else ("A100" if i % 2 else "A200")
        status, body = get("http://agent:8000/ask", {"Content-Type": "application/json"},
                           json.dumps({"question": f"Where is order {order}? my email is {marker}"}).encode())
        runs.append((order, json.loads(body)))
    check("15 runs answered, 5 hit a failing tool", all(r["answer"] for _, r in runs)
          and sum("KeyError" in r["answer"] for _, r in runs) == 5)

    print("\n▶ 2. Trace structure")
    trace_id = runs[1][1]["trace_id"]
    got = wait_for(lambda: (r := spans_of(trace_id)) and len(r[0]) >= 4 and r, 60)
    spans, raw = got
    by_name = {}
    for s in spans:
        by_name.setdefault(s["name"].split(" ")[0], []).append(s)
    root = by_name["invoke_agent"][0]
    children = [s for s in spans if s["parent"] == root["id"]]
    check("invoke_agent -> chat, execute_tool, chat",
          sorted(s["name"].split(" ")[0] for s in children) == ["chat", "chat", "execute_tool"],
          str([s["name"] for s in children]))
    chat = by_name["chat"][0]["attrs"]
    check("chat spans carry GenAI usage attributes",
          {"gen_ai.request.model", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens"} <= set(chat),
          f"model={chat.get('gen_ai.request.model')} in={chat.get('gen_ai.usage.input_tokens')} out={chat.get('gen_ai.usage.output_tokens')}")

    print("\n▶ 3. Tool failure")
    failed_id = runs[0][1]["trace_id"]
    fspans, _ = wait_for(lambda: (r := spans_of(failed_id)) and len(r[0]) >= 4 and r, 60)
    tool = next(s for s in fspans if s["name"].startswith("execute_tool"))
    check("failing execute_tool span has error status", tool["status"] in ("STATUS_CODE_ERROR", 2), str(tool["status"]))

    print("\n▶ 4. Tokens and cost")
    def totals():
        r = prom("sum by (gen_ai_token_type) (gen_ai_client_token_usage_sum)")
        t = {x["metric"]["gen_ai_token_type"]: float(x["value"][1]) for x in r} if len(r) == 2 else {}
        return t if t.get("output") == 15 * (18 + 30) else None     # metrics export every 5 s: wait for all runs
    tok = wait_for(totals, 90)
    check("token usage recorded by type", isinstance(tok, dict) and tok["input"] > 0 and tok["output"] == 15 * (18 + 30),
          str(tok))
    time.sleep(6)                                                     # one more export so cost has caught up too
    tok = totals() or tok
    cost = float(prom("sum(llm_cost_usd_total)")[0]["value"][1])
    expected = (tok["input"] * PRICE_IN + tok["output"] * PRICE_OUT) / 1_000_000
    check("llm_cost_usd_total equals the token math", abs(cost - expected) < 1e-12, f"${cost:.8f}")

    print("\n▶ 5. Privacy")
    check("question text is not in the trace", marker not in raw and "Where is order" not in raw)
    q = '{service_name="support-agent"} |= "' + marker + '"'
    _, body = get("http://loki:3100/loki/api/v1/query_range?" + urllib.parse.urlencode(
        {"query": q, "start": int((time.time() - 900) * 1e9)}))
    lines = [v for s in json.loads(body)["data"]["result"] for v in s["values"]]
    has_logs = wait_for(lambda: json.loads(get("http://loki:3100/loki/api/v1/query_range?" + urllib.parse.urlencode(
        {"query": '{service_name="support-agent"}', "start": int((time.time() - 900) * 1e9)}))[1])["data"]["result"], 60)
    check("agent logs reach Loki, but never the question text", bool(has_logs) and not lines)

    print("\n▶ 6. Alerts and Grafana")
    rules = [r for g in json.loads(get("http://prometheus:9090/api/v1/rules")[1])["data"]["groups"] for r in g["rules"]]
    check(f"{len(rules)} rules loaded and healthy", len(rules) == 4 and all(r["health"] == "ok" for r in rules))
    auth = {"Authorization": "Basic " + base64.b64encode(b"admin:admin").decode()}
    assert wait_for(lambda: get("http://grafana:3000/api/health")[0] == 200)
    health = {u: json.loads(get(f"http://grafana:3000/api/datasources/uid/{u}/health", auth)[1]).get("status") for u in ("prometheus", "loki")}
    s, b = get("http://grafana:3000/api/datasources/proxy/uid/tempo/api/echo", auth)
    health["tempo"] = "OK" if s == 200 and b.strip() == b"echo" else s
    check("Grafana reaches Prometheus, Loki and Tempo", set(health.values()) == {"OK"}, str(health))
    check("LLM dashboard provisioned", get("http://grafana:3000/api/dashboards/uid/llm-agent-overview", auth)[0] == 200)


if __name__ == "__main__":
    print("🧪 LLM agent observability verification suite")
    offline()
    if os.getenv("OBS_LIVE"):
        live()
    print(f"\n✅ All {len(PASSED)} checks passed.")
```

Verified on a fresh stack (`docker compose --profile verify up --exit-code-from llm-obs-verify llm-obs-verify`):

```text
  ✔ 15 runs answered, 5 hit a failing tool
  ✔ invoke_agent -> chat, execute_tool, chat - ['chat mock-gpt-4o-mini', 'execute_tool lookup_order', 'chat mock-gpt-4o-mini']
  ✔ chat spans carry GenAI usage attributes - model=mock-gpt-4o-mini in=26 out=18
  ✔ failing execute_tool span has error status - STATUS_CODE_ERROR
  ✔ token usage recorded by type - {'input': 1030.0, 'output': 720.0}
  ✔ llm_cost_usd_total equals the token math - $0.00058650
  ✔ question text is not in the trace
  ✔ agent logs reach Loki, but never the question text
  ✔ 4 rules loaded and healthy
  ✔ Grafana reaches Prometheus, Loki and Tempo - {'prometheus': 'OK', 'loki': 'OK', 'tempo': 'OK'}
  ✔ LLM dashboard provisioned
✅ All 15 checks passed.
```

---

## 10. Failure Modes & Runbook

| Failure Mode | Symptom | Cause | Mitigation & Runbook |
| :--- | :--- | :--- | :--- |
| **1. Spend spike** | `LLMSpendBudgetBurn` fires | Retry loop, a larger model, or a prompt change | Compare tokens per run with last week. Find runs with high `agent.steps`. Check recent prompt or model config changes. |
| **2. Context growth** | Input tokens per call doubling | Unbounded history or oversized tool outputs | Truncate tool results, and summarise history (see the Agent Memory blueprint). |
| **3. Runaway loop** | `invoke_agent` spans with error "step budget exhausted" | The model keeps calling tools without converging | Lower `MAX_STEPS`, detect repeated identical tool calls, improve tool error messages. |
| **4. Tool outage** | `AgentToolErrorRateHigh` | A dependency behind a tool is failing | Find `execute_tool` error spans. The agent keeps answering with degraded results meanwhile. |
| **5. Prompts leaking into telemetry** | Personal data in traces or logs | `CAPTURE_CONTENT=1` in production, or logging raw messages | Keep capture off. Redact with the Collector `transform` processor. The verification suite fails if prompt text reaches Tempo or Loki. |
| **6. Wrong cost figures** | Dashboard doesn't match the invoice | Stale price table, or cached and batch pricing not modelled | Reconcile monthly with the provider's usage export. Prices live in config. |
| **7. Missing traces for slow runs** | Long runs absent in Tempo | Tail sampling dropped them | Keep 100% of error and slow traces in the Collector's tail-sampling policy. |

---

## 11. Alert Rules (`prometheus/alerts.yml`)

```yaml title="prometheus/alerts.yml"
groups:
  - name: llm_agent_alerts
    rules:
      - alert: LLMSpendBudgetBurn
        expr: sum(increase(llm_cost_usd_total[1h])) > 5
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "LLM spend above $5/hour"
          description: "Compare tokens per run with last week: a prompt change, a retry loop or a stuck agent usually explains a jump."
          runbook_url: "https://runbooks.example.com/llm-spend"

      - alert: LLMTokensPerCallSpike
        expr: |
          sum(rate(gen_ai_client_token_usage_sum{gen_ai_token_type="input"}[15m])) / sum(rate(gen_ai_client_token_usage_count{gen_ai_token_type="input"}[15m]))
            > 2 * sum(rate(gen_ai_client_token_usage_sum{gen_ai_token_type="input"}[1d] offset 1d)) / sum(rate(gen_ai_client_token_usage_count{gen_ai_token_type="input"}[1d] offset 1d))
        for: 15m
        labels:
          severity: warning
        annotations:
          summary: "Input tokens per LLM call doubled versus yesterday"
          description: "Context is growing: unbounded history, oversized tool outputs, or a retrieval change. Open a recent trace."
          runbook_url: "https://runbooks.example.com/llm-context-growth"

      - alert: LLMLatencyP95High
        expr: histogram_quantile(0.95, sum by (le, gen_ai_request_model) (rate(gen_ai_client_operation_duration_seconds_bucket[5m]))) > 10
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "{{ $labels.gen_ai_request_model }}: p95 LLM call latency above 10 s"
          description: "Provider degradation or very long outputs. Check finish_reasons and output tokens on slow spans."
          runbook_url: "https://runbooks.example.com/llm-latency"

      - alert: AgentToolErrorRateHigh
        expr: sum(rate(agent_tool_calls_total{outcome="error"}[10m])) / sum(rate(agent_tool_calls_total[10m])) > 0.2
        for: 10m
        labels:
          severity: warning
        annotations:
          summary: "More than 20% of agent tool calls failing"
          description: "Find failing execute_tool spans in Tempo (status=error) and check the tool's dependency."
          runbook_url: "https://runbooks.example.com/agent-tool-errors"
```

---

## 12. Scaffold & Run

```bash
npx software-blueprints add agent-observability
cd blueprints/agent-observability

python chaos-test.py                       # configuration checks (needs pyyaml)
docker compose up -d
curl -s -X POST localhost:8000/ask -H 'Content-Type: application/json' -d '{"question":"Where is order A100?"}'
docker compose --profile verify up --exit-code-from llm-obs-verify llm-obs-verify
```

Open Grafana at http://localhost:3000, dashboard **LLM agents: tokens, cost, latency, tools**. Click a log line's `trace_id` to see the whole run.

---

## 13. Production Checklist

<ReadinessChecklist initialPresetId="all" />

- [x] **One trace per agent run** with GenAI semantic-convention spans for every LLM call and tool.
- [x] **Token, latency and USD cost metrics** per model, with cost verified against token counts.
- [x] **Tool failures visible** as error spans while the agent recovers.
- [x] **Prompts and completions excluded from telemetry by default**, verified.
- [x] **Alerts** for spend, context growth, latency and tool errors.
- [ ] **Move prices to configuration**, and reconcile with your provider's billing export.
- [ ] **Tail sampling** that keeps every error and slow run.
