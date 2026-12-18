# Changelog

## 0.2.0 — 2026-12-18

- **Failed attempts explain themselves.** Every attempt that throws records `TaskAttemptFailed` (error, failure class, HTTP status, provider requests sent, the model call in flight, next retry time) and writes one warning line in the worker log. A resumed attempt that re-sends an open model call records `LlmCallReissued`, so the log counts every provider hit. `toren jobs show` adds a failed-attempts line, and `toren jobs tail` renders the new events. Previously a retry loop left no event and no log line, and its reason was overwritten (field report 2026-12-14: 198 silent retries in five minutes).
- **The give-up error keeps the reason:** `gave up after N attempts (limits.maxAttemptsPerTask); last failure: <reason>`. While a task retries, the run's error now keeps the latest reason. Previously every orchestrator tick cleared it, so it was visible for about five seconds.
- **Backoff that actually backs off.** The retry delay came from the queue message's delivery count, and the guardian sweep mints a fresh message every five seconds, so the delay never grew past about a second. It now comes from the task's own failure streak, recorded in the log, and a hint that arrives early waits out the remainder. Exponential from 0.2s, capped at 5 minutes, with jitter.
- **Failure classes decide the retry.** HTTP 429 honours `Retry-After`. Any other provider 4xx (bad request, auth, model not found, context too long) fails the task at once with the reason, instead of re-sending the same request until the attempt cap. 5xx, overload, network, and internal errors retry with backoff.
- `limits.maxAttemptsPerTask` and `TaskStarted.attempt` count consecutive failed attempts; a turn that ends cleanly resets them. Previously a long-lived session carried every crashed turn since it opened, so its count only grew.
- **NUL characters no longer wedge a task.** Postgres jsonb rejects U+0000, so a tool result, parsed file, or model reply containing one failed its append, and the same content failed every retry the same way. NULs are now replaced with U+FFFD in tool results, model replies, preludes, and every stored payload, so live requests and their replays stay identical. When recording a paid reply is what fails, `TaskAttemptFailed` says so with `providerAnswered: true`.
- `GET /runs/:id` usage adds `failedAttempts`, `failedProviderCalls`, and `lastFailure`.
- **Preludes:** `prelude: <tool>` in agent.yaml names a tool the runtime calls at the start of every turn. Its result is appended to that turn's system prompt and recorded by value (`PreludeResolved`), so an edited document (a persona, a policy) reaches a running session on its next message without closing it, and replay stays exact. Turns recorded before a prelude was configured replay unchanged. Agents that use it should not be rolled back to an older version mid-conversation, since older workers ignore the event and re-pay the turn.
- **Idle Telegram sessions end themselves:** `telegram.session_max_idle_hours` in agent.yaml closes a chat's conversation when the next message arrives after that much silence, and starts a fresh one. Works on dedicated bots and the fleet bot. Unset means conversations never expire.
- New projects from `toren init` pin `^0.2.0`. Existing projects on `^0.1.x` ranges stay on 0.1.x until the range is edited: below 1.0, a caret range never crosses a minor.

## 0.1.22 — 2026-12-01

- The optional `xlsx` peer accepts the patched SheetJS builds (`>=0.18.5`, previously `^0.18.5`). The npm registry copy of `xlsx` is frozen at 0.18.5, which carries high-severity advisories; the fixed 0.20.x builds ship from SheetJS's CDN and were rejected by npm's peer check. The install hint in the spreadsheet error and the docs now point at the CDN tarball.

## 0.1.21 — 2026-11-30

- Telegram accepts files and photos. A document or photo (with or without a caption) is downloaded, parsed, and stored like an API upload, and the run starts with the caption plus an attachment manifest. Previously any message without text, including a captioned photo, was dropped with no reply, no log line, and no event. Documents need `read_attachment`; strangers' files are never downloaded.
- Vision: images are a new content block. Image attachments (from Telegram, `POST /files`, or `--file`) go straight into the model's user turn and map to each provider's native shape (Anthropic image blocks, OpenAI `image_url` / `input_image` parts, Bedrock Converse images). The loop fetches them from the file store each tick, so resumed runs rebuild identical requests; turns without images are byte-identical to before, so existing runs replay unchanged. `vision: false` in agent.yaml declares a model that cannot take images.
- The Telegram bot never goes silent on a paired sender: voice, video, stickers, unsupported file types, oversized files (15 MB documents, 5 MB images, 20 MB Telegram cap), and documents sent to an agent without `read_attachment` each get a one-line reason and start no run. Groups and strangers stay quiet as before.
- `parseFile` accepts JPEG, PNG, GIF, and WebP; the attachment manifest now names the right tool (`read_attachment`, not `read_file`).

