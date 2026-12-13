# Antigravity Bridge protocol 1

A local service that runs Google Antigravity turns for any agent or desktop app through `agy acp` (Agent Client Protocol v1 over stdio JSON-RPC 2.0). One service per user, on `127.0.0.1`.

## Finding and starting it

`~/.antigravity-bridge` (or `ANTIGRAVITY_BRIDGE_STATE_DIR`) holds the files below. It lives in the user profile, not `%LOCALAPPDATA%`: packaged apps see a private copy of AppData, so state there would be invisible to other callers.

| File | What |
| --- | --- |
| `install.json` | `{ version, protocol, root, agyVersion, installedAt }`: the installed runtime (`node setup.mjs` writes it) |
| `service.json` | `{ url, token, pid, instanceId, version, protocol, startedAt }` of the running service |
| `jobs.json`, `jobs/<jobId>/` | Job records, plus raw ACP events (`events.jsonl`, excluding streaming text/thought deltas) and `stderr.txt` |
| `sessions.json` | Bridge-recorded metadata and last effective settings for sessions started or resumed through the bridge |
| `logs/service.log` | Service stdout/stderr log |

A Node caller imports `<root>/lib/client.mjs` and calls `connect()`: it reuses a running service, starts one from that runtime when none runs, and replaces an idle service of another version. Any non-Node caller (desktop app, Rust, Python, C#, etc.) reads `service.json` and posts JSON directly:

```http
POST <url>/api
Authorization: Bearer <token>
Content-Type: application/json

{"method": "start", "params": {...}}
```

The reply is `{"result": ...}` or `{"error": {"code", "message"}}`. Requests with an `Origin` header (browsers) or mismatched `Host` header are refused.

## Clients

Every job method takes `client`, a short lowercase name of the caller (`my-app`, `agent-hub`, `codex`, ... matching `/^[a-z0-9][a-z0-9_.-]{0,63}$/`). A client sees and controls only its own jobs, and `requestId`s are per client: calling `start` or `resume` again with a `requestId` the client already used returns that existing job instead of starting a second run.

## Methods

| Method | Params | Result |
| --- | --- | --- |
| `health` | — | `{ version, protocol, pid, active, instanceId, agyVersion, capabilities }` |
| `quota` | — | `{ mode: "subscription", groups: [{ id, name, modelIds?, windows: [{ window: "5h" or "weekly", remainingPercent, resetsAt? }] }] }`. Reset times are UTC ISO strings. Uses `agy usage --json` on 1.5.22+ and the built-in `/usage` command on 1.5.16–21. Unknown versions, other profiles, or missing readings raise `antigravity/quota-unavailable`. A missing window is never treated as zero. |
| `catalog` | `refresh?` | `{ models: [{ id, name, efforts, defaultEffort }], agents: [{ id, name, description? }], modes, permissions, interactions, projects: [{ id, name, root, roots }], defaults }` |
| `sessions` | `client?`, `query?`, `workspace?`, `bridgeOnly?`, `limit?` | `{ sessions: [{ sessionId, workspace, title, updatedAt, createdAt?, originator, client?, settings?, activeJobId? }] }` |
| `start` | `client`, `requestId`, `prompt`, `title?`, `workspace` or `project`, `addDirs?`, `model?`, `effort?`, `mode?`, `sandbox?`, `permission?`, `interaction?`, `agent?`, `meta?` | job |
| `resume` | `client`, `requestId`, `sessionId`, `prompt`, `title?`, `workspace?`, `interaction?`, `meta?` | job; restores the session's recorded `workspace`, `model`, `effort`, `mode`, `sandbox`, `permission`, `agent` and `addDirs`. Refused with `bridge/busy` if another job runs on `sessionId` |
| `steer` | `client`, `jobId`, `prompt` | job; sends a mid-turn `session/prompt` to the running turn, which Antigravity reads before its next step. Refused with `bridge/not-running` when the turn is not actively running |
| `respond` | `client`, `jobId`, `requestId?`, `optionId?`, `decision?`, `action?`, `content?` | job; answers a pending `waiting-approval` or `waiting-user` request and resumes execution |
| `list` | `client` | `{ cursor, jobs }` |
| `status` | `client`, `jobId` | full job (`prompt`, complete `activity`, `pendingRequest?`, `plan?`, `usage?`, `contextUsage?`, `result?`, `error?`, `meta?`) |
| `wait` | `client`, `jobIds?`, `timeoutMs?` (≤ 50 000) | `{ cursor, reason: ended \| waiting \| timeout \| no-active-jobs, jobs }`; returns as soon as a listed job (default: the client's active ones) reaches a terminal or waiting state; terminal and waiting jobs come back whole |
| `events` | `client`, `afterCursor?`, `timeoutMs?` (≤ 50 000) | `{ cursor, jobs }` as soon as anything changed after `afterCursor` |
| `cancel` | `client`, `jobId` | job; unblocks any pending approval/question and sends ACP `session/cancel`, keeping the session resumable |
| `forget` | `client`, `jobIds?`, `sessionIds?` | `{ removedJobs, removedSessions }`; removes ended bridge records owned by `client` without touching Antigravity's own session database |
| `shutdown` | — | stops an idle service (refused with `bridge/busy` while jobs run) |

### Capabilities (`health.capabilities`)

```json
{
  "steer": true,
  "cancel": true,
  "interactiveApproval": true,
  "interactiveQuestion": true,
  "deleteSession": false,
  "openDesktop": false
}
```

- **No session deletion**: `agy acp` does not currently implement `session/delete`; the bridge never removes `~/.gemini/antigravity-cli/` SQLite or protobuf files directly. Use `forget` to prune bridge job/session records.
- **No Desktop open**: CLI sessions live in `~/.gemini/antigravity-cli/`, separate from the Antigravity Desktop App (`~/.gemini/antigravity/`). Background jobs stay out of the Desktop sidebar.

### Settings

- `workspace` / `project`: either an existing local folder path, or a project `id` from `catalog.projects` (read from `~/.gemini/config/projects/*.json`). When a project has multiple folders, its first folder is `workspace` and extra folders are added via `addDirs` unless overridden.
- `model` / `effort`: accepts either a base model id from `catalog.models` (e.g. `gemini-4-hydrogen`) plus `effort` (`low`, `medium`, `high`, `xhigh`, `max`), or a combined variant slug (e.g. `gemini-4-hydrogen-low`). Models with fixed reasoning budget (such as `gemini-pro-orchestrator-neon`) have empty `efforts`.
- `mode`: ACP execution mode (`default`, `accept-edits`, `auto`, `plan`).
- `sandbox`: boolean; when `true`, passes `--sandbox` to `agy acp`.
- `permission`: `default` (respect Antigravity mode and rules) or `bypass` (passes `--dangerously-skip-permissions` to `agy acp`).
- `interaction`:
  - `auto` (default): unattended execution. Does not advertise ACP elicitation; any unexpected `session/request_permission` or `elicitation/create` is declined and recorded as a `warning` activity so the run never stalls.
  - `interactive`: advertises ACP elicitation (`form`) and pauses on `session/request_permission` (`status: "waiting-approval"`) or `elicitation/create` (`status: "waiting-user"`), exposing `job.pendingRequest` for the caller to answer via `respond`.
- `agent`: optional custom agent name from `catalog.agents` (passes `--agent <name>`).
- `meta`: optional JSON object (≤ 4 KB serialized) persisted on the job for caller bookkeeping.

### Responding to `waiting-approval` / `waiting-user` (`respond`)

When a job pauses, `job.pendingRequest` has:

- Permission (`status: "waiting-approval"`, `kind: "permission"`):
  `{ requestId, kind: "permission", method: "session/request_permission", toolCallId?, toolCall, options: [{ optionId, name, kind }], createdAt }`
  Call `respond` with `optionId` (from `options`), or shorthand `decision`: `"allow"` (`allow_once`), `"allow_always"`, `"deny"` (`reject_once`), `"deny_always"`, or `"cancel"`.
- Question (`status: "waiting-user"`, `kind: "question"`):
  `{ requestId, kind: "question", method: "elicitation/create", toolCallId?, mode, message, requestedSchema, createdAt }`
  Call `respond` with `action`: `"accept"` (default if `content` is given), `"decline"`, or `"cancel"`, plus `content` matching `requestedSchema`.

### Resume semantics

`agy acp`'s `session/resume` resets model, thinking level and mode to defaults. For sessions tracked in `sessions.json`, `resume` automatically restores their saved `workspace`, `model`, `effort`, `mode`, `sandbox`, `permission`, `agent` and `addDirs` (only `interaction` may be overridden per turn if needed). For sessions started outside the bridge (e.g. directly in `agy`), the bridge resolves `workspace` from ACP `session/list` (or caller-supplied `workspace` if omitted from the list).

## Job

```text
jobId, client, requestId, title, sessionTitle?, promptSummary, status,
createdAt, startedAt?, updatedAt?, finishedAt?,
sessionId?, resumeOf?, meta?,
settings { workspace, addDirs?, model?, effort?, mode?, sandbox, permission, interaction, agent? },
pendingRequest?,
activity [{ at, id?, kind, text, toolName?, status?, exitCode?, path? }],
plan? [{ text, done, status?, priority? }],
partialResult? (live text while running),
result? (final answer when completed),
stopReason?, error?,
usage? { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens, total_tokens },
contextUsage? { used, size }
```

- `status`: `starting`, `running`, `waiting-approval`, `waiting-user`, then one of `completed`, `failed`, `cancelled`, `interrupted`.
- `activity.kind`: `command`, `file`, `search`, `read`, `tool`, `message`, `thinking`, `plan`, `steer`, `approval`, `question`, `warning`.
- `list` and `events` include the last 12 activity entries; `status` (and terminal/waiting jobs from `wait`) include `prompt` and full activity (capped at 60 entries in memory; raw non-delta ACP JSON-RPC lines are archived in `jobs/<jobId>/events.jsonl`).
- Ended jobs are retained for 30 days, at most 500 per client.
