import React from 'react';
import catalog from '../data/catalog.json';
import { verificationStatus, type Verification } from './verificationStatus';
import styles from './BlueprintVerificationBadge.module.css';

type Entry = { id: string; aliases?: string[]; verification?: Verification };

function resolve(blueprintId: string): Entry | undefined {
  const entries = catalog.entries as Entry[];
  return entries.find((e) => e.id === blueprintId) || entries.find((e) => (e.aliases || []).includes(blueprintId));
}

/** Everything shown comes from the catalog and the nightly results, so a page cannot claim its own status. */
export default function BlueprintVerificationBadge({ blueprintId }: { blueprintId: string }) {
  const entry = resolve(blueprintId);
  const v = entry?.verification;
  if (!entry || !v) return null;

  const status = verificationStatus(entry.id, v);
  const recorded = status.state !== 'unrecorded';
  const meta = [
    ['Runtime', v.runtime],
    [recorded ? 'Stack' : 'Intended stack', v.docker],
    [recorded ? 'Tests' : 'Planned test', v.testSuite],
  ];

  return (
    <div className={`${styles.badgeContainer} ${styles[status.state]}`}>
      <div className={styles.topRow}>
        <div className={styles.statusPill}>
          <span className={styles.dot} />
          {status.runUrl
            ? <a href={status.runUrl} target="_blank" rel="noopener noreferrer">{status.label}</a>
            : status.label}
        </div>
        <div className={styles.blueprintId}>
          Blueprint ID: <code>{entry.id}</code>
        </div>
      </div>

      <div className={styles.metaGrid}>
        {meta.map(([label, value]) => (
          <div key={label} className={styles.metaItem}>
            <span className={styles.metaLabel}>{label}</span>
            <span className={styles.metaValue}>{value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
