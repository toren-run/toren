# Event catalog reference

Every run is two-plus append-only streams in the agent's schema: `run` (written by the orchestrator holding the run lease) and `task:<taskId>` (written by that task's lease holder). Sequence numbers are per-stream and gapless; every append is a compare-and-append.

## `run` stream

| Event | Meaning |
|---|---|
| `RunCreated` / `RunStarted` | Run exists / first tick began |
| `SideEffectRecorded` | `ctx.now()` / `ctx.random()` value, recorded once |
| `TimerSet` / `TimerFired` | `ctx.sleep` began / wake consumed |
| `WavePlanned` | Wave dispatched: tasks, inputs, and the plan digest |
| `WaveDispatched` | Task hints enqueued |
| `WaveTaskSettled` | One task's terminal outcome absorbed |
| `WaveSettled` | Settle policy met; coverage summary |
| `StreamInvalidated` | Verified replay diverged (workflow edit); effects from `fromSeq` re-derive |
| `RunCompleted` / `RunFailed` / `RunCancelled` | Terminal |

## `task:<id>` stream

| Event | Meaning |
|---|---|
| `TaskStarted` | Loop (re)entered. `attempt` is the position in the current streak of failed cycles: 1 for a fresh turn, 2+ for a retry. A clean turn end resets it |
| `TaskAttemptFailed` | An attempt threw. `error`, `failureClass` (`rate_limit`, `provider_rejected`, `provider_error`, `network`, `internal`), HTTP `status` when there was one, `providerCalls` (requests this attempt sent), `stepId` of the model call in flight, and `retryInSeconds` / `retryAt` unless it was the last attempt |
| `LlmCallStarted` / `LlmCallCompleted` | Model request (with digest) / durable response + token usage |
| `LlmCallReissued` | A resumed attempt re-sent an open `LlmCallStarted` whose response never landed (`stepId`, `attempt`). One per provider hit, so retries are countable from the log |
| `PreludeResolved` | The turn's prelude (agent.yaml `prelude:`), recorded by value: `tool` and `text`, or `unchanged: true` when it matches the previous turn's. Replay applies it, never re-runs the tool |
| `ToolCallStarted` / `ToolCallCompleted` | Handler about to run (idempotency key recorded) / result |
| `ApprovalRequested` / `ApprovalResolved` | Task parked for a human / their decision |
| `InputRequested` / `UserMessage` | Session turn boundary: the agent yields the floor / the user's next turn (with channel) |
| `ContextCompacted` | Context fold recorded by value: `kind: "elide"` stubs old tool results, `kind: "summary"` replaces history before `keepFrom` with a recorded summary. Replay applies the payload, never recomputes |
| `StreamInvalidated` | Prompt/tool edit detected on replay; steps from `fromSeq` re-run |
| `TaskCompleted` / `TaskFailed` | Terminal for the task (`willRetry` marks retryable failures; `failureClass` says why) |

Payloads are versioned JSONB (`{ v: 1, ... }`). The log is the source of truth; `runs` table columns (`status`, `output`, `error`) are rebuildable projections. Full semantics: [Durability](../concepts/durability.md).
