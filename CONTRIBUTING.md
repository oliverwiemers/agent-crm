# Contributing

## Setup

acrm needs Node.js 22.18 or newer and git. It has no runtime dependencies and nothing to build. The development tools (TypeScript, the Node type definitions, fast-check) are installed from the lock file:

```
git clone https://github.com/oliverwiemers/agent-crm.git agent-crm
cd agent-crm
npm ci
```

## Tests

```
npm test
npm run typecheck
```

Both must pass, with clean output, before a change is merged. CI runs them on Node 22, 24 and 26, on Linux and macOS. To run one file: `node --disable-warning=ExperimentalWarning --test test/<file>.ts`.

Tests never touch the real home directory or the network: each one uses a temporary `ACRM_HOME` and `HOME`, a fake clock, seeded ids and a fake `fetch`.

## Rules

- No runtime dependencies. Nothing in `src/` or `bin/` may import from `node_modules`. Development dependencies are for contributors only.
- TypeScript is run directly by Node, so only erasable syntax is allowed: no enums, no parameter properties, no namespaces. Relative imports end in `.ts`; types are imported with `import type`.
- New behavior needs an invariant or a test. If it touches the audit log, the send path or the permission model, it needs a test that tries to break it, not only one that shows it working. The invariants are listed in section 10 of `docs/superpowers/specs/2026-12-09-agent-crm-design.md`.
- Every command prints exactly one JSON object, and every error has a `hint` that names the next command to run.
- A document that shows a command is checked by `test/docs.test.ts`: the command must exist and use only flags it declares. Change a command and its documents in the same commit.
