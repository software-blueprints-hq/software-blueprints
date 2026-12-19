import React from 'react';
import catalog from '../data/catalog.json';
import nightlyResults from '../data/verificationResults.json';
import styles from './BlueprintVerificationBadge.module.css';

interface VerificationProps {
  blueprintId: string;
  lastVerifiedDate?: string;
  runtimeVersion?: string;
  dockerStatus?: string;
  testSuite?: string;
  /** Ignored: status now comes from the nightly verification run, never from the doc. */
  ciStatus?: string;
}

interface NightlyResult {
  status: 'passed' | 'failed' | 'timed_out';
  checks: number | null;
  lastRun: string;
  lastPassed: string | null;
  runUrl: string | null;
}

type Entry = { id: string; aliases?: string[]; verification?: { compose?: unknown } };

const NIGHTLY = nightlyResults as Record<string, NightlyResult>;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

function resolve(blueprintId: string): Entry | undefined {
  const entries = catalog.entries as Entry[];
  return entries.find((e) => e.id === blueprintId) || entries.find((e) => (e.aliases || []).includes(blueprintId));
}

export default function BlueprintVerificationBadge({
  blueprintId,
  lastVerifiedDate = 'not recorded',
  runtimeVersion = 'not recorded',
  dockerStatus = 'not recorded',
  testSuite = 'not recorded',
}: VerificationProps) {
  const entry = resolve(blueprintId);
  const inNightly = Boolean(entry?.verification?.compose);
  const result = entry ? NIGHTLY[entry.id] : undefined;

  let status: React.ReactNode = 'Manually verified; not yet in the nightly Docker run';
  let verified = lastVerifiedDate;
  if (inNightly && !result) {
    status = 'In the nightly Docker run; awaiting its first result';
  } else if (result) {
    const label = result.status === 'passed'
      ? `Nightly Docker verification passed${result.checks ? ` (${result.checks} checks)` : ''}`
      : `Nightly Docker verification ${result.status === 'timed_out' ? 'timed out' : 'failed'}`;
    status = result.runUrl ? <a href={result.runUrl} target="_blank" rel="noopener noreferrer">{label}</a> : label;
    verified = result.lastPassed ? day(result.lastPassed) : `never passed (last run ${day(result.lastRun)})`;
  }

  return (
    <div className={styles.badgeContainer}>
      <div className={styles.topRow}>
        <div className={styles.statusPill}>
          <span className={styles.pulseDot} />
          {status}
        </div>
        <div style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
          Blueprint ID: <code>{entry?.id ?? blueprintId}</code>
        </div>
      </div>

      <div className={styles.metaGrid}>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>Last Verified</span>
          <span className={styles.metaValue}>{verified}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>Runtime Target</span>
          <span className={styles.metaValue}>{runtimeVersion}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>Container Status</span>
          <span className={styles.metaValue}>{dockerStatus}</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>Test Coverage</span>
          <span className={styles.metaValue}>{testSuite}</span>
        </div>
      </div>
    </div>
  );
}
