import { afterAll, beforeAll, expect, test } from "vitest";
import {
  createPool, tx, migrateControl, provisionAgent, getSession,
  PgStateStore, PgQueue, PgLeases, LocalWorkerRuntime,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type TickDeps, type WorkflowFn,
} from "@toren-run/core";
import { TelegramChannel } from "../src/telegram.js";

const pool = createPool();
const ALICE = 3001, BOB = 3002;

/** Replies with the last user text and how many user turns the model was shown. */
class Counter implements ModelProvider {
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const users = req.messages.filter((m) => m.role === "user");
    const t = users.at(-1)!.content.find((b) => b.type === "text");
    return { content: [{ type: "text", text: `re:${t && t.type === "text" ? t.text : "?"} (${users.length} turns)` }], stopReason: "endTurn", usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

class FakeTelegram {
  private updates: unknown[] = [];
  private nextId = 1;
  sent: { chat_id: number; text: string }[] = [];
  text(from: number, text: string): void {
    this.updates.push({ update_id: this.nextId++, message: { message_id: this.nextId, from: { id: from }, chat: { id: from, type: "private" }, text } });
  }
  fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const method = String(url).split("/").at(-1)!;
    const params = init?.body ? JSON.parse(String(init.body)) : {};
    let result: unknown = true;
    if (method === "getUpdates") result = this.updates.filter((x: any) => x.update_id >= (params.offset ?? 0));
    else if (method === "sendMessage") { this.sent.push({ chat_id: params.chat_id, text: params.text }); result = { message_id: 0 }; }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  async reply(chat: number, prefix: string, ms = 15_000): Promise<string> {
    const start = Date.now();
    for (;;) {
      const hit = this.sent.find((m) => m.chat_id === chat && m.text.startsWith(prefix));
      if (hit) return hit.text;
      if (Date.now() - start > ms) throw new Error(`timed out waiting for "${prefix}"; sent: ${JSON.stringify(this.sent)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const wf: WorkflowFn = async (ctx) => (await ctx.wave("main", [ctx.task("main", ctx.input)])).results[0]?.output ?? "";
const spec: AgentSpec = { model: "mock/m", system: "s", tools: [], maxTokens: 100, maxSteps: 3 };

let worker: LocalWorkerRuntime, chIdle: TelegramChannel, chKeep: TelegramChannel, tgIdle: FakeTelegram, tgKeep: FakeTelegram;
let storeIdle: PgStateStore;

const binding = async (botKey: string, chat: number): Promise<string> =>
  (await pool.query("SELECT run_id FROM toren_control.telegram_bindings WHERE bot_key = $1 AND chat_id = $2", [botKey, chat])).rows[0].run_id;
/** Pretend the conversation went quiet `hours` ago. */
const age = (schema: string, runId: string, hours: number) =>
  pool.query(`UPDATE ${schema}.events SET recorded_at = recorded_at - make_interval(hours => $2) WHERE run_id = $1`, [runId, hours]);

beforeAll(async () => {
  await tx(pool, async (c) => { await migrateControl(c); await provisionAgent(c, "tgidle"); await provisionAgent(c, "tgkeep"); });
  for (const s of ["agent_tgidle", "agent_tgkeep"]) await pool.query(`TRUNCATE ${s}.events, ${s}.streams, ${s}.leases, ${s}.blobs, ${s}.runs CASCADE`);
  await pool.query("TRUNCATE toren_control.queue_messages, toren_control.telegram_bindings, toren_control.telegram_poll_state");
  const provider = new Counter();
  const mk = (schema: string): TickDeps => ({
    store: new PgStateStore(pool, schema), queue: new PgQueue(pool), leases: new PgLeases(pool, schema),
    provider, agents: { main: spec }, workflows: { main: wf },
  });
  const depsIdle = mk("agent_tgidle"), depsKeep = mk("agent_tgkeep");
  storeIdle = depsIdle.store;
  worker = new LocalWorkerRuntime({ tgidle: depsIdle, tgkeep: depsKeep }, { concurrency: 2 });
  worker.start();
  const allowed = new Set([ALICE, BOB]);
  tgIdle = new FakeTelegram(); tgKeep = new FakeTelegram();
  chIdle = new TelegramChannel({
    botToken: "i", botKey: "agent:tgidle", byAgent: { tgidle: depsIdle }, defaultAgent: "tgidle", pool, allowedUsers: allowed,
    fetchImpl: tgIdle.fetch, pollTimeoutSec: 0, deliverMs: 150, sessionMaxIdleHours: { tgidle: 24 },
  });
  chKeep = new TelegramChannel({
    botToken: "k", botKey: "agent:tgkeep", byAgent: { tgkeep: depsKeep }, defaultAgent: "tgkeep", pool, allowedUsers: allowed,
    fetchImpl: tgKeep.fetch, pollTimeoutSec: 0, deliverMs: 150,
  });
  chIdle.start(); chKeep.start();
});

afterAll(async () => {
  await chIdle.stop(); await chKeep.stop();
  await worker.stop();
  await pool.end();
});

test("a message after the idle limit starts a fresh session; inside it the thread continues", async () => {
  tgIdle.text(ALICE, "first");
  expect(await tgIdle.reply(ALICE, "re:first")).toBe("re:first (1 turns)");
  const first = await binding("agent:tgidle", ALICE);

  tgIdle.text(ALICE, "second");
  expect(await tgIdle.reply(ALICE, "re:second")).toBe("re:second (2 turns)"); // 23h59m of silence would be the same
  expect(await binding("agent:tgidle", ALICE)).toBe(first);

  await age("agent_tgidle", first, 25);
  tgIdle.text(ALICE, "third");
  expect(await tgIdle.reply(ALICE, "re:third")).toBe("re:third (1 turns)"); // fresh context, fresh prompt
  const fresh = await binding("agent:tgidle", ALICE);
  expect(fresh).not.toBe(first);

  // The old session is closed, not orphaned: its history stays in the log.
  const deadline = Date.now() + 10_000;
  let old = await getSession(storeIdle, first);
  while (old!.state !== "completed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    old = await getSession(storeIdle, first);
  }
  expect(old!.state).toBe("completed");
  expect(old!.transcript.filter((t) => t.role === "user").map((t) => t.text)).toEqual(["first", "second"]);
});

test("without the setting, sessions never expire", async () => {
  tgKeep.text(BOB, "hello");
  await tgKeep.reply(BOB, "re:hello");
  const run = await binding("agent:tgkeep", BOB);
  await age("agent_tgkeep", run, 24 * 90);
  tgKeep.text(BOB, "still there?");
  expect(await tgKeep.reply(BOB, "re:still there?")).toBe("re:still there? (2 turns)");
  expect(await binding("agent:tgkeep", BOB)).toBe(run);
});
