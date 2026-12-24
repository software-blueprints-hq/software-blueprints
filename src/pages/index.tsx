import React, { useState } from 'react';
import Link from '@docusaurus/Link';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import { CATALOG } from '../components/Catalog/data';
import styles from './index.module.css';

interface PillarCard {
  id: string;
  /** Area id in the catalog; the card count is computed from it. */
  area: string;
  title: string;
  icon: string;
  description: string;
  link: string;
  highlights: string[];
}

const PILLARS: PillarCard[] = [
  {
    id: 'ai-agents',
    area: 'ai-agents',
    title: 'AI Agents & Autonomous Loops',
    icon: '🤖',
    description: 'Multi-step reasoning engines, LangGraph supervisor routing, ReAct loops, agent memory, and human-in-the-loop checkpoints.',
    link: '/docs/ai-agents/agent-rag-harness/overview',
    highlights: ['Supervisor Pattern', 'ReAct Tool Loop', '3-Tier Memory', 'OpenTelemetry Tracing', 'Guardrails & RBAC'],
  },
  {
    id: 'rag-systems',
    area: 'rag',
    title: 'RAG Systems & Vector Search',
    icon: '🧠',
    description: 'Enterprise retrieval combining dense pgvector HNSW and sparse BM25, Reciprocal Rank Fusion, Neo4j GraphRAG, and ColPali vision.',
    link: '/docs/rag-systems/hybrid-search-reranking/overview',
    highlights: ['pgvector HNSW + BM25', 'Semantic Chunking', 'GraphRAG (Neo4j)', 'Corrective RAG (CRAG)', 'Vision ColPali'],
  },
  {
    id: 'ml-deeplearning',
    area: 'ml',
    title: 'ML, Inference & Fine-Tuning',
    icon: '🔬',
    description: 'High-throughput LLM serving clusters with vLLM PagedAttention, 4-bit QLoRA adapters, DPO alignment, and AWQ/FP8 compression.',
    link: '/docs/ml-deeplearning/vllm-inference-serving/overview',
    highlights: ['vLLM Continuous Batching', '4-bit QLoRA', 'Direct Preference Opt (DPO)', 'AWQ & FP8', 'Matryoshka MRL'],
  },
  {
    id: 'system-design',
    area: 'system-design',
    title: 'System Design & Distributed Patterns',
    icon: '🛡️',
    description: 'Resilient architectures for ultra-high availability: atomic Redis sliding windows, double-entry ledgers, transactional outbox CDC, and distributed locks.',
    link: '/docs/system-design/distributed-rate-limiter/overview',
    highlights: ['Sliding Window Counter', 'Double-Entry Ledger', 'Outbox CDC (Debezium)', 'Redis Redlock', 'CQRS & Event Store'],
  },
  {
    id: 'backend',
    area: 'backend',
    title: 'Backend & Distributed Services',
    icon: '⚙️',
    description: 'Polyglot high-throughput microservices: Go Fiber with Redis Streams, Django Celery, Spring Boot 3 Virtual Threads, Rust Axum, and gRPC HTTP/2.',
    link: '/docs/backend/golang-microservices/overview',
    highlights: ['Go Fiber & Redis Streams', 'Django 5 & Celery', 'Spring Boot Virtual Threads', 'Rust Axum', 'gRPC Proto3'],
  },
  {
    id: 'data',
    area: 'data',
    title: 'Data & Databases',
    icon: '🗄️',
    description: 'PostgreSQL in production: schema changes without downtime, and finding and fixing slow queries with measured before and after plans.',
    link: '/docs/data/zero-downtime-migrations/overview',
    highlights: ['Expand & Contract Migrations', 'Batched Backfills', 'EXPLAIN Analysis', 'Index Design'],
  },
  {
    id: 'devops',
    area: 'devops',
    title: 'DevOps & Delivery',
    icon: '🚢',
    description: 'Getting services into production and keeping them visible: CI/CD pipelines, graceful shutdown, and an OpenTelemetry stack.',
    link: '/docs/devops/cicd-pipeline/overview',
    highlights: ['GitHub Actions Pipeline', 'Preview Environments', 'Graceful Shutdown', 'Metrics, Logs & Traces'],
  },
  {
    id: 'security',
    area: 'security',
    title: 'Security & Identity',
    icon: '🔐',
    description: 'OIDC login with refresh-token rotation, and signed webhooks with replay protection.',
    link: '/docs/security/oidc-sessions/overview',
    highlights: ['OIDC + PKCE', 'Refresh Token Rotation', 'Webhook Signatures', 'Replay Protection'],
  },
  {
    id: 'full-stack',
    area: 'full-stack',
    title: 'Full-Stack Web Architectures',
    icon: '⚡',
    description: 'Web applications: Next.js 15 RSC + Drizzle ORM, PostgreSQL RLS multi-tenancy, Stripe webhook ledgers, and realtime CRDTs.',
    link: '/docs/full-stack/nextjs-drizzle-postgres/overview',
    highlights: ['Next.js 15 & Drizzle', 'Multi-Tenant Postgres RLS', 'Stripe Webhook Ledger', 'Yjs CRDTs'],
  },
  {
    id: 'frontend',
    area: 'frontend',
    title: 'Frontend & UI Design Systems',
    icon: '🎨',
    description: 'React UI components built with accessibility in mind, with keyboard support, visible focus states, and live code previews.',
    link: '/docs/frontend/react/buttons',
    highlights: ['Accessible Modals & Drawers', 'Sortable Tables', 'Tabs & Segmented Controls', 'Live Badges', 'Accordions & Tooltips'],
  },
];