## 0.1.20 — 2026-09-06

- Per-tool budgets: `defineTool` accepts `timeoutMs` (a handler past its budget returns a timeout error the model sees; the run keeps its accounting) and `maxAttempts` (crash-window re-runs of the same call are capped; past the cap the call fails closed with an error result instead of running again). Same declaration model as `effects`, `idempotency`, `approval`: the runtime owns the hard deadline and final cancel, the tool owns how fast it gives up. Suggested on the launch thread.

## 0.1.19 — 2026-09-02

- `limits.maxWallClockMin` (opt-in): a task run older than its wall-clock budget fails with a `timeout` failure class instead of running forever — checked in the same place as the attempts cap, so it surfaces on the run record like any other failure and whatever pages on failures pages on this. Wall clock includes parked time; sessions are exempt. Designed in public: the shape (deadline from the run row, timeout class, no second alerting stack) came from a reader on the launch thread within hours of the post.

## 0.1.18 — 2026-08-31

- **Beta — `env.bind`**: per-agent env redirection. An agent declares that a logical env name (say `SQL_DATABASE_URL`) reads from a different process variable (`CMO_DB_URL`), so two co-located agents can hold different values for the same key — per-agent database roles survive container consolidation, which cross-agent calls encourage. Tools keep their logical names; missing physical variables fail fast naming the variable to set; binding an undeclared name is a config error. Same pattern as `telegram.bot_token_env`, generalized. From a production deployment consolidating to use `call_agent`.

## 0.1.17 — 2026-08-30

- Cross-agent loop guards: a call chain deeper than 4 hops is refused (the A→B→A ping-pong case), and one run may place at most 25 calls — a looping model is now bounded and told to answer with what it has, instead of billing forever. Crash replays of accepted calls stay exempt; the guards bound decisions, never recovery.

## 0.1.16 — 2026-08-30

- **Beta — cross-agent calls**: an agent can delegate a request to a consenting peer (`agents.can_call` / `agents.accept_from` in agent.yaml, mutual and deny-by-default). The peer runs it durably in its own schema with its own privileges and tools; the caller receives only the answer, delivered into its conversation by the watcher wake (`[reply from <agent>]`). Effectively-once spawning, `check_run` polling, full audit in both event logs, `runs.channel` records the caller. Beta: notify-later flavor only, no chain-depth cap yet; config shape may change.

## 0.1.15 — 2026-08-28

- Invalidation no longer erases conversations: `StreamInvalidated` voids replayable computation (model calls, tool records) but never conversation facts — what a person said (`UserMessage`) and what the assistant told them (`InputRequested`) survive unconditionally and are folded back into the model's context, with the voided calls re-paid under the new code. Previously a prompt deploy invalidated open sessions wholesale, and every daily-deployed conversation went amnesiac ("answers the next message like a stranger"). Sessions already damaged this way heal on their next turn: the events were never deleted, only skipped. Fifth production field report.

## 0.1.14 — 2026-08-28

- Telegram-born sessions get a channel primer: the runtime tells the model it is speaking on Telegram (no markdown tables or headers, short replies, files via `send_to_channel`) as a constant addition to the system prompt keyed to the run's birth channel — replay-safe by construction, and sessions created earlier are untouched. Runs now record the channel they started on (`runs.channel`).
- Outbound Telegram messages render markdown into Telegram's HTML subset: bold, code, headings as bold lines, tables as monospace blocks, fabricated links stripped to text. Rejected HTML falls back to plain text, then to the undeliverable notice — formatting can never wedge a chat. From a production screenshot of a report arriving as raw `##` and pipe tables.
- Load-time warning for the double-fire trap: a tool declared `effects: "external"` with `idempotency: "none"` and `approval: "never"` is at-least-once with real side effects — legal, but now `toren dev` says so at boot, per tool, instead of leaving it documented-only. Suggested by a reader on the launch thread.

## 0.1.13 — 2026-08-28

- Telegram observer mode: `telegram.groups: observe` records everything a bot sees in group chats — text, media metadata, edits, membership changes — to `toren_control.telegram_observations` (a documented, stable table) with no replies, no pairing prompts, no runs, and no model calls. DMs keep conversation behavior, so one bot can observe publicly and converse privately. Process observations in batch with a scheduled process. From a production feature request.
- Group-chat fix for every bot: unpaired senders in groups now get silence instead of a pairing prompt. Prompting bystanders in a group was spam, and it burned any bot meant to stay quiet.

