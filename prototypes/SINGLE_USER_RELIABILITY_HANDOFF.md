# Life OS single-user reliability handoff

## Assignment

Make the signed-in journal dependable for one person through everyday use and recoverable failures. Deliver the daily reliability phase on a disposable personal demo. The next product phase is user-defined tools, with a badminton tracker as its proof. Stop after the reliability evidence and recommendations for that phase.

## Read in order

1. Read `AGENTS.md` and the master handoff, start guide, and phase checklist under `life-os-codex-handoff/`. Use the current single-user scope and preserve the earlier phase evidence.
2. Read `evidence/conversation/usability-lego-previews/2026-11-24-usability-r1/RESULTS.md` and its case records. The 36 passes include simulated speech recognition with real playback. Native input was blocked. Model timing and UI acknowledgement were measured separately.
3. Read `prototypes/LIFE_OS_USER_GUIDE.md` and `tooling/verify-compose-recovery.mjs`. Follow the browser code in `apps/health-web/public/personal-{compose,dashboard,conversation-data,speech}.js` and the existing personal data, adaptive view, and private preview routes. Trace capabilities with the repository graph before changing a flow.
4. Run `LIFE_OS_PERSONAL_DEMO_PORT=0 pnpm demo:personal-adaptive` from the repository root. Open the printed URL with `#compose` and sign in as `owner` / `personal-demo-pass`. In another terminal set `LIFE_OS_RECOVERY_DEMO_ORIGIN` to that printed origin (scheme, host and port, without its path), then run `node tooling/verify-compose-recovery.mjs`. Use a fresh disposable instance and a separate browser profile from the owner’s personal session.

## Acceptance checks

Use [the contextual conversation and interactive UI replay matrix](CONTEXTUAL_CONVERSATION_UX_HANDOFF.md) for the conversation and UI portion of this phase.

| Journey | Demonstrate | Failure and recovery |
|---|---|---|
| Log and confirm | Log a weight with a date and unit follow-up. Log food with a quantity. Compare journal rows before and after each confirmation. | Cancel one proposal and prove zero writes. Replay a duplicate click or retry after an interrupted response and prove exactly one record for the intended entry. A subsequent intentional entry must still work. |
| Ask and verify | Replay both earlier “is today’s weight logged?” phrasings. Reconcile each reply with the same journal rows, including multiple same-day readings. | Cover yesterday near a timezone boundary, a truly unlogged day, and a journal request failure. Keep reads local and distinguish missing records from a failed request. |
| Build, save and reopen | Generate a dashboard over registered capabilities, change the range, save and reopen after page reload. Verify the saved layout and range against what was shown. | Inject a planning failure and a post-plan journal failure separately. Recheck failed initial load, previous-view recovery, save-token renewal, and a revision conflict that must not silently overwrite an existing revision. Exercise a quick range change followed by a chat save. |
| Private preview | Open an existing verified private preview via explicit opt-in and turn it off. | Exercise one real verifier failure and confirm the regular journal remains usable. Label any simulated retry fault separately. |
| Voice | Replay injected transcript and pause/resume with a typed fallback. Verify silence when mic is off, including a reply still in flight when the user ends the session. | If an on-device language pack and a consenting tester are available, run a native smoke with spoken synthetic inputs. Record the real transcript and outcome separately from injected recognition and playback. |
| Continue a conversation | Replay “show last 7 day weight charts” → “i need more graphs” → “make it 30 days” → “save this as Weekly weight”. Verify the active domain, date window, and bindings at each step. Cover “add protein too”, “remove that”, and a switch to spending. | A blank canvas asks for a subject. With two plausible references, ask one focused question. A repeated additive request should avoid duplicates. A failed edit leaves the working view as the target for the next turn. Check that a missing LEGO explanation never claims the journal has no records. |

Use the last successful view and explicit pending action as the primary context for follow-ups. Resolve references like “it”, “that”, “more”, and “same period” before picking general chat, a journal read, or a layout edit. Keep contextual state scoped to the signed-in session and reset it on sign-out. If the planner needs context, pass only the supported spec and resolved intent through the existing contract. Keep journal values and full transcript out of external prompts. Include exact user wording, paraphrases, unrelated topic switches, failed intervening turns and reopen-after-refresh cases in the regression matrix.

Check the initial “weight charts” turn with the approved live composer as well as the local planner. A rolling chart request should not report a raw-data gap unless the user actually asked for individual readings or the requested comparison genuinely needs them. Validate that an additive edit preserves prior cards and bindings and that an explicit topic switch does not inherit the old dataset.

Prioritize reproduced defects that affect wrong answers, duplicate writes, lost work, or failed recovery. Keep the current PageSpec and owner/session authority. Existing read and write capabilities should be reused. Any public contract, permission, kernel or release-authority change goes to the existing review path. Use synthetic fixtures and the already approved model transport only if needed for a specific test. Keep the approved model command, credentials, and personal records out of evidence. This handoff covers the disposable demo and test artifacts. Port 4180 activation is a separate owner-reviewed release.

## Return package

- Run `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm demo:health`, `pnpm verify:personal-stable`, and `pnpm verify:personal-private-legos`. Run affected worker or registry verifiers if the work touches those paths.
- Write a new results report under `evidence/conversation/single-user-reliability/<run-id>/`. Include original defect, fix, command exit codes, case-by-case PASS/FAIL/BLOCKED, before/after write counts, proof of the restored view, and desktop plus narrow viewport screenshots when the UI changes. Attach reproducible commands and record whether a model was used.
- Recommend a gate for the next product phase. The proposed demo is a user creating a badminton match tracker through chat with date, partner, result, a form, history and win-rate view. The subsequent phase should test a compatible scoring change that preserves old entries and a reusable template containing only definitions. Keep that work outside this reliability implementation.
