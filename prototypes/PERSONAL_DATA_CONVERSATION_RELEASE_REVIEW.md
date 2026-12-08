# Personal data conversations and reply voices

Release `052d317db096e01de796a80d7164b724e343195b0f36a3cfb8dba6d15c0e88d6` was activated on port 4180 after owner approval on 2026-11-24. The previous release and rollback target is `b7c85b611666a0d59305a5ffb66f222dde93589bd8fb87dabd621d4f349f910f`.

Try the disposable dashboard at `http://127.0.0.1:4201/personal-dashboard#compose` with the synthetic demo login.

- “Hi, how are you?” replies locally.
- “How much did I spend last month?” summarizes posted expenses and top categories. Month comparison distinguishes a partial current month from a whole prior month. Pending, void, transfer, investment and future-dated records are excluded from posted spend totals.
- “What did I eat yesterday?”, “What was my latest weigh-in?”, and career project summaries use existing signed-in reads. The daily report uses the journal timezone.
- “Add my two days with 86.90” asks for the metric, unit and dates. “86.9 kg on yesterday and today” presents the two entries in sequence. Saving or closing each review controls which entries get written. The first save may succeed independently of the second.
- Profile settings offers browser-local English reply voices and a sample playback button. The microphone recognition setup uses the existing path. The chat dock now has a denser glass surface.

These journal answers and shortening of the last reply run locally. No journal record values are appended to the external model prompt. The external model still handles eligible general and composition requests with the existing model transport. Arbitrary AI analysis across all personal data would require a separately approved data flow, with a local model as one possible option.

Browser verification exercised the synthetic example, two explicit confirmations, cancellation, last-month posted spending of ₹4,300, yesterday’s meals, latest weight, and voice selection and persistence with injected playback events. The checked flows sent zero requests to model routes. A separate local fixture covered calendar rollover, invalid dates, differing amounts, spending status exclusions and month comparison. Candidate integrity and five matching UI assets passed. Build, lint, typecheck, 366 tests and the Health demo passed. Native recognition was not part of this change.

The follow-up fixes “Can you insert my today's weight” and “Insert my today's weight”. Both now ask for an amount and keep the date for the next reply. Playwright verified both phrases, one confirmed write, cancellation, no planner request for logging, and unchanged chart composition. A separate run rejected zero and accepted a spoken pounds follow-up as a kilogram proposal without writing.

The chat dock now has a collapse button. It preserves scrollback and leaves chat and mic controls available. Reopen with “Show chat history” or submit a new message. The 375 px browser check passed keyboard collapse, manual restore, reopen on send and zero model calls for greeting and thanks.

The reply voice setting now offers opt-in playback for typed chat. It applies immediately and stays local to the browser. A selected but unavailable voice shows a playback issue rather than silently speaking with a different voice. Native desktop Chromium played a synthetic typed-chat reply using the selected Rishi voice and reported playback completion. Browser fixture checks also verified default silence, selected voice reuse after reload, and the visible speaking status. Native microphone input remains a separate open gate.

## Activation evidence

Both bundle integrity checks passed. `pnpm verify:personal-stable` passed and `pnpm verify:personal-private-legos` passed 9/9. An encrypted backup completed at `2026-11-24T04-58-39.235Z.dump.enc` before activation. The installer exited 0, the LaunchAgent reported running, and seven served UI assets returned HTTP 200 and matched the new active bundle. No authenticated personal data or native microphone test was run as part of the switch.