## 0.1.12 — 2026-08-27

- `maxAttemptsPerTask` counts faults, not `TaskStarted` events: conversation turns and approval wakes no longer count as attempts, so a 5-attempt poison-pill is no longer a 5-turn conversation cap that silently kills healthy sessions (field report 2026-08-27). An attempt is a start that resumes a cycle which ended with no completion and no parking marker.
- Telegram approvals round-trip: a gated tool call is delivered into the bound chat (tool + arguments) and answered with `/approve` or `/deny` (optional comment). Previously a gated call on this channel hung forever behind a typing indicator, forcing `approval: never` to use sandboxes at all.
- New `send_to_channel` builtin (ships with the sandbox toolkit): sends a workspace file to the run's bound chat as a photo or document with a caption, through a durable outbox in `toren_control.channel_outbox`. Ends the era of models fabricating `sandbox:/` download links; errors clearly when the run has no bound channel.
- Approval wake messages now carry the agent label. Unlabeled wakes could be claimed by a fleet not serving that agent — swallowed (until a guardian re-nudged) in scoped deployments, or in shared-schema setups executed by the wrong fleet's provider. Found by the new approval round-trip test.

## 0.1.11 — 2026-08-26

- Sandbox reaper: a worker killed mid-run could never run its sandbox teardown, so docker containers (`toren-sbx-<runId>`) outlived their runs indefinitely. The runtime now sweeps once a minute and removes containers whose runs are finished — plus day-old containers belonging to no known run. Live runs are never touched (their containers are disposable by design: the workspace directory is the state and is never deleted), and crash-orphaned E2B rows in `toren_control.sandboxes` are cleared the same way.

## 0.1.10 — 2026-08-26

- Fleet sign-in sheet: every worker registers its version in `toren_control.workers` with a heartbeat, and version skew across containers sharing one database is detected and reported — in the log on transition and every few minutes while it persists, and continuously in `GET /healthz` under `workers` (which also finally answers "what exactly is running against this database"). Skew during a rolling deploy clears itself; persistent skew means a deployment missed its upgrade. Detection, not enforcement: blocking on mismatch would break rolling deploys. Prompted by a production deployment running 0.1.7 and 0.1.9 side by side after a two-target deploy built only one image.

## 0.1.9 — 2026-08-26

- Telegram delivery can no longer be wedged by one message: replies over Telegram's 4,096-char limit are split at line/word boundaries and delivered in parts (previously the send failed forever and the chat's delivery cursor never advanced — a permanently dead chat). A message Telegram permanently refuses for any other reason is replaced by a short notice pointing at the run log instead of retrying eternally. Third production field report, third same-day fix.
- Defense-in-depth for the boot-log token fix: Telegram channel error strings are scrubbed of the bot token before they reach logs or `/healthz` (the token is embedded in every Telegram API URL, so a future fetch-stack change could otherwise echo it).

## 0.1.8 — 2026-08-26

- Security: `toren dev` no longer prints the console URL with the token embedded when `TOREN_API_TOKEN` is pinned — a pinned token is a long-lived credential and the boot log ends up in log aggregators (CloudWatch et al.). The pre-authenticated link still prints for ephemeral tokens, which rotate every restart. Reported from a production deployment.

All notable changes, per the [versioning & compatibility contract](https://toren.run/docs/reference/versioning). GitHub Releases mirror this file.

## 0.1.7 — 2026-08-25

Shaped by a second production field report: a Telegram poller's failure modes were indistinguishable from its quiet modes (22 silent hours, process RUNNING throughout).

- Telegram channel loops can no longer die silently: every failure path (DB connect, lock election, poll-state read, getUpdates, delivery scan) logs on the transition into failure and retries with backoff. Previously a single DB blip at boot killed inbound polling for the life of the process with zero log lines.
- Heartbeat: `poller alive, offset N` every 5 minutes while healthy; a FAILING line at the same cadence while not. No logs now always means not healthy.
- `GET /healthz` reports live channel health per bot: `elected`, `polling`, `lastPollOkAt`, `lastUpdateId` (the getUpdates confirm-offset, now queryable), `lastError`, `consecutiveFailures`.
- `TelegramChannel` gains `status()`, and `log`/`heartbeatMs` options.
- `toren run --json` no longer prints a human-readable line before the JSON; piping to `jq` works.
- Per-agent bots are now the standard Telegram posture: docs lead with `telegram.bot_token_env`, `toren init` scaffolds it, and the all-agents `TELEGRAM_BOT_TOKEN` bot is reframed as the operator's fleet bot (its invites expose the whole roster — don't hand them to outsiders). No behavior change.

