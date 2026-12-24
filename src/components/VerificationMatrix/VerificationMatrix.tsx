import React, { useState, useMemo } from 'react';
import catalog from '../../data/catalog.json';
import Link from '@docusaurus/Link';
import { NIGHTLY, day, verificationStatus, type Verification } from '../verificationStatus';
import styles from './verification.module.css';

// Generated view of the master catalog (src/data/catalog.json): entries with a `verification` block.
const ITEMS = catalog.entries
  .filter((e) => e.verification)
  .map((e) => {
    const verification = e.verification as Verification;
    return { id: e.id, name: e.title, pillar: e.pillar, url: e.url, ...verification, status: verificationStatus(e.id, verification) };
  });

const PILLARS = ['All', ...Array.from(new Set(ITEMS.map((i) => i.pillar))).sort()];

const nightlyIds = ITEMS.filter((i) => i.compose).map((i) => i.id);
const ciCount = ITEMS.filter((i) => i.ciSuite).length;
const unrecordedCount = ITEMS.filter((i) => i.status.state === 'unrecorded').length;
const nightlyRan = nightlyIds.filter((id) => NIGHTLY[id]);
const nightlyPassing = nightlyRan.filter((id) => NIGHTLY[id].status === 'passed');
const lastRun = nightlyRan.map((id) => NIGHTLY[id].lastRun).sort().pop();

export default function VerificationMatrix(): JSX.Element {
  const [selectedPillar, setSelectedPillar] = useState('All');
  const [search, setSearch] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    return ITEMS.filter((item) => {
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
          <span className={styles.statNum}>{ciCount}</span>
          <span className={styles.statLabel}>Tests run in CI on every push</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{nightlyRan.length ? `${nightlyPassing.length} / ${nightlyRan.length}` : `0 of ${nightlyIds.length}`}</span>
          <span className={styles.statLabel}>{nightlyRan.length ? 'Passing in the last nightly Docker run' : 'Nightly Docker stacks with a result'}</span>
        </div>
        <div className={styles.statCard}>
          <span className={styles.statNum}>{unrecordedCount}</span>
          <span className={styles.statLabel}>No recorded test run</span>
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
                <div className={`${styles.badgeRow} ${styles[item.status.state]}`}>
                  <span className={styles.statusDot} />
                  {item.status.runUrl
                    ? <a href={item.status.runUrl} target="_blank" rel="noopener noreferrer">{item.status.label}</a>
                    : <span>{item.status.label}</span>}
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
                <span><strong>Stack:</strong> {item.docker}</span>
              </div>
              <div className={styles.metaItem}>
                <span className={styles.metaIcon}>🧪</span>
                <span><strong>{item.status.state === 'unrecorded' ? 'Planned test' : 'Tests'}:</strong> {item.testSuite}</span>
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
                {item.lastVerified ? `Last checked by hand: ${item.lastVerified}` : ''}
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
