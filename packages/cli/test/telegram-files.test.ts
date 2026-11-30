import { afterAll, beforeAll, expect, test } from "vitest";
import {
  BUILTIN_TOOLS, createPool, tx, migrateControl, provisionAgent,
  PgStateStore, PgQueue, PgLeases, PgFiles, LocalWorkerRuntime,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type TickDeps, type WorkflowFn,
} from "@toren-run/core";
import { TelegramChannel } from "../src/telegram.js";

const pool = createPool();
const ALICE = 2001, BOB = 2002, CAROL = 2003, DAVE = 2004, ERIN = 2005;
const STRANGER = 9091;

/** Echoes the last user text and records whether that turn carried an image. */
class Recorder implements ModelProvider {
  images: { mediaType: string }[] = [];
  async complete(req: ModelRequest): Promise<ModelResponse> {
    const last = [...req.messages].reverse().find((m) => m.role === "user")!;
    for (const b of last.content) if (b.type === "image") this.images.push({ mediaType: b.mediaType });
    const t = last.content.find((b) => b.type === "text");
    return { content: [{ type: "text", text: `re:${t && t.type === "text" ? t.text : "?"}` }], stopReason: "endTurn", usage: { inputTokens: 1, outputTokens: 1 } };
  }
}

/** In-memory Bot API with file hosting: getFile + the /file/bot<token>/<path> download route. */
class FakeTelegram {
  private updates: unknown[] = [];
  private nextId = 1;
  private hosted = new Map<string, Buffer>();
  sent: { chat_id: number; text: string }[] = [];
  getFileCalls = 0;

  private push(from: number, body: Record<string, unknown>): void {
    this.updates.push({ update_id: this.nextId++, message: { message_id: this.nextId, from: { id: from }, chat: { id: from, type: "private" }, ...body } });
  }
  text(from: number, text: string): void { this.push(from, { text }); }
  document(from: number, file_name: string, data: Buffer, extra: Record<string, unknown> = {}, declaredSize?: number): void {
    const file_id = `doc${this.nextId}`;
    this.hosted.set(file_id, data);
    this.push(from, { document: { file_id, file_name, file_size: declaredSize ?? data.length }, ...extra });
  }
  photo(from: number, data: Buffer, extra: Record<string, unknown> = {}): void {
    const file_id = `ph${this.nextId}`;
    this.hosted.set(file_id, data);
    this.push(from, { photo: [{ file_id: `${file_id}s`, file_size: 10 }, { file_id, file_size: data.length }], ...extra });
  }
  voice(from: number): void { this.push(from, { voice: { file_id: "v1" } }); }

  fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/file/bot")) {
      const data = this.hosted.get(u.split("/").at(-1)!);
      return data ? new Response(new Uint8Array(data)) : new Response("not found", { status: 404 });
    }
    const method = u.split("/").at(-1)!;
    const params = init?.body ? JSON.parse(String(init.body)) : {};
    let result: unknown = true;
    if (method === "getUpdates") result = this.updates.filter((x: any) => x.update_id >= (params.offset ?? 0));
    else if (method === "sendMessage") { this.sent.push({ chat_id: params.chat_id, text: params.text }); result = { message_id: 0 }; }
    else if (method === "getFile") {
      this.getFileCalls++;
      const data = this.hosted.get(params.file_id);
      result = { file_id: params.file_id, file_path: params.file_id, file_size: data?.length };
    }
    return new Response(JSON.stringify({ ok: true, result }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  async waitFor(pred: () => boolean, ms = 15_000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > ms) throw new Error(`timed out; sent so far: ${JSON.stringify(this.sent)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  to(chat: number): string[] { return this.sent.filter((m) => m.chat_id === chat).map((m) => m.text); }
}

const wf: WorkflowFn = async (ctx) => (await ctx.wave("main", [ctx.task("main", ctx.input)])).results[0]?.output ?? "";
const reader: AgentSpec = { model: "mock/m", system: "s", tools: [BUILTIN_TOOLS.read_attachment!], maxTokens: 100, maxSteps: 3 };
const plain: AgentSpec = { model: "mock/m", system: "s", tools: [], maxTokens: 100, maxSteps: 3, vision: false };

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const EXE = Buffer.concat([Buffer.from("MZ"), Buffer.from(Array.from({ length: 400 }, (_, i) => 0x80 + (i % 120)))]);

let provider: Recorder, worker: LocalWorkerRuntime, chR: TelegramChannel, chP: TelegramChannel, tgR: FakeTelegram, tgP: FakeTelegram;
const runs = async (schema: string) => Number((await pool.query(`SELECT count(*)::int AS n FROM ${schema}.runs`)).rows[0].n);

beforeAll(async () => {
  await tx(pool, async (c) => { await migrateControl(c); await provisionAgent(c, "tgfread"); await provisionAgent(c, "tgfplain"); });
  for (const s of ["agent_tgfread", "agent_tgfplain"]) await pool.query(`TRUNCATE ${s}.events, ${s}.streams, ${s}.leases, ${s}.blobs, ${s}.runs CASCADE`);
  await pool.query("TRUNCATE toren_control.queue_messages, toren_control.telegram_bindings, toren_control.telegram_poll_state");
  provider = new Recorder();
  const mk = (schema: string, spec: AgentSpec): TickDeps => ({
    store: new PgStateStore(pool, schema), queue: new PgQueue(pool), leases: new PgLeases(pool, schema),
    provider, agents: { main: spec }, workflows: { main: wf }, files: new PgFiles(pool),
  });
  const depsR = mk("agent_tgfread", reader), depsP = mk("agent_tgfplain", plain);
  worker = new LocalWorkerRuntime({ tgfread: depsR, tgfplain: depsP }, { concurrency: 2 });
  worker.start();
  const allowed = new Set([ALICE, BOB, CAROL, DAVE, ERIN]);
  tgR = new FakeTelegram(); tgP = new FakeTelegram();
  chR = new TelegramChannel({ botToken: "r", botKey: "agent:tgfread", byAgent: { tgfread: depsR }, defaultAgent: "tgfread", pool, allowedUsers: allowed, fetchImpl: tgR.fetch, pollTimeoutSec: 0, deliverMs: 150 });
  chP = new TelegramChannel({ botToken: "p", botKey: "agent:tgfplain", byAgent: { tgfplain: depsP }, defaultAgent: "tgfplain", pool, allowedUsers: allowed, fetchImpl: tgP.fetch, pollTimeoutSec: 0, deliverMs: 150 });
  chR.start(); chP.start();
});

afterAll(async () => {
  await chR.stop(); await chP.stop();
  await worker.stop();
  await pool.end();
});

test("a document with a caption starts a run carrying the caption and a manifest", async () => {
  tgR.document(ALICE, "notes.txt", Buffer.from("quarterly numbers: 42"), { caption: "please summarize" });
  await tgR.waitFor(() => tgR.to(ALICE).some((t) => t.startsWith("re:please summarize")));
  const reply = tgR.to(ALICE).find((t) => t.startsWith("re:please summarize"))!;
  expect(reply).toContain("notes.txt (file_id: ");
  expect(reply).toContain("read_attachment");
});

test("a photo without a caption arrives as [sent a photo] with the image in the model's user turn", async () => {
  const before = provider.images.length;
  tgR.photo(BOB, JPEG);
  await tgR.waitFor(() => tgR.to(BOB).some((t) => t.startsWith("re:[sent a photo]")));
  expect(tgR.to(BOB).find((t) => t.startsWith("re:"))).toContain("(file_id: ");
  expect(provider.images.slice(before)).toContainEqual({ mediaType: "image/jpeg" });
});

test("an unsupported binary is refused with the reason, and no run starts", async () => {
  const n = await runs("agent_tgfread");
  tgR.document(CAROL, "setup.exe", EXE);
  await tgR.waitFor(() => tgR.to(CAROL).some((t) => t.includes("unsupported file type")));
  expect(await runs("agent_tgfread")).toBe(n);
});

test("a file over the limit is refused before any download, and no run starts", async () => {
  const n = await runs("agent_tgfread"), calls = tgR.getFileCalls;
  tgR.document(DAVE, "huge.pdf", Buffer.from("x"), {}, 25 * 1024 * 1024);
  await tgR.waitFor(() => tgR.to(DAVE).some((t) => t.includes("too large")));
  expect(tgR.to(DAVE).find((t) => t.includes("too large"))).toContain("25.0 MB");
  expect(tgR.getFileCalls).toBe(calls);
  expect(await runs("agent_tgfread")).toBe(n);
});

test("an agent without read_attachment says so; a no-vision agent refuses photos; neither starts a run", async () => {
  const n = await runs("agent_tgfplain");
  tgP.document(ALICE, "notes.txt", Buffer.from("hello"));
  await tgP.waitFor(() => tgP.to(ALICE).some((t) => t.includes("cannot read files yet")));
  tgP.photo(BOB, JPEG);
  await tgP.waitFor(() => tgP.to(BOB).some((t) => t.includes("can't see images")));
  expect(tgP.getFileCalls).toBe(0);
  expect(await runs("agent_tgfplain")).toBe(n);
});

test("voice gets a reason instead of silence; a stranger's file is never downloaded", async () => {
  tgR.voice(ERIN);
  await tgR.waitFor(() => tgR.to(ERIN).some((t) => t.includes("can't take voice messages")));
  const calls = tgR.getFileCalls;
  tgR.document(STRANGER, "notes.txt", Buffer.from("let me in"));
  await tgR.waitFor(() => tgR.to(STRANGER).some((t) => t.includes("private")));
  expect(tgR.getFileCalls).toBe(calls);
});

test("plain text still flows unchanged next to all of this", async () => {
  tgR.text(ERIN, "just text");
  await tgR.waitFor(() => tgR.to(ERIN).includes("re:just text"));
});