const CATEGORIES = [
  { key: 'all', label: 'All Areas' },
  { key: 'ai-agents', label: '🤖 AI Agents' },
  { key: 'rag', label: '🧠 RAG Systems' },
  { key: 'ml', label: '🔬 ML & Deep Learning' },
  { key: 'system-design', label: '🛡️ System Design' },
  { key: 'backend', label: '⚙️ Backend' },
  { key: 'data', label: '🗄️ Data' },
  { key: 'devops', label: '🚢 DevOps' },
  { key: 'security', label: '🔐 Security' },
  { key: 'full-stack', label: '⚡ Full-Stack' },
  { key: 'frontend', label: '🎨 Frontend UI' },
];

// Every number on this page is computed from the catalog. Do not type counts in by hand.
const BLUEPRINTS = CATALOG.filter((e) => e.kind === 'blueprint');
const COMPONENTS = CATALOG.filter((e) => e.kind === 'component');
const FLAGSHIPS = BLUEPRINTS.filter((e) => e.tier === 'Flagship');
const CI_TESTED = BLUEPRINTS.filter((e) => e.verification?.ciSuite);

function countLabel(area: string): string {
  const entries = CATALOG.filter((e) => e.area === area);
  const noun = entries[0]?.kind === 'component' ? 'Component' : 'Blueprint';
  return `${entries.length} ${noun}${entries.length === 1 ? '' : 's'}`;
}

