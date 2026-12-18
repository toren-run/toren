import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { createPool, tx } from "../src/db.js";
import { migrateControl, provisionAgent } from "../src/migrate.js";
import { PgStateStore } from "../src/store.js";
import { PgQueue } from "../src/queue.js";
import { PgLeases } from "../src/leases.js";
import { ev, type RecordedEvent } from "../src/events.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../src/model.js";
import { runTaskLoop, TaskDeferredError, TaskRetryError, type AgentSpec, type TaskLoopArgs } from "../src/loop.js";
import { startRun, type TickDeps } from "../src/orchestrator.js";
import { LocalWorkerRuntime } from "../src/worker.js";
import { sweep } from "../src/guardians.js";
import type { WorkflowFn } from "../src/workflow.js";
import { runUsage } from "../src/usage.js";

const pool = createPool();
const SCHEMA = "agent_retrytest";
const store = new PgStateStore(pool, SCHEMA);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Throws `fail()` for the first `failures` calls (Infinity = always), then answers. */
class FailingProvider implements ModelProvider {
  calls = 0;
  constructor(private fail: () => unknown, private failures = Infinity) {}
  async complete(req: ModelRequest): Promise<ModelResponse> {
    void req;
    this.calls += 1;
    if (this.calls <= this.failures) throw this.fail();
    return { content: [{ type: "text", text: "ok" }], stopReason: "endTurn", usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

const spec: AgentSpec = { model: "mock/m", system: "s", tools: [], maxTokens: 50, maxSteps: 5 };
const wf: WorkflowFn = async (ctx) => {
  const w = await ctx.wave("main", [ctx.task("main", ctx.input)]);
  return w.results[0]?.output ?? "";
};
const args = (provider: ModelProvider, runId: string, agent: AgentSpec = spec, extra: Partial<TaskLoopArgs> = {}): TaskLoopArgs =>
  ({ store, provider, runId, taskId: "t0", agent, input: "the CEO's finance question", ...extra });
const events = async (runId: string, type?: string): Promise<RecordedEvent[]> =>
  (await store.read(runId, "task:t0")).filter((e) => !type || e.type === type);

beforeAll(async () => {
  await tx(pool, async (c) => { await migrateControl(c); await provisionAgent(c, "retrytest"); });
  await pool.query(`TRUNCATE ${SCHEMA}.events, ${SCHEMA}.streams, ${SCHEMA}.leases, ${SCHEMA}.blobs, ${SCHEMA}.runs CASCADE`);
  await pool.query(`TRUNCATE toren_control.queue_messages, toren_control.dead_letters`);
});
afterAll(async () => { await pool.end(); });

test("a provider 4xx fails the task at once, and the stream says what, where, and how many calls", async () => {
  const provider = new FailingProvider(() => Object.assign(new Error("400 Invalid 'input[12].output': string too long"), { status: 400 }));
  const runId = randomUUID();
  const r = await runTaskLoop(args(provider, runId));

  expect(r.status).toBe("failed");
  expect(r.status === "failed" && r.error).toMatch(/^provider_rejected: 400 Invalid 'input\[12\]\.output': string too long \(not retried/);
  expect(provider.calls).toBe(1);
  const [failed] = await events(runId, "TaskAttemptFailed");
  expect(failed!.payload).toMatchObject({ attempt: 1, failureClass: "provider_rejected", status: 400, providerCalls: 1, stepId: "s2" });
  expect(failed!.payload.retryAt).toBeUndefined();
  const [terminal] = await events(runId, "TaskFailed");
  expect(terminal!.payload).toMatchObject({ willRetry: false, failureClass: "provider_rejected" });
});

test("a persistent fault backs off on a recorded clock, counts every provider hit, and gives up with the last reason", async () => {
  const provider = new FailingProvider(() => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  const runId = randomUUID();
  const agent = { ...spec, maxTaskAttempts: 3 };

  const first = await runTaskLoop(args(provider, runId, agent)).catch((e) => e);
  expect(first).toBeInstanceOf(TaskRetryError);
  expect(first).toMatchObject({ attempt: 1, failureClass: "network" });
  expect(first.delaySeconds).toBeGreaterThanOrEqual(0.1);

  // A hint that arrives inside the backoff starts nothing: no TaskStarted, no provider call.
  const early = await runTaskLoop(args(provider, runId, agent)).catch((e) => e);
  expect(early).toBeInstanceOf(TaskDeferredError);
  expect(await events(runId, "TaskStarted")).toHaveLength(1);
  expect(provider.calls).toBe(1);

  await sleep(first.delaySeconds * 1000 + 50);
  const second = await runTaskLoop(args(provider, runId, agent)).catch((e) => e);
  expect(second).toMatchObject({ attempt: 2, failureClass: "network" });

  await sleep(second.delaySeconds * 1000 + 50);
  const third = await runTaskLoop(args(provider, runId, agent));
  expect(third).toEqual({
    status: "failed",
    error: "gave up after 3 attempts (limits.maxAttemptsPerTask); last failure: read ECONNRESET",
  });

  expect(provider.calls).toBe(3);
  const failures = await events(runId, "TaskAttemptFailed");
  expect(failures.map((e) => [e.payload.attempt, e.payload.failureClass, e.payload.providerCalls, e.payload.stepId]))
    .toEqual([[1, "network", 1, "s2"], [2, "network", 1, "s2"], [3, "network", 1, "s2"]]);
  // The open LlmCallStarted is reused on resume; each re-issue is now on the record.
  expect((await events(runId, "LlmCallReissued")).map((e) => e.payload)).toEqual([
    { v: 1, stepId: "s2", attempt: 2 }, { v: 1, stepId: "s2", attempt: 3 },
  ]);
  expect(await events(runId, "LlmCallStarted")).toHaveLength(1);
});

test("429 waits exactly as long as the provider asked", async () => {
  const provider = new FailingProvider(() => Object.assign(new Error("429 Rate limit reached"), { status: 429, headers: { "retry-after": "7" } }));
  const runId = randomUUID();
  const e = await runTaskLoop(args(provider, runId)).catch((x) => x);
  expect(e).toBeInstanceOf(TaskRetryError);
  expect(e).toMatchObject({ failureClass: "rate_limit", delaySeconds: 7 });
  const [failed] = await events(runId, "TaskAttemptFailed");
  expect(failed!.payload).toMatchObject({ failureClass: "rate_limit", status: 429, retryInSeconds: 7 });
  const early = await runTaskLoop(args(provider, runId)).catch((x) => x);
  expect(early).toBeInstanceOf(TaskDeferredError);
  expect(early.delaySeconds).toBeGreaterThan(6);
});

test("a clean turn ends the attempt streak, so a long session's old faults never count against today", async () => {
  const provider = new FailingProvider(() => Object.assign(new Error("503 overloaded"), { status: 503 }), 1);
  const runId = randomUUID();
  const session = { sessionMode: true };
  const e = await runTaskLoop(args(provider, runId, spec, session)).catch((x) => x);
  expect(e).toBeInstanceOf(TaskRetryError);
  await sleep(e.delaySeconds * 1000 + 50);
  expect((await runTaskLoop(args(provider, runId, spec, session))).status).toBe("awaitingInput");

  const head = (await store.read(runId, "task:t0")).at(-1)!.seq;
  await store.append(runId, "task:t0", head, [ev("UserMessage", { text: "next question" })]);
  expect((await runTaskLoop(args(provider, runId, spec, session))).status).toBe("awaitingInput");
  expect((await events(runId, "TaskStarted")).map((x) => x.payload.attempt)).toEqual([1, 2, 1]);
});

test("hint spam cannot outrun the backoff: a sweep every 100ms still yields a handful of attempts, each after its recorded delay", { timeout: 30_000 }, async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const provider = new FailingProvider(() => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
  const deps: TickDeps = {
    store, queue: new PgQueue(pool), leases: new PgLeases(pool, SCHEMA),
    provider, agents: { main: spec }, workflows: { main: wf },
  };
  const worker = new LocalWorkerRuntime({ retrytest: deps }, { concurrency: 2, pollMs: 10 });
  worker.start();
  try {
    const runId = await startRun(deps, { agent: "retrytest", input: "go" });
    const until = Date.now() + 3_000;
    while (Date.now() < until) {
      await sweep(deps, "retrytest"); // far more aggressive than the 5s production sweep
      await sleep(100);
    }
    const all = await store.read(runId, "task:w0t0");
    const starts = all.filter((e) => e.type === "TaskStarted");
    const failures = all.filter((e) => e.type === "TaskAttemptFailed");
    // 0.1+0.2+0.4+0.8+1.6s minimum backoff fits at most six attempts into three seconds
    // (the per-message count it replaced allowed one every ~0.3s here).
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(starts.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < starts.length; i++) {
      // Each attempt starts no earlier than the previous failure's recorded retryAt
      // (the deferral check rounds off the last 50ms; allow a little DB clock skew).
      const earlyMs = Date.parse(String(failures[i - 1]!.payload.retryAt)) - starts[i]!.recordedAt.getTime();
      expect(earlyMs).toBeLessThan(100);
    }
    // One warn line per failed attempt, naming the run, the class, and the delay.
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(runId));
    expect(lines.length).toBe(failures.length);
    expect(lines[0]).toMatch(/\(retrytest\) task w0t0 attempt 1 failed \[network\]: read ECONNRESET; retrying in \d+\.\ds$/);
    // "How many times did we hit the provider" now has an answer from the log alone.
    const usage = await runUsage(store, runId);
    expect(usage.failedAttempts).toBe(failures.length);
    expect(usage.failedProviderCalls).toBe(failures.length);
    expect(usage.lastFailure).toMatchObject({ failureClass: "network", error: "read ECONNRESET" });
    const run = await store.getRun(runId);
    expect(String(run!.error)).toMatch(/^read ECONNRESET \(task w0t0 attempt \d+, network; retrying in \d+\.\ds\)$/);
  } finally {
    await worker.stop();
    warn.mockRestore();
  }
});
