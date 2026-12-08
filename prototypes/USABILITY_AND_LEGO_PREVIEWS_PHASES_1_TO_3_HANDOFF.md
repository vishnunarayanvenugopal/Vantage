# Life OS handoff — usability through faster private LEGO previews

## Assignment

Deliver a single-user journey that goes **ask → clarify → see a useful view → interact → revise → save**. When a request needs a missing LEGO, show what can be composed now, track the real build in chat, and notify the user when a verified private preview is ready. Complete only the three product phases below. The product phase numbers in this handoff are separate from the earlier numbered engineering gates.

Keep the protected header and account controls. Use one synthetic signed-in profile and separate disposable data for implementation and testing. Keep the pinned personal release on port 4180 outside the experiment. Hosted model procurement, multi-user rollout, common catalogue promotion, mobile apps, and public launch are later work.

## Read and baseline

1. Read `AGENTS.md`, the master handoff and its two companion files under `life-os-codex-handoff/`.
2. Read `prototypes/{LIFE_OS_PRODUCT_ROADMAP,LIFE_OS_USER_GUIDE,PERSONAL_DATA_CONVERSATION_RELEASE_REVIEW,CONVERSATION_WORKSPACE_IMPLEMENTATION}.md`. Inspect the previous results under `evidence/conversation/voice-evaluation/2026-11-24-voice-e2e-r1/`. Previous native playback worked. Native microphone recognition was blocked by language-pack setup, even though injected recognition passed.
3. Trace the signed-in flow in `apps/health-web/public/{personal-dashboard,personal-compose,personal-speech,personal-conversation-data}.js`, the personal/adaptive routes in `apps/health-web/src/server.ts`, and `apps/health-web/src/{composer-agent,page-spec,adaptive-data,personal-adaptive,personal-private-legos}.ts`. Trace the approved build worker, verifier and registry through `apps/{agent-runtime,phase2-builder,registry}/`. Reuse the current job authority and reason about which states are internal versus user-facing.
4. Run `LIFE_OS_PERSONAL_DEMO_PORT=4202 pnpm demo:personal-adaptive` on a free port. For authorized synthetic inference, use the existing model transport configuration. Do not print its arguments or credentials. Note model/fallback, latency, and the baseline behavior before editing.

## Phase 1 — Dependable and friendly voice/chat

- Preserve conversational view actions and confirmations inside the existing dock. Make amount/date/unit clarifications continue the same request. Short follow-ups such as “yesterday”, “86.9 kg”, “add that too”, or “never mind” should resolve against bounded, purpose-specific context. Reset abandoned or superseded actions.
- Keep instant greetings and deterministic reads/arithmetic local. Use the existing model for hard interpretation and composition. A short message alone is no reason to switch models or bypass a confirmation. If proposing a smaller model, evaluate separately with synthetic inputs and record when the request escalates.
- Verify partial transcript, one finalized submit per utterance, pause, spoken playback with the selected local voice, and capture resumption. Give visible status for listening, thinking, speaking, blocked microphone, and timeout. Keep typed input and optional spoken replies usable when mic setup fails. Use generated audio or a consenting tester reading synthetic prompts.
- Give immediate genuine acknowledgement for longer requests. Distinguish processing, confirmation needed, success and failure. Keep timeouts recoverable and avoid sending a repeated write on retry. Provide a brief, conversational next step.

**Demo:** “Log my weight today” → amount clarification → review and confirmation → “Show my seven-day trend.” Show zero writes before confirmation, one after, and cancellation behavior. Native input, native playback, injected voice events and typed chat must be scored separately. Do not report a native voice PASS if the recognition pack remains blocked.

## Phase 2 — Faster, richer dashboards

- Start with existing registered LEGOs. Improve useful controls such as date range, chart-point inspection, keyboard/touch drill-down, comparisons, responsive placement and clear empty states. Prefer one reusable working interaction and one richer chart composition over several superficial widgets. Keep the model inside validated PageSpec and binding choices.
- Keep the current view interactive while planning. Show the actual stage, such as “Planning the layout”, “Loading journal data”, and “Preview ready”. Where supported, reveal already-validated components as data becomes available. Never display a fabricated percentage or claim data has loaded when it has not.
- Support conversational add/remove/rearrange, save/reopen and restore. Preserve existing data bindings on additive changes unless the user requests a replacement. Distinguish missing, true zero, stale and failed retrieval. Avoid layout jumps and respect reduced motion.
- Measure time to first acknowledgement, first useful view, full render, and revision. Separate model time from validation, queries and renderer. Report sample size, failures, and before/after median and spread. Improve observed bottlenecks without reducing validation or correctness.

**Demo:** Ask for a weight and energy dashboard, use a real per-view interaction, revise by chat, save it, reload, reopen, and restore a prior version. Include desktop and 375 px evidence, keyboard use, a missing-data case and a slow/failing model case. Rejected plans leave the previous working view usable.

## Phase 3 — Faster private previews for missing LEGOs

- Classify the request as existing composition, a bounded declarative variation, an approved executable recipe, or an unsupported/approval-gated gap. Reuse an eligible version before starting a build. Use an existing trusted descriptor/schema path for declarative variants. A new public descriptor field, permission or kernel capability requires its own review.
- Return a useful partial PageSpec and plain-language gap in the conversation. Example: “I can show the rolling trend now. A separate daily weigh-in chart needs a verified LEGO.” Start from the approved private raw-weight recipe if still available in the checkout.
- Use the existing durable runner and verifier for executable candidates. Report real statuses such as queued, checking, ready for preview, cancelled or failed. Deduplicate requests. Failure or verifier outage leaves the current dashboard usable. Never run generated code in the active personal process or use personal records in the builder.
- Notify only the requester once signed evidence and disabled availability are valid. Enable only on explicit opt-in. Show preview and rollback in chat. Confirm repeat requests reuse the available artifact. Shared promotion and changes to the common kernel are outside this handoff.

**Demo:** Ask for an approved missing capability → useful partial view → private build with real lifecycle → verified notification → preview → opt-in → turn off and restore. Exercise cancellation, verifier outage, retry/deduplication, and an unsupported gap. Capture artifact/manifest references and the owner-scoped notification. A browser-only mock is not proof of the worker path.

## Guardrails

- Work against disposable synthetic fixtures. Keep owner/session authorization, capability boundaries, write review, provider rules, and opt-in intact. The current authorization covers synthetic model testing through the existing allocation. Keep personal record values out of model prompts and builder sessions.
- Record actual results before making performance or readiness claims. Preserve historical evidence. A release candidate can be prepared separately, but this handoff does not authorize activation on port 4180.

## Return

Run the relevant focused checks plus `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm demo:health`, `pnpm verify:personal-stable`, `pnpm verify:personal-private-legos`, and the affected Phase 2/registry verifiers.

Write a new report under `evidence/conversation/usability-lego-previews/<run-id>/` with `RESULTS.md`, `results.json`, command logs, screenshots/video and replay instructions. For each phase include what changed, why it helps, the runnable user demo, baseline/final timings, and actual PASS/FAIL/BLOCKED by case. Identify native versus simulated voice and live versus fallback model use. Include negative results and the next approval gate. Update the getting-started guide for any user-visible behavior that changed. Stop after Phase 3 for review.
