# Single-user conversation workspace verification

## Disposable demo

Run `LIFE_OS_PERSONAL_DEMO_PORT=4194 pnpm demo:personal-adaptive` from the repository root and open `http://127.0.0.1:4194/personal-dashboard#compose`. Use the synthetic login printed by the command. Stop the demo with Ctrl+C to remove its disposable database. The demo can use the existing `LIFE_OS_COMPOSER_COMMAND_JSON`, `LIFE_OS_COMPOSER_MODEL` and `LIFE_OS_COMPOSER_TIMEOUT_MS` settings for authorized synthetic model calls.

1. Ask for a seven-day weight chart. Add logged energy, save it as “Weekly check-in”, reload and enter “Open Weekly check-in”.
2. Enter “Log my weight as 82.4 kg today” and close the review dialog. Repeat and approve. Enter “I drank 250 ml milk” and review and approve it.
3. Ask “How many calories have I eaten today?” The app reads the trusted daily summary locally, and explicitly displays a missing calorie target.
4. On a supported browser with an installed English on-device recognition pack, open the mic. Speak two requests with a pause between them. Check that partial text appears, each request is submitted once, and the second uses the same capture session. Stop midway through a third request and check that it is discarded. Test denial and re-enable separately.

## Gate results

| Area | Result |
| --- | --- |
| Signed-in layout, save and reopen | Playwright passed at 1280 px and 375 px. The browser used the disposable runtime with local fallback. The existing weight chart and newly added energy card both survived reload. |
| Native microphone and transcription | Implemented using the browser's on-device recognition API. A headless browser crashed during the native capability probe. A successful real microphone capture remains unverified. |
| Voice event and UI integration | Simulated browser recognition events passed at both widths. Two utterances used one session, and partial text, teardown and typed-draft preservation were observed. Adapter checks covered interim-only, distinct final turns, cancellation and unsupported browsers. |
| Configured live model | A synthetic chat call through the configured route failed after 90,031 ms. The two configured planner calls returned labelled local fallback after 89,302 ms (transport failed) and 90,004 ms (transport deadline). Provider success and model-selected composition remain unverified. |
| Records | Disposable browser verified weight and milk confirmation, cancellation with zero writes, and calorie summary. Replaying an identical Food submission with the same idempotency key returned the same entry and added one row in total. Water is absent from the approved Food catalogue and grammar and is reported as a capability gap. |
| Private LEGO | `pnpm verify:personal-private-legos` passed 9/9 database/runtime scenarios including verified disabled registration, requester notification, opt-in and rollback. This run did not repeat the entire build flow in a browser. |
| Stable runtime | `pnpm verify:personal-stable` passed. No active release switch or migration was run. |

Screenshots are under `output/playwright/conversation/` with the prefixes `signed-in-preview-` and `signed-in-voice-events-`. The latter use injected speech events.

Build, lint, typecheck and `pnpm demo:health` exited 0. `pnpm test` passed 366 tests across 39 files. The focused Composer suite passed 9/9. Candidate `19a2d69f7814ed1a48867091fe127b454b3531b97b656e6c54ba8c52deb8eef8` passed `run.mjs --check`. The separate stable server returned HTTP 200 and retained its release pin.

## Release review

Build a local candidate using `pnpm personal:release` and retain the printed release directory. Run its `run.mjs --check` to verify asset integrity. The operator should record the current active release ID, confirm backup/restore and evidence, and use `pnpm personal:autostart <candidate-id>` only after release review. The same command with the previous release ID restores the prior renderer. The existing Compose activation controls handle dashboard revision rollback separately. The live activation/rollback rehearsal is outstanding.

The overall gate is **conditional**. Complete real microphone verification and restore the configured model route before calling the end-to-end experience proven. Submit water as an explicit capability proposal. The speech module can be swapped for another on-device engine, and model inference, view validation and owner-scoped write capabilities retain their existing interfaces.

## Conversation canvas follow-up

Run `LIFE_OS_PERSONAL_DEMO_PORT=4196 pnpm demo:personal-adaptive` for the updated canvas. Sign in and open `/personal-dashboard#compose`. The standard dashboard and the built-in Classic workspace can be reopened from Saved views. Clear canvas removes the current preview and leaves pinned and saved views available.

Playwright verified blank start, build, add and remove the energy card, clear, reopen a saved revision, and return to Classic workspace at 1280 px and 375 px. The desktop run observed card enter and exit transitions. The mobile run used reduced motion and verified the same state changes with animation disabled. A separate browser fixture exercised the optional English speech setup action. No real language pack install or live model success was established in this follow-up.

Screenshots are under `output/playwright/conversation/` with the prefixes `canvas-empty-` and `canvas-populated-`.

## Visual polish and live model recheck

The synthetic demo on port 4197 loaded the existing external model transport settings. A live `configured-model` greeting returned HTTP 200 in 4,739 ms. A direct synthetic dashboard request returned HTTP 200 in 3,597 ms with `fallback: false`. A Playwright request on the signed-in canvas returned five validated components from the same model in 11,300 ms with `fallback: false`. The resulting view was saved as “Weekly review demo” and reopened after reload.

The renderer now gives headings, trend, metric, table, bar, and form LEGOs distinct styles. Chart markers update the value and date readout via keyboard or pointer. Missing observations break the plotted line, and missing metric values stay unavailable. Playwright verified chart interaction, table contrast, and 375 px layout. The updated captures are `polished-live-1280.png` and `polished-live-375.png` under `output/playwright/conversation/`.

Build, lint, typecheck, the Health demo and all 366 tests passed. This follow-up used the disposable dataset. The active personal release pin stayed in place.

## Conversation-only dashboard actions and spoken replies

From the signed-in conversation canvas, ask for a view, then say or type “Save this view”. Life OS asks for a name. Reply with the name, then try “What views are saved?” or “Open [name]”. “Open Classic workspace”, “Open standard dashboard”, “Clear canvas”, “Use [name] as my dashboard”, and “Restore previous revision of [name]” use the existing view and preview boundaries. The canvas no longer has a save toolbar, a saved-view picker, or example buttons.

Voice mode pauses listening after a finalized utterance while it processes the request and plays the response. The reply is also shown in chat. Playback selects a local English voice and listening resumes after the reply. Stop cancels playback and prevents the current voice session from starting recognition again.

- A four-turn Playwright scenario used injected speech input and playback events, with live configured model for greeting and dashboard planning. It verified partial text, a 5,125 ms plan with no fallback, chart rendering, the spoken naming prompt, save and reopen, capture pause, stop and mobile rendering.
- A separate test injected the recognized utterance, received a live configured model reply, and used the real browser speech synthesis adapter with a local English voice. Both native playback and resuming the capture flow passed.
- A native recognition run used a generated greeting as a fake audio device. Chromium advertised a downloadable English pack, but setup did not finish within the test window. A second installed Chrome launch closed before setup. Microphone-to-recognizer audio remains unverified.

The demo stayed isolated from the pinned personal release. Screenshots are `voice-reply-1280.png` and `voice-chat-only-375.png` under `output/playwright/conversation/`.