## 0.1.6 — 2026-08-24

- Per-agent Telegram bots: `telegram.bot_token_env` in agent.yaml gives an agent its own bot (name, avatar, audience) next to or instead of the shared `TELEGRAM_BOT_TOKEN` one. Pairing, conversations, and delivery cursors are isolated per bot; `toren channels telegram invite --agent <name>` and `POST /channels/telegram/invites {agent}` mint scoped codes. Existing shared-bot pairings migrate untouched, and bot identity is keyed by agent name so token rotation keeps every pairing.
- New docs page: Model providers (auth per prefix, reasoning models, Bedrock ids, `TOREN_MODEL_PRICES`).

## 0.1.5 — 2026-08-24

- Amazon Bedrock provider: `bedrock/<model-id>` routes through the Converse API. Auth is the AWS credential chain (no API key), region from `AWS_REGION`; the SDK loads lazily like the other providers. On AWS the worker role needs `bedrock:InvokeModel`.

## 0.1.4 — 2026-08-24

- MCP serve channel: Toren is an MCP server. `toren mcp` serves a project over stdio to local clients (Claude Code, Cursor; workers run inside); every deployment also serves Streamable HTTP at `POST /mcp` behind the existing bearer tokens. Six tools: list_agents, start_run, run_status, list_runs, cancel_run, resolve_approval.

## 0.1.3 — 2026-08-23

First release shaped by a production field report (Fargate + RDS + Telegram).

- `toren jobs cancel <runId>` and `POST /runs/:id/cancel`: retire a stuck run; queued retries become no-ops.
- Opt-in poison-pill: `limits.maxAttemptsPerTask` fails a task terminally after N attempts instead of retrying forever.
- `reasoning_effort:` in agent.yaml passes through to OpenAI; gpt-5.6-family models can use tools again.
- `toren jobs show` prints the run's recorded error, with a hint to cancel while it retries.
- Cost roll-ups: `jobs show` and `GET /runs/:id` report calls, tokens, estimated dollars, and what a resume replayed instead of re-buying (`TOREN_MODEL_PRICES` extends the price table).
- OpenAI `/v1/responses` support: real `reasoning_effort` routes there, so gpt-5.6-family models get reasoning AND tools together.
- `toren jobs tail <runId>` and `GET /runs/:id/events/stream` (SSE): follow a run live until it settles; `client.tailRun(runId, onEvent)` in the SDK; console run pages update live.
- TypeScript host API reference: embed the runtime without the CLI (docs/reference/host-api).
- Docs: two-database-roles security pattern; agent.yaml reference for the new keys.

## 0.1.2 — 2026-08-23

External failures became first-class.

- A failing dependency's error is recorded on the run while it retries and clears on recovery (was: invisible).
- Exponential backoff between task retries (0.2s doubling, 60s cap; was: flat 0.2s).
- Startup preflight: one free authenticated call per provider in use; a dead key refuses to start (`TOREN_SKIP_PREFLIGHT=1` skips).
- `gen_ai.usage.*` token counts on every model-call span, so Langfuse/LangSmith cost views populate.
- An unreachable Postgres names its fix instead of printing an empty error.
- `mock/slow`: the offline echo model at 3s per call, so the quickstart kill test is reproducible without API keys.
- xlsx became an optional peer dependency: fresh installs are audit-clean; spreadsheet users `npm install xlsx`.
- A README on every npm package page.

## 0.1.1 — 2026-08-22

First working release on npm (0.1.0's scoped packages were lost to a registry mishap; the version is burned).

- Named processes: a `workflows/` directory, one file per process; `default_process`; selected by `--process`, `POST /runs {process}`, and schedules.
- The spawn arc: `run_process` and `check_run` builtins; a conversation starts a background run and gets messaged when it settles.
- `sql_query` builtin: read-only database access.
- E2B cloud sandbox backend with durable reconnect by recorded id; `TOREN_SANDBOX` selects the backend.
- Provider SDKs load lazily; a prefix never routed is never parsed.
- Client SDK reference, `GET /agent` discovery endpoint, OpenAPI spec at toren.run/openapi.json.

## 0.1.0 — 2026-08-22

Initial publish: the durable core (event log, digest-verified replay, waves, approvals, exactly-once schedules, sessions on four channels, docker sandbox, compose + AWS Terraform deployment).
