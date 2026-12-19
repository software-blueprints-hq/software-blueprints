import catalog from '../../data/catalog.json';
export interface BlueprintEntry {
  id: string;
  title: string;
  pillar: string;
  url: string;
  description: string;
  tags: string[];
}

export interface UserBlueprintRequest {
  id: string;
  topic: string;
  pillar: string;
  details: string;
  contactEmail?: string;
  createdAt: string;
  status: 'pending' | 'in_review' | 'planned' | 'implemented';
}

export interface ConceptExplanation {
  keywords: string[];
  explanation: string;
  targetBlueprintId: string;
}

export interface ComparisonDimension {
  dimension: string;
  optionA: string;
  optionB: string;
}

export interface ArchitecturalComparison {
  id: string;
  keywords: string[];
  title: string;
  summary: string;
  optionAName: string;
  optionBName: string;
  dimensions: ComparisonDimension[];
  verdict: string;
  relatedBlueprintIds: string[];
}

export const ARCHITECTURAL_COMPARISONS: ArchitecturalComparison[] = [
  {
    id: 'dpo-vs-ppo',
    keywords: ['dpo vs ppo', 'ppo vs dpo', 'compare dpo and ppo', 'dpo or ppo', 'rlhf vs dpo', 'preference learning vs rlhf'],
    title: 'Direct Preference Optimization (DPO) vs PPO (RLHF)',
    summary: 'DPO trains directly on pairwise (chosen, rejected) completions without training a separate reward model or running actor-critic policy loops.',
    optionAName: 'DPO (Direct Preference Opt)',
    optionBName: 'PPO (Proximal Policy Opt / RLHF)',
    dimensions: [
      { dimension: 'Reward Model', optionA: 'Not required (implicit in loss function)', optionB: 'Mandatory dedicated Bradley-Terry model' },
      { dimension: 'Training Stability', optionA: 'High (Standard supervised cross-entropy)', optionB: 'Fragile (RL hyperparameter sensitivity)' },
      { dimension: 'VRAM & Compute', optionA: 'Low (1x model + reference model)', optionB: 'Very High (Actor, Critic, Reward, Reference)' },
      { dimension: 'Iteration Speed', optionA: '3x-5x faster wall-clock convergence', optionB: 'Slow multi-stage training pipeline' },
      { dimension: 'Online Exploration', optionA: 'Offline pairwise dataset only', optionB: 'Can generate new samples online' },
    ],
    verdict: 'Use DPO for 95% of fine-tuning and safety alignment. Only use PPO if you require dynamic online exploration with live environment feedback.',
    relatedBlueprintIds: ['ml-dpo', 'ml-qlora'],
  },
  {
    id: 'sliding-vs-token-bucket',
    keywords: ['sliding window vs token bucket', 'token bucket vs sliding window', 'rate limit algorithm comparison', 'sliding window counter vs token bucket'],
    title: 'Sliding Window Counter vs Token Bucket',
    summary: 'Sliding window prevents 2x traffic bursts at minute boundaries; Token Bucket permits bursty traffic up to bucket capacity with steady refill.',
    optionAName: 'Sliding Window Counter (Lua)',
    optionBName: 'Token Bucket',
    dimensions: [
      { dimension: 'Boundary Bursting', optionA: '100% prevented (smooth rolling window)', optionB: 'Allows configurable burst up to bucket capacity' },
      { dimension: 'Redis Memory', optionA: '~120-400 bytes per active user', optionB: '~64 bytes per user (timestamp + count)' },
      { dimension: 'Atomic Implementation', optionA: 'Redis Sorted Set (ZADD / ZREMRANGE)', optionB: 'Redis Hash + Lua delta refill' },
      { dimension: 'Latency Impact', optionA: '0.8 - 1.8ms (Sorted Set ops)', optionB: '< 0.5ms (O(1) Hash ops)' },
    ],
    verdict: 'Use Sliding Window for security-critical endpoints (logins, payment APIs). Use Token Bucket for high-throughput public read APIs where bursts are acceptable.',
    relatedBlueprintIds: ['sys-rate-limiter'],
  },
  {
    id: 'kafka-vs-redis-streams',
    keywords: ['kafka vs redis streams', 'redis streams vs kafka', 'event broker comparison', 'redis stream or kafka'],
    title: 'Apache Kafka vs Redis Streams',
    summary: 'Kafka is built for multi-terabyte log retention and massive consumer groups; Redis Streams is built for ultra-low latency sub-millisecond in-memory pipelines.',
    optionAName: 'Redis Streams',
    optionBName: 'Apache Kafka',
    dimensions: [
      { dimension: 'Latency', optionA: 'Sub-millisecond (< 1ms)', optionB: 'Low latency (5 - 15ms)' },
      { dimension: 'Data Retention', optionA: 'Bounded memory (XTRIM MAXLEN)', optionB: 'Multi-terabyte disk / tiered storage' },
      { dimension: 'Operational Overhead', optionA: 'Minimal (Shared Redis cluster)', optionB: 'High (KRaft, topic partitions, rebalancing)' },
      { dimension: 'Replayability', optionA: 'Limited by available RAM', optionB: 'Long-term immutable event log' },
    ],
    verdict: 'Use Redis Streams for fast internal microservice messaging and task fleets. Use Kafka for enterprise event backbones, audit logs, and analytics pipelines.',
    relatedBlueprintIds: ['backend-go-fiber', 'sys-outbox-cdc'],
  },
  {
    id: 'outbox-vs-2pc',
    keywords: ['outbox vs 2pc', 'transactional outbox vs two phase commit', 'dual write solutions', 'outbox pattern vs distributed transactions'],
    title: 'Transactional Outbox (CDC) vs 2-Phase Commit (2PC)',
    summary: 'Transactional Outbox ensures zero data loss between databases and message brokers without the blocking latency bottlenecks of distributed 2PC.',
    optionAName: 'Transactional Outbox + CDC',
    optionBName: 'Two-Phase Commit (2PC / XA)',
    dimensions: [
      { dimension: 'ACID Guarantees', optionA: 'Local ACID + Eventual Consistency', optionB: 'Global Strict Atomicity' },
      { dimension: 'Lock Contention', optionA: 'Zero distributed locks', optionB: 'Holds database row locks across network' },
      { dimension: 'Failure Mode', optionA: 'Resilient at-least-once streaming', optionB: 'Cascading coordinator blocking on timeout' },
      { dimension: 'Throughput Capacity', optionA: 'Tens of thousands msg/s via WAL', optionB: 'Severely degraded at high concurrency' },
    ],
    verdict: 'Never use 2PC in modern microservices. Use Transactional Outbox with PostgreSQL WAL Change Data Capture (Debezium) for guaranteed zero dual-write bugs.',
    relatedBlueprintIds: ['sys-outbox-cdc', 'sys-payment-ledger'],
  },
  {
    id: 'go-vs-rust',
    keywords: ['go vs rust', 'rust vs go', 'golang vs rust microservices', 'go fiber vs rust axum'],
    title: 'Go Fiber vs Rust Axum Microservices',
    summary: 'Go provides ultra-fast development velocity with goroutine concurrency; Rust provides deterministic sub-millisecond p99 latency with zero GC pauses.',
    optionAName: 'Go (Fiber / Gin)',
    optionBName: 'Rust (Axum / Tokio)',
    dimensions: [
      { dimension: 'P99 Latency', optionA: '1.5 - 4ms (Minor GC pauses)', optionB: '< 0.8ms (Zero GC pauses)' },
      { dimension: 'Memory Footprint', optionA: '40 - 120 MB RAM', optionB: '12 - 25 MB RAM (Ultra lean)' },
      { dimension: 'Development Speed', optionA: 'Very High (Simple standard library)', optionB: 'Moderate (Borrow checker, async types)' },
      { dimension: 'Compile Times', optionA: 'Instant (< 2 seconds)', optionB: 'Longer (Monomorphization, macro expansion)' },
    ],
    verdict: 'Choose Go for standard B2B SaaS microservices and rapid team iteration. Choose Rust for core hot-path proxies, financial matching engines, and edge gateways.',
    relatedBlueprintIds: ['backend-go-fiber', 'backend-rust-axum'],
  },
  {
    id: 'vector-vs-hybrid',
    keywords: ['vector vs hybrid search', 'hybrid search vs vector', 'bm25 vs vector', 'rrf vs vector search'],
    title: 'Pure Vector Search vs Hybrid Search (BM25 + pgvector)',
    summary: 'Vector search captures semantic intent but fails on exact codes and acronyms; Hybrid Search fuses keyword BM25 and dense vectors via RRF.',
    optionAName: 'Hybrid Search (pgvector + BM25)',
    optionBName: 'Pure Dense Vector Search',
    dimensions: [
      { dimension: 'Exact Code / SKU Matching', optionA: '100% precision via tsvector BM25', optionB: 'Frequent hallucinations on exact keywords' },
      { dimension: 'Semantic Synonyms', optionA: 'Captured via dense cosine embeddings', optionB: 'Captured via dense cosine embeddings' },
      { dimension: 'Recall @ K', optionA: '88% - 94% Top-5 Recall', optionB: '71% - 79% Top-5 Recall' },
      { dimension: 'Database Overhead', optionA: 'HNSW index + GIN tsvector index', optionB: 'HNSW index only' },
    ],
    verdict: 'Hybrid Search with Reciprocal Rank Fusion (RRF) is mandatory for enterprise production RAG. Pure vector search should only be used for abstract semantic similarity.',
    relatedBlueprintIds: ['rag-hybrid', 'rag-chunking'],
  },
  {
    id: 'rls-vs-schema',
    keywords: ['rls vs schema per tenant', 'multi tenant rls vs separate schema', 'database per tenant vs rls', 'multi-tenancy models'],
    title: 'PostgreSQL Row-Level Security (RLS) vs Schema-per-Tenant',
    summary: 'Row-Level Security enforces data isolation at the database kernel level with a single shared connection pool and zero migration nightmare.',
    optionAName: 'Row-Level Security (RLS)',
    optionBName: 'Schema-per-Tenant',
    dimensions: [
      { dimension: 'Max Tenant Scale', optionA: 'Millions of tenants', optionB: 'Degrades past ~2,000 schemas (lock contention)' },
      { dimension: 'Database Migrations', optionA: '1 single standard migration', optionB: 'Run 1,000+ DDL migrations per deploy' },
      { dimension: 'Connection Pooling', optionA: 'High efficiency single shared pool', optionB: 'High idle connection exhaustion' },
      { dimension: 'Data Isolation', optionA: 'Enforced by Postgres engine kernel', optionB: 'Separate PostgreSQL namespace' },
    ],
    verdict: 'Use PostgreSQL Row-Level Security (RLS) for modern SaaS. It scales to millions of tenants with effortless CI/CD migrations and minimal cloud infrastructure cost.',
    relatedBlueprintIds: ['fullstack-multi-tenant'],
  },
  {
    id: 'saga-orchestrator-vs-choreography',
    keywords: ['orchestrator vs choreography', 'saga orchestrator vs choreography', 'saga pattern comparison', 'distributed transaction patterns'],
    title: 'Saga Orchestrator vs Event Choreography',
    summary: 'Orchestrators centralize distributed workflow logic and rollback ordering; Choreography relies on loose event subscriptions without a single point of failure.',
    optionAName: 'Saga Orchestrator (Centralized)',
    optionBName: 'Event Choreography (Decentralized)',
    dimensions: [
      { dimension: 'Workflow Visibility', optionA: 'High (Single state machine dashboard)', optionB: 'Low (Requires distributed tracing across topics)' },
      { dimension: 'Coupling', optionA: 'Coordinator knows all steps', optionB: 'Services only know their immediate events' },
      { dimension: 'Compensating Complexity', optionA: 'Deterministic reverse unwinding', optionB: 'High risk of cyclic event loops & unhandled errors' },
      { dimension: 'Best Suited For', optionA: 'Complex business flows (Checkout, Billing)', optionB: 'Simple 2-3 step asynchronous notifications' },
    ],
    verdict: 'Use Orchestration for critical financial transactions and multi-step workflows. Reserve Choreography for lightweight notification fans.',
    relatedBlueprintIds: ['sys-saga-orchestrator', 'backend-python-temporal'],
  },
  {
    id: 'circuit-breaker-vs-bulkhead',
    keywords: ['circuit breaker vs bulkhead', 'bulkhead vs circuit breaker', 'resilience patterns comparison'],
    title: 'Circuit Breaker vs Bulkhead Isolation',
    summary: 'Circuit breakers prevent hammering failing dependencies; Bulkheads isolate resource pools so one failing downstream cannot starve the entire server.',
    optionAName: 'Circuit Breaker (Fast-Fail)',
    optionBName: 'Bulkhead Isolation (Resource Pooling)',
    dimensions: [
      { dimension: 'Primary Function', optionA: 'Trip open and fast-fail during outages', optionB: 'Partition concurrency slots per dependency' },
      { dimension: 'Mechanism', optionA: 'Sliding window failure rate state machine', optionB: 'Counting semaphore or separate thread pool' },
      { dimension: 'Protection Target', optionA: 'Protects the downstream dependency', optionB: 'Protects the caller from local resource exhaustion' },
      { dimension: 'Trigger Condition', optionA: 'High error rate (e.g. >= 50% 5xx errors)', optionB: 'High concurrent in-flight requests' },
    ],
    verdict: 'Always pair them together: Bulkheads prevent thread pool exhaustion while the Circuit Breaker detects the failure and fast-fails future calls.',
    relatedBlueprintIds: ['sys-circuit-breaker'],
  },
  {
    id: 'consistent-hashing-vs-modulo',
    keywords: ['consistent hashing vs modulo', 'modulo vs consistent hashing', 'database sharding algorithm comparison'],
    title: 'Consistent Hashing Ring vs Modulo Sharding',
    summary: 'Modulo sharding invalidates (N-1)/N keys when cluster size changes; Consistent Hashing with Vnodes relocates only 1/(N+1) keys smoothly.',
    optionAName: 'Consistent Hashing (Ketama Vnodes)',
    optionBName: 'Modulo Sharding (hash % N)',
    dimensions: [
      { dimension: 'Node Resharding Cost', optionA: 'Minimal (~1/N keys relocated)', optionB: 'Catastrophic (~(N-1)/N keys relocated)' },
      { dimension: 'Load Distribution', optionA: 'Uniform with 150+ virtual nodes (< 3% std dev)', optionB: 'Uniform only if node count is strictly static' },
      { dimension: 'Heterogeneous Nodes', optionA: 'Supported (Weight vnodes by server capacity)', optionB: 'Unsupported (All shards must be equal)' },
      { dimension: 'Lookup Complexity', optionA: 'O(log(V * N)) binary search (~12 ops)', optionB: 'O(1) simple remainder' },
    ],
    verdict: 'Consistent Hashing with Virtual Nodes is essential for dynamic distributed databases and caches to enable zero-downtime horizontal expansion.',
    relatedBlueprintIds: ['sys-consistent-hashing'],
  },
  {
    id: 'api-gateway-vs-mesh',
    keywords: ['api gateway vs service mesh', 'service mesh vs api gateway', 'ingress vs sidecar', 'gateway vs sidecar'],
    title: 'Edge API Gateway vs Service Mesh Sidecar',
    summary: 'API Gateways manage North-South public ingress with TLS, JWT auth, and rate limiting; Service Meshes manage East-West internal mTLS and traffic splitting.',
    optionAName: 'Edge API Gateway (North-South)',
    optionBName: 'Service Mesh (East-West Sidecar)',
    dimensions: [
      { dimension: 'Traffic Direction', optionA: 'North-South (Internet to VPC Ingress)', optionB: 'East-West (Service-to-Service internal mesh)' },
      { dimension: 'Primary Responsibilities', optionA: 'TLS termination, edge JWT auth, rate limits', optionB: 'mTLS encryption, canary routing, circuit breaking' },
      { dimension: 'Deployment Model', optionA: 'Dedicated ingress cluster / reverse proxy', optionB: 'Sidecar proxy per pod/container (Envoy)' },
      { dimension: 'Resource Overhead', optionA: 'Centralized and low overall compute footprint', optionB: 'High memory overhead (1 sidecar per replica)' },
    ],
    verdict: 'Use an Edge API Gateway for all external client traffic. Only introduce a Service Mesh when East-West microservices exceed 50+ services with zero-trust mTLS requirements.',
    relatedBlueprintIds: ['sys-api-gateway'],
  },
  {
    id: 'tokio-actor-vs-mutex',
    keywords: ['actor vs mutex', 'tokio actor vs arc mutex', 'rust concurrency patterns', 'actor pattern in rust'],
    title: 'Rust Tokio Actor Model vs Shared-State Arc<Mutex<T>>',
    summary: 'Shared-memory mutexes suffer from lock contention and potential deadlocks under scale; Tokio Actors own their state privately and communicate via bounded async channels.',
    optionAName: 'Tokio Actor Model (mpsc channels)',
    optionBName: 'Shared State (Arc<Mutex<T>>)',
    dimensions: [
      { dimension: 'Lock Contention', optionA: 'Zero (Private local memory per actor)', optionB: 'High (Threads serialize on lock acquisition)' },
      { dimension: 'Deadlock Safety', optionA: 'Compile-time guaranteed impossible', optionB: 'Possible if locks are acquired out of order' },
      { dimension: 'Backpressure', optionA: 'Native via bounded channel .send().await', optionB: 'Requires custom condition variables & queues' },
      { dimension: 'Failure Boundary', optionA: 'Isolated task restart via supervisor', optionB: 'Poisoned lock can crash or corrupt process' },
    ],
    verdict: 'Use Tokio Actors for high-throughput streaming pipelines and stateful coordination. Reserve Arc<Mutex> for simple, low-frequency configuration state.',
    relatedBlueprintIds: ['backend-rust-actor', 'backend-rust-axum'],
  },
  {
    id: 'wasm-vs-docker',
    keywords: ['wasm vs docker', 'webassembly vs containers', 'wasi vs docker', 'wasm microservices'],
    title: 'WebAssembly (WASI) vs Linux Containers (Docker)',
    summary: 'Docker provides full OS virtualization with 300ms+ cold starts; WebAssembly executes portable bytecode in sub-1ms with 10,000+ instances per GB RAM.',
    optionAName: 'WebAssembly (WASI + Rust)',
    optionBName: 'Linux Containers (Docker / OCI)',
    dimensions: [
      { dimension: 'Cold Start Latency', optionA: 'Sub-millisecond (< 1ms)', optionB: '300ms to 2,000ms' },
      { dimension: 'Idle Memory Overhead', optionA: '< 30KB per guest instance', optionB: '40MB to 120MB per container' },
      { dimension: 'Instance Density', optionA: '10,000+ instances per 8GB host', optionB: '~100 to 200 containers per host' },
      { dimension: 'Security Boundary', optionA: 'Hardware-enforced linear memory sandbox', optionB: 'OS-level cgroups, namespaces, seccomp' },
    ],
    verdict: 'Use WebAssembly for high-density multi-tenant compute, edge transforms, and user plugins. Use Docker for legacy software and full OS system services.',
    relatedBlueprintIds: ['backend-rust-wasm'],
  },
  {
    id: 'fastapi-vs-go-fiber',
    keywords: ['fastapi vs go', 'go vs fastapi', 'go fiber vs fastapi', 'python vs go backend', 'fastapi or go'],
    title: 'FastAPI (Python) vs Go (Fiber / Chi)',
    summary: 'FastAPI offers unmatched ML/AI ecosystem velocity with Pydantic; Go Fiber delivers 8x higher concurrency and minimal memory allocations.',
    optionAName: 'Go (Fiber v3 / Chi)',
    optionBName: 'FastAPI (Python 3.12)',
    dimensions: [
      { dimension: 'Throughput (RPS)', optionA: '80,000 - 140,000 req/sec', optionB: '12,000 - 24,000 req/sec' },
      { dimension: 'Memory Footprint', optionA: '~15MB - 35MB base resident RAM', optionB: '~85MB - 160MB base resident RAM' },
      { dimension: 'AI & ML Ecosystem', optionA: 'Limited (CGO bindings needed for torch)', optionB: 'Native (HuggingFace, PyTorch, LangChain)' },
      { dimension: 'Concurrency Model', optionA: 'Goroutines (M:N preemptive scheduler)', optionB: 'Asyncio event loop (single-threaded cooperations)' },
    ],
    verdict: 'Use FastAPI for AI/LLM-adjacent apps and rapid Python prototyping. Use Go for high-throughput edge proxies, telemetry ingestion, and core transactional services.',
    relatedBlueprintIds: ['backend-go-fiber', 'backend-python-fastapi-async'],
  },
  {
    id: 'grpc-vs-rest',
    keywords: ['grpc vs rest', 'rest vs grpc', 'proto vs json', 'protobuf vs json', 'grpc or rest'],
    title: 'gRPC (Protocol Buffers) vs REST (JSON)',
    summary: 'REST/JSON provides universal browser compatibility; gRPC uses compact binary Protobuf serialization over HTTP/2 multiplexed TCP streams.',
    optionAName: 'gRPC (HTTP/2 + Proto3)',
    optionBName: 'REST (HTTP/1.1 + JSON)',
    dimensions: [
      { dimension: 'Payload Size', optionA: '60% - 80% smaller binary wire size', optionB: 'Verbose ASCII JSON strings' },
      { dimension: 'Serialization Speed', optionA: '5x - 8x faster binary packing', optionB: 'CPU-intensive string parsing' },
      { dimension: 'Browser Usability', optionA: 'Requires grpc-web or proxy transcoding', optionB: 'Native fetch() in every browser' },
      { dimension: 'Streaming', optionA: 'Native Bi-directional TCP streaming', optionB: 'Unidirectional SSE or WebSockets' },
    ],
    verdict: 'Use gRPC for internal East-West microservice communication. Use REST/JSON at the public API Gateway perimeter for mobile and web clients.',
    relatedBlueprintIds: ['backend-grpc', 'sys-api-gateway'],
  },
  {
    id: 'prisma-vs-drizzle',
    keywords: ['prisma vs drizzle', 'drizzle vs prisma', 'drizzle or prisma', 'typescript orm comparison'],
    title: 'Drizzle ORM vs Prisma ORM',
    summary: 'Prisma generates a full Rust query engine binary with schema DSL; Drizzle is a zero-overhead pure TypeScript SQL dialect builder.',
    optionAName: 'Drizzle ORM (Zero Overhead)',
    optionBName: 'Prisma ORM (Rust Query Engine)',
    dimensions: [
      { dimension: 'Bundle Size / Cold Start', optionA: '< 50KB (Zero binary, instant cold start)', optionB: '~15MB - 40MB native Rust binary' },
      { dimension: 'Query Latency Overhead', optionA: '~0.2ms (Pure direct SQL string)', optionB: '~1.5ms - 4.5ms (IPC to Rust engine)' },
      { dimension: 'Serverless / Edge Fit', optionA: '100% Edge-native (Cloudflare, Vercel, Deno)', optionB: 'Heavy on edge; requires Prisma Accelerate' },
      { dimension: 'Developer Ergonomics', optionA: 'SQL-like (if you know SQL, you know Drizzle)', optionB: 'High abstraction declarative nested objects' },
    ],
    verdict: 'Use Drizzle ORM for Next.js, Serverless, and high-performance Postgres apps. Use Prisma if you require heavy nested CRUD generation and GraphQL integrations.',
    relatedBlueprintIds: ['fullstack-nextjs-drizzle', 'backend-nodejs-fastify'],
  },
  {
    id: 'server-actions-vs-trpc',
    keywords: ['server actions vs trpc', 'trpc vs server actions', 'nextjs server actions or trpc'],
    title: 'Next.js 15 Server Actions vs tRPC',
    summary: 'Server Actions are built natively into React 19 RSC with zero API endpoints; tRPC provides standalone type-safe RPC across any client and framework.',
    optionAName: 'Next.js 15 Server Actions',
    optionBName: 'tRPC v11 (Client-Server RPC)',
    dimensions: [
      { dimension: 'Framework Coupling', optionA: 'Coupled strictly to Next.js / React 19', optionB: 'Universal (React Native, Vue, Fastify, Express)' },
      { dimension: 'Form / Mutation Ergonomics', optionA: 'Native useActionState with progressive enhancement', optionB: 'TanStack Query client hooks (useMutation)' },
      { dimension: 'API Endpoint Exposure', optionA: 'Zero endpoints (Encrypted POST action hashes)', optionB: 'Explicit batching HTTP endpoints (/api/trpc)' },
      { dimension: 'Caching / Revalidation', optionA: 'Direct revalidatePath / revalidateTag', optionB: 'Manual client cache invalidation' },
    ],
    verdict: 'Use Next.js Server Actions for full-stack Next.js web applications. Use tRPC when sharing a backend with mobile clients (React Native) or microservices.',
    relatedBlueprintIds: ['fullstack-nextjs-drizzle'],
  },
];

