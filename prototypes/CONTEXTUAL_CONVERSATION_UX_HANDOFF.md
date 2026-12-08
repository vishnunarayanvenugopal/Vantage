# Life OS contextual conversation and interactive UI

## Assignment

Implement this as part of the single-user reliability phase. A person should be able to ask for a dashboard, refer to it naturally in later turns, change it, inspect the result, and save it without restating the subject or date range. Keep the existing journal read, write review, and private LEGO verification boundaries.

Read `AGENTS.md`, the master handoff and companion files under `life-os-codex-handoff/`, then `prototypes/SINGLE_USER_RELIABILITY_HANDOFF.md`. Use its disposable demo instructions and synthetic fixtures. Start with `tooling/verify-compose-recovery.mjs` and the existing weight follow-up in `apps/health-web/public/personal-compose.js`. This phase is for the one-person experience. Leave mobile apps, scaling, and user-defined trackers for later phases. Review evidence before activating any new release on the personal instance.

## The demo the owner should be able to try

1. **“Show last 7 day weight charts.”** Show a validated weight view with the exact date window and recorded-day coverage. Explain whether the curve is a rolling average or individual readings. A normal rolling chart needs no raw-data warning.
2. **“I need more graphs.”** Continue the weight view. The existing local path adds a weigh-in coverage chart using the same dates. Say what changed in one sentence. Keep the trend and unrelated cards. A repeated request asks what else to compare once useful options are exhausted.
3. **“Make it 30 days.”** Expand the date window. Keep the rolling-average definition, field bindings, and both charts. The existing range controls and chat should produce matching results.
4. **“Add protein too.”** Add a protein chart over the same report dates wherever the catalogue supports that binding. Keep weight and coverage visible. Explain missing protein entries in the chart.
5. **“Remove that.”** Remove the last added chart when it is the clear referent. If there are two plausible targets, name them and ask which one. Apply an edit only after the target is resolved.
6. **“Save this as Weekly weight.”** Save the view the user can actually see. Reload, open it by name, and confirm the same cards, date window, and bindings. Resolve relative dates with the existing saved-view semantics.

Expected reply style is brief and specific. For example, “I added weigh-in coverage for the same seven days. Tap a point to see how many logged days contributed to that average.” Treat wording as illustrative. Verify the actual action, range, and values.

## Context and interaction design

- Base dashboard follow-ups on the **last successfully rendered view**. Keep just enough structured context to resolve common references, such as active view and bindings, selected or last edited component, and any pending clarification or write review. Use the signed-in session boundary. Derive context again from a saved view when it is reopened. A fresh canvas with no target should ask for one.
- Resolve the intent before choosing local journal read, declarative edit, model-assisted composition, or private LEGO gap. An explicit new subject supersedes unrelated pending context. A clear add request can intentionally combine domains within supported bindings. A logging clarification stays in the existing reviewed write path.
- Keep accepted layout, data, title, and save target consistent. Preserve the committed view while an edit is pending. After a failure, one plain-language sentence should identify what failed and offer a retry or narrower action. A retry should reuse the resolved request and current permissions.
- Show short contextual choices only when they save a turn, such as **Weight trend** or **Weigh-in coverage** when “remove that” has two targets. Treat a choice like a chat reply. Keep named save and reopen available through chat and keep existing review controls for record writes. Preserve the protected header and the immersive dock.
- Keep the effective period and data meaning visible near charts. Use keyboard and touch point inspection with date, value, unit, and coverage. Show missing entries as gaps. Label an unsupported chart or range explicitly and offer a meaningful supported alternative.
- Use real waiting states and keep the last working view accessible. Make changes easy to spot with a brief highlight or a reduced-motion equivalent. Keep focus predictable and history scrollable on desktop and at 375 px. If scrolled back, preserve the reader’s position. Give assistive technology a concise status update.
- Keep full conversation history and journal values out of external prompts. If interpretation needs a model, reuse the approved transport with only the minimum allowed view context. Never use a synthesized answer as evidence that a chart, build, save, or journal write happened.

## Required replay matrix

Use a fresh one-owner demo with known dates, values, gaps, and a day with two readings. Run each journey as connected turns. Include paraphrases under the same case rather than counting every variation as a separate success.

