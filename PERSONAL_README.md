# Life OS LEGO Platform

Personal-safe source for the Life OS Health application and governed LEGO
platform. The repository contains a local web runtime, persistent PostgreSQL
adapters and bounded evolution interfaces.

**Further development follows** `governance/data-driven-design.md` and
`.cursor/rules/data-driven.mdc`. Code knows shapes. Data knows subjects.
A person creates any table, sets goals, links tables, and gets charts from
stored configuration. Do not hardcode a subject, a formula, or a field name.

External model providers are disabled in this personal build. Health behaviour
does not depend on inference; requests that require an external model fail
closed and use the available local fallback where supported.

## Local checks

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm demo:health
```

Use synthetic fixtures for automated tests and demos. Do not place personal
Health records, secrets or credentials in source control.
