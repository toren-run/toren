# Sessions

A session is a conversation with an agent that survives anything. Under the hood it is a durable run in session mode: the transcript is the event log, every turn is replay-verified, and a session that sits idle for a week costs nothing while it waits. When the next message arrives, the worker folds the whole conversation back from Postgres and continues exactly where it left off.

Three properties fall out of the event-sourced core, for free:

- **Parked turns cost zero compute.** Between your message and the next, no process is running and no tokens are burning. The conversation is just rows in Postgres.
- **A resumed session never re-pays a turn.** Kill the worker mid-reply and the successor replays the transcript from the log; completed model calls are never re-billed.
- **Turn-taking is strict.** A message is accepted only while the agent is waiting for input. Mid-turn, the stream has exactly one writer (the worker), so there is no race between your text and the agent's.

Sessions always talk to the crew's root agent. If the crew has a custom batch workflow (one that parses structured input, fans out waves, and so on), a conversation never touches it: chat goes to the agent, jobs go to the workflow. The bridge between the two is [background runs](background-runs.md): with the `run_process` builtin the conversation can trigger a named workflow as a durable run and get messaged when it settles.

## Where you talk

Every surface is a [channel](/channels/) over the same session protocol: the [console](/channels/console), the [CLI](/channels/cli) (`toren chat`), the [HTTP API](/channels/http-api), and [Telegram](/channels/telegram), with WhatsApp on the way. Background runs are also drivable from [MCP clients](/channels/mcp) like Claude Code and Cursor. A conversation started in one is visible in all of them, each message tagged with the channel it arrived from.

## Lifecycle

A session is `working` while the agent owns the turn, `awaiting_input` while you do, and `completed` once closed. Closing is explicit (`/end` in chat channels, `{"close": true}` over HTTP); until then the conversation stays open indefinitely at zero cost. Each turn gets a fresh step budget, so long conversations never starve against `maxSteps`.

A session that nobody closes grows forever, and every turn carries its whole history to the model. Chat channels can end idle conversations for you: on Telegram, `telegram.session_max_idle_hours` starts a fresh session when the previous message is older than that ([details](/channels/telegram#fresh-conversations-after-silence)).

## A prompt that changes: preludes

`instructions.md` is fixed for the life of a session, by design: replay verifies every recorded model call against the exact request that produced it, so the system prompt cannot shift under a running conversation. Some instructions do need to shift. A persona document someone edits, a policy that changes weekly, today's date.

A prelude handles that. Name one of the agent's tools, and the runtime calls it itself when each turn starts:

```yaml
prelude: read_soul        # or { tool: read_soul, args: { section: tone } }
```

What the tool returns is appended to the system prompt for that turn and recorded in the log as `PreludeResolved`. Three things follow:

- **An edit reaches a running conversation on its next message.** Nobody has to type `/new`, and the thread and its history survive.
- **Replay stays exact.** A resumed turn uses the prelude it recorded, never a fresh read, so a crash between an edit and a retry cannot change what the model was shown. When the text matches the previous turn's, the log records a one-line marker instead of another copy of the document.
- **Adding a prelude to a live session costs nothing extra.** Turns recorded before the prelude existed replay as they ran. Only the next turn onward carries it.

The tool runs with the agent's env, like any tool call, and its `timeoutMs` applies (default 30 seconds). If it fails, the attempt fails and retries with backoff. A turn never goes out with half a prompt.