| ID | Input and setup | Pass condition |
|---|---|---|
| CX01 | “show last 7 day weight charts” → “i need more graphs” | Existing cards remain, one meaningful coverage chart appears with the same seven dates, reply names the actual change, and no general chat or write request occurs. |
| CX02 | “More charts please” on an empty canvas | Ask what to chart. Canvas stays empty and no planner or write call starts. |
| CX03 | Repeat “show me more charts” after coverage was added | No duplicate. Ask what else to compare or offer a supported different metric. |
| CX04 | “Make it 30 days” after CX01 | Same chart bindings over 30 dates. Rolling computation remains rolling. No silent truncation or contradictory range label. Check both chat and the range control. |
| CX05 | “Add protein too” → “Remove that” | Only the protein chart is added and then removed. Existing weight chart IDs, query bindings and date range survive. |
| CX06 | “Remove that” when two targets are plausible | Ask one focused question and show the real choices. Reply with a choice and verify only that card disappears. |
| CX07 | “Make it bigger” with the weight chart selected | Enlarge the selected chart within validated placement limits. Repeat at the limit and explain the result without breaking layout. |
| CX08 | “Show yesterday’s weight” → “And today?” | Each answer uses the intended local date. Compare both values with fixture rows. Verify behavior near a timezone boundary and with two readings today. |
| CX09 | “Was it logged?” with no clear journal subject | Ask which entry or metric the user means. No write occurs. |
| CX10 | “Log my weight today 86.5” → “kg” → “actually yesterday” | Review shows the exact amount, unit and revised date. Count zero writes before confirmation. Cancel in one run and confirm in another, producing zero and one writes respectively. |
| CX11 | “Log weight” → “Never mind” → “Show weight charts” | Pending review is cleared. New request opens the chart flow and creates no entry. |
| CX12 | Weight view → “Now show spending last month” → “Add more charts” | Follow-up refers to the spending view and preserves its month. Use existing supported finance bindings or ask a specific question. |
| CX13 | Weight view → “Add a Sankey diagram” | Explain the capability gap in plain language. Keep existing cards and avoid claiming no records. Start an executable build only through an eligible private recipe and its normal owner action. |
| CX14 | “Show individual weigh-ins” with private raw LEGO off | Explain raw versus rolling. Offer the supported partial and appropriate private preview path. A typical rolling trend request does not surface the same warning. |
| CX15 | Working seven-day view → failed 30-day data load → “Save this as Recovery” | The error stays visible and the saved spec is the seven-day view actually displayed. An explicit retry after recovery produces the 30-day view. |
| CX16 | Under a delayed edit, select a different range and immediately request save | The order is predictable. No stale response reverts the newer view. The saved title, bindings and data window match the view acknowledged as saved. |
| CX17 | Save → reload → open by name → “Add another graph” | Reopened spec becomes the context. No old write confirmation or abandoned clarification is restored. |
| CX18 | Collapse history, scroll back, then trigger a slow preview | History survives. Scroll position stays stable while reading old turns. The processing state remains visible and the composer stays reachable at 375 px. |
| CX19 | Keyboard and touch chart inspection with a missing day and a recorded zero in applicable data | Inspection gives the correct date, value and unit. Missing and zero are distinguishable. Reduced motion leaves all controls usable. |
| CX20 | Inject a voice follow-up while a weight view is active, then end the mic session before a delayed reply | Same contextual edit as typed chat, one submitted turn, and silence after ending the session. Score native input only from a separate consenting native smoke. |
| CX21 | Sign out with a pending write or selected card, then sign back in | Prior transient context clears. A new “yes” or “remove that” cannot replay the previous action. The user can still open a deliberately saved view. |
| CX22 | “Show a six-month weight table, then export that” | Return the exact supported rows, domain and date window, or clearly state the current limit and offer a valid smaller export. Never silently provide a different period or a different dataset under the requested label. |

## Everyday use beyond dashboard editing

Use these scenarios to test whether someone can use Life OS during a normal week. Run the cases marked **Core** as part of this reliability handoff. For **Capability check** cases, inspect the existing signed-in capabilities first. Exercise the real path where it exists. Where a capability is missing, verify that the app understands the request, states the specific gap, and offers a relevant alternative. Record that as a pass for gap handling and a separate product gap. Keep a new integration or public contract in its own review.

