# Life OS product roadmap

Life OS should feel like one conversation that changes the workspace as you go. Start with a dependable loop for one person. Expand the catalogue and rollout mechanism next, then prove that the same experience is safe across accounts. Treat the mobile stores as distribution after those foundations are tested.

| Sequence | What to build | Demo and decision gate |
| --- | --- | --- |
| 1. Voice and chat quality | Verify native mic input, pause detection, selected playback voice, recovery, contextual follow-ups, fast greetings, and explicit confirmation for writes. Keep typed and voice turns on the same consent-aware command path. | Ask a question, log a weigh-in, then build and revise a dashboard in one voice session. Show real input and output, one send per utterance, correct dates and amounts, and no write before confirmation. Measure time to first feedback and spoken reply. |
| 2. Faster, richer dashboards | Broaden versioned LEGO descriptors for charts, layouts, filters, drill-down, themes and empty states. Send a compact capability catalogue to the planner, use incremental progress updates, and keep the current preview usable while a plan is validated. Reuse the live data bindings. | Ask for a combined dashboard and rearrange it conversationally. Add a reusable filter or chart, use it with the keyboard, save as a named revision, and restore the previous revision. Measure time to first useful view and report model and rendering time separately. |
| 3. Private features and gradual promotion | Separate existing-LEGO composition, new declarative LEGO descriptors, and executable features. Render approved descriptors quickly. Route executable candidates through the existing sandbox, independent verifier, signed evidence and governed registry. Preserve the user's current layout during the build. | Ask for a missing feature. See a useful preliminary view immediately, then a private preview-ready notification. Opt in and roll back. Another invited user can later enable the approved version independently. |
| 4. Private inference and hosted multi-user pilot | Evaluate local inference, rented private GPU compute, and approved managed inference using the same synthetic scorecard. Add tenant-scoped storage and view revisions, identities, jobs, quotas, model policy, redacted telemetry, encrypted backups, recovery and operational ownership. | Two users have different data and layouts. A failed deployment, exhausted quota, or an unavailable provider does not expose records or break core logging. Prove backup restore, cross-account negatives, and p95 latency at the proposed pilot load. |
| 5. Mobile and invite-only release | Validate touch, device audio, permission recovery, accessibility, sync conflicts and offline logging on real phones. Keep a shared server contract for web and mobile. Prepare help, privacy disclosures, deletion/export, support and staged release. | Invite testers through TestFlight and Play testing only after the privacy and isolation gates. Run the same voice and record review flows on both platforms before public submission. |

## Feature rollout

1. Compose from the approved catalogue and present the best initial view supported by available data.
2. Describe the missing capability in chat and create a bounded, owner-scoped build only within approved policy.
3. Validate declarative descriptors against layout, data-binding and action constraints. For executable changes, build against synthetic data with independent evidence and review.
4. Register the approved version as disabled, notify the requester, and make preview, opt-in and rollback explicit.
5. Promote successful reusable versions into the common catalogue in stages. Track adoption, reliability and rollback. Introduce a new kernel capability only if the existing contracts cannot express the feature and the delta is reviewed. Keep each user's settings, data and active view separate from catalogue promotion.

## Model hosting decision

| Option | What we control | Evaluate before expanding |
| --- | --- | --- |
| On-device or self-hosted | Hardware, data location, worker isolation, logs and model versions | Actual model quality, concurrency, latency under load, operational cost and recovery |
| Rented GPU running our own serving stack | Model server and tenant policy, with an infrastructure provider below it | Private networking, GPU access, storage and log retention, region, encryption, deletion, monitoring and service ownership |
| Managed model endpoint | Application-side routing, authorization and what inputs we transmit | Contractual no-training terms, retention and deletion, subprocessors, regional routing, incident response, and provider telemetry |

Use one model gateway rather than allowing LEGOs to call arbitrary providers. Separate transcript handling, model planning, action authorization and local data binding. Define allowed data classes and purposes per route. A basic greeting stays local and trusted arithmetic stays deterministic. Use a lightweight model for low-risk language only after evaluating it, and a stronger model for harder composition. Before sending personal context to any remote provider, require the approved policy and user-facing disclosure for that destination. Keep histories and audit logs scoped and redact diagnostic data. Record expected cost per useful task, not just the price of a GPU or token.

## Release and documentation checklist

- Before the hosted pilot, document what is collected and why, the authorized destinations, data retention and deletion, backup handling, support, and incident response. Run permissions, session isolation, RLS, worker isolation, rate limiting, export and deletion tests with two synthetic users.
- Build the in-app getting-started guide, examples, voice checklist, failure recovery, saved-view and rollback instructions, and model-data disclosure alongside each corresponding feature. Keep developer architecture, API capability inventory, release runbook and support escalation in the repo.
- Before store submission, reconcile actual data flows with privacy-policy wording, permissions prompts, Apple privacy disclosures and Google Play Data safety responses. If offering account creation, implement and test the relevant account deletion paths. Review health-data rules and third-party SDK disclosures against current policies at submission time. [Apple App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/) · [Google Play User Data policy](https://support.google.com/googleplay/android-developer/answer/10144311?hl=en)
