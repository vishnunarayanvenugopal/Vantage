# Vantage — Multi-Laptop Session Handoff & Architecture State

> **To any agent opening this repository on another machine:**
> Read these files first before making any change:
> 1. `AGENTS.md`
> 2. `governance/data-driven-design.md`
> 3. `.cursor/rules/data-driven.mdc`
> 4. `HANDOFF.md` (this file — current state & local restore commands)
> 5. `MOBILE_AND_HOSTING_PLAN.md` (**full step-by-step Phase M2 iOS/Xcode Capacitor plan, App Store compliance checklist, Phase M3 Android plan, and 20-user `$0` out-of-pocket Google AI Ultra `$40/mo` GCP hosting blueprint**)

---

## 1. Core Product Rule (Non-Negotiable)
**Code knows shapes. Stored data knows subjects.**
- Every tracker, calculation, goal, and visual block (`lego`) must be a **100% generic, reusable building block** (`apps/health-web/src/blocks.json` + `apps/health-web/public/legos/*.js`).
- Never hardcode table names, field names, units, formulas, or domain words in generic engine files (`conversation-runtime.ts`, `tool-registry.ts`, `table-settings.ts`, `calculation-run.ts`, `page-spec.ts`, generic legos).
- Guardrail test: `corepack pnpm exec vitest run tests/no-subject-in-generic-code.test.ts` (must always pass; never weaken or add exceptions).
- Intentional isolated exceptions: `food-resolve.ts`, `muscle-load.ts`, `public/legos/regions.js` / `figure-picture.js`.

---

## 2. Completed Workstreams (Dec 2026)

### A. Body Building Dashboard Upgrade (`ui.region-map@1`)
- **Files**: `apps/health-web/src/muscle-load.ts`, `apps/health-web/public/legos/regions.js`, `apps/health-web/public/legos/figure-picture.js`, `apps/health-web/public/figures/genderless-mannequin-3d.jpg`, `apps/health-web/public/personal-compose.css`, `tests/regions-dashboard.test.ts`.
- **Capabilities**:
  - **Genderless 3-View 3D Muscle & Tendon Diagram**: Faceless, genderless silver-slate 3D anatomical mannequin (`Side · Front · Back` + `All 3 views`) with an RGB luminance fiber mask (`#muscle-fiber-mask`) and **Exact muscle** (`spotlight`, default) vs **All volume** (`heatmap`) toggle.
  - 2-column responsive hero workspace (interactive figure + live status badge + swatch legend on left; auto-selected 3-tab inspector `Muscle` / `Strength` / `Balance & sessions` on right).
  - Bodyweight set support (`X reps (BW)` instead of `—` when external load is `0`/blank).
  - Per-muscle `options.muscleTargets` (`Record<string, number>`) validated in `page-spec.ts` & `lego-options.json` and applied consistently to both SVG shapes and table rows.
  - Inline SVG 1RM progression line chart + session-over-session deltas, Front/Back + Push/Pull + Upper/Lower + Quads/Posterior balance bars, clickable synced distribution table rows, and collapsible methodology `<details>`.

### B. Simplified "Calm v2" Behavioral Life UI (100% Reusable Common Legos)
- **Files**: `apps/health-web/public/legos/focus-now.js`, `apps/health-web/public/legos/matrix.js`, `apps/health-web/src/ambition-page.json`, `tooling/save-calm-life-page.mjs`, `tests/focus-now-lego.test.ts`, `tests/ambition-page.test.ts`.
- **Capabilities**:
  - **`ui.focus-now@1`**: Generic single-next-item spotlight lego (works on any table) with quiet group/duration pills, built-in **2-min start** timer, in-memory `Not now →` rotation, and tucked `Later in queue (N)` drawer to eliminate decision overwhelm.
  - **`ui.matrix@1`**: One-tap row-group filter chips + clean humanized detail drawer.
  - **`ambition-page.json`**: Connects `Dreams`, `Goals and projects`, `Milestones`, and `Actions` with calm 28-day show-up rhythm and Shipped Proof (`Evidence`) vault.

### C. Chat Harness, Prompt Prefix Caching, MCP & Real-Time Streaming
- **Files**: `apps/health-web/src/conversation-runtime.ts`, `apps/health-web/src/tool-registry.ts`, `apps/health-web/src/lego-find.ts`, `apps/health-web/src/composer-transport.mjs`, `apps/health-web/src/server.ts`, `tests/chat-harness-streaming-cache.test.ts`.
- **Capabilities**:
  - **Prompt Prefix Caching**: Static instructions + memoized `toolGuide()` placed at byte `0` of system prompt before dynamic date/rows/pending context (~80–90% cache hit rate).
  - **Parallel Pre-Turn SQL**: Replaced 26+ sequential per-tracker SQL `await` calls with `Promise.all`.
  - **`lego.find` Discovery**: Supports `fieldType` and `query` alongside `group`, `draw`, and `source` so chat reliably discovers and composes all common legos into new trackers and dashboards.
  - **MCP Caching**: Path+mtime allowlist cache + TTL-cached `tools/list` schema discovery.
  - **Smooth SSE Streaming**: Immediate `flushHeaders()` + `X-Accel-Buffering: no`, safe mid-escape partial JSON decoding, and `requestAnimationFrame` progressive formatted rendering.

