# Contributing to Software Blueprints

Welcome to the **Software Blueprints** repository. This guide outlines our architectural standards, directory structure, and contribution requirements.

---

## 🏛️ Repository Areas

All documentation content lives inside the `docs/` folder, organized by area:

1. `docs/frontend/` — Accessible React Component Library (WCAG 2.1 AA)
2. `docs/backend/` — Distributed Services, Microservices & IPC (Go, Python, Java, Rust)
3. `docs/full-stack/` — End-to-End Web Architectures (Next.js 15, Multi-Tenancy, Stripe)
4. `docs/ai-agents/` — Autonomous Loops, ReAct, Memory, HITL, Evals, Security Guardrails
5. `docs/rag-systems/` — Hybrid Retrieval, Advanced Chunking, GraphRAG, CRAG, Multi-Modal
6. `docs/ml-deeplearning/` — High-Throughput Serving (vLLM), QLoRA, DPO, Quantization, Red-Teaming
7. `docs/system-design/` — Rate Limiting, Payment Ledgers, Outbox/CDC, Caching, Locks, CQRS
8. `docs/data/` — Migrations, Query Tuning
9. `docs/devops/` — CI/CD, Graceful Shutdown, Observability
10. `docs/security/` — OIDC Sessions, Webhook Signatures
11. `docs/case-studies/` — Reference designs combining several blueprints

---

## ⛔ Strict Contribution Boundaries

To preserve architectural integrity and avoid Docusaurus build breakages, you **MUST** adhere to these boundaries:
1. **DO NOT modify `docusaurus.config.ts` or `sidebars.ts`** to add a page. Both sidebars are built from `src/data/catalog.json`.
2. **DO NOT modify core files in `src/` without authorization.** The `src/` directory is reserved for Docusaurus layouts and homepage components.
3. **DO NOT commit surface-level or placeholder documentation.** Every blueprint must include working production code, architecture diagrams, and schemas.
4. **DO NOT commit personal private emails.** Commits must use your GitHub noreply address.

---

## 🧩 Adding an Everyday Template

A template is a small set of files people copy into a project they already have, such as a `.gitignore` or a CI workflow. It is stored as real files, and its page and catalog entry are generated:

```text
templates/<id>/
├── template.json    title, summary, tags, licence, review date and the list of files
├── README.md        when to use it and what to change (the hand-written part of the page)
├── files/           the files, exactly as they are installed
└── test/test.js     proves the files work
```

1. Copy `templates/node-repo-files/` and change it. Store dotfiles without the dot (`files/gitignore`) and put the real name in `target`, because npm leaves some dotfiles out of packages.
2. Write `test/test.js` so it uses the files for real, for example by building the Dockerfile. It runs in a new folder that the CLI has installed the template into.
3. Copied something? Its licence must allow it. Set `license` and `source` (`name` and `url`), and keep any notice the licence requires.
4. Run `node scripts/build-catalog.js --write`, then `node scripts/test-templates.js <id>` to run just your test. Before you open a pull request, run `npm run test:cli` and `npm run build`. Never edit `docs/templates/` or template entries in `catalog.json` by hand.

For a page of commands or queries with nothing to install, use `"kind": "reference"` and leave out `files`. Put each recipe under a `###` heading in `README.md`. The test must run the published code blocks themselves, one test per recipe, as `templates/git-recipes/` does.

---

## ➕ Adding a Page

1. Create the page: `docs/<area>/<name>/overview.md` for a blueprint, or `docs/frontend/react/<name>.mdx` for a UI component.
2. Add an entry to `src/data/catalog.json`. Copy a similar one and give it a unique `id` and a `shortTitle` of at most 40 characters, which is its sidebar label.
3. Run `node scripts/build-catalog.js --write` to refresh the generated index.
4. Run `npm run test:cli` and `npm run build`. Both must pass.

If you move or remove a page, add its old URL to `redirects.ts`.

For UI components, put variants of one component on the same page under numbered `##` headings, each with Preview and Code tabs.

---

## 📋 Architectural Blueprint Standards

Claims about tests or performance need evidence in this repository. A verification badge takes only a `blueprintId`; its status comes from the catalog and the nightly results.

Every blueprint outside `docs/frontend/` **MUST** include:

1. **Front Matter:**
   ```markdown
   ---
   title: "Descriptive Architecture Title"
   description: "Concise summary of architecture, stack, and patterns."
   ---
   ```
2. **Mermaid Architecture Diagram:** Visualizing data flow, network boundaries, and state transitions using clean Mermaid syntax (`flowchart TD`, `sequenceDiagram`, etc.).
3. **Decision / Tradeoff Matrix:** Comparing algorithms, frameworks, or isolation strategies with concrete tradeoffs.
4. **Complete Production Implementation:** Working, copy-paste-ready code (Go, Python, TypeScript, Rust, Java) with typed data models (Pydantic, TypeScript interfaces, Go structs) and error handling.
5. **Database Schemas & Indices:** Full PostgreSQL DDL, index declarations (HNSW, GIN, B-tree), and ACID constraints.
6. **Production Hardening Checklist:** Actionable security, performance, and reliability recommendations.

---

## 🎨 Frontend UI Standards

All UI components in `docs/frontend/` must adhere to:

1. **Semantic HTML5:** Use `<article>`, `<section>`, `<nav>`, `<aside>`, `<dialog>` rather than generic `<div>` soup.
2. **Strict Accessibility (WCAG 2.1 AA):**
   - Provide `role="dialog"`, `role="tablist"`, `role="tab"`, `aria-selected`, `aria-expanded` attributes.
   - Link form controls with `htmlFor="id"` and `id="id"`.
   - Provide `aria-label` for icon-only buttons.
3. **Keyboard Navigation:**
   - Interactive elements must have explicit `:focus-visible` outlines.
   - Complex widgets (Tabs, Dropdowns, Modals) must support keyboard navigation (`Escape`, `ArrowLeft`/`ArrowRight`, `Tab`).
4. **Tabbed MDX Format:**
   ```jsx
   import Tabs from '@theme/Tabs';
   import TabItem from '@theme/TabItem';

   <Tabs>
     <TabItem value="preview" label="Preview" default>
       {/* Interactive scoped component */}
     </TabItem>
     <TabItem value="code" label="Code">
       {/* Code block */}
     </TabItem>
   </Tabs>
   ```

---

## 💻 Local Development Workflow

```bash
# 1. Clone repository
git clone https://github.com/software-blueprints-hq/software-blueprints.git
cd software-blueprints

# 2. Install dependencies
npm install

# 3. Start local development server
npm start

# 4. ALWAYS verify build before committing
npm run build
```

---

## 🔄 Commit & Push Guidelines

Always run `npm run build` before pushing. If the build exits with code 0, commit your changes:

```bash
git add .
git commit -m "Add descriptive commit message"
git push origin main
```
