# 🏛️ Software Blueprints

<div align="center">

![License](https://img.shields.io/badge/License-MIT-blue.svg)
![Docusaurus](https://img.shields.io/badge/Framework-Docusaurus%20v3-green.svg)
[![CI](https://github.com/software-blueprints-hq/software-blueprints/actions/workflows/ci.yml/badge.svg)](https://github.com/software-blueprints-hq/software-blueprints/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict%20Mode-blue.svg)

**Architecture blueprints with working code, schemas and Docker stacks, plus a React component reference.**

[Browse the docs](./docs/) · [Getting Started](./docs/getting-started.mdx) · [Report Issue](https://github.com/software-blueprints-hq/software-blueprints/issues)

</div>

---

## 🚀 Overview

**Software Blueprints** is a catalog of system designs you can read, scaffold and run. Entries vary in depth, and each one is scored from its own content against eight criteria: decision record, sizing math, schema, code, Docker Compose stack, failure modes, alert rules and a test script.

- **Flagship** entries meet 7 or 8 of the criteria.
- **Partial** entries meet 4 to 6.
- **Stub** entries meet 0 to 3. They are outlines, not complete blueprints.

Run `node scripts/build-catalog.js` for the current totals. A score measures completeness, not test results. The site's `/verification` page shows which blueprints have tests that run in CI, which are in the nightly Docker run, and which have no recorded test run.

---

## ⚡ CLI Scaffolder

The CLI is not published to npm yet, so run it from a clone. It writes into the folder you run it from: blueprints go under `blueprints/<id>/`, UI components under `components/ui/`, and everyday templates into the project root. It asks before replacing a file you already have in those last two.

```bash
git clone https://github.com/software-blueprints-hq/software-blueprints.git

# From your own project folder, next to the clone: list everything
node ../software-blueprints/bin/cli.js list

# Scaffold a blueprint or component by id
node ../software-blueprints/bin/cli.js add backend-rest-api
node ../software-blueprints/bin/cli.js add sys-circuit-breaker
node ../software-blueprints/bin/cli.js add ui-modals

# Preview an everyday template, then add it
node ../software-blueprints/bin/cli.js add node-repo-files --dry-run
node ../software-blueprints/bin/cli.js add node-repo-files
```

---

## 🧮 Interactive Architecture Sizing Calculators

Access the live capacity modeling tools at `/calculators`:
1. **vLLM GPU VRAM & KV-Cache Sizer:** Model weights, PagedAttention KV cache per token, Tensor Parallelism (TP) recommendation.
2. **Distributed Rate Limiter Sizer:** Redis memory footprints, network I/O bandwidth, and cluster sharding topology.
3. **pgvector HNSW RAM Sizer:** Raw Float32 vectors, HNSW graph index memory requirement, and recommended PostgreSQL RDS instance.

---

## 🏛️ Areas

```
software-blueprints/
├── docs/
│   ├── frontend/         # UI components
│   ├── backend/          # Services, messaging, background jobs
│   ├── data/             # Migrations and query tuning
│   ├── devops/           # CI/CD, shutdown, observability
│   ├── security/         # Login, sessions, webhook signatures
│   ├── full-stack/       # End-to-end web applications
│   ├── ai-agents/        # Agents, tools, memory
│   ├── rag-systems/      # Retrieval and vector search
│   ├── ml-deeplearning/  # Serving and fine-tuning
│   ├── system-design/    # Scalability and resilience patterns
│   └── case-studies/     # Reference designs combining several blueprints
```

---

### 🎨 Frontend & UI Design Systems (`docs/frontend/`)
React components with no unnecessary dependencies, built with accessibility in mind (`:focus-visible`, keyboard navigation). They have not had a formal WCAG audit:
- **Buttons, Modals & Drawers:** Solid/outline/ghost variants, confirmation dialogs, slide-out audit panels.
- **Inputs, Dropdowns & Forms:** Validated text fields, character counter textareas, action dropdowns, auth forms.
- **Data Tables & Stats:** Sortable tables with multi-select, dashboard metric sparkline cards.
- **Navigation Atoms:** Underlined tabs, segmented controls, numbered pagination, breadcrumb trails, accordions, and tooltips.

### ⚙️ Backend & Distributed Services (`docs/backend/`)
High-concurrency backend services, event-driven microservices, and asynchronous task workers:
- **Go Fiber & Redis Streams:** High-throughput event-driven microservices with Transactional Outbox.
- **Django 5 Enterprise:** DRF ViewSets, Celery distributed worker fleet (`transaction.on_commit`), PgBouncer pooling.
- **Spring Boot 3.3:** Java 21 Virtual Threads (Project Loom), Spring Cloud Gateway, Kafka event streaming, Resilience4j circuit breakers.
- **Node.js & Fastify:** Compiled Ajv JSON schema validation, Prisma ORM, BullMQ distributed background queue.
- **Rust & Axum:** Sub-millisecond p99 latency, Tokio async runtime, SQLx compile-time query validation, jemalloc memory profiling.
- **gRPC & Protocol Buffers:** Proto3 binary framing, HTTP/2 multiplexing, client/server interceptors, deadline propagation.

### ⚡ Full-Stack Web Architectures (`docs/full-stack/`)
End-to-end full-stack architectures combining type safety, modern ORMs, and direct server rendering:
- **Next.js 15 & Drizzle ORM:** React Server Components, Server Actions, Zod validation, PostgreSQL connection pooling.
- **Multi-Tenant B2B SaaS:** PostgreSQL Row-Level Security (RLS) kernel policies, wildcard subdomain edge routing.
- **Stripe Billing Ledger:** Hosted Checkout, Customer Portal, raw buffer HMAC signature verification, idempotent webhook ledger.
- **Real-Time Collaboration:** Multiplayer synchronization via Yjs CRDTs, WebSockets, Redis pub/sub backplane, live cursors.

### 🤖 AI Agents & Autonomous Loops (`docs/ai-agents/`)
Multi-step reasoning engines, tool-use harnesses, agent memory, and multi-tenant executors:
- **Agent RAG Streaming Harness:** FastAPI, pgvector, Next.js, Vercel AI SDK real-time streaming agent.
- **Multi-Agent Supervisor:** LangGraph Supervisor-Worker architecture, typed routing, circuit breakers.
- **ReAct Tool-Calling Engine:** Pure Python typed ReAct loop, step budgets, tool error feedback loops.
- **Human-in-the-Loop:** Checkpointed state graphs, `interrupt_before`, approval gateways & resume endpoints.
- **Agent Memory Architecture:** Three-tier memory (sliding window, semantic pgvector long-term, session store).
- **Observability & Tracing:** OpenTelemetry GenAI traces, token and cost metrics, spend alerts, prompts kept out of telemetry.
- **Agent Evaluation & Testing:** Golden datasets, trajectory assertion checks, LLM-as-a-Judge, CI regression gates.
- **Streaming Agent UI & Protocol:** Server-Sent Events (SSE) protocol, tool execution status cards, React custom hook.
- **Agent Security & Guardrails:** Prompt injection heuristics, tool RBAC sandboxing, PII masking, secret scanners.

### 🧠 RAG Systems & Vector Search (`docs/rag-systems/`)
Advanced document ingestion, semantic chunking, and low-latency hybrid retrieval:
- **Hybrid Search & Reranking:** PostgreSQL `pgvector` HNSW + BM25 `tsvector`, in-database RRF CTE, Cross-Encoder reranking.
- **Advanced Chunking Strategies:** Semantic boundary cosine inflection, Parent-Child hierarchical indexing, AST table preservation.
- **GraphRAG & Knowledge Graphs:** Neo4j property graphs, LLM entity-relationship extraction, 2-hop local subgraph traversal.
- **Corrective RAG (CRAG):** Adaptive state machine, document relevance grading, query rewriting, web search fallback.
- **RAG Evaluation & Benchmarking:** The RAG Triad (Context Relevance, Faithfulness, Answer Relevance), HitRate@K, MRR metrics.
- **Multi-Modal RAG:** Vision LLM extraction (markdown tables, infographic summaries), ColPali visual page retrieval.

### 🔬 ML, Inference & Fine-Tuning (`docs/ml-deeplearning/`)
Cost-effective, high-throughput model serving, parameter-efficient fine-tuning, and alignment:
- **vLLM Inference Serving:** PagedAttention KV-cache management, Continuous Batching, Tensor Parallelism (TP=4), TTFT/ITL benchmark tool.
- **LoRA & QLoRA Fine-Tuning:** 4-bit NormalFloat4 (NF4) QLoRA, target module selection, prompt loss masking, zero-overhead adapter merging.
- **Preference Alignment (DPO):** Direct Preference Optimization, pairwise `(chosen, rejected)` training, reference model regularization.
- **Model Quantization & Compression:** AWQ INT4, native FP8 for NVIDIA Hopper/Ada, GPTQ, GGUF k-quants for edge.
- **Embedding & Reranker Fine-Tuning:** Matryoshka Representation Learning (MRL), MultipleNegativesRankingLoss, BM25 hard negative mining.
- **Model Evaluation & Red-Teaming:** Standardized benchmarks (MMLU, GSM8K, HumanEval), `lm-eval` automation, adversarial jailbreak probes.

### 🛡️ System Design & Distributed Patterns (`docs/system-design/`)
Architectures for ultra-high availability, financial consistency, and distributed coordination:
- **Distributed Rate Limiter:** Redis Sliding Window Counter (Atomic Lua script), L1 In-Memory LRU + L2 Redis.
- **Idempotent Payment Ledger:** Double-Entry Bookkeeping (Zero-sum Debits/Credits), Idempotency Key locking, deterministic row locks.
- **Transactional Outbox & CDC:** Eliminating dual-writes via single local ACID transaction, PostgreSQL WAL streaming (Debezium).
- **Distributed Caching & Invalidation:** Multi-tier caching (L1 In-Memory + L2 Redis), Single-Flight stampede coalescing, probabilistic XFetch.
- **Distributed Locks & Fencing Tokens:** Redis `SET NX PX`, Watchdog auto-renewal, safe Lua release, Monotonic Fencing Tokens.
- **CQRS & Event Sourcing:** Append-only event store, database unique constraint on `(stream_id, version)`, asynchronous read projectors.

### 🗄️ Data & Databases (`docs/data/`)
- **Zero-Downtime Migrations:** Expand and contract, migration linter, lock timeouts, batched backfills.
- **Query Tuning:** `pg_stat_statements` ranking, plan analysis, index design, measured fixes on 1M rows.

### 🚢 DevOps & Delivery (`docs/devops/`)
- **CI/CD Pipeline:** GitHub Actions with a policy linter, preview environments and DORA metrics.
- **Graceful Shutdown:** Health checks and connection draining for Go services on Kubernetes.
- **Observability Stack:** OpenTelemetry, Prometheus, Tempo, Loki and Grafana.

### 🔐 Security & Identity (`docs/security/`)
- **OIDC Sessions:** Login with PKCE, refresh-token rotation and reuse detection.
- **Webhook Signatures:** Signing, replay protection, key rotation and deduplication.

---

## 💻 Local Development

```bash
# 1. Clone the repository
git clone https://github.com/software-blueprints-hq/software-blueprints.git
cd software-blueprints

# 2. Install dependencies
npm install

# 3. Start development server
npm start

# 4. Verify production build
npm run build
```

The documentation portal will open at `http://localhost:3000`.

---

## 📄 License

Distributed under the MIT License. See `LICENSE` for more information.
