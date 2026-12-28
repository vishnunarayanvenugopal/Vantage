# Voyage

Voyage is a small control room for sandboxed agents. It shows which tools, MCP servers, commands and local daemons exist, which agents may use them, what waits for a person's decision, and whether the audit log still verifies.

This is pass 2. It adds the store, a simulated runner, the local HTTP server and a two-view screen. Nothing runs a real tool or a real model yet.

## Run it

```bash
pnpm voyage
# Voyage screen: http://127.0.0.1:4707/
```

Environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `VOYAGE_PORT` | `4707` | Port on `127.0.0.1` |
| `VOYAGE_STORE_PATH` | `apps/voyage/data/voyage-store.json` | The JSON store. Created from the seed on first start. |
| `VOYAGE_DAEMON_TOKEN` | unset | Shared secret for daemon heartbeats. Without it, every heartbeat is refused. |

The store file is gitignored. It holds the state a person has changed, and any secret they enter, so it is written with owner-only permissions (`0600`).

## The two views

**Tools, MCP & daemons.** Cards grouped by kind (built-in tools, MCP servers, commands, local daemons). Each card has a live status dot, a risk badge, an on/off switch and a **Configure** drawer. Secret fields show `••••` and never the stored value. Saving the mask back keeps the stored secret. A local daemon also shows when it was last seen.

**Teams & agents.** A team and project scope bar. Sandbox agent cards show how many capabilities each holds, the rules that apply to it, and an on/off switch. The panel also holds:

- **+ New Sandbox Agent**: creates a runner, verifier or reviewer with chosen capabilities and a sandbox mode.
- **Test Access**: asks the access rule a question. It is a simulation: it records nothing and counts no use.
- **Orchestrator Approval Queue**: open escalations for the scope, each with **Approve 1-Use**, **Spawn Specialist** and **Deny**.
- **▶ Run Simulated Loop**: runs the scripted scenario and shows each step.
- **Audit Chain**: the newest 50 entries, with a `✓ Chain Verified` badge that turns red if any entry fails to verify.

The screen is vanilla HTML, CSS and JavaScript with no build step. Data from the server is only written with `textContent`.

## HTTP routes

All routes are under `/api/voyage/`. The server binds `127.0.0.1` only.

| Method | Path | Body | Result |
|---|---|---|---|
| GET | `/state` | none | Teams, projects, capabilities (masked, with `effectiveStatus`), agents, works, escalations, last 50 audit entries, `auditValid`, `serverTime` |
| POST | `/capabilities/:id/toggle` | `{}` | Flips `enabled` |
| POST | `/capabilities/:id/config` | `{config: {key: value}}` | Merges config. A secret key sent as `••••` keeps its stored value. |
| POST | `/daemons/heartbeat` | `{capabilityId}` + header `x-voyage-token` | 200 with the token; 401 when missing or wrong; 404 when the id is not a daemon |
| POST | `/agents` | `{id?, projectId, name, actor, capabilityIds, sandboxMode, enabled?}` | Creates or updates a sandbox agent |
| POST | `/agents/:id/toggle` | `{}` | Flips the agent's `enabled` |
| POST | `/access/check` | `{agentId, capabilityId, access?, path?, table?, simulate?}` | `{allowed, reason, needsGrant, simulated}` |
| POST | `/escalations/:id/resolve` | `{decision: approve_once \| spawn_specialist \| deny}` | The escalation, the work and any new specialist id |
| POST | `/sim/run` | `{}` | The scripted run's trace, final state and `auditValid` |
| POST | `/v1/chat` | `{teamId, projectId, channelId, userId, text, agentId?}` | One chat message. Replies `ack`, `noop`, `read`, `proposal` (a write waiting for a `yes`), `executed`, `escalated`, `refused` or `error`. 400 lists the problem paths only; 404 when the team or project is unknown; 400 when the project is not in that team. The message text is never audited. |

Every POST must send `content-type: application/json`. The server also refuses any `Host` or `Origin` that is not loopback. Together these stop a web page open in the same browser from changing state through a cross-site form.

## How access is decided

1. The agent must be switched on and hold the capability.
2. The capability must be switched on and reachable. A local daemon is reachable only while its last heartbeat is within its `heartbeatTtlSec`.
3. A **read** of a read-risk capability needs no grant. It is still limited by the team and project pools.
4. Anything else needs a stored grant. A grant is compiled from the team and project pools, so it can be no wider than the narrowest ceiling. The one-use grant from an escalation allows one use and lasts one hour.
5. A refused real check is written to the audit chain. A simulated check is not.

## The simulated run

`runSimulatedWorkScenario` drives one work through the same store methods the routes use:

```
QUEUED → RUNNING → NEEDS_ESCALATION      first write is refused; the runner asks
       → RUNNING                          a person approves one use (human)
       → VERIFYING → KICKED_BACK          first check fails (verifier)
       → RUNNING → VERIFYING              re-run reads only
       → REVIEWING                        checks pass (verifier)
       → ACHIEVED                         reviewer's verdict approved; finalizeAchieved
```

The table in `state-machine.ts` does not allow `NEEDS_ESCALATION → KICKED_BACK`. So the run approves first, which puts the work in `RUNNING`, and only then kicks it back. Every step is recorded in the audit chain, and the run ends by checking `verifyAuditChain`.

## Where the names live

Code knows shapes. Agent names, capability names, the team and project, and the starter work all live in `apps/voyage/data/voyage-seed.json`. Nothing in the `.ts`, `.js` or `.html` files names an agent or a subject. `tests/voyage-boundary.test.ts`, `tests/no-subject-in-generic-code.test.ts` and `tests/voyage-server-and-sim.test.ts` check this.

## Limits of this pass

- **One process.** The store is written by one server at a time. Two processes on the same file are not protected.
- **Tamper detection is local.** The audit chain shows that an entry was edited in place or removed. Someone who rewrites the whole chain is not caught; that needs the latest hash anchored outside the file.
- **Secrets are stored in plain text** in the owner-only store file. There is no keychain or encryption yet.
- **Nothing executes.** A grant is a permission on paper. The simulated runner does not call a tool, a model or a command.
- **Only two done-criterion kinds are scored** by the simulated runner: `metric_threshold` and `structured_verdict`. A work with any other kind is refused by the run.

## Tests

```bash
pnpm exec vitest run tests/voyage-boundary.test.ts tests/voyage-contracts-and-policy.test.ts tests/voyage-server-and-sim.test.ts tests/no-subject-in-generic-code.test.ts
node --check apps/voyage/public/app.js
```
