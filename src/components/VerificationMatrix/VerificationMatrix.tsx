import React, { useState, useMemo } from 'react';
import catalog from '../../data/catalog.json';
import nightlyResults from '../../data/verificationResults.json';
import Link from '@docusaurus/Link';
import styles from './verification.module.css';

interface VerifiedItem {
  id: string;
  name: string;
  pillar: string;
  url: string;
  runtime: string;
  dockerStatus: string;
  testSuite: string;
  lastVerified: string;
  inNightly: boolean;
}

interface NightlyResult {
  status: 'passed' | 'failed' | 'timed_out';
  checks: number | null;
  lastRun: string;
  lastPassed: string | null;
  durationSeconds: number;
  runUrl: string | null;
}

// Written by .github/workflows/nightly-verify.yml (scripts/merge-verification.js).
const NIGHTLY = nightlyResults as Record<string, NightlyResult>;

const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

function NightlyBadge({ item }: { item: VerifiedItem }) {
  const r = NIGHTLY[item.id];
  if (!item.inNightly) {
    return <span>◇ Manually verified ({item.lastVerified}); not yet in the nightly run</span>;
  }
  if (!r) {
    return <span>⏳ In the nightly run; awaiting its first result</span>;
  }
  const text = r.status === 'passed'
    ? `✅ Nightly: passed${r.checks ? ` · ${r.checks} checks` : ''} · ${day(r.lastRun)}`
    : `❌ Nightly: ${r.status === 'timed_out' ? 'timed out' : 'failed'} · ${day(r.lastRun)}`
      + (r.lastPassed ? ` (last passed ${day(r.lastPassed)})` : '');
  return r.runUrl ? <a href={r.runUrl} target="_blank" rel="noopener noreferrer">{text}</a> : <span>{text}</span>;
}

// Generated view of the master catalog (src/data/catalog.json): entries with a `verification` block.
const VERIFIED_CATALOG: VerifiedItem[] = catalog.entries
  .filter((e) => e.verification)
  .map((e) => ({
    id: e.id,
    name: e.title,
    pillar: e.pillar,
    url: e.url,
    runtime: e.verification!.runtime,
    dockerStatus: e.verification!.docker,
    testSuite: e.verification!.testSuite,
    lastVerified: e.verification!.lastVerified,
    inNightly: Boolean((e.verification as { compose?: unknown }).compose),
  }));

const PILLARS = ['All', ...Array.from(new Set(VERIFIED_CATALOG.map((i) => i.pillar))).sort()];

const nightlyIds = VERIFIED_CATALOG.filter((i) => i.inNightly).map((i) => i.id);
const nightlyRan = nightlyIds.filter((id) => NIGHTLY[id]);
const nightlyPassing = nightlyRan.filter((id) => NIGHTLY[id].status === 'passed');
const lastRun = nightlyRan.map((id) => NIGHTLY[id].lastRun).sort().pop();

export default function VerificationMatrix(): JSX.Element {
  const [selectedPillar, setSelectedPillar] = useState('All');
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    return VERIFIED_CATALOG.filter((item) => {
      if (selectedPillar !== 'All' && item.pillar !== selectedPillar) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        return (
          item.name.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q) ||
          item.runtime.toLowerCase().includes(q) ||
          item.testSuite.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [selectedPillar, search]);

  const handleCopy = (id: string) => {
    const cmd = `npx software-blueprints add ${id}`;
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(cmd);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 2000);
    }
  };

  return (
    <div className={styles.matrixContainer}>
      {/* Aggregate Stats */}
      <div className={styles.statsRow}>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{VERIFIED_CATALOG.length}</span>
          <span className={styles.statLabel}>Blueprints with verification claims</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{nightlyIds.length}</span>
          <span className={styles.statLabel}>Run nightly in Docker (CI)</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{nightlyRan.length ? `${nightlyPassing.length} / ${nightlyRan.length}` : '—'}</span>
          <span className={styles.statLabel}>Passing in the last nightly run</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{lastRun ? day(lastRun) : 'Not yet run'}</span>
          <span className={styles.statLabel}>Last nightly run</span>
        </div>
      </div>

      {/* Controls Bar */}
      <div className={styles.controlsBar}>
        <div className={styles.filterPills}>
          {PILLARS.map((p) => (
            <button
              key={p}
              type="button"
              className={`${styles.filterBtn} ${selectedPillar === p ? styles.filterBtnActive : ''}`}
              onClick={() => setSelectedPillar(p)}>
              {p}
            </button>
          ))}
        </div>
        <input
          type="text"
          placeholder="Filter by tech stack, runtime, test suite..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className={styles.searchInput}
        />
      </div>

      {/* Grid */}
      <div className={styles.grid}>
        {filtered.map((item) => (
          <div key={item.id} className={styles.card}>
            <div>
              <div className={styles.cardHeader}>
                <h3 className={styles.cardTitle}>{item.name}</h3>
                <span className={styles.cardPillar}>{item.pillar}</span>
              </div>
              <div style={{ marginTop: '10px' }}>
                <div className={styles.badgeRow}>
                  <span className={styles.statusDot} />
                  <NightlyBadge item={item} />
                </div>
              </div>
            </div>

            <div className={styles.metaList}>
              <div className={styles.metaItem}>
                <span className={styles.metaIcon}>⚙️</span>
                <span><strong>Runtime:</strong> {item.runtime}</span>
              </div>
              <div className={styles.metaItem}>
                <span className={styles.metaIcon}>🐳</span>
                <span><strong>Container:</strong> {item.dockerStatus}</span>
              </div>
              <div className={styles.metaItem}>
                <span className={styles.metaIcon}>🧪</span>
                <span><strong>Tests:</strong> {item.testSuite}</span>
              </div>
            </div>

            <div className={styles.cliSnippet}>
              <span>npx software-blueprints add {item.id}</span>
              <button
                type="button"
                className={styles.copyBtn}
                onClick={() => handleCopy(item.id)}
                title="Copy command">
                {copiedId === item.id ? '✔ Copied' : '📋'}
              </button>
            </div>

            <div className={styles.cardFooter}>
              <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                Manually verified: {item.lastVerified}
              </span>
              <Link to={item.url} className={styles.viewLink}>
                View Blueprint →
              </Link>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
