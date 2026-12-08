# Life OS single-user conversation workspace

Review `prototypes/conversation/index.html`, `workspace.css`, and `workspace.js` first. From the repository root, start `python3 -m http.server 4191 --bind 127.0.0.1 --directory prototypes/conversation` and open http://127.0.0.1:4191/. Try a suggested prompt, “Add energy to this dashboard”, “Save this as Weekly check-in”, and “Open Weekly check-in”. Scroll up in the glass dock to find earlier messages. Try the mic and watch the sample transcript appear in chunks and send after a simulated pause. Play another sample without leaving voice mode, then stop to return to chat. The prototype uses in-memory fixtures and simulated session controls.

## Outcome and scope

Deliver one signed-in user journey on `/personal-dashboard`: talk or type, receive a real model response, render a validated dashboard in place, revise it conversationally, save and reopen it by name, and confirm food, water and weight entries. Support follow-up requests such as “add my calorie trend”, “show the dashboard I saved yesterday”, “I drank 250 ml of milk”, and “how much of today's calorie target is left?”.

Use one local instance, one active capture session, and one ordered conversation request at a time. Keep server-derived owner/workspace, conversation IDs, per-utterance IDs, view revisions and adapter interfaces so the next step can partition work by owner and conversation. Defer multi-user onboarding, worker fleets, infrastructure scaling, external connectors and spoken replies. Run development and acceptance against a disposable runtime with seeded data. Keep the active personal release pinned through the evidence review. The next agent should prepare a release candidate and an activation/rollback runbook under the existing release rules.

## Read and verify first

1. Read `AGENTS.md` and all three documents under `life-os-codex-handoff/`. Then run the prototype and check the chat and voice behavior.
2. Trace the personal UI and trusted shell in `apps/health-web/public/personal-dashboard.*` and `personal-compose.*`. Inspect the **personal-mode** branch of `apps/health-web/src/server.ts` separately from the demo routes.
3. Trace `apps/health-web/src/{composer-agent,page-spec,personal-adaptive,personal-private-legos,personal-runtime}.ts`, `apps/builder/src/command-provider.ts`, and the existing personal release and backup scripts. Record which routes, tools, policies, and data adapters are available today. Reuse the active authority for each operation.
4. Run the existing `pnpm demo:personal-adaptive` and `pnpm verify:personal-stable` as a baseline. Check the configured model transport with a synthetic prompt and record the exact provider outcome. The current prototype's responses and mic are fixtures.

## Implementation

### 1. Signed-in workspace and two input modes

Port the prototype's bottom dock into the personal workspace. Keep the Life OS brand, profile settings and session controls in the trusted shell. Keep the dashboard rendered behind both modes. Use the same history panel with the latest three messages in the default viewing area, scrollback to older messages, a clear top fading into darker glass at the bottom, and bounded scrolling for long messages. Keep the dock pinned within the viewport, with the mic on the right in text mode and centered at the bottom in voice mode. Preserve a typed draft when switching modes. Preserve the scroll position when the user is reading earlier messages.

### 2. Real voice processing

Define a speech adapter with start, partial transcript, final utterance, stop and error events. Start with a local speech-processing path if available and record the engine and model actually tested on the laptop. Review data flow before using a remote speech service. Probe capture support and surface permission denial, device loss and transcription errors in the dock. Keep typed chat available.

Request mic access on click. Reflect actual capture and processing status. Show partial text in a bounded scrolling panel and replace it when the recognizer corrects a phrase. Use configurable end-of-speech timing with speech onset detection. Ignore silence-only results. After a natural pause, enqueue exactly one final transcript with an utterance ID, show that turn in history and keep the mic listening. Keep the next utterance ordered if inference for the preceding one is still running. Stop releases all audio tracks and cancels an unsent utterance. Apply the same cleanup on sign-out, session expiry, navigation and capture errors. Keep raw audio transient by default and document what transcript data is retained or sent.

### 3. Real model through the existing harness

Feed typed and finalized voice turns through one server-owned conversation path. Reuse the configured `configured-model` transport where authorized for synthetic requests. Show provider/model, outcome and measured latency from the actual run. Surface provider outage or timeout and provide a retry; label synthetic responses when used for tests.

