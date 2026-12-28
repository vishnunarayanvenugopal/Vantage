# @life-os/personal-assistant: Layer 2, Assistant and integrations

Layer 2 sits on top of Core (`@life-os/vantage-core`). It holds the adapters that talk to outside services and the helpers that turn their data into Core rows and events. Layer 2 may import Core. Core never imports Layer 2.

## What lives here

| Module | Purpose |
|---|---|
| `src/drive-oauth.ts` | Google Drive OAuth: consent URL, code exchange, token refresh, token encryption, and the Drive file calls. |
| `src/calendar-sync.ts` | Google Calendar and ICS feeds: sources, event listing, free slots. |
| `src/index.ts` | Barrel. |

`apps/health-web/src/drive-oauth.ts` and `apps/health-web/src/calendar-sync.ts` are one-line re-exports of these files. The server and the existing tests import the health-web paths, so those paths must keep working.

## Still in `apps/health-web/src/`, and why

These Layer 2 modules have not moved yet. Each one imports the health-web store, table query or Core engine, and moving them now would make this package depend back on the app:

- `gmail-sync.ts`, `drive-vault.ts`, `drive-backup.ts`: they import `statement-import.ts` and `blocks.ts`. `tests/gmail-sync.test.ts` also mocks the health-web paths of `drive-oauth` and `drive-vault`.
- `expiry-watchdog.ts`, `daily-signals.ts`, `daily-rhythm.ts`, `today-home.ts`: they import `trackers.ts`, `store-adapter.ts`, `table-goals.ts` and `routines.ts`.

They move once those Core modules move into `packages/vantage-core/`.

## The boundary

- `apps/personal-assistant/` may import `@life-os/vantage-core`. It must not import `apps/health-web/` or `apps/voyage/`.
- Nothing in Core imports this package. `tests/core-boundary.test.ts` checks this.
- No subject word in the code. Subjects live in stored data, as described in [governance/data-driven-design.md](../../governance/data-driven-design.md).
