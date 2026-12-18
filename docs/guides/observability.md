# Observability

*How-to: see what your agents are doing.*

## OpenTelemetry (built in, vendor-neutral)

Toren emits standard OTel spans for every orchestrator tick (`toren.run.tick`), task (`toren.task`), model call (`toren.llm`, with `gen_ai.request.model`), and tool call (`toren.tool`). There is no toren dashboard by design, register any OTel SDK/exporter in your process and the spans flow to whatever backend you already run:

```ts
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
// configure your exporter, then:
provider.register();   // toren picks it up automatically (tracer is resolved per call)
```

No SDK registered → spans are no-ops with zero overhead.

Any OTLP backend works, including the LLM-specific ones: point an OTLP exporter at **Langfuse**'s or **LangSmith**'s OpenTelemetry endpoint (each documents its OTLP URL and auth headers) and Toren's traces appear there, with `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens` on every model-call span so their cost views populate. One deliberate boundary: prompts and responses are **not** span attributes. Payload content stays in your Postgres event log, so nothing sensitive rides to a third-party trace backend by default; the trace shows shape, timing, models, and spend, and the log holds the words.

## The event log is the deep trace

Every run's full history, prompts, responses, tool args/results, token usage, timings, is queryable SQL in the agent's schema. `toren jobs show <runId>` gives the summary; `store.read(runId, stream)` gives everything. This is the audit trail regulated deployments need, with no extra system.

## Cost per run, from the log

`toren jobs show <runId>` (and `GET /runs/:id` as `usage`) rolls up every model call recorded in the run: calls, tokens in/out, an estimated dollar cost, and the number the runtime exists for: how many completed calls a resume replayed from the log instead of re-buying, and what that was worth. Prices come from a built-in table; extend or override it with `TOREN_MODEL_PRICES` (JSON, USD per million tokens, e.g. `{"openai/gpt-5.5":{"in":1.25,"out":10}}`). Models without a price report tokens and skip the dollars rather than inventing them.

## When an attempt fails

A provider error, a dropped connection, or a database blip inside a task fails that attempt, and the runtime retries it. Every failed attempt leaves three records, so a retry loop can never be silent:

- **An event.** `TaskAttemptFailed` in the task stream carries the error, its failure class, the HTTP status, how many provider requests the attempt sent, which model call was in flight, and when the next attempt may start. A resumed attempt that re-sends an open model call also records `LlmCallReissued`, so "how many times did we hit the provider" is a count, not a guess.
- **A log line.** The worker writes one warning per failed attempt, for example `toren worker: run 3f9c… (reporter) task w0t0 attempt 3 failed [rate_limit]: 429 Rate limit reached; retrying in 20.0s`.
- **The run's error.** While the task retries, `toren jobs show` and `GET /runs/:id` show the latest reason. When it gives up, the error keeps it: `gave up after 200 attempts (limits.maxAttemptsPerTask); last failure: <reason>`.

The failure class decides what happens next:

| Class | What it covers | Retry |
|---|---|---|
| `rate_limit` | HTTP 429 | Yes, after the provider's `Retry-After` when it sends one |
| `provider_rejected` | Any other 4xx: bad request, auth, model not found, context too long | No. The same request would fail the same way, so the task fails at once with the reason |
| `provider_error` | 5xx, overloaded (529), 408, 409 | Yes, with backoff |
| `network` | No HTTP answer: reset, refused, DNS, timeout | Yes, with backoff |
| `internal` | Anything else thrown inside the runtime | Yes, with backoff |

Backoff is exponential from 0.2 seconds, capped at 5 minutes, with jitter so a fleet of failing runs does not retry in lockstep. The clock lives in the log: each `TaskAttemptFailed` records `retryAt`, and a hint that arrives early waits out the remainder without starting an attempt. Retries therefore slow down no matter how often the guardian sweep re-nudges the run. `limits.maxAttemptsPerTask` counts consecutive failed attempts, and a turn that ends cleanly resets it.

`toren jobs show` sums it up in one line: `failed attempts: 12 (12 provider requests); last: [rate_limit] 429 Rate limit reached`. `toren jobs tail` prints each event as it lands.

## Gaps (planned)

Fleet dashboards and cross-run analytics are on the roadmap.