Give the model a compact catalogue of available data and UI LEGOs, schema/types, allowed aggregations, the active preview revision and synthetic examples. Keep transport credentials, database access and personal record values out of the external model context for this evaluation. Return structured intents for conversation, clarification, read, compose/revise, save/reopen, staged record proposal or missing capability. Validate on the server against the current catalogue and session before dispatch. Compute data and arithmetic through trusted capabilities and bind results locally. Render approved LEGO types through the existing PageSpec renderer. The model selects and arranges components, bindings and presentation through PageSpec. It has no authority over executable browser code, session controls, owner scope or release policy.

### 4. Views and personal records

Reuse owner-scoped proposal and view storage. Keep preview, saved revision and active dashboard distinct. Let the user revise a preview, approve saving under a name, reopen after reload and roll back to a previous revision. Bind mutations to the current proposal/revision and handle stale updates and ambiguous names explicitly.

For weight, food and water, resolve the normalized amount, unit, food match, date and timezone using existing typed capabilities. Ask for missing or ambiguous fields. Show a proposed record in chat and apply it only after explicit confirmation. Consume a scoped idempotency key once so retries create one entry. Auto-sending speech submits the message for interpretation. Use read-only tools for history and energy summaries. Display logged intake and configured remaining energy from trusted arithmetic, with an explicit unavailable state when there is no target.

### 5. Missing LEGO and release

Look up existing enabled and available LEGOs before requesting a build. Use only a previously approved recipe for the demo, with the current private raw-weight path as the first candidate if the checkout supports it. Reuse the existing durable runner, constrained sandbox, independent verifier and private registry. Notify the requester after signed evidence and registration pass. Keep availability disabled until explicit opt-in and preview. Show how to turn the LEGO off and restore the prior view. Report other gaps for review. Review new public contracts, permissions and release authority under the repository rules when a needed capability is missing. Keep the renderer release and view revision rollback procedures separate.

## Acceptance and evidence

| Demo | Pass condition |
| --- | --- |
| Live chat | A synthetic signed-in user gets a real model response with provider, model, outcome and measured latency. A provider failure is visible and typed chat remains usable after a retry. |
| Live voice | The tester speaks two utterances in one mic session. Partial text appears, each pause sends exactly once, and the mic stays enabled between utterances. Stop releases audio tracks, cancels unsent speech and restores chat. Permission denial and silence-only input are exercised separately. |
| Immersive layout | Desktop and 375 px captures show the dashboard behind the fixed glass dock in both modes. Scroll up to older messages, type a long message, and switch modes without losing the draft or overflowing the viewport. |
| Dynamic dashboard | Ask for seven days of weight data. Show the actual validated PageSpec with model-selected LEGOs. Ask to add energy or another supported component, preserve the original chart, save as “Weekly check-in”, reload and reopen by name. Show a rejected shell edit or unsupported component. |
| Confirmed records | Speak or type a weight, food and water entry. Confirm each in chat and verify the expected domain rows and totals. Cancel another entry and replay a confirmation. Cancellation writes zero records and replay creates zero duplicates. Verify a missing target stays unavailable. |
| Governed gap | Request an approved missing LEGO, see the job and signed verification evidence, get a private preview-ready notification, opt in, and turn it off again. An unsupported gap or verifier failure produces no enablement. |
| Personal release candidate | Run the signed-in journey on an isolated candidate using synthetic records. Show the stable release pin and existing domain data are preserved. Document the real activation and rollback commands, capture a rehearsed restore/rollback result, and record approval status. |

Deliver a runnable demo command, source list, reproducible prompts, sanitized turn and tool traces, screenshots, command exit codes, and a case-by-case results table under a new evidence folder. Distinguish real microphone, model, persistence and build evidence from simulated or blocked cases. Run `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm demo:health`, `pnpm demo:personal-adaptive`, and the relevant personal, verifier and release checks. Record any historical evidence mismatch without changing the baseline. A demo with mocked speech or model output does not establish the corresponding live gate.
