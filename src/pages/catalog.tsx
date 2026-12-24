import React, { useMemo, useState } from 'react';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import Link from '@docusaurus/Link';
import { verificationStatus } from '../components/verificationStatus';
import { AREAS, CATALOG, CRITERIA_LABELS, CatalogEntry, TIER_STYLE, statusLabel } from '../components/Catalog/data';

const ALL = 'all';

const selectStyle: React.CSSProperties = {
  padding: '8px 10px',
  borderRadius: '8px',
  border: '1px solid rgba(148, 163, 184, 0.35)',
  background: 'var(--ifm-background-surface-color)',
  color: 'inherit',
  fontSize: '0.85rem',
};

const chip: React.CSSProperties = {
  display: 'inline-block',
  padding: '2px 8px',
  margin: '0 6px 6px 0',
  borderRadius: '9999px',
  fontSize: '0.75rem',
  border: '1px solid rgba(148, 163, 184, 0.35)',
};

function Details({ e }: { e: CatalogEntry }) {
  return (
    <div style={{ padding: '1rem 1.25rem', background: 'rgba(148, 163, 184, 0.06)', borderRadius: '8px' }}>
      <p style={{ marginBottom: '0.75rem' }}>{e.summary}</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '1rem' }}>
        <div>
          <strong>Stack</strong>
          <div style={{ marginTop: '6px' }}>
            {(e.stack || ['—']).map((s) => (
              <span key={s} style={chip}>{s}</span>
            ))}
          </div>
        </div>
        {e.files && (
          <div>
            <strong>Scaffolded files</strong>
            <pre style={{ marginTop: '6px', fontSize: '0.78rem', padding: '8px 10px' }}>
              {`blueprints/${e.id}/\n` + e.files.map((f, i) => `${i === e.files!.length - 1 ? '└──' : '├──'} ${f}`).join('\n')}
            </pre>
          </div>
        )}
        {e.tier && (
          <div>
            <strong>Production criteria ({e.score}/8)</strong>
            <ul style={{ marginTop: '6px', paddingLeft: '1.1rem', fontSize: '0.85rem' }}>
              {Object.entries(CRITERIA_LABELS).map(([key, label]) => (
                <li key={key} style={{ listStyle: 'none', marginLeft: '-1.1rem' }}>
                  {e.missing?.includes(key) ? '✗' : '✓'} {label}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div style={{ marginTop: '0.75rem', fontSize: '0.85rem' }}>
        {e.command && (
          <div>
            <strong>Scaffold:</strong> <code>{e.command}</code>
          </div>
        )}
        {e.aliases && e.aliases.length > 0 && (
          <div>
            <strong>Aliases:</strong> {e.aliases.map((a) => <code key={a} style={{ marginRight: 6 }}>{a}</code>)}
          </div>
        )}
        {e.verification && (
          <div>
            <strong>Test status:</strong> {verificationStatus(e.id, e.verification).label}
          </div>
        )}
        <div style={{ marginTop: '0.5rem' }}>
          <Link to={e.url}>Open the full blueprint →</Link>
        </div>
      </div>
    </div>
  );
}

export default function CatalogPage() {
  const [query, setQuery] = useState('');
  const [area, setArea] = useState(ALL);
  const [kind, setKind] = useState(ALL);
  const [language, setLanguage] = useState(ALL);
  const [tier, setTier] = useState(ALL);
  const [open, setOpen] = useState<string | null>(null);

  const languages = useMemo(
    () => [...new Set(CATALOG.map((e) => e.language).filter(Boolean) as string[])].sort(),
    []
  );

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CATALOG.filter((e) => {
      if (area !== ALL && e.area !== area) return false;
      if (kind !== ALL && e.kind !== kind) return false;
      if (language !== ALL && e.language !== language) return false;
      if (tier !== ALL && e.tier !== tier) return false;
      if (!q) return true;
      const hay = [e.id, e.title, e.summary, ...(e.tags || []), ...(e.stack || []), ...(e.files || []), ...(e.aliases || [])]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [query, area, kind, language, tier]);

  const count = (t: string) => CATALOG.filter((e) => e.tier === t).length;
  const areaLabel = (id: string) => AREAS.find((a) => a.id === id)?.label || id;

  return (
    <Layout
      title="Master Catalog"
      description="Every blueprint in one place: area, stack, language, production tier, missing criteria, scaffolded files and CLI command.">
      <main style={{ padding: '3rem 1rem 5rem' }}>
        <div className="container" style={{ maxWidth: '1200px' }}>
          <Heading as="h1">Master Catalog</Heading>
          <p style={{ maxWidth: '820px' }}>
            Every blueprint, component and tool on the site, from one source of truth (
            <code>src/data/catalog.json</code>). Tiers, missing criteria and file lists are computed from the docs
            themselves by <code>scripts/build-catalog.js</code>, and CI fails if anything here goes stale.
          </p>
          <p style={{ fontSize: '0.9rem' }}>
            <strong>{CATALOG.length}</strong> entries · {TIER_STYLE.Flagship.label} {count('Flagship')} ·{' '}
            {TIER_STYLE.Partial.label} {count('Partial')} · {TIER_STYLE.Stub.label} {count('Stub')}
          </p>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', margin: '1.25rem 0' }}>
            <input
              aria-label="Search the catalog"
              placeholder="Search titles, stacks, files, tags…"
              value={query}
              onChange={(ev) => setQuery(ev.target.value)}
              style={{ ...selectStyle, flex: '1 1 260px' }}
            />
            <select aria-label="Area" value={area} onChange={(ev) => setArea(ev.target.value)} style={selectStyle}>
              <option value={ALL}>All areas</option>
              {AREAS.filter((a) => CATALOG.some((e) => e.area === a.id)).map((a) => (
                <option key={a.id} value={a.id}>{a.label}</option>
              ))}
            </select>
            <select aria-label="Kind" value={kind} onChange={(ev) => setKind(ev.target.value)} style={selectStyle}>
              <option value={ALL}>All kinds</option>
              <option value="blueprint">Blueprints</option>
              <option value="case-study">Case studies</option>
              <option value="component">UI components</option>
              <option value="tool">Site tools</option>
            </select>
            <select aria-label="Language" value={language} onChange={(ev) => setLanguage(ev.target.value)} style={selectStyle}>
              <option value={ALL}>All languages</option>
              {languages.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
            <select aria-label="Tier" value={tier} onChange={(ev) => setTier(ev.target.value)} style={selectStyle}>
              <option value={ALL}>All tiers</option>
              <option value="Flagship">Flagship</option>
              <option value="Partial">Partial</option>
              <option value="Stub">Stub</option>
            </select>
          </div>

          <p style={{ fontSize: '0.85rem', color: 'var(--ifm-color-emphasis-600)' }}>
            Showing {rows.length} of {CATALOG.length}. Select a row for its structure and details.
          </p>

          <table style={{ width: '100%', display: 'table' }}>
            <thead>
              <tr>
                <th>Blueprint</th>
                <th>Area</th>
                <th>Language</th>
                <th>Status</th>
                <th>Files</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((e) => (
                <React.Fragment key={e.id}>
                  <tr
                    onClick={() => setOpen(open === e.id ? null : e.id)}
                    style={{ cursor: 'pointer' }}
                    aria-expanded={open === e.id}>
                    <td>
                      <strong>{e.title}</strong>
                      <div style={{ fontSize: '0.75rem', opacity: 0.7 }}><code>{e.id}</code></div>
                    </td>
                    <td>{areaLabel(e.area)}</td>
                    <td>{e.language || '—'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{statusLabel(e)}</td>
                    <td>{e.files ? e.files.length : '—'}</td>
                  </tr>
                  {open === e.id && (
                    <tr>
                      <td colSpan={5}>
                        <Details e={e} />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </main>
    </Layout>
  );
}
