# Personal conversation canvas release review

Candidate `93f8068e83e5b6290f65daa43e9d82a67fa176a97d09ca663375eba7d39be56f` replaces the old Compose screen at `/personal-dashboard#compose` with the conversation canvas. Sign-in opens that canvas. The standard dashboard and Classic workspace remain accessible by name through chat. Existing profile controls and manual logging remain available.

The current pinned release is `1f9674c0dfe9669ecb3d6d5707b6c0cf9045dc1a74230911d3202b7ff3e94047`. Build and verification used the checkout and disposable data. The candidate was packaged but not activated. Port 4180 returned HTTP 200 on the active release. The preview uses port 4200 and the existing approved model transport for synthetic prompts.

- `pnpm personal:release` and candidate `run.mjs --check` passed. The disposable server served five UI assets that matched the candidate bundle byte for byte.
- `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm demo:health`, and `pnpm verify:personal-stable` passed.
- A fresh synthetic API smoke got an configured model chat reply and a validated chart plan in 4,648 ms with no fallback. Saving the plan and reading the saved revision back passed.
- The independent evaluation recorded 91 PASS, 5 FAIL and 17 BLOCKED. Native microphone capture remains blocked by English browser recognition setup. The UI offers chat and the optional mic control. This candidate is for chat-first use.

Before activating, obtain owner approval of this candidate and confirm backup/rollback readiness. The installer restarts the personal service and reconciles the release pointer. Expect a brief interruption and a new sign-in. Use `pnpm personal:autostart 93f8068e83e5b6290f65daa43e9d82a67fa176a97d09ca663375eba7d39be56f` only after approval. Verify the active pointer and served Compose assets. If necessary, run the same command with the previous release ID above to restore it.

## Activation on 2026-11-24

The owner approved this candidate in chat. Integrity checks passed for the candidate and previous release. The encrypted backup `2026-11-24T04-21-23.839Z.dump.enc` completed before the switch. The installer exited 0. LaunchAgent status was running, the active pointer matched the candidate, and five served UI assets returned HTTP 200 and matched the bundle byte for byte. The HTML included the mic control and omitted the old Save button. The login script redirected personal sessions to Compose. No authenticated personal turn or native microphone capture was exercised during activation.
