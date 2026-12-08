# Life OS contextual UX release-gate correction

Work from `<repo-root>`. Correct and replay the evidence gaps found in `2026-11-24-cx-r1`. Preserve the shared working tree and existing release. Fix product behavior where an exact replay fails, then re-run the affected case. This is a single-user reliability review using disposable synthetic data.

## Read first

1. `AGENTS.md` and the referenced master handoff and companion files.
2. `prototypes/CONTEXTUAL_CONVERSATION_UX_HANDOFF.md` for the original CX01–CX40 acceptance criteria.
3. `evidence/conversation/single-user-reliability/2026-11-24-cx-r1/RESULTS.md`, `results.json`, `commands.json`, and `harness/run-cx.mjs`. Preserve this historical run.
4. `tooling/verify-compose-recovery.mjs` for the existing browser regression checks.

## Required correction cases

| Case | Replay | Required evidence |
|---|---|---|
| CX01 and CX04 | “show last 7 day weight charts” → “i need more graphs” → “make it 30 days” | Compare the actual PageSpec, request/response date windows, and rendered date labels. Prove one coverage chart is added, existing cards and bindings survive, and the 30-day query actually covers 30 dates. Confirm the seven-day rolling calculation keeps its meaning and missing dates remain gaps. Check the irrelevant raw-observation warning with the approved live composer as availability permits. |
| CX07 | Start with a chart that has room to grow, select it, say “make it bigger,” then repeat at the size limit. | Identify the real selected component from the fixture. Capture before/after component ID, span, and rendered dimensions. Verify the same chart grows, other cards remain present, and placements stay valid. At the limit, require explicit feedback and no unintended layout mutation. A reply containing “bigger” does not pass the resize assertion. |
| CX10 and CX23 | Weight with amount and unit → “actually yesterday.” Repeat for “I had milk this morning” → “250 ml” → “actually yesterday.” | Freeze a synthetic date and timezone. Verify the proposed local date changes by one day while the amount and unit stay the same. For each journey, prove zero writes while reviewing or cancelling, then one write on repeat and explicit confirmation. Read the saved row and match its date and payload to the review. |
| CX20 | Send an injected contextual voice turn, hold its asynchronous response at a controlled gate, stop the microphone, then release the response. | Prove the request was in flight before stopping. Assert zero playback starts after stop, the conversational input returns, and recognition does not restart on late completion. Check a new explicit mic start separately. Label injected input and native playback separately. A native microphone result requires a real transcript from a consenting test. |
| CX28 | Commit a synthetic journal write, drop its response, retry in the normal UI, then intentionally submit a distinct entry. | Assert initial server success and a populated entry ID. The retry must return HTTP 200 with the same populated ID. Verify row counts at baseline, after commit, after retry, and after the intentional new entry. Require a new ID and exactly one extra row for that final step. |

Replay the full CX matrix after correcting the focused cases, or explicitly mark any remaining cases NOT RUN with the reason. Where earlier cases assert only reply text, add state or request assertions where needed, especially for wrong data, unintended writes, wrong saves, or stale state. Distinguish implemented behavior, supported fallback for missing capabilities, and blocked environment checks. Avoid counting a skipped requirement as passed.

## Run and report

Start a fresh demo with `LIFE_OS_PERSONAL_DEMO_PORT=0 pnpm demo:personal-adaptive`. Use the printed origin and the synthetic demo login. Set `LIFE_OS_RECOVERY_DEMO_ORIGIN` to that origin and run `node tooling/verify-compose-recovery.mjs`. Keep the approved model transport and credentials out of evidence. Use port 4180 only as the reference for the existing personal release. This handoff does not authorize activation or personal-data testing.

Run `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm demo:health`, and the affected personal verifiers. Put the new report under `evidence/conversation/single-user-reliability/<new-run-id>/` with a runnable harness, per-case PASS / FAIL / BLOCKED / NOT RUN, actual exits, date and binding comparisons, record counts and IDs, and screenshots of resize, corrected entry review, and the dashboard after range change. Include the candidate source and working tree state.

Return a release recommendation with native voice status reported separately. Stop for review before any personal activation or work on mobile, multi-user scaling, or user-defined tools.