| ID | Priority | What someone might say or do | What should happen and how to verify it |
|---|---|---|---|
| CX23 | Core | “I had milk this morning” → “250 ml” → “Actually, that was yesterday.” | The app carries forward the item and amount, shows the corrected date in review, and preserves the rest of the entry. Verify the review fields and zero rows before save. Confirm and reconcile the one saved row with the journal. |
| CX24 | Core | “Log 150 g chicken and one chapati for lunch.” | Handle components independently and state any missing preparation, portion, or catalogue information. If the current flow supports only one item per review, guide the user through it and identify what remains. Verify that nothing is saved before confirmation and nothing is silently dropped or replaced. |
| CX25 | Core | “What have I logged today?” → “How much protein is that?” | Use the same local date and confirmed food rows in both answers. Show units and distinguish logged totals from actual intake. Reconcile totals with fixture nutrient snapshots. An unlogged day yields a coverage message. |
| CX26 | Core | “Where did that calorie number come from?” after a daily summary | Keep the same date and metric. Show or point to the contributing entries, quantities, and estimate labels. Check that the entries add up and that the follow-up does not reroute to generic nutrition advice. |
| CX27 | Capability check | “Change yesterday’s milk to 200 ml” with two milk entries on that day | Show enough detail to choose the right entry, such as time and quantity. Use the existing correction path if authorized. Verify that only the chosen row changes and no replacement duplicate is added. If chat correction is unavailable, guide the user to the journal without claiming success. |
| CX28 | Core | Confirm an entry, lose the response, and retry the same action | Show the actual saved result once the app can reconcile it. Verify one write for the retried action, then verify that a genuinely new intentional entry with the same amount can still be logged. |
| CX29 | Core | “How did I do this week?” → “Compare it with the previous week.” | Use a relevant active topic or ask what to review on a blank canvas. Display both date windows, coverage, and the aggregation used. Verify like-for-like dates and totals or explain which comparison is unavailable. |
| CX30 | Core | “I stopped logging for a week. Where should I start?” | Offer a low-effort next step such as logging today or reopening the last review. Avoid guilt or filling past days with guessed entries. Verify that the gap stays visible and no records are created. |
| CX31 | Core | “How much did I spend last month?” → “Where did it go?” | Keep last month’s dates. Summarize recorded posted expenses by category where supported. Use fixtures with pending items, transfers, and a different month to check the breakdown and exclusions. |
| CX32 | Core | “Only show groceries” → “Show all categories again.” | In a spending view, apply a reversible filter where supported or state the specific filter gap. Keep the date range and view intact. Compare filtered and restored totals with the ledger and verify zero record changes. |
| CX33 | Capability check | “I spent ₹450 on groceries yesterday” → “Actually, make it ₹540.” | Show the corrected amount, date, and category for review if conversational finance writes are available. Otherwise point to the existing finance entry form with the right details. Verify zero unconfirmed writes and no claim that the transaction was saved. |
| CX34 | Core | “What should I focus on next for my career?” → “What was that based on?” | Ground the answer in existing career records and recorded next actions. Refer to the relevant record or say that the journal lacks enough information. Verify that the reply introduces no imaginary deadlines or projects. |
| CX35 | Capability check | “I drank 500 ml water” → “How much water have I logged today?” | Check whether the signed-in journal supports that data type. If supported, prove review, one confirmed write, and a read-back in consistent units. If unavailable, explain the gap and avoid saving it as an unrelated food item. |
| CX36 | Capability check | “Did I already take my supplement today?” | Distinguish a logged intake from a scheduled reminder or a product label. If no signed-in intake records are available, say so without inferring that it was taken or skipped. |
| CX37 | Capability check | “Use my Apple Watch workouts alongside my weight this week.” | Name the available source, its coverage, and the date window. If no wearable data is connected, offer a weight-only view and explain what connection is needed. Verify that no synthetic or missing workouts appear as real activity. |
| CX38 | Capability check | “Remind me to weigh in on Sunday mornings.” | If reminders exist, confirm local time, recurrence, and notification permission before creating one. If unavailable, say so and show the supported alternative. Verify no scheduled reminder or permission change happens on an ambiguous request. |
| CX39 | Core | “Open Weekly weight” after returning a week later → “What has changed?” | Reopen by name and show the effective date window. Explain which stored comparison is possible and identify newly recorded data where supported. Do not present the old render as fresh. Verify the definition, query window, and displayed data separately. |
| CX40 | Core | On a phone, start typing a meal entry, close chat history, then open it again and finish typing | Preserve the unsent draft and avoid jumps in canvas or history. Include one keyboard-only run. Verify zero submissions until Send, and one turn when sent. |

For the owner demo, replay two ordinary sessions. In the first, log breakfast, ask for today’s protein, and inspect the entries behind the total. In the second, reopen the weekly view, expand its date range, and switch to last month’s spending. Pick at least one unsupported request and show how the app explains the limit without losing the current work.

## Evidence and stop point

- Capture baseline and final output for CX01. Run the matrix on a disposable signed-in demo. For CX01 and CX14, distinguish approved live-composer evidence from local fallback. If live inference or native speech cannot be exercised, record the blocker explicitly.
- For every case record the starting state, turns, visible result, resolved intent, relevant request endpoints, before/after view bindings or row counts, and PASS/FAIL/BLOCKED. For errors, include the failure injected and the successful recovery oracle. Mark unsupported features separately from implemented paths.
- Save screenshots of the seven-day follow-up, ambiguous clarification, failed edit with the old dashboard kept, and the 375 px dashboard. Save replay commands and check results in the new reliability evidence directory. Measure acknowledgement and completion separately for slow turns. Report model latency only from actual model calls.
- Stop when the reliability report is ready for review. Treat wrong-record answers, unintended writes, wrong-view saves, and silent date changes as release blockers. Explain any remaining native-input or unsupported-feature gaps. Include a short demo for the owner and the evidence needed to decide on personal activation.
