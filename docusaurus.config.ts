import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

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
  organizationName: 'open-source', // Usually your GitHub org/user name.
  projectName: 'software-blueprints', // Usually your repo name.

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

  themes: ['@docusaurus/theme-live-codeblock', '@docusaurus/theme-mermaid'],

  plugins: [
    [
      '@docusaurus/plugin-client-redirects',
      {
        // Stubs folded into flagships keep working at their old URLs.
        redirects: [
          { from: '/docs/full-stack/auth-session-management/overview', to: '/docs/security/oidc-sessions/overview' },
          { from: '/docs/full-stack/cicd-preview-deployments/overview', to: '/docs/devops/cicd-pipeline/overview' },
        ],
      },
    ],
  ],

  clientModules: ['./src/clientModules/d3-polyfill.ts'],

  presets: [
    [
      'classic',
      {
        docs: {
          sidebarPath: './sidebars.ts',
          // Please change this to your repo.
          // Remove this to remove the "edit this page" links.
          editUrl:
            'https://github.com/facebook/docusaurus/tree/main/packages/create-docusaurus/templates/shared/',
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
          type: 'docSidebar',
          sidebarId: 'tutorialSidebar',
          position: 'left',
          label: 'Blueprints',
        },
        {
          to: '/calculators',
          label: 'Calculators 🧮',
          position: 'left',
        },
        {
          to: '/explorer',
          label: 'System Explorer ⚡',
          position: 'left',
        },
        {
          to: '/readiness',
          label: 'Readiness Audit ✅',
          position: 'left',
        },
        {
          to: '/benchmarks',
          label: 'Benchmarks 📊',
          position: 'left',
        },
        {
          to: '/docs/case-studies/payment-processing-platform/overview',
          label: 'Case Studies 🏗️',
          position: 'left',
        },
        {
          to: '/verification',
          label: 'Verification 🛡️',
          position: 'left',
        },
        {
          to: '/docs/docker-quickstarts',
          label: 'Docker Stacks 🐳',
          position: 'left',
        },
        {
          to: '/docs/roadmap',
          label: 'Roadmap',
          position: 'left',
        },
        {
          type: 'search',
          position: 'right',
        },
        {
          href: 'https://github.com/software-blueprints-hq/software-blueprints',
          label: 'GitHub ⭐',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Docs',
          items: [
            {
              label: 'Getting Started',
              to: '/docs/getting-started',
            },
            {
              label: 'Project Roadmap',
              to: '/docs/roadmap',
            },
          ],
        },
        {
          title: 'Community',
          items: [
            {
              label: 'GitHub Issues',
              href: 'https://github.com/software-blueprints-hq/software-blueprints/issues',
            },
          ],
        },
        {
          title: 'More',
          items: [
            {
              label: 'GitHub Repository',
              href: 'https://github.com/software-blueprints-hq/software-blueprints',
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
