import React from 'react';
import Link from '@docusaurus/Link';
import { CATALOG, statusLabel } from './data';

interface Props {
  /** Area id from the master catalog, e.g. "backend" or "system-design". */
  area: string;
}

/** Roadmap section table, rendered from the master catalog so it cannot drift from the docs. */
export default function CatalogTable({ area }: Props) {
  const rows = CATALOG.filter((e) => e.area === area && e.kind !== 'tool');
  return (
    <table>
      <thead>
        <tr>
          <th>Blueprint</th>
          <th>Stack</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((e) => (
          <tr key={e.id}>
            <td>
              <Link to={e.url}>
                <strong>{e.title}</strong>
              </Link>
            </td>
            <td>{(e.stack || []).join(' + ') || e.summary}</td>
            <td style={{ whiteSpace: 'nowrap' }}>{statusLabel(e)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
