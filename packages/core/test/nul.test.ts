import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createPool, tx } from "../src/db.js";
import { migrateControl, provisionAgent } from "../src/migrate.js";
import { PgStateStore } from "../src/store.js";
import { PgFiles } from "../src/files.js";
import { ev } from "../src/events.js";
import { defineTool } from "../src/tools.js";
import { MockProvider } from "../src/providers/mock.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../src/model.js";
import { runTaskLoop, TaskRetryError, type AgentSpec } from "../src/loop.js";

const pool = createPool();
const store = new PgStateStore(pool, "agent_nultest");

// A PDF page as some extractors return it: text with an embedded NUL.
const extract = defineTool({
  name: "extract_pdf",
  description: "Extract a page.",
  input: z.object({}),
  effects: "none",
  idempotency: "none",
  approval: "never",
  handler: async () => "Revenue Q3\u0000\u0000 4.2M",
});

beforeAll(async () => {
  await tx(pool, async (c) => { await migrateControl(c); await provisionAgent(c, "nultest"); });
});
afterAll(async () => { await pool.end(); });

test("a NUL in a payload no longer fails the append (Postgres jsonb rejects U+0000)", async () => {
  const runId = randomUUID();
  const r = await store.append(runId, "task:t0", 0, [ev("UserMessage", { text: "a\u0000b" })]);
  expect(r.ok).toBe(true);
  expect((await store.read(runId, "task:t0"))[0]!.payload.text).toBe("a�b");
  const files = new PgFiles(pool);
  const f = await files.put({ name: "x.pdf", mediaType: "application/pdf", data: Buffer.from("%PDF"), pages: ["p1\u0000"] });
  expect((await files.get(f.id))?.pages).toEqual(["p1�"]);
});

test("a tool result with a NUL completes the task, and a resume replays it without re-paying", async () => {
  const agent: AgentSpec = { model: "mock/m", system: "s", tools: [extract], maxTokens: 50, maxSteps: 5 };
  const script = () => [
    { content: [{ type: "toolUse" as const, id: "tu1", name: "extract_pdf", input: {} }], stopReason: "toolUse" as const },
    { content: [{ type: "text" as const, text: "Q3 revenue was 4.2M\u0000" }], stopReason: "endTurn" as const },
  ];
  const runId = randomUUID();
  const first = new MockProvider(script());
  const done = await runTaskLoop({ store, provider: first, runId, taskId: "t0", agent, input: "read the report" });
  expect(done).toEqual({ status: "completed", output: "Q3 revenue was 4.2M�" });

  // Replay from the log: every recorded request matches the live one, so nothing is invalidated or re-bought.
  const second = new MockProvider([]);
  const again = await runTaskLoop({ store, provider: second, runId, taskId: "t0", agent, input: "read the report" });
  expect(again.status).toBe("completed");
  expect(second.calls).toBe(0);
  const events = await store.read(runId, "task:t0");
  expect(events.filter((e) => e.type === "StreamInvalidated")).toHaveLength(0);
  expect(events.find((e) => e.type === "ToolCallCompleted")!.payload.result).toBe("Revenue Q3�� 4.2M");
});

test("when recording a paid reply is what failed, the attempt says the provider answered", async () => {
  class FailsRecordingOnce extends PgStateStore {
    tripped = false;
    override async append(...a: Parameters<PgStateStore["append"]>): ReturnType<PgStateStore["append"]> {
      if (!this.tripped && a[3].some((e) => e.type === "LlmCallCompleted")) {
        this.tripped = true;
        throw new Error("unsupported Unicode escape sequence");
      }
      return super.append(...a);
    }
  }
  const flaky = new FailsRecordingOnce(pool, "agent_nultest");
  const provider: ModelProvider = {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      void req;
      return { content: [{ type: "text", text: "ok" }], stopReason: "endTurn", usage: { inputTokens: 60_000, outputTokens: 10 } };
    },
  };
  const runId = randomUUID();
  const e = await runTaskLoop({ store: flaky, provider, runId, taskId: "t0", agent: { model: "mock/m", system: "s", tools: [], maxTokens: 50, maxSteps: 5 }, input: "hi" }).catch((x) => x);
  expect(e).toBeInstanceOf(TaskRetryError);
  const failed = (await store.read(runId, "task:t0")).find((x) => x.type === "TaskAttemptFailed")!;
  expect(failed.payload).toMatchObject({ failureClass: "internal", providerCalls: 1, stepId: "s2", providerAnswered: true, error: "unsupported Unicode escape sequence" });
});
