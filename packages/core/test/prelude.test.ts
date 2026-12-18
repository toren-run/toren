import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createPool, tx } from "../src/db.js";
import { migrateControl, provisionAgent } from "../src/migrate.js";
import { PgStateStore } from "../src/store.js";
import { ev, type RecordedEvent } from "../src/events.js";
import { defineTool } from "../src/tools.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "../src/model.js";
import { runTaskLoop, TaskRetryError, type AgentSpec, type TaskLoopArgs } from "../src/loop.js";

const pool = createPool();
const store = new PgStateStore(pool, "agent_preludetest");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The CEO-editable document, read by a tool. */
let soul = "";
let soulReads = 0;
let soulBroken = false;
const readSoul = defineTool({
  name: "read_soul",
  description: "Read the current soul document.",
  input: z.object({}),
  effects: "none",
  idempotency: "none",
  approval: "never",
  handler: async () => {
    soulReads += 1;
    if (soulBroken) throw new Error("soul store unreachable");
    return soul;
  },
});

/** Records the system prompt of every paid call; fails once on demand. */
class SpyProvider implements ModelProvider {
  systems: string[] = [];
  failNext = false;
  async complete(req: ModelRequest): Promise<ModelResponse> {
    this.systems.push(req.system);
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    }
    return { content: [{ type: "text", text: `reply ${this.systems.length}` }], stopReason: "endTurn", usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

const base: AgentSpec = { model: "mock/m", system: "You are the CFO.", tools: [readSoul], maxTokens: 50, maxSteps: 5 };
const withPrelude: AgentSpec = { ...base, prelude: { tool: "read_soul" } };
const args = (provider: ModelProvider, runId: string, agent: AgentSpec): TaskLoopArgs =>
  ({ store, provider, runId, taskId: "t0", agent, input: "hello", sessionMode: true });
const read = (runId: string) => store.read(runId, "task:t0");
const ofType = (es: RecordedEvent[], t: string) => es.filter((e) => e.type === t);
async function say(runId: string, text: string): Promise<void> {
  const head = (await read(runId)).at(-1)!.seq;
  const r = await store.append(runId, "task:t0", head, [ev("UserMessage", { text })]);
  if (!r.ok) throw new Error("append raced");
}

beforeAll(async () => {
  await tx(pool, async (c) => { await migrateControl(c); await provisionAgent(c, "preludetest"); });
  await pool.query(`TRUNCATE agent_preludetest.events, agent_preludetest.streams, agent_preludetest.leases, agent_preludetest.blobs, agent_preludetest.runs CASCADE`);
});
afterAll(async () => { await pool.end(); });

test("a soul edit reaches a running session on its next message, and the thread survives", async () => {
  const provider = new SpyProvider();
  const runId = randomUUID();
  soul = "Tone: formal.";
  expect((await runTaskLoop(args(provider, runId, withPrelude))).status).toBe("awaitingInput");
  expect(provider.systems.at(-1)).toMatch(/You are the CFO\.[\s\S]*\n\nTone: formal\.$/);

  // The CEO edits the soul between messages. No /new, no reset.
  soul = "Tone: casual. Always answer in shekels.";
  await say(runId, "what did we spend?");
  expect((await runTaskLoop(args(provider, runId, withPrelude))).status).toBe("awaitingInput");
  expect(provider.systems.at(-1)).toMatch(/\n\nTone: casual\. Always answer in shekels\.$/);

  // Unchanged document: recorded as a marker, not a second copy.
  await say(runId, "and last month?");
  await runTaskLoop(args(provider, runId, withPrelude));
  expect(provider.systems.at(-1)).toMatch(/shekels\.$/);

  const preludes = ofType(await read(runId), "PreludeResolved").map((e) => e.payload);
  expect(preludes).toEqual([
    { v: 1, tool: "read_soul", text: "Tone: formal." },
    { v: 1, tool: "read_soul", text: "Tone: casual. Always answer in shekels." },
    { v: 1, tool: "read_soul", unchanged: true },
  ]);
  // Same conversation all along: every turn replayed for free, nothing voided.
  expect(provider.systems).toHaveLength(3);
  expect(ofType(await read(runId), "StreamInvalidated")).toHaveLength(0);
  expect(ofType(await read(runId), "InputRequested")).toHaveLength(3);
});

test("a resumed turn replays its recorded prelude by value, even if the document changed since", async () => {
  const provider = new SpyProvider();
  const runId = randomUUID();
  soul = "v1";
  await runTaskLoop(args(provider, runId, withPrelude));

  soul = "v2";
  await say(runId, "next");
  provider.failNext = true; // the turn's model call dies mid-flight
  const e = await runTaskLoop(args(provider, runId, withPrelude)).catch((x) => x);
  expect(e).toBeInstanceOf(TaskRetryError);

  soul = "v3"; // edited while the turn was retrying
  const readsBefore = soulReads;
  await sleep(e.delaySeconds * 1000 + 50);
  expect((await runTaskLoop(args(provider, runId, withPrelude))).status).toBe("awaitingInput");

  // The re-issued call is byte-identical to the one that failed: same recorded prelude.
  expect(provider.systems.slice(-2)).toEqual([provider.systems.at(-2), provider.systems.at(-2)]);
  expect(provider.systems.at(-1)).toMatch(/\n\nv2$/);
  expect(soulReads).toBe(readsBefore); // replay never re-ran the prelude tool
  expect(ofType(await read(runId), "StreamInvalidated")).toHaveLength(0);
  expect(ofType(await read(runId), "LlmCallReissued")).toHaveLength(1);
});

test("adding a prelude to a live session never re-pays its old turns", async () => {
  const provider = new SpyProvider();
  const runId = randomUUID();
  await runTaskLoop(args(provider, runId, base)); // turn 1, recorded with no prelude
  await say(runId, "turn two");
  await runTaskLoop(args(provider, runId, base));
  expect(provider.systems).toHaveLength(2);

  soul = "New rule: be brief.";
  await say(runId, "turn three");
  await runTaskLoop(args(provider, runId, withPrelude));

  expect(provider.systems).toHaveLength(3); // only the new turn was paid
  expect(provider.systems[0]).not.toContain("be brief");
  expect(provider.systems[2]).toMatch(/\n\nNew rule: be brief\.$/);
  expect(ofType(await read(runId), "StreamInvalidated")).toHaveLength(0);
  expect(ofType(await read(runId), "PreludeResolved")).toHaveLength(1);
});

test("a failing prelude fails the attempt with its reason and retries; a turn never runs on a partial prompt", async () => {
  const provider = new SpyProvider();
  const runId = randomUUID();
  soulBroken = true;
  try {
    const e = await runTaskLoop(args(provider, runId, withPrelude)).catch((x) => x);
    expect(e).toBeInstanceOf(TaskRetryError);
    expect(e.message).toBe("prelude read_soul failed: soul store unreachable");
    expect(provider.systems).toHaveLength(0);
    const [failed] = ofType(await read(runId), "TaskAttemptFailed");
    expect(failed!.payload).toMatchObject({ failureClass: "internal", providerCalls: 0 });
    expect(failed!.payload.stepId).toBeUndefined();
  } finally {
    soulBroken = false;
  }
});

test("task mode resolves the prelude once, at the start", async () => {
  const provider = new SpyProvider();
  const runId = randomUUID();
  soul = "Policy: cite sources.";
  const r = await runTaskLoop({ ...args(provider, runId, withPrelude), sessionMode: false });
  expect(r.status).toBe("completed");
  expect(provider.systems[0]).toBe("You are the CFO.\n\nPolicy: cite sources.");
  expect(ofType(await read(runId), "PreludeResolved")).toHaveLength(1);
});