### D. Responsive Multi-Card Dashboards, Modern Common Legos & Fast Loading
- **Files**: `apps/health-web/public/personal-compose.js`, `apps/health-web/public/personal-dashboard.css`, `apps/health-web/public/personal-compose.css`, `apps/health-web/public/tracker-demo.css`, `apps/health-web/public/legos/table.js`, `apps/health-web/public/personal-dashboard.html`, `tests/responsive-dashboards-mobile.test.ts`, `tests/modern-ui-legos-perf.test.ts`.
- **Capabilities**:
  - Fixed multi-card overlap bug on 41-card layouts (`Physique dashboard`): sorts DOM cards by `(placement.row, placement.column)` and enforces `grid-row: auto !important` + `@container` queries when reflowing on narrow/mobile viewports.
  - Upgraded common `ui.table@1` (`table.js`) with click-to-sort column headers (`aria-sort`) and instant search filter (`>= 6` rows).
  - Parallel `<link rel="modulepreload">` hints on `/personal-dashboard` for fast boot.

### E. Phase M1 — Mobile-Ready Web, Auth, App Store `5.1.1(v)` Compliance & Zero-Token Eval Gate
- **Files**: `apps/health-web/src/server.ts`, `apps/health-web/src/trackers.ts`, `apps/health-web/public/mobile-offline-queue.js`, `apps/health-web/public/sw.js`, `tooling/eval-phase-m1.mjs`, `tests/phase-m1-mobile-auth.test.ts`, `tests/phase-m1-mobile-viewport.test.ts`.
- **Capabilities**:
  - 30-day `/api/v1/login` Bearer tokens, HTTPS `X-Forwarded-Proto` + native `capacitor://localhost` origin support, strict cookie CSRF protection, `DELETE /api/v1/account` complete workspace erasure, Linux/Cloud `/api/speech` fallback, canonical JSONB `retryKey` idempotency, `>= 44px` mobile tap targets, and offline mutation queue.

---

## 3. Next Planned Roadmap (Ready to Execute)

1. **Phase M2 — iOS Native App (Capacitor, App Store Compliant)**:
   - Replace the old Google Sheets prototype in `ios/Vantage` with a Capacitor iOS project bundling the shared web UI shell (avoids Apple Guideline 4.2 rejection).
   - Add iOS Keychain (`WhenUnlockedThisDeviceOnly`) Bearer token storage + Face ID lock, native voice STT/TTS, offline queue bridge, Siri Shortcut / Quick-Log Widget, third-party AI opt-in sheet (`5.1.2(i)`), and HealthKit generic `{ source, day, value, unit }` daily sync mapped via user-approved `table_settings`.
2. **Phase M3 — Android Native App (Capacitor)**:
   - `npx cap add android` reusing 90%+ of UI/logic; add Android Keystore + Health Connect bridge.
3. **20-User Zero-Out-of-Pocket Cloud Hosting (Google AI Ultra $40/mo GCP Credit)**:
   - Deploy on GCP (`e2-small`/`e2-medium` in `asia-south1` Mumbai with Caddy HTTPS + local Postgres, or Cloud Run) inside the $40/mo Google Developer Program credit (`$35/mo` budget alert).
   - Add model-free starter/table/dashboard picker UI + multi-user account provisioning CLI so 20 users can run with zero LLM cost (or optional paid Gemini Flash API inside remaining credit).

---

## 4. Setup & Commands on a New Laptop

```bash
# 1. Install dependencies (Node >= 22)
corepack pnpm install

# 2. Run the Zero-Token Release Evaluation Gate (runs DB tests sequentially, 0 LLM tokens)
node tooling/eval-phase-m1.mjs

# 3. Initialize local personal Postgres + credentials on a new Mac (first time only)
corepack pnpm personal:setup

# 4. (Optional) Restore your full trackers, entries & dashboards snapshot
node tooling/restore-personal-snapshot.mjs
# (Later, when ready to clean up the temporary snapshot from git: `git rm -r snapshots/ tooling/restore-personal-snapshot.mjs`)

# 5. Build and activate local personal server on http://127.0.0.1:4180/
corepack pnpm personal:release
corepack pnpm personal:autostart <64-hex-release-id-printed-above>
```
