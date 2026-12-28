# @life-os/vantage-core: Layer 1, Core

Core is the generic engine of Vantage. A person creates a table, changes it, sets goals, links tables and gets charts built from their own rows. Core knows shapes: tables, fields, rows, goals, calculations, blocks, routines, device ingest and the event bus. It never knows a subject.

Read [governance/data-driven-design.md](../../governance/data-driven-design.md) first. The one rule: **code knows shapes, data knows subjects.**

## What lives here

| Module | Purpose |
|---|---|
| `src/core-events.ts` | In-process event bus: `emitCoreEvent`, `onCoreEvent`, `listRecentCoreEvents` (ring buffer of 100). Shaped so a later outbox table can persist the same records. |
| `src/index.ts` | Barrel. |

The engine modules that still sit in `apps/health-web/src/` (trackers, table goals, routines, goal forecast, device ingest) are Core in behaviour, but they import the health-web store and table query. They move here only when that store and query move with them. Until then they stay where they are, and nothing here may import them.

## The boundary

- `packages/vantage-core/` never imports `apps/personal-assistant/`, `apps/health-web/` or `apps/voyage/`. This is enforced by `tests/core-boundary.test.ts`.
- Core has no dependency on any layer 2 module. Layer 2 depends on Core, never the reverse.
- No module here names a subject word, a table name or a field name. `tests/no-subject-in-generic-code.test.ts` covers `core-events.ts` and must pass with zero exceptions.

## Using it

```ts
import { emitCoreEvent, onCoreEvent } from '@life-os/vantage-core';

const stop = onCoreEvent('entry.created', event => { /* … */ });
emitCoreEvent('entry.created', { table: 'tbl_1', entry: 'row_9' });
stop();
```

Subpath imports also work: `@life-os/vantage-core/core-events` resolves to `src/core-events.ts`.
