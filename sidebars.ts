import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';
import {AREAS, CATALOG, type CatalogEntry} from './src/components/Catalog/data';

// Both sidebars are built from the catalog (src/data/catalog.json), so adding an entry there is
// enough to list its page. Do not add _category_.json files.

const docItem = (e: CatalogEntry) => ({
  type: 'doc' as const,
  id: e.doc!.replace(/^docs\//, '').replace(/\.mdx?$/, ''),
  label: e.shortTitle!,
});

// Complete blueprints first, then the shorter outlines, alphabetical within each group.
const order = (a: CatalogEntry, b: CatalogEntry) =>
  (b.tier === 'Flagship' ? 1 : 0) - (a.tier === 'Flagship' ? 1 : 0) || a.shortTitle!.localeCompare(b.shortTitle!);

const area = (id: string) => CATALOG.filter((e) => e.area === id && e.doc).sort(order).map(docItem);

const sidebars: SidebarsConfig = {
  blueprints: [
    {type: 'link', label: 'All blueprints', href: '/catalog'},
    'getting-started',
    ...AREAS.filter((a) => a.id !== 'frontend').map((a) => ({
      type: 'category' as const,
      label: a.label,
      items: area(a.id),
    })),
    {type: 'doc', id: 'docker-quickstarts', label: 'Docker Compose stacks'},
  ],
  components: [
    {
      type: 'category',
      label: 'UI Components',
      collapsible: false,
      link: {
        type: 'generated-index',
        title: 'React UI Components',
        description:
          'React components built with accessibility in mind (semantic markup, keyboard support, visible focus) and no unnecessary dependencies. They have not had a formal WCAG audit.',
        slug: '/category/react-ui-components',
      },
      items: area('frontend'),
    },
  ],
};

export default sidebars;