export const ARCHITECTURAL_EXPLANATIONS: ConceptExplanation[] = [
  // --- Frontend React Blueprints ---
  {
    keywords: ['modal', 'modals', 'dialog', 'dialogs', 'drawer', 'drawers', 'popup', 'alertdialog'],
    explanation: 'Modals and slide-out drawers require WAI-ARIA 1.2 compliance, focus trapping to keep keyboard tabbing within the active layer, ESC key dismissal, backdrop click-to-close, and React portal mounting outside the root DOM hierarchy to avoid CSS z-index stacking bugs.',
    targetBlueprintId: 'ui-modals',
  },
  {
    keywords: ['table', 'tables', 'data table', 'datatable', 'pagination', 'sorting', 'sortable table'],
    explanation: 'Production data tables require accessible column headers, multi-key sorting, client-side pagination with window bounds, row selection checkboxes, and responsive horizontal scrolling with fixed column pin capabilities.',
    targetBlueprintId: 'ui-tables',
  },
  {
    keywords: ['form', 'forms', 'form validation', 'zod form', 'react hook form', 'input validation'],
    explanation: 'Robust form architecture uses controlled state combined with schema-driven validation (Zod). Accessible forms bind htmlFor and aria-describedby to error messages, handle async server submission states, and auto-focus the first invalid field on submit.',
    targetBlueprintId: 'ui-forms',
  },
  {
    keywords: ['button', 'buttons', 'cta', 'loading button', 'icon button'],
    explanation: 'Design system buttons feature distinct semantic variants (primary, secondary, danger, ghost), accessible focus-visible rings, icon wrappers, and built-in SVG loading spinners that disable pointer interactions while operations are pending.',
    targetBlueprintId: 'ui-buttons',
  },
  {
    keywords: ['dropdown', 'dropdowns', 'select menu', 'combobox', 'menu popup'],
    explanation: 'Accessible dropdowns implement keyboard arrow navigation (roving tabindex), type-ahead search matching, ESC dismiss, and click-outside listeners to safely unmount floating action menus.',
    targetBlueprintId: 'ui-dropdowns',
  },
  {
    keywords: ['accordion', 'accordions', 'collapse', 'collapsible', 'faq'],
    explanation: 'Accordion components use aria-expanded and aria-controls attributes for screen readers, provide smooth CSS grid/height transitions, and support both single-panel exclusive open and multi-panel accordion modes.',
    targetBlueprintId: 'ui-accordions',
  },
  {
    keywords: ['tab', 'tabs', 'tabbed', 'tablist'],
    explanation: 'Tabs adhere to the WAI-ARIA Tabs pattern: Left/Right arrow keys navigate tabs, Home/End jump to ends, and panels mount lazily or preserve state with zero layout cumulative shift (CLS).',
    targetBlueprintId: 'ui-tabs',
  },
  {
    keywords: ['alert', 'alerts', 'toast', 'banner', 'notification'],
    explanation: 'Alert components deliver contextual status feedback (info, success, warning, error) with accessible role="alert" or role="status" announcements, dismiss buttons, and optional auto-dismiss timers.',
    targetBlueprintId: 'ui-alerts',
  },
  {
    keywords: ['tooltip', 'tooltips', 'popover', 'hover tip'],
    explanation: 'Tooltips display contextual helper text triggered on hover and keyboard focus with smart viewport edge detection, arrow alignment, and role="tooltip" accessibility binding.',
    targetBlueprintId: 'ui-tooltips',
  },
  {
    keywords: ['stats', 'stat cards', 'metrics card', 'kpi card'],
    explanation: 'Stat cards present enterprise KPIs with positive/negative trend delta badges, numeric formatters, icon wrappers, and optional sparkline SVG visualizers.',
    targetBlueprintId: 'ui-stats',
  },

  // --- Backend Blueprints ---
  {
    keywords: ['golang', 'go microservices', 'go fiber', 'goroutine', 'fasthttp'],
    explanation: 'Go Fiber leverages fasthttp for zero-allocation routing, paired with Redis Streams consumer groups for resilient at-least-once asynchronous message delivery and isolated PostgreSQL database-per-service.',
    targetBlueprintId: 'backend-go-fiber',
  },
  {
    keywords: ['clean architecture', 'go ddd', 'domain driven design', 'hexagonal', 'ports and adapters', 'go architecture'],
    explanation: 'Clean Architecture enforces strict inward dependency flow: pure Go domain aggregates and invariants have zero dependencies on frameworks or ORMs. Use case interactors communicate through repository port interfaces backed by pgxpool PostgreSQL.',
    targetBlueprintId: 'backend-go-clean-ddd',
  },
  {
    keywords: ['worker pool', 'go worker pool', 'goroutine pool', 'backpressure', 'bounded channel', 'concurrency pool'],
    explanation: 'Spawning unmetered goroutines causes OOM under traffic surges. Bounded worker pools utilize fixed worker fleets over buffered channels with non-blocking backpressure rejection (HTTP 429) and panic isolation to protect host memory.',
    targetBlueprintId: 'backend-go-worker-pool',
  },
  {
    keywords: ['fastapi', 'asyncpg', 'python async', 'uvloop', 'pydantic v2', 'async microservice'],
    explanation: 'Blocking asyncio event loops with synchronous ORMs destroys Python concurrency. Production FastAPI architectures utilize asyncpg binary protocol connection pooling, compiled Pydantic v2 Rust schemas, and uvloop for sub-2ms p99 latencies.',
    targetBlueprintId: 'backend-python-fastapi-async',
  },
  {
    keywords: ['temporal', 'temporalio', 'durable execution', 'saga pattern', 'compensations', 'resilient workflows'],
    explanation: 'Durable execution replaces fragile database state machines with event-sourced workflow history. If worker servers crash mid-flight, Temporal replays past events and resumes execution, triggering automated LIFO Saga compensations if downstream APIs fail.',
    targetBlueprintId: 'backend-python-temporal',
  },
  {
    keywords: ['django', 'celery', 'drf', 'pgbouncer', 'gunicorn', 'django rest'],
    explanation: 'Scaling Django requires offloading synchronous I/O to Celery background task workers (dispatched safely via transaction.on_commit()) and multiplexing connection spikes through PgBouncer in transaction pooling mode.',
    targetBlueprintId: 'backend-django',
  },
  {
    keywords: ['spring boot', 'virtual threads', 'project loom', 'kafka', 'resilience4j', 'java microservice'],
    explanation: 'Java 21 Virtual Threads (Project Loom) allow Tomcat to serve tens of thousands of concurrent I/O requests on minimal memory with standard imperative code (keep Kafka consumer poll loops on platform threads: the Kafka client pins virtual threads), protected by Resilience4j circuit breakers and Kafka streaming.',
    targetBlueprintId: 'backend-spring-boot',
  },
  {
    keywords: ['fastify', 'prisma', 'bullmq', 'nodejs backend', 'node microservices', 'express alternative'],
    explanation: 'Fastify delivers 4x higher throughput than Express using compiled Ajv JSON schema serialization and radix tree routers, integrated with Prisma ORM and BullMQ Redis distributed worker fleets.',
    targetBlueprintId: 'backend-nodejs-fastify',
  },
  {
    keywords: ['rust', 'axum', 'tokio', 'sqlx', 'jemalloc', 'rust backend', 'rust microservice'],
    explanation: 'When deterministic sub-millisecond p99 latencies and zero garbage collection pauses are mandatory, Rust with Axum 0.7, Tokio, and compile-time validated SQLx queries delivers unmatched performance on under 25MB RAM.',
    targetBlueprintId: 'backend-rust-axum',
  },
  {
    keywords: ['grpc', 'protobuf', 'proto3', 'http2', 'ipc', 'deadlines', 'rpc'],
    explanation: 'Internal East-West microservice traffic achieves 7x higher serialization speeds using binary Protocol Buffers (proto3) multiplexed over persistent HTTP/2 TCP streams with strict deadline propagation.',
    targetBlueprintId: 'backend-grpc',
  },

  // --- System Design Blueprints ---
  {
    keywords: ['rate limit', 'rate limiting', 'token bucket', 'sliding window', 'throttle', 'ddos', 'api quota', '429'],
    explanation: 'Distributed rate limiting prevents API abuse and cascading downstream failures. Simple fixed-window counters allow 2x bursts at minute boundaries; production systems use a Sliding Window Counter implemented via atomic Redis Lua scripts with an in-memory L1 cache filter to achieve sub-2ms latency.',
    targetBlueprintId: 'sys-rate-limiter',
  },
  {
    keywords: ['payment', 'ledger', 'double entry', 'idempotency', 'idempotent', 'charge', 'money', 'transactional consistency', 'debit', 'credit'],
    explanation: 'Financial engineering requires strict Double-Entry Bookkeeping where every transaction has balanced debit and credit entries summing to zero. To prevent double-charges during network timeouts, requests require unique Idempotency Keys with deterministic row-level lock ordering to eliminate database deadlocks.',
    targetBlueprintId: 'sys-payment-ledger',
  },
  {
    keywords: ['outbox', 'dual write', 'cdc', 'debezium', 'wal', 'write ahead log', 'skip locked', 'eventual consistency'],
    explanation: 'The Dual-Write anti-pattern occurs when attempting to write to a database and publish to a message broker (Kafka/RabbitMQ) in the same endpoint. The Transactional Outbox pattern guarantees atomic consistency by inserting the event into a local outbox table in the same ACID transaction, then streaming it to brokers via Change Data Capture (Debezium) or SKIP LOCKED polling.',
    targetBlueprintId: 'sys-outbox-cdc',
  },
  {
    keywords: ['cache', 'caching', 'stampede', 'thundering herd', 'xfetch', 'singleflight', 'cache-aside', 'redis cache', 'invalidation'],
    explanation: 'Cache stampedes happen when a popular key expires and thousands of concurrent requests simultaneously bombard the database. Production multi-tier architectures (L1 in-memory + L2 Redis) mitigate this using Single-Flight request coalescing and the probabilistic XFetch early expiration algorithm.',
    targetBlueprintId: 'sys-caching',
  },
  {
    keywords: ['distributed lock', 'lock', 'fencing token', 'redlock', 'mutex', 'concurrency control', 'gc pause'],
    explanation: 'Naive distributed locks fail during process pauses (GC pauses, network partitions) because the lock lease expires while the thread is asleep. Production locks use Redis with background watchdog auto-renewal, safe Lua atomic releases, and Monotonic Fencing Tokens at the storage layer to reject stale writes.',
    targetBlueprintId: 'sys-locks',
  },
  {
    keywords: ['cqrs', 'event sourcing', 'event store', 'optimistic concurrency', 'projections', 'read model'],
    explanation: 'Event Sourcing persists state changes as an immutable stream of past-tense domain events rather than destructive in-place updates. CQRS separates the write model (optimistic concurrency checking) from denormalized read model projections (PostgreSQL views or Elasticsearch) optimized for query speed.',
    targetBlueprintId: 'sys-cqrs',
  },
  {
    keywords: ['websocket gateway', 'websocket', 'websockets', 'heartbeat ping', 'zombie connection', 'redis pub sub backplane', 'connection scaling', 'realtime messaging'],
    explanation: 'A production WebSocket Gateway in Go 1.23 isolates client connections across lightweight goroutines with bounded channel buffers (256 items), enforces mandatory 30s ping/pong heartbeat reaping to eliminate zombie sockets, and synchronizes cross-node broadcasts via a sharded Redis 7.2 Pub/Sub backplane.',
    targetBlueprintId: 'sys-websocket-gateway',
  },
  {
    keywords: ['rag', 'hybrid search', 'dense vector', 'sparse', 'bm25', 'rrf', 'reciprocal rank fusion', 'cross encoder', 'rerank'],
    explanation: 'Pure vector search struggles with exact keywords, SKUs, and acronyms, while pure BM25 fails on semantic synonyms. Production RAG uses Hybrid Search combining pgvector HNSW dense vectors and PostgreSQL BM25 tsvector, fused via in-database Reciprocal Rank Fusion (RRF) and scored with a Cross-Encoder reranker.',
    targetBlueprintId: 'rag-hybrid',
  },
  {
    keywords: ['chunking', 'semantic chunking', 'parent child', 'hierarchical chunking', 'table parsing'],
    explanation: 'Fixed-size chunking slices sentences in half and destroys markdown tables. Production RAG uses Semantic Boundary Inflection (cosine distance drops between adjacent sentences), Parent-Child hierarchical indexing (small 256t vectors for search, large 1024t parents for context), and AST-aware table preservation.',
    targetBlueprintId: 'rag-chunking',
  },
  {
    keywords: ['graphrag', 'knowledge graph', 'neo4j', 'cypher', 'entities', 'relationships', 'multi hop'],
    explanation: 'Vector search fails on global thematic questions across entire corpora and multi-hop entity reasoning. GraphRAG extracts structured entities and relationships into Neo4j property graphs, clusters them via community detection algorithms, and combines 2-hop traversals with vector similarity.',
    targetBlueprintId: 'rag-graphrag',
  },
  {
    keywords: ['crag', 'corrective rag', 'self rag', 'hallucination', 'query rewrite', 'fallback search'],
    explanation: 'Corrective RAG (CRAG) eliminates hallucination by adding active evaluation gates: it grades retrieved document relevance, dynamically rewrites ambiguous queries, triggers fallback web search when internal docs are insufficient, and validates final answer groundedness.',
    targetBlueprintId: 'rag-corrective',
  },
  {
    keywords: ['rag eval', 'rag triad', 'faithfulness', 'context relevance', 'answer relevance', 'mrr', 'hit rate'],
    explanation: 'Evaluating RAG requires isolating retrieval from generation using the RAG Triad: Context Relevance (query vs retrieved chunks), Groundedness/Faithfulness (chunks vs generated answer), and Answer Relevance (query vs answer), benchmarked via HitRate@K and Mean Reciprocal Rank (MRR).',
    targetBlueprintId: 'rag-evals',
  },
  {
    keywords: ['multimodal rag', 'vision rag', 'colpali', 'pdf parsing', 'chart parsing', 'infographics'],
    explanation: 'Enterprise PDFs have multi-column layouts, tables, and architecture diagrams that break standard OCR. Multi-modal RAG uses Vision LLMs to transcribe tables into Markdown and describe charts, or native ColPali visual patch embeddings for direct visual layout retrieval.',
    targetBlueprintId: 'rag-multimodal',
  },
  {
    keywords: ['vllm', 'pagedattention', 'inference serving', 'continuous batching', 'tensor parallelism', 'tps', 'ttft', 'kv cache'],
    explanation: 'Traditional LLM serving wastes up to 80% of VRAM due to KV cache memory fragmentation. vLLM solves this via PagedAttention (managing KV cache like OS virtual memory pages) and Continuous Batching (iteration-level request insertion), delivering maximum Tokens-Per-Second (TPS).',
    targetBlueprintId: 'ml-vllm',
  },
  {
    keywords: ['qlora', 'lora', 'fine tune', 'finetuning', 'peft', 'bitsandbytes', '4-bit', 'nf4', 'adapter'],
    explanation: 'Full fine-tuning of 70B models requires hundreds of gigabytes of VRAM. QLoRA quantizes the base model into 4-bit NormalFloat4 (NF4) while training lightweight low-rank adapter matrices (r=16, alpha=32) targeting all linear projection layers, cutting VRAM by up to 75%.',
    targetBlueprintId: 'ml-qlora',
  },
  {
    keywords: ['dpo', 'direct preference optimization', 'rlhf', 'ppo', 'alignment', 'preference learning', 'orpo'],
    explanation: 'Traditional RLHF requires training fragile reward models and PPO policy networks. Direct Preference Optimization (DPO) mathematically reparameterizes the reward model directly through the policy network loss function, training on pairwise (chosen, rejected) completions with zero reinforcement learning overhead.',
    targetBlueprintId: 'ml-dpo',
  },
  {
    keywords: ['quantization', 'awq', 'fp8', 'gptq', 'gguf', 'model compression', 'int4'],
    explanation: 'Model quantization compresses weights from 16-bit to 8-bit or 4-bit. AWQ protects the top 1% salient weights based on activation magnitudes for near-zero perplexity loss; native FP8 provides 2x throughput on NVIDIA Hopper/Ada; and GGUF optimizes for CPU/edge devices.',
    targetBlueprintId: 'ml-quantization',
  },
  {
    keywords: ['matryoshka', 'mrl', 'embedding finetuning', 'hard negative', 'infonce', 'domain adaptation'],
    explanation: 'Generic embeddings degrade on proprietary company terminology. Fine-tuning bi-encoders with MultipleNegativesRankingLoss and BM25 hard negative mining adapts representations to your domain, while Matryoshka Representation Learning (MRL) allows slicing vectors to 256-dim for 3x storage savings.',
    targetBlueprintId: 'ml-embeddings',
  },
  {
    keywords: ['red teaming', 'jailbreak', 'llm benchmarks', 'mmlu', 'gsm8k', 'humaneval', 'safety evaluation'],
    explanation: 'Production LLMs require empirical validation against reasoning benchmarks (MMLU for knowledge, GSM8K for math, HumanEval for code) to detect catastrophic forgetting, paired with automated adversarial jailbreak probes to verify refusal safety compliance.',
    targetBlueprintId: 'ml-redteam',
  },
  {
    keywords: ['multi agent', 'supervisor', 'langgraph', 'subagent', 'agent team', 'hierarchical'],
    explanation: 'Single monolithic agents degrade on multi-step workflows. The Supervisor-Worker architecture uses an orchestrator agent that inspects tasks and routes execution to specialized subagents (Research, Coder, Reviewer) using typed state graphs and circuit breakers.',
    targetBlueprintId: 'agent-supervisor',
  },
  {
    keywords: ['react loop', 'tool calling', 'function calling', 'step budget', 'thought action observation'],
    explanation: 'Autonomous agents operate through ReAct (Reason + Act) loops: formulating thoughts, calling external API tools, observing results, and correcting errors. Production loops require strict step budgets (e.g. max 5 steps), execution timeouts, and structured schema validation.',
    targetBlueprintId: 'agent-react-loop',
  },
  {
    keywords: ['human in the loop', 'hitl', 'approval gate', 'interrupt', 'checkpoint', 'resume state'],
    explanation: 'Autonomous agents must not execute high-impact mutations (refunding money, deleting accounts) without oversight. Human-in-the-Loop architectures pause state graphs before destructive actions (`interrupt_before`), persist checkpoints to PostgreSQL, and resume upon human approval.',
    targetBlueprintId: 'agent-hitl',
  },
  {
    keywords: ['agent memory', 'episodic memory', 'sliding window', 'semantic memory', 'session store'],
    explanation: 'Agents need structured three-tier memory: short-term sliding context windows for conversation continuity, semantic long-term recall stored in pgvector for past knowledge, and durable session state stores for multi-tenant isolation.',
    targetBlueprintId: 'agent-memory',
  },
  {
    keywords: ['agent observability', 'langfuse', 'opentelemetry', 'tracing', 'token cost', 'latency'],
    explanation: 'Multi-step agent loops require distributed tracing to diagnose failures. By wrapping tool calls in OpenTelemetry spans and Langfuse, teams track exact token consumption, monetary costs, latency bottlenecks, and error rates per execution step.',
    targetBlueprintId: 'agent-observability',
  },
  {
    keywords: ['agent evals', 'trajectory evaluation', 'llm judge', 'golden dataset', 'agent testing'],
    explanation: 'Testing agents requires checking both answer quality and trajectory correctness. Production CI harnesses run deterministic assertions (step budgets, forbidden tools) alongside LLM-as-a-Judge rubrics over golden test datasets.',
    targetBlueprintId: 'agent-evals',
  },
  {
    keywords: ['streaming agent', 'sse', 'server sent events', 'real time agent', 'tool status cards'],
    explanation: 'Agents can take 10-30 seconds to reason and call tools. Server-Sent Events (SSE) stream incremental tokens alongside typed tool status events (`tool_start`, `tool_end`), rendering collapsible visual progress cards on the frontend.',
    targetBlueprintId: 'agent-streaming-ui',
  },
  {
    keywords: ['prompt injection', 'guardrails', 'tool rbac', 'pii masking', 'secret leak'],
    explanation: 'Untrusted user inputs and system instructions share the same LLM context window. Enterprise guardrails enforce inbound regex injection classifiers, PII masking, role-based tool sandboxing (RBAC), and outbound secret scanners.',
    targetBlueprintId: 'agent-security',
  },
  {
    keywords: ['nextjs', 'drizzle', 'server actions', 'rsc', 'react server components', 'postgres'],
    explanation: 'Next.js 15 App Router with React Server Components allows direct asynchronous database queries without REST/GraphQL boilerplate. Mutations run through type-safe Server Actions validated with Zod and executed via Drizzle ORM.',
    targetBlueprintId: 'fullstack-nextjs-drizzle',
  },
  {
    keywords: ['multi tenant', 'rls', 'row level security', 'subdomain', 'tenant isolation', 'b2b saas'],
    explanation: 'Multi-tenancy isolation implemented at the application level (`WHERE tenant_id = :id`) is prone to accidental leaks. PostgreSQL Row-Level Security (RLS) policies enforce data boundaries at the database engine level using session variables.',
    targetBlueprintId: 'fullstack-multi-tenant',
  },
  {
    keywords: ['auth', 'authentication', 'nextauth', 'sessions', 'oauth', 'cookies', 'pkce', 'magic link'],
    explanation: 'Stateless JWTs cannot be revoked immediately upon credential breach without a stateful blacklist. Production auth uses database-backed sliding sessions with `__Host-` prefixed HttpOnly cookies and PKCE OAuth2 verification.',
    targetBlueprintId: 'security-oidc-sessions',
  },
  {
    keywords: ['stripe', 'subscriptions', 'billing', 'webhook', 'customer portal', 'dunning'],
    explanation: 'Subscription billing requires handling asynchronous, out-of-order webhooks. Production implementations use raw buffer HMAC signature verification and an append-only webhook ledger to prevent duplicate processing.',
    targetBlueprintId: 'fullstack-stripe',
  },
  {
    keywords: ['websockets', 'crdt', 'yjs', 'realtime', 'collaboration', 'presence', 'multiplayer'],
    explanation: 'Multiplayer editing requires strong eventual consistency without centralized lock bottlenecks. Yjs CRDTs allow peer-to-peer and offline editing that merges automatically over WebSockets and Redis pub/sub backplanes.',
    targetBlueprintId: 'fullstack-websockets',
  },
  {
    keywords: ['ephemeral preview', 'database branching', 'neon', 'supabase', 'playwright', 'cicd'],
    explanation: 'Preview deployments break if they share a staging database. Production CI/CD pipelines use instant copy-on-write PostgreSQL database branching (Neon/Supabase) to give every Pull Request an isolated database for Playwright E2E suites.',
    targetBlueprintId: 'devops-cicd-pipeline',
  },
  {
    keywords: ['go fiber', 'redis streams', 'event driven', 'microservices', 'fasthttp'],
    explanation: 'Go Fiber leverages `fasthttp` for ultra-low memory allocations, paired with Redis Streams consumer groups for resilient at-least-once asynchronous message delivery and isolated PostgreSQL database-per-service.',
    targetBlueprintId: 'backend-go-fiber',
  },
  {
    keywords: ['django', 'celery', 'drf', 'pgbouncer', 'gunicorn'],
    explanation: 'Scaling Django requires offloading synchronous I/O to Celery background task workers (dispatched safely via `transaction.on_commit()`) and multiplexing connection spikes through PgBouncer in transaction pooling mode.',
    targetBlueprintId: 'backend-django',
  },
  {
    keywords: ['spring boot', 'virtual threads', 'project loom', 'kafka', 'resilience4j'],
    explanation: 'Java 21 Virtual Threads (Project Loom) allow Tomcat to serve tens of thousands of concurrent I/O requests on minimal memory with standard imperative code (keep Kafka consumer poll loops on platform threads: the Kafka client pins virtual threads), protected by Resilience4j circuit breakers and Kafka streaming.',
    targetBlueprintId: 'backend-spring-boot',
  },
  {
    keywords: ['fastify', 'prisma', 'bullmq', 'typescript backend'],
    explanation: 'Fastify delivers 4x higher throughput than Express using compiled Ajv JSON schema serialization and radix tree routers, integrated with Prisma ORM and BullMQ Redis distributed worker fleets.',
    targetBlueprintId: 'backend-nodejs-fastify',
  },
  {
    keywords: ['rust', 'axum', 'tokio', 'sqlx', 'jemalloc'],
    explanation: 'When deterministic sub-millisecond p99 latencies and zero garbage collection pauses are mandatory, Rust with Axum 0.7, Tokio, and compile-time validated SQLx queries delivers unmatched performance on under 25MB RAM.',
    targetBlueprintId: 'backend-rust-axum',
  },
  {
    keywords: ['grpc', 'protobuf', 'proto3', 'http2', 'ipc', 'deadlines'],
    explanation: 'Internal East-West microservice traffic achieves 7x higher serialization speeds using binary Protocol Buffers (proto3) multiplexed over persistent HTTP/2 TCP streams with strict deadline propagation.',
    targetBlueprintId: 'backend-grpc',
  },
  {
    keywords: ['saga', 'orchestrator', 'choreography', 'compensating', 'distributed transaction', '2pc'],
    explanation: 'Distributed transactions avoid blocking Two-Phase Commit (2PC) by using the Saga Pattern: breaking global workflows into atomic local steps with reverse compensating rollbacks orchestrated via an ACID PostgreSQL state machine.',
    targetBlueprintId: 'sys-saga-orchestrator',
  },
  {
    keywords: ['circuit breaker', 'bulkhead', 'jitter', 'half open', 'exponential backoff', 'fast fail'],
    explanation: 'Protecting microservices from cascading collapses requires 3-state Circuit Breakers to fast-fail unhealthy dependencies, combined with Bulkhead concurrency semaphores and Full Jitter backoff to eliminate synchronized retry storms.',
    targetBlueprintId: 'sys-circuit-breaker',
  },
  {
    keywords: ['sharding', 'consistent hashing', 'hash ring', 'vnodes', 'virtual nodes', 'scatter gather'],
    explanation: 'Horizontal database partitioning uses Ketama 32-bit Consistent Hashing rings with Virtual Nodes (vnodes) to achieve uniform load distribution (< 3% variance) and relocate only 1/(N+1) keys during scale-out with Scatter-Gather cross-shard query routing.',
    targetBlueprintId: 'sys-consistent-hashing',
  },
  {
    keywords: ['api gateway', 'reverse proxy', 'edge jwt', 'token bucket lua', 'hop by hop', 'ingress'],
    explanation: 'Cloud-native API Gateways terminate TLS at the perimeter, validate cryptographic JWT signatures at the edge in < 0.2ms without database lookups, enforce Redis Token Bucket rate limiting, and stream reverse-proxied traffic with zero-copy buffer pooling in Go.',
    targetBlueprintId: 'sys-api-gateway',
  },
  {
    keywords: ['rust actor', 'tokio actor', 'actor pipeline', 'mpsc channels', 'zero copy bytes', 'backpressure'],
    explanation: 'Rust high-throughput event processing uses Tokio Actors communicating via bounded mpsc channels. By eliminating shared-state mutexes, actors achieve lock-free linear CPU scaling with zero-copy bytes::Bytes buffers and panic isolation.',
    targetBlueprintId: 'backend-rust-actor',
  },
  {
    keywords: ['wasm edge', 'webassembly microservices', 'wasi', 'wasmtime', 'fuel metering', 'sandbox'],
    explanation: 'WebAssembly (WASI) enables ultra-high density multi-tenant microservices with sub-1ms cold starts and 10,000+ isolated sandboxes per GB RAM, protected by hardware-enforced linear memory limits and CPU fuel metering.',
    targetBlueprintId: 'backend-rust-wasm',
  },
  {
    keywords: ['kafka dlq', 'dead letter queue', 'non blocking retry', 'spring kafka', 'poison pill'],
    explanation: 'Resilient Kafka consumers prevent head-of-line partition blocking by routing failing messages to progressive retry topics with exponential backoff delays (retry-1s, retry-5s, retry-30s), finally quarantining poison pills in a dedicated DLQ.',
    targetBlueprintId: 'backend-java-kafka-dlq',
  },
  {
    keywords: ['nestjs clean architecture', 'nestjs ddd', 'nestjs cqrs', 'command bus', 'domain events'],
    explanation: 'Enterprise NestJS applications use Clean Architecture with CQRS to decouple pure domain entities from framework decorators. Command handlers mutate aggregate roots while read queries execute fast projections, coordinated via an in-memory Domain Event Bus.',
    targetBlueprintId: 'backend-nestjs-clean',
  },
  // --- Platform Capabilities, Sizing Suite, Incident Lab & Readiness ---
  {
    keywords: ['calculator', 'calculators', 'capacity planning', 'sizing suite', 'sizing', 'hardware sizing'],
    explanation: 'Our 5-Pillar Architecture Sizing Suite provides production capacity calculators: vLLM GPU VRAM & KV-Cache Sizer, Distributed Rate Limiter Sizer, pgvector HNSW RAM Sizer, Kafka Partition & Storage Sizer, and Database Sharding Ring Sizer.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['kafka sizing', 'partition sizing', 'kafka capacity', 'kafka storage calculation', 'how many partitions'],
    explanation: 'Kafka topic partitions are sized using Partitions = ceil(Throughput_MBps / 5MBps). Sizing must account for replication factor (typically 3x), 25% safety headroom for log indexes/compaction, and consumer group count for network egress. Never exceed 2,000 partitions per broker to avoid rebalance stalls during rolling restarts.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['vllm sizing', 'vram sizing', 'gpu sizing', 'kv cache sizing', 'pagedattention memory', 'how much vram'],
    explanation: 'LLM inference memory consists of Model Weights (params * precision bytes) + KV-Cache (2 * layers * kv_heads * head_dim * precision * tokens * concurrency) + CUDA/PagedAttention runtime overhead (15% or min 2GB). fp8 weights cut VRAM by ~50% compared to fp16, allowing larger batch concurrency without OOM.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['pgvector sizing', 'hnsw ram sizing', 'hnsw memory', 'shared_buffers pgvector', 'vector database ram'],
    explanation: 'For high recall (> 95%) and sub-10ms queries, the entire HNSW index graph must fit inside PostgreSQL shared_buffers / Linux page cache. Sizing formula: HNSW_Bytes = Vector_Count * (Vector_Bytes + 2 * M * 4 + 32) * 1.15. For 1M 1536-dim OpenAI vectors with M=16, the graph requires ~7.68 GB of dedicated RAM.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['rate limit sizing', 'redis memory sizing', 'rate limiter ram', 'rate limit calculation'],
    explanation: 'Redis rate limiting memory depends on algorithm choice: Sliding Window (Sorted Sets) requires ~120-400 bytes per active user key, while Token Bucket (Hashes) requires ~64 bytes per user key. Adding a 2-tier local Go/Node LRU negative cache filters up to 80% of read traffic, protecting Redis from hot-key saturation.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['database sharding sizing', 'shard count', 'ketama vnodes', 'how many shards'],
    explanation: 'Database sharding should only be adopted once single-node datasets exceed 500GB. Keep physical shards between 100GB to 250GB to ensure autovacuum completes in minutes and point-in-time recovery remains under 30 minutes. Use Ketama consistent hashing with 150-250 virtual nodes per shard to achieve < 2.5% partition distribution variance.',
    targetBlueprintId: 'tool-calculators',
  },
  {
    keywords: ['system explorer', 'architecture explorer', 'failure simulation', 'incident lab', 'fault injection', 'explorer'],
    explanation: 'The Interactive Architecture Explorer allows you to inspect deep component internals (I/O contracts, latency budgets, failure modes, code snippets) and simulate real-world failure transitions: Redis Primary Crash, Kafka Broker Eviction, Poison-Pill DLQ Divert, and Multi-Region Split-Brain Isolation.',
    targetBlueprintId: 'tool-explorer',
  },
  {
    keywords: ['redis failure', 'redis crash', 'what happens when redis goes down', 'redis sentinel failover', 'redis down'],
    explanation: 'When Redis fails: (T+0ms) API instances detect socket timeout (> 50ms) -> (T+15ms) Fallback to local 100-req/s emergency rate limit or cache pass-through -> (T+800ms) Sentinel quorum votes and promotes replica to master -> (T+1800ms) Service mesh updates DNS/endpoints -> (T+6000ms) Full cluster synchronization recovers with 0 lost client transactions.',
    targetBlueprintId: 'tool-explorer',
  },
  {
    keywords: ['poison pill', 'kafka poison pill', 'dlq simulation', 'consumer crash'],
    explanation: 'When a deserialization poison pill hits a Kafka consumer: (T+0ms) JSON schema violation throws DeserializationException -> (T+15ms) Custom Spring/Go error handler catches error without acknowledging offset -> (T+800ms) Non-blocking router diverts payload to dead-letter queue (DLQ) -> (T+1800ms) Consumer group continues processing without head-of-line blocking.',
    targetBlueprintId: 'tool-explorer',
  },
  {
    keywords: ['readiness audit', 'production readiness', 'scorecard', 'p0 blockers', 'readiness checklist', 'audit'],
    explanation: 'The Production Readiness Audit Suite evaluates architectures across 8 core engineering dimensions: Architecture & Scalability, Resiliency & Failure Modes, Data Integrity & Consistency, Security & Authentication, Observability & SLOs, Deployment & IaC, Testing & Verification, and Operational Runbooks with weighted scoring and exportable GitHub PR sign-off markdown.',
    targetBlueprintId: 'tool-readiness',
  },
  {
    keywords: ['benchmarks', 'benchmark repository', 'empirical evidence', 'latency proof', 'performance claims', 'k6 results'],
    explanation: 'The Engineering Evidence & Benchmark Repository provides empirical proof for performance claims with explicit hardware specs (vCPUs, RAM, storage), exact software versions, reproducible CLI test scripts (k6, wrk, pgbench), and measured P50/P90/P95/P99 latency distribution percentiles.',
    targetBlueprintId: 'tool-benchmarks',
  },
  {
    keywords: ['verification matrix', 'test matrix', 'automated tests', 'ci status', 'container health', 'verification'],
    explanation: 'The Architecture Verification Matrix (/verification) tracks real-time automated CI test passes, runtime environments (Go 1.23, Java 21, Python 3.12, Node 22, Postgres 16, Redis 7.2), Docker Compose health checks, and 1-click CLI scaffolding commands across all production blueprints.',
    targetBlueprintId: 'tool-verification',
  },
  {
    keywords: ['12 sections', 'blueprint standard', 'level 3 standard', 'production standard', 'standard structure'],
    explanation: 'Software Blueprints adheres to a rigorous 12-section technical standard: 1. Overview, 2. Architecture & Lifecycle, 3. Technology Decisions & Tradeoffs, 4. Database Design & DDL, 5. Production Implementation, 6. Scalability & Sizing, 7. Failure Engineering, 8. Security & Auth, 9. Observability & SLOs, 10. Deployment & CI/CD, 11. Testing & Load Verification, 12. Engineering Decisions (ADRs).',
    targetBlueprintId: 'sys-rate-limiter',
  },
  // --- Case Studies Explanations ---
  {
    keywords: ['case study', 'case studies', 'production case studies', 'system design case study'],
    explanation: 'Our Production Case Studies synthesize multiple standalone blueprints into end-to-end architectures: 1. Global Payment Processing Platform (Gateway + 50k RPS Rate Limiting + ACID Ledger + Outbox CDC), 2. Multi-Tenant GenAI Agent Platform (FastAPI + pgvector RRF + vLLM + RLS), and 3. Event-Driven E-Commerce Platform (Flash-sale Redis reservation + Go Clean Architecture + Kafka + Sharded Postgres).',
    targetBlueprintId: 'case-study-payments',
  },
  {
    keywords: ['payment system design', 'payment processing platform', 'how to design stripe', 'payment architecture', 'adyen architecture'],
    explanation: 'Designing a global payment platform requires 5 coordinated layers: 1. Edge API Gateway with TLS 1.3, 2. Two-tier distributed rate limiter to block carding attacks, 3. Idempotent double-entry PostgreSQL ledger with deterministic lock ordering (ORDER BY id ASC) and engine immutability triggers, 4. Transactional Outbox CDC via Debezium, and 5. Non-blocking Kafka progressive retry topics and DLQ.',
    targetBlueprintId: 'case-study-payments',
  },
  {
    keywords: ['ai platform design', 'genai platform architecture', 'how to build enterprise rag', 'multi-tenant ai agent architecture'],
    explanation: 'Enterprise GenAI agent platforms require sub-800ms Time-to-First-Token (TTFT) and zero cross-tenant leakage. This is achieved by combining Next.js 15, FastAPI async generators with socket disconnect cancellation, PostgreSQL 16 pgvector HNSW + BM25 Reciprocal Rank Fusion, kernel-level Row-Level Security (RLS), and vLLM GPU inference clusters with FP8 PagedAttention.',
    targetBlueprintId: 'case-study-ai-agents',
  },
  {
    keywords: ['ecommerce system design', 'flash sale architecture', 'how to design amazon', 'inventory reservation system', 'black friday architecture'],
    explanation: 'Flash sales (100k RPS against 5,000 items) must avoid database row locking on inventory rows. Instead, stock is atomically reserved in an in-memory Redis cluster via atomic Lua scripts with lease TTLs, while orders are processed asynchronously through Go Clean Architecture, distributed Saga orchestrators with compensating transactions, and sharded PostgreSQL rings.',
    targetBlueprintId: 'case-study-ecommerce',
  },
  {
    keywords: ['collaborative document engine', 'how to design google docs', 'collaborative editor architecture', 'realtime collaboration system design', 'yjs architecture', 'crdt system design'],
    explanation: 'A production collaborative document engine combines Next.js 15 rich text (ProseMirror / BlockSuite), Yjs CRDTs for decentralized offline-first conflict-free convergence, Go 1.23 WebSocket gateways with 256-frame bounded channels, Redis 7.2 Pub/Sub backplane, and continuous PostgreSQL state vector snapshot compaction to achieve sub-45ms keystroke propagation without memory leaks.',
    targetBlueprintId: 'case-collaborative-editor',
  },
];

// Generated view of the master catalog (src/data/catalog.json): edit entries there, not here.
export const BLUEPRINT_CATALOG: BlueprintEntry[] = catalog.entries.map((e) => ({
  id: e.id,
  title: e.title,
  pillar: e.pillar,
  url: e.url,
  description: e.summary,
  tags: e.tags,
}));
