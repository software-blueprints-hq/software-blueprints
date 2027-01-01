## When to use it

Use it in a repository where people work with AI coding tools. `AGENTS.md` is an [open format](https://agents.md) that tells these tools what a new colleague would need to know.

Codex, Cursor, GitHub Copilot's coding agent, Gemini CLI, Zed, Claude Code and others read it. Keep one file, not one per tool.

## What to write

Replace the examples with facts about your project. The best lines are the ones a tool can't find out by reading the code:

- **Exact commands**, including the fast way to run one test.
- **Rules with a reason behind them**, such as "money is in cents".
- **Things not to touch** without asking.

Leave out what a linter already checks, general advice such as "write clean code", and long descriptions of the code.

Keep it under 200 lines. Every line is read in every session, and long files are followed less well. When a tool makes the same mistake twice, add a line. When a line no longer matters, delete it.

## Larger repositories

Put another `AGENTS.md` in a subfolder, such as `packages/api/AGENTS.md`. Tools use the file closest to the code they are changing.

## If you already have a CLAUDE.md

Claude Code reads `AGENTS.md` only when there is no `CLAUDE.md`. To use both, put this at the top of `CLAUDE.md`, and only Claude-specific notes below it:

```text
@AGENTS.md
```

## It is advice, not protection

A tool can misread or ignore an instruction. Enforce what matters with branch rules, CI checks and limited access, not with a sentence in this file.
