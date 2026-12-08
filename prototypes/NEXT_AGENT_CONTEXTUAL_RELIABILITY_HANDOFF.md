# Next agent handoff — contextual reliability and everyday UX

## Workspace and assignment

Work from `<repo-root>`. Continue the single-user reliability phase with the CX01–CX40 contextual conversation and interactive UI matrix. The previous agent delivered the R-series reliability baseline. Preserve that behavior while making ordinary follow-ups, corrections, and dashboard interactions dependable. Treat the working tree as shared and preserve concurrent edits.

Read in order:

1. `AGENTS.md` and the master handoff, start guide, and checklist in `life-os-codex-handoff/`.
2. `evidence/conversation/single-user-reliability/2026-11-24-reliability-r1/RESULTS.md`, then `results.json`, `raw-evidence.json`, `commands.json`, and the referenced harness and screenshots.
3. `prototypes/SINGLE_USER_RELIABILITY_HANDOFF.md`, then `prototypes/CONTEXTUAL_CONVERSATION_UX_HANDOFF.md`. The latter contains the 40-case matrix, supported-capability expectations, and the two everyday demos.
4. Trace the signed-in flow, beginning with `apps/health-web/public/personal-compose.js` and `tooling/verify-compose-recovery.mjs`. Check the dated evidence and actual checkout before deciding which cases need fixes.

## Baseline to preserve

The historical run `2026-11-24-reliability-r1` recorded **20 PASS, 0 FAIL, 1 BLOCKED** in disposable environments. Its native microphone smoke was blocked by the unavailable English on-device pack. Injected recognition and real Rishi playback were recorded separately. The verifier-timeout scenario was real in the demo, while the successful retry used a synthetic fail-once fixture.

| Historical observation | Result |
|---|---|
| Weight review and cancellation | 7 → 7 rows after cancelling 86.9 kg. A later explicit confirmation changed 7 → 8. |
| Interrupted write and retry | An injected HTTP 503 intercepted the 88.1 kg request before it reached the server. Counts were 8 → 8 → 9 after retry. |
| Duplicate API replay | A separate intentional 88.4 kg request first changed 9 → 10. Replaying that request with the same idempotency key kept 10 → 10 and the harness reported the same entry ID. A subsequent intentional 89.2 kg entry changed 10 → 11. |
| Food and verified preview | Adding 250 ml milk changed meals 1 → 2. The private build and preview cycle kept weights 15 → 15 and meals 2 → 2. These are per-scenario snapshots. |
| Journal reads | Both reported “today’s weight” phrasings agreed with the journal on a day with six readings. Asia/Kolkata fixtures at 23:50 and 00:10 resolved to adjacent dates. Missing meals and weight were distinguished from a failed fetch. |
| Dashboard recovery | Save and reopen preserved the 14-day view. A stale save returned 409 and preserved revision 1. Plan and journal failures kept the previous cards, title, and range. An initial load failure returned to an empty canvas with zero cards. |
| Verifier outage | The normal journal endpoint remained HTTP 200 and the failed build produced no preview notification. |
| Voice | Injected partial and final produced one submitted turn, real local playback, and resumed listening. Mic-off and an ended in-flight voice turn produced no new transcript turn or playback in the tested cases. |

Recorded commands passed: `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (40 files, 367 tests), `pnpm demo:health`, `pnpm verify:personal-stable`, `pnpm verify:personal-private-legos` (9/9), `pnpm verify:phase2-builder` (26/26), `pnpm verify:phase3-registry`, and the Compose recovery harness (6/6). These results belong to the historical run. Record fresh outcomes for the next phase.

## Work in order

1. **Replay the baseline.** Start a fresh disposable demo on an ephemeral port with `LIFE_OS_PERSONAL_DEMO_PORT=0 pnpm demo:personal-adaptive`. Use the printed origin and synthetic login `owner` / `personal-demo-pass`. Set `LIFE_OS_RECOVERY_DEMO_ORIGIN` to the printed origin before running `node tooling/verify-compose-recovery.mjs`. Keep the personal instance on port 4180 outside this handoff.
2. **Start with the reported conversation.** Replay “show last 7 day weight charts” → “i need more graphs” → “make it 30 days” → “add protein too” → “remove that” → “save this as Weekly weight” → reload and reopen. Verify the same metric, date range, and bindings until the user changes them. Resolve clear follow-ups against the visible dashboard. Ask a short question when a reference is ambiguous. Exercise the approved live composer on the key chart and gap cases separately from the local fallback.
3. **Run CX01–CX40.** Implement and verify the core journeys. For capability checks, separately score whether the app handled the gap correctly and whether the requested feature is available. Include the breakfast → protein → source entries and saved view → date change → spending demos. Exercise desktop, 375 px, keyboard and touch.
4. **Strengthen the retry oracle.** The baseline proves a pre-write HTTP failure and same-key API replay. For CX28, inject a lost response after confirming that the server committed the write. Retry through the normal UI. Assert both HTTP success and an identical populated entry ID for a successful replay, and reconcile the row count and values. Verify an intentional subsequent entry still works. Keep these cases separate in the scorecard.
5. **Check boundaries and stop for review.** Keep owner/session rules, write confirmation, PageSpec validation, and private verifier/opt-in intact. Use the existing approved synthetic model transport if needed. Record native input as BLOCKED unless a consenting native test actually produces a transcript. Leave personal activation, new public contracts, mobile, scaling, and badminton implementation outside this handoff.

## Return package

Write a new run under `evidence/conversation/single-user-reliability/<new-run-id>/`. Include `RESULTS.md`, `results.json`, raw observations, exact redacted commands and exit codes, replay harness, and screenshots for both everyday demos, a clarifying choice, a recovery case, and the 375 px UI. For every case state the input turns, resolved intent, before/after view or journal rows, and PASS / FAIL / BLOCKED. Distinguish current capability, correctly handled gaps, simulated faults, live model calls, and real voice playback. Repeat affected repository checks and report any historical drift without rewriting prior evidence.