export default function Home(): JSX.Element {
  const [activeCategory, setActiveCategory] = useState('all');

  const filteredPillars =
    activeCategory === 'all'
      ? PILLARS
      : PILLARS.filter((p) => p.area === activeCategory);

  const handleOpenAssistant = () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('open-blueprint-assistant'));
    }
  };

  return (
    <Layout
      title="Open-source architecture blueprints"
      description={`${BLUEPRINTS.length} architecture blueprints and ${COMPONENTS.length} React components, with code, schemas and Docker stacks you can scaffold.`}>
      <div className={styles.homeContainer}>
        {/* Ambient Glow Elements */}
        <div className={styles.ambientAuraTop} />
        <div className={styles.ambientAuraBottom} />

        {/* Hero Section */}
        <header className={styles.heroSection}>
          <div className={styles.pillBadge}>
            <span>✨</span>
            <span>{BLUEPRINTS.length} Blueprints • {COMPONENTS.length} UI Components • Open Source</span>
          </div>

          <Heading as="h1" className={styles.heroTitle}>
            Open-Source System <br />
            <span className={styles.gradientText}>Architecture Designs</span>
          </Heading>

          <p className={styles.heroSubtitle}>
            Architecture decisions, working code, database schemas and Docker stacks for common backend, data, DevOps, security and AI systems.
          </p>

          <div className={styles.heroCtaGroup}>
            <Link className={styles.primaryCta} to="/catalog">
              Browse the Catalog
            </Link>
            <button
              type="button"
              className={styles.aiCta}
              onClick={handleOpenAssistant}>
              <span>Ask the Assistant</span>
              <span className={styles.kbdBadge}>⌘K</span>
            </button>
            <Link
              className={styles.secondaryCta}
              to="https://github.com/software-blueprints-hq/software-blueprints">
              <span>GitHub Repo ⭐</span>
            </Link>
          </div>
        </header>

        {/* Bento Stats Grid */}
        <section className={styles.statsContainer}>
          <div className={styles.statsGrid}>
            <div className={styles.statCard}>
              <div className={styles.statNumber}>{BLUEPRINTS.length}</div>
              <div className={styles.statLabel}>Blueprints</div>
              <p className={styles.statSub}>Across {PILLARS.length - 1} areas, plus {COMPONENTS.length} React components.</p>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statNumber}>{FLAGSHIPS.length}</div>
              <div className={styles.statLabel}>Flagships</div>
              <p className={styles.statSub}>Meet at least 7 of our 8 completeness criteria. The rest are shorter outlines.</p>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statNumber}>{CI_TESTED.length}</div>
              <div className={styles.statLabel}>Tested in CI</div>
              <p className={styles.statSub}>Their test suites run on every push. <Link to="/verification">See the status</Link>.</p>
            </div>
            <div className={styles.statCard}>
              <div className={styles.statNumber}>$0</div>
              <div className={styles.statLabel}>To Browse and Copy</div>
              <p className={styles.statSub}>Open source, with no account or API key needed.</p>
            </div>
          </div>
        </section>

        {/* Filter Section */}
        <section className={styles.filterSection}>
          <div className={styles.filterHeader}>
            <h2>Explore by Area</h2>
            <p>Pick an area to filter the list.</p>
          </div>

          {/* Interactive Pill Tabs */}
          <div className={styles.pillTabs}>
            {CATEGORIES.map((cat) => (
              <button
                key={cat.key}
                type="button"
                className={`${styles.filterPill} ${activeCategory === cat.key ? styles.filterPillActive : ''}`}
                onClick={() => setActiveCategory(cat.key)}>
                {cat.label}
              </button>
            ))}
          </div>

          {/* Bento Grid */}
          <div className={styles.pillarBentoGrid}>
            {filteredPillars.map((pillar) => (
              <Link key={pillar.id} to={pillar.link} className={styles.bentoCard}>
                <div>
                  <div className={styles.cardTop}>
                    <span className={styles.cardIcon}>{pillar.icon}</span>
                    <span className={styles.badgePill}>{countLabel(pillar.area)}</span>
                  </div>
                  <h3 className={styles.cardTitle}>{pillar.title}</h3>
                  <p className={styles.cardDesc}>{pillar.description}</p>
                  <div className={styles.highlightList}>
                    {pillar.highlights.map((item) => (
                      <span key={item} className={styles.highlightPill}>
                        {item}
                      </span>
                    ))}
                  </div>
                </div>
                <div className={styles.cardAction}>
                  <span>Explore Blueprint</span>
                  <span className={styles.arrowIcon}>→</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      </div>
    </Layout>
  );
}
