import React, { useEffect, useMemo, useState } from 'react';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import Link from '@docusaurus/Link';
import { useHistory, useLocation } from '@docusaurus/router';
import { verificationStatus } from '../components/verificationStatus';
import { AREAS, CATALOG, CRITERIA_LABELS, CatalogEntry } from '../components/Catalog/data';
import styles from './catalog.module.css';

// The site's own tools are in the navbar's Tools menu, not in this list.
// Complete blueprints come first and UI components last; otherwise catalog order is kept.
const rank = (e: CatalogEntry) => (e.kind === 'component' ? 2 : e.tier === 'Flagship' ? 0 : 1);
const ENTRIES = CATALOG.filter((e) => e.kind !== 'tool').sort((a, b) => rank(a) - rank(b));
const LANGUAGES = [...new Set(ENTRIES.map((e) => e.language).filter(Boolean) as string[])].sort();
const KINDS = { blueprint: 'Blueprints', template: 'Everyday templates', reference: 'Recipes', 'case-study': 'Reference designs with code', design: 'Reference designs', component: 'UI components' };
const TIERS = ['Flagship', 'Partial', 'Stub'].filter((t) => ENTRIES.some((e) => e.tier === t));
const TESTS = { tested: 'Tests run in CI or nightly', unrecorded: 'No recorded test run' };

const testState = (e: CatalogEntry) => (e.verification ? verificationStatus(e.id, e.verification).state : 'unrecorded');
const isTested = (e: CatalogEntry) => testState(e) !== 'unrecorded';
const TEST_LABEL = { passed: 'Nightly tests passed', failed: 'Nightly tests failing', ci: 'Tested in CI', unrecorded: '' };

const FILTERS = ['q', 'area', 'kind', 'language', 'tier', 'tests'] as const;
type Filters = Record<(typeof FILTERS)[number], string>;
const EMPTY: Filters = { q: '', area: '', kind: '', language: '', tier: '', tests: '' };

function matches(e: CatalogEntry, f: Filters): boolean {
  if (f.area && e.area !== f.area) return false;
  if (f.kind && e.kind !== f.kind) return false;
  if (f.language && e.language !== f.language) return false;
  if (f.tier && e.tier !== f.tier) return false;
  if (f.tests && isTested(e) !== (f.tests === 'tested')) return false;
  const text = [e.id, e.title, e.shortTitle, e.summary, ...e.tags, ...(e.stack || []), ...(e.files || []), ...(e.aliases || [])]
    .join(' ')
    .toLowerCase();
  return f.q.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

function Details({ e }: { e: CatalogEntry }) {
  return (
    <div className={styles.details}>
      <div className={styles.columns}>
        {e.stack && (
          <div>
            <strong>Stack</strong>
            <ul>{e.stack.map((s) => <li key={s}>{s}</li>)}</ul>
          </div>
        )}
        {e.tier && (
          <div>
            <strong>Completeness: {e.score} of 8</strong>
            <ul>
              {Object.entries(CRITERIA_LABELS).map(([key, label]) => (
                <li key={key}>{e.missing?.includes(key) ? <s>{label}</s> : label}</li>
              ))}
            </ul>
          </div>
        )}
        {e.files && (
          <div>
            <strong>Files you get</strong>
            <pre>{e.files.join('\n')}</pre>
          </div>
        )}
      </div>
      <div><strong>ID:</strong> <code>{e.id}</code></div>
      {e.verification && <div><strong>Tests:</strong> {verificationStatus(e.id, e.verification).label}</div>}
    </div>
  );
}

function Select({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (value: string) => void;
}) {
  return (
    <select aria-label={label} className={styles.control} value={value} onChange={(ev) => onChange(ev.target.value)}>
      <option value="">{label}</option>
      {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
    </select>
  );
}

function Catalog() {
  const history = useHistory();
  const { search, pathname } = useLocation();
  const [filters, setFilters] = useState<Filters>(EMPTY);
  const [open, setOpen] = useState<string | null>(null);

  // The address bar holds the filters, so a filtered list can be linked to. Read after hydration.
  useEffect(() => {
    const params = new URLSearchParams(search);
    setFilters(Object.fromEntries(FILTERS.map((k) => [k, params.get(k) || ''])) as Filters);
  }, [search]);

  const update = (change: Partial<Filters>) => {
    const next = { ...filters, ...change };
    setFilters(next);
    const params = new URLSearchParams(Object.entries(next).filter(([, v]) => v));
    history.replace({ pathname, search: params.toString() });
  };

  const rows = useMemo(() => ENTRIES.filter((e) => matches(e, filters)), [filters]);
  const filtered = Object.values(filters).some(Boolean);
  const areaLabel = (id: string) => AREAS.find((a) => a.id === id)?.label || id;

  return (
    <main className={styles.page}>
      <Heading as="h1">Blueprint catalog</Heading>
      <p>
        <strong>Flagship</strong> blueprints meet at least 7 of 8 completeness criteria. <strong>Stubs</strong> are
        shorter outlines that meet 3 or fewer. Scores are computed from each page and measure completeness, not{' '}
        <Link to="/verification">test results</Link>.
      </p>

      <div className={styles.filters}>
        <input
          type="search"
          aria-label="Filter the catalog"
          placeholder="Filter by name, stack or file…"
          className={`${styles.control} ${styles.search}`}
          value={filters.q}
          onChange={(ev) => update({ q: ev.target.value })}
        />
        <Select label="All areas" value={filters.area} options={AREAS.map((a) => [a.id, a.label])} onChange={(area) => update({ area })} />
        <Select label="All kinds" value={filters.kind} options={Object.entries(KINDS)} onChange={(kind) => update({ kind })} />
        <Select label="All languages" value={filters.language} options={LANGUAGES.map((l) => [l, l])} onChange={(language) => update({ language })} />
        <Select label="Any completeness" value={filters.tier} options={TIERS.map((t) => [t, t])} onChange={(tier) => update({ tier })} />
        <Select label="Any test status" value={filters.tests} options={Object.entries(TESTS)} onChange={(tests) => update({ tests })} />
      </div>

      <p className={styles.summary} aria-live="polite">
        {rows.length} of {ENTRIES.length} entries
        {filtered && (
          <> · <button type="button" className={styles.toggle} onClick={() => update(EMPTY)}>Clear filters</button></>
        )}
      </p>

      <ul className={styles.list}>
        {rows.map((e) => (
          <li key={e.id} className={styles.item}>
            <div className={styles.head}>
              <Link to={e.url} className={styles.title}>{e.shortTitle}</Link>
              <span className={styles.meta}>
                {[areaLabel(e.area), e.language, e.tier, TEST_LABEL[testState(e)]].filter(Boolean).join(' · ')}
              </span>
            </div>
            <p className={styles.description}>{e.summary}</p>
            <button
              type="button"
              className={styles.toggle}
              aria-expanded={open === e.id}
              aria-label={`${open === e.id ? 'Hide' : 'Show'} details for ${e.shortTitle}`}
              onClick={() => setOpen(open === e.id ? null : e.id)}>
              {open === e.id ? 'Hide details' : 'Show details'}
            </button>
            {open === e.id && <Details e={e} />}
          </li>
        ))}
      </ul>
      {rows.length === 0 && <p>Nothing matches these filters. Try removing one, or press Ctrl+K to search the full text.</p>}
    </main>
  );
}

export default function CatalogPage() {
  return (
    <Layout title="Blueprint catalog" description="Every blueprint, template, reference design and UI component, filtered by area, language, completeness and test status.">
      <Catalog />
    </Layout>
  );
}
