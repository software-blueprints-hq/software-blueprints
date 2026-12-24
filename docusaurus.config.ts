import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';
import redirects from './redirects';

// This runs in Node.js - Don't use client-side code here (browser APIs, JSX...)

const config: Config = {
  title: 'Software Blueprints',
  tagline: 'Open-Source System Architecture Designs',
  favicon: 'img/logo.svg',

  // Future flags, see https://docusaurus.io/docs/api/docusaurus-config#future
  future: {
    v4: true, // Improve compatibility with the upcoming Docusaurus v4
  },

  // Set the production url of your site here
  url: 'https://software-blueprints.dev',
  // Set the /<baseUrl>/ pathname under which your site is served
  // For GitHub pages deployment, it is often '/<projectName>/'
  baseUrl: '/',

  // GitHub pages deployment config.
  // If you aren't using GitHub pages, you don't need these.
  organizationName: 'software-blueprints-hq',
  projectName: 'software-blueprints',

  onBrokenLinks: 'throw',

  // Even if you don't use internationalization, you can use this field to set
  // useful metadata like html lang. For example, if your site is Chinese, you
  // may want to replace "en" with "zh-Hans".
  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  markdown: {
    mermaid: true,
  },

  themes: [
    '@docusaurus/theme-live-codeblock',
    '@docusaurus/theme-mermaid',
    [
      '@easyops-cn/docusaurus-search-local',
      {
        // Search runs in the browser over an index built with the site; no server or account needed.
        hashed: true,
        docsRouteBasePath: '/docs',
        indexBlog: false,
        // Source code is most of the text on these pages. Leaving it out keeps the download small.
        ignoreCssSelectors: ['pre'],
        searchBarShortcutHint: true,
        searchBarPosition: 'right',
        searchResultLimits: 8,
      },
    ],
  ],

  plugins: [
    ['@docusaurus/plugin-client-redirects', {redirects}],
  ],

  clientModules: ['./src/clientModules/d3-polyfill.ts'],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/software-blueprints-hq/software-blueprints/edit/main/',
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    mermaid: {
      theme: {light: 'neutral', dark: 'dark'},
    },
    // Replace with your project's social card
    image: 'img/social-card.svg',
    colorMode: {
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'Software Blueprints',
      logo: {
        alt: 'Software Blueprints Logo',
        src: 'img/logo.svg',
      },
      items: [
        {
          to: '/catalog',
          label: 'Blueprints',
          position: 'left',
          activeBaseRegex: '^/catalog|^/docs/(?!frontend/|category/|docker-quickstarts)',
        },
        {
          type: 'docSidebar',
          sidebarId: 'components',
          label: 'UI Components',
          position: 'left',
        },
        {
          type: 'dropdown',
          label: 'Tools',
          position: 'left',
          items: [
            {to: '/calculators', label: 'Capacity calculators'},
            {to: '/explorer', label: 'Failure explorer'},
            {to: '/readiness', label: 'Readiness checklist'},
            {to: '/benchmarks', label: 'Benchmarks'},
            {to: '/docs/docker-quickstarts', label: 'Docker Compose stacks'},
          ],
        },
        {type: 'search', position: 'right'},
        {type: 'custom-ask', position: 'right'},
        {
          href: 'https://github.com/software-blueprints-hq/software-blueprints',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Blueprints',
          items: [
            {label: 'Getting started', to: '/docs/getting-started'},
            {label: 'Catalog', to: '/catalog'},
            {label: 'Verification status', to: '/verification'},
          ],
        },
        {
          title: 'Project',
          items: [
            {label: 'GitHub repository', href: 'https://github.com/software-blueprints-hq/software-blueprints'},
            {label: 'Report an issue', href: 'https://github.com/software-blueprints-hq/software-blueprints/issues'},
            {
              label: 'Contributing',
              href: 'https://github.com/software-blueprints-hq/software-blueprints/blob/main/CONTRIBUTING.md',
            },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Software Blueprints. Built with Docusaurus.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
