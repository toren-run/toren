import type { z } from "zod";
import { canonicalDigest } from "./digest.js";
import { classifyFailure, retryDelaySeconds, type FailureClass } from "./failures.js";
import { effectiveEvents, FACT_TYPES, inCut, invalidationCuts } from "./fold.js";
import { imageIdsIn } from "./files.js";
import { ev, scrubNul, type NewEvent, type RecordedEvent, type StreamId } from "./events.js";
import { needsApproval, toolSpecs, type ToolDefAny } from "./tools.js";
import type { ChatMessage, ContentBlock, ModelProvider, ModelRequest, ModelResponse } from "./model.js";
import type { PgStateStore } from "./store.js";
import { withSpan } from "./tracing.js";

export class TaskLeaseLostError extends Error {}

/**
 * A task attempt failed and was recorded (TaskAttemptFailed); the worker
 * should retry after `delaySeconds`. Carries the class so the worker's log
 * line and the run's error say why without anyone opening the event log.
 */
export class TaskRetryError extends Error {
  constructor(message: string, readonly failureClass: FailureClass, readonly attempt: number, readonly delaySeconds: number) { super(message); }
}

/**
 * The task's last attempt failed and its recorded backoff has not elapsed.
 * Hints keep arriving (the sweep re-derives work every few seconds), so the
 * backoff lives in the log, not in any one queue message: an early hint
 * waits out the remainder instead of starting an attempt.
 */
export class TaskDeferredError extends Error {
  constructor(readonly delaySeconds: number) { super(`backing off for ${delaySeconds.toFixed(1)}s after a failed attempt`); }
}

/**
 * Thrown instead of appending yet another StreamInvalidated when a stream has
 * been invalidated repeatedly in a short window — the signature of two worker
 * versions fighting over one stream during a rolling deploy, each re-paying
 * the other's voided model calls. The worker defers the message instead; the
 * war starves until one version drains, and a legitimate re-edit waits out
 * the window at worst.
 */
export class InvalidationStormError extends Error {}
export const INVALIDATION_STORM_LIMIT = 3;
export const INVALIDATION_STORM_WINDOW_MS = 5 * 60 * 1000;

export interface AgentSpec {
  model: string;
  system: string;
  tools: ToolDefAny[];
  maxTokens: number;
  maxSteps: number;
  /** Passed to reasoning models (agent.yaml `reasoning_effort:`); absent leaves request digests untouched. */
  reasoningEffort?: string;
  /** Opt-in poison-pill (agent.yaml `limits.maxAttemptsPerTask`): terminally fail a task after this many attempts instead of retrying forever. */
  maxTaskAttempts?: number;
  /** Opt-in wall-clock budget (agent.yaml `limits.maxWallClockMin`): a task-mode run older than this fails with a timeout class instead of running forever. Wall clock includes parked time; sessions are exempt (conversations live for days by design). */
  maxWallClockMin?: number;
  outputSchema?: z.ZodTypeAny;
  /** Declared env values (from agent.yaml `env:`) passed to tool handlers as ctx.env. */
  env?: Record<string, string>;
  /** Model context window in tokens; drives compaction. Defaults per provider; unset for mock disables compaction. */
  contextWindow?: number;
  /** agent.yaml `vision: false`: the model cannot take images, so image attachments become a short text note instead of image blocks. Default: vision on. */
  vision?: boolean;
  /**
   * agent.yaml `prelude:` — one of this agent's tools that the runtime calls
   * itself at the start of every turn. Its result is appended to the system
   * prompt for that turn and recorded by value (PreludeResolved), so a
   * changing document (a persona, a policy) reaches a running session on its
   * next message while replay stays byte-identical.
   */
  prelude?: { tool: string; args?: Record<string, unknown> };
}

/** Provider defaults; agent.yaml `contextWindow:` overrides. mock/ gets none, so tests never compact by surprise. */
export function defaultContextWindow(model: string): number | undefined {
  if (model.startsWith("anthropic/")) return 200_000;
  if (model.startsWith("openai/")) return 128_000;
  if (model.startsWith("bedrock/")) return model.includes("anthropic") ? 200_000 : 128_000;
  return undefined;
}

// ---- context compaction constants. Changing these mid-run invalidates in-flight
// suffixes (same contract as changing a prompt); recorded compactions replay by value.
export const COMPACT_ELIDE_AT = 0.5; // of contextWindow: replace old tool results with stubs
export const COMPACT_SUMMARY_AT = 0.78; // of contextWindow: fold history into a recorded summary
export const COMPACT_KEEP_RESULTS = 3; // most recent tool results always kept verbatim
export const COMPACT_KEEP_TAIL = 6; // minimum recent messages kept verbatim through a summary fold
export const COMPACT_MIN_ELIDE_CHARS = 500; // tool results smaller than this are never elided
export const COMPACT_SUMMARY_MAX_TOKENS = 2048;
const ELIDE_MARK = "[elided:";

export const SUMMARIZE_SYSTEM =
  "You compress an agent conversation so the agent can continue it in less space. " +
  "Write a summary that preserves, in this order: (1) the original task or request, quoted; " +
  "(2) every user message so far, enumerated verbatim; (3) decisions made and constraints discovered; " +
  "(4) facts, numbers, names, and URLs learned from tools that are still needed; " +
  "(5) current state of the work; (6) the immediate next step. " +
  "Be dense and specific. Output only the summary text.";

export interface TaskLoopArgs {
  store: PgStateStore;
  provider: ModelProvider;
  runId: string;
  taskId: string;
  agent: AgentSpec;
  input: string;
  /** Attached-file access, passed through to tool handlers (read_file builtin). */
  files?: import("./tools.js").ToolCtx["files"];
  /** Per-run sandbox execution for the bash builtin; wired by the runtime. */
  sandbox?: import("./tools.js").SandboxExec;
  /** Background named-process runs for the run_process/check_run builtins; wired by the runtime. */
  processes?: import("./tools.js").ProcessesCtx;
  agentCalls?: import("./tools.js").AgentCallsCtx;
  /** Outbound file delivery for the send_to_channel builtin; wired by the runtime. */
  channels?: import("./tools.js").ToolCtx["channels"];
  /** Conversational session: end-of-turn parks awaiting the next UserMessage instead of completing. */
  sessionMode?: boolean;
  /** The channel the run was born on (runs.channel); selects a channel primer in session mode. Immutable per run, so replay digests stay stable. */
  channel?: string;
  /** runs.created_at — the wall-clock budget measures from here. */
  runCreatedAt?: Date;
}

export type TaskLoopResult =
  | { status: "completed"; output: string }
  | { status: "waitingApproval" }
  | { status: "awaitingInput" }
  | { status: "failed"; error: string };

type ToolUseBlock = Extract<ContentBlock, { type: "toolUse" }>;

// Events the loop itself emits in execution order; replay walks these.
const WALK_TYPES = new Set([
  "LlmCallStarted", "LlmCallCompleted",
  "ToolCallStarted", "ToolCallCompleted",
  "ApprovalRequested", "TaskCompleted",
  "InputRequested", "UserMessage",
  "ContextCompacted", "PreludeResolved",
]);

/** Layered onto the system prompt in session mode; constant, so replay digests stay stable. */
export const SESSION_PREAMBLE =
  "\n\nYou are in an interactive session with a user. Answer their current message directly; " +
  "ask a clarifying question when the request is ambiguous. Keep responses conversational and " +
  "sized to the question — the user can always ask for more.";

/**
 * Channel primers: the runtime knows which pipe a session speaks through and
 * the model does not, so describe the pipe's affordances. Keyed off the run's
 * birth channel (runs.channel, immutable) and constant per channel — both
 * required for replay digest stability. Old runs have no channel: no primer,
 * no invalidation.
 */
export const CHANNEL_PRIMERS: Record<string, string> = {
  telegram:
    "\n\nThis conversation happens on Telegram. It renders plain text: markdown headers, tables, " +
    "and ** or ## are shown literally, so never use them. Write short paragraphs and simple lists " +
    "with the - character. Bold and inline code are fine. Keep replies well under 4000 characters; " +
    "for anything long, summarize and offer to expand. Never invent download links or write file " +
    "paths as links — if you have the send_to_channel tool, it is the only way to deliver a file. " +
    "For tabular data use short labeled lines, one item per line, never a table.",
};

/** How many times a given tool call has been started in this task's effective log (crash-window re-runs included). */
export function countToolStarts(events: RecordedEvent[], toolUseId: string): number {
  return events.filter((e) => e.type === "ToolCallStarted" && e.payload.toolUseId === toolUseId).length;
}

/** The give-up error keeps the reason: the run's error column is overwritten with exactly this. */
export function giveUpMessage(maxAttempts: number, lastFailure: string): string {
  return `gave up after ${maxAttempts} attempts (limits.maxAttemptsPerTask); last failure: ${lastFailure}`;
}

export async function runTaskLoop(args: TaskLoopArgs): Promise<TaskLoopResult> {
  return withSpan("toren.task", { "toren.run_id": args.runId, "toren.task_id": args.taskId }, () => runTaskLoopImpl(args));
}

async function runTaskLoopImpl(args: TaskLoopArgs): Promise<TaskLoopResult> {
  const { store, provider, runId, taskId, agent } = args;
  const streamId: StreamId = `task:${taskId}`;

  const raw = await store.read(runId, streamId);
  let head = raw.at(-1)?.seq ?? 0;
  const eff = effectiveEvents(raw);

  const terminalFailure = eff.find((e) => e.type === "TaskFailed" && !e.payload.willRetry);
  if (terminalFailure) return { status: "failed", error: String(terminalFailure.payload.error ?? "") };

  const resolutions = new Map<string, { granted: boolean; by?: string; comment?: string }>();
  for (const e of eff) {
    if (e.type === "ApprovalResolved") {
      resolutions.set(String(e.payload.stepId), {
        granted: Boolean(e.payload.granted),
        by: e.payload.by as string | undefined,
        comment: e.payload.comment as string | undefined,
      });
    }
  }

  const walk = eff.filter((e) => WALK_TYPES.has(e.type));
  const cuts = invalidationCuts(raw);
  let ptr = 0;
  let invalidated = false;
  const peek = (): RecordedEvent | undefined => (invalidated || ptr >= walk.length ? undefined : walk[ptr]);

  /**
   * Facts inside voided ranges are history, not replayable computation: fold
   * them into the conversation instead of walking them. Called wherever the
   * walk advances, so a resumed session keeps everything the person said and
   * was told, while the voided model/tool records around them recompute.
   */
  function drainVoidedFacts(): void {
    while (ptr < walk.length) {
      const e = walk[ptr]!;
      if (!inCut(e, cuts) || !FACT_TYPES.has(e.type)) return;
      absorbFact(e);
      ptr += 1;
    }
  }

  /** A user turn: the text, preceded by any image attachments its manifest names. */
  function userTurn(text: string): ChatMessage {
    const ids = imageIdsIn(text);
    if (ids.length === 0) return { role: "user", content: [{ type: "text", text }] };
    const blocks: ContentBlock[] = [];
    for (const id of ids) {
      const img = images.get(id);
      if (agent.vision === false) blocks.push({ type: "text", text: `[image ${id} omitted: this agent's model does not take images]` });
      else if (img) blocks.push({ type: "image", mediaType: img.mediaType, dataBase64: img.dataBase64 });
      else blocks.push({ type: "text", text: `[image ${id} unavailable: not in the file store]` });
    }
    blocks.push({ type: "text", text });
    return { role: "user", content: blocks };
  }

  function absorbFact(e: RecordedEvent): void {
    const text = String(e.payload.text ?? "");
    if (e.type === "InputRequested" && text) messages.push({ role: "assistant", content: [{ type: "text", text }] });
    else if (e.type === "UserMessage" && text) messages.push(userTurn(text));
    pendingChars += text.length;
  }

  /** Mid-tick invalidation: the rest of the recorded walk is void, but its facts must live on. */
  function absorbRemainingFacts(): void {
    for (let i = ptr; i < walk.length; i++) {
      const e = walk[i]!;
      if (FACT_TYPES.has(e.type)) absorbFact(e);
    }
  }

  async function append(events: NewEvent[]): Promise<void> {
    const r = await store.append(runId, streamId, head, events);
    if (!r.ok) throw new TaskLeaseLostError(`stream advanced concurrently (expected ${head}, actual ${r.actualSeq})`);
    head = r.lastSeq;
  }

  const recentInvalidations = raw.filter(
    (e) => e.type === "StreamInvalidated" && Date.now() - e.recordedAt.getTime() < INVALIDATION_STORM_WINDOW_MS,
  ).length;

  async function invalidateFrom(fromSeq: number, reason: string): Promise<void> {
    if (recentInvalidations >= INVALIDATION_STORM_LIMIT) {
      throw new InvalidationStormError(
        `invalidation storm: ${recentInvalidations} invalidations on ${streamId} in the last 5m — deferring instead of re-paying (likely mixed worker versions mid-deploy); latest cause: ${reason}`,
      );
    }
    await append([ev("StreamInvalidated", { fromSeq, reason })]);
    invalidated = true;
  }

  // Attempt = position in the current streak of faulted cycles, not a
  // TaskStarted count. Session tasks append TaskStarted per conversation turn
  // and approval wakes, and neither is a failure — counting raw starts made
  // maxAttemptsPerTask a conversation-length cap (field report 2026-08-27). A
  // start is a retry only when the previous cycle ended with no clean marker:
  // no completion, no parking for input, no parking for approval. A clean
  // marker ends the streak, so a months-old session's crashed turns from
  // September do not count against today's turn (field report 2026-12-14).
  let attempt = 1;
  let lastFailure: RecordedEvent | undefined;
  let lastStartSeq = 0;
  {
    let sawStart = false, cleanSinceStart = true;
    for (const e of raw) {
      if (e.type === "TaskStarted") {
        attempt = sawStart && !cleanSinceStart ? attempt + 1 : 1;
        sawStart = true;
        cleanSinceStart = false;
        lastStartSeq = e.seq;
      } else if (e.type === "TaskCompleted" || e.type === "InputRequested" || e.type === "ApprovalRequested") {
        cleanSinceStart = true;
        lastFailure = undefined;
      } else if (e.type === "TaskAttemptFailed") {
        lastFailure = e;
      }
    }
    attempt = sawStart && !cleanSinceStart ? attempt + 1 : 1; // the tick about to start resumes a dirty cycle
  }

  // Recorded backoff: the last attempt failed and asked for a pause that has
  // not elapsed. No TaskStarted, no provider call — just wait out the rest.
  if (lastFailure && lastFailure.seq > lastStartSeq && typeof lastFailure.payload.retryAt === "string") {
    const waitMs = Date.parse(lastFailure.payload.retryAt) - Date.now();
    if (waitMs > 50) throw new TaskDeferredError(waitMs / 1000);
  }

  // The wall-clock budget, checked in the same place as the attempts cap
  // (design credit: a reader on the launch thread). The run started the clock;
  // the runtime kills it; the timeout surfaces as an ordinary failure, so
  // whatever pages on failures pages on this — no second alerting stack.
  if (agent.maxWallClockMin && args.runCreatedAt && !args.sessionMode
      && Date.now() - args.runCreatedAt.getTime() > agent.maxWallClockMin * 60_000) {
    const error = `timeout: run exceeded limits.maxWallClockMin (${agent.maxWallClockMin}m; wall clock includes parked time)`;
    await append([ev("TaskFailed", { error, willRetry: false, failureClass: "timeout" })]);
    return { status: "failed", error };
  }
  if (agent.maxTaskAttempts && attempt > agent.maxTaskAttempts) {
    // Reached only when attempts died without recording a failure (a killed
    // worker); a recorded failure gives up at the moment it happens, below.
    const last = lastFailure ? String(lastFailure.payload.error ?? "") : "none recorded (the worker died mid-attempt)";
    const error = giveUpMessage(agent.maxTaskAttempts, last);
    await append([ev("TaskFailed", { error, willRetry: false, failureClass: lastFailure?.payload.failureClass ?? "crash" })]);
    return { status: "failed", error };
  }
  await append([ev("TaskStarted", { attempt })]);

  // Image attachments: every user turn that carries an image manifest gets the
  // image itself as a content block. Fetched once per tick from the file store,
  // so replay rebuilds byte-identical requests (and identical digests). Turns
  // with no image manifest are untouched, so older runs replay exactly as before.
  const images = new Map<string, { mediaType: string; dataBase64: string } | null>();
  const imageTexts = [args.input, ...raw.filter((e) => e.type === "UserMessage").map((e) => String(e.payload.text ?? ""))];
  for (const id of new Set(imageTexts.flatMap(imageIdsIn))) {
    const f = await args.files?.getData?.(id).catch(() => null);
    images.set(id, f ? { mediaType: f.mediaType, dataBase64: f.data.toString("base64") } : null);
  }

  const messages: ChatMessage[] = [userTurn(args.input)];
  const specs = toolSpecs(agent.tools);
  const baseSystem = args.sessionMode
    ? agent.system + SESSION_PREAMBLE + (CHANNEL_PRIMERS[args.channel ?? ""] ?? "")
    : agent.system;
  /** This turn's prelude text (agent.yaml `prelude:`), replayed by value; empty when none applies. */
  let prelude = "";
  const system = (): string => (prelude ? `${baseSystem}\n\n${prelude}` : baseSystem);
  let steps = 0;
  // Per-tick accounting for TaskAttemptFailed: how many provider requests
  // this attempt sent, and which recorded step was in flight when it threw.
  let providerCalls = 0;
  /** The model call this attempt is on. `answered`: the provider replied (tokens paid) and recording the reply is what failed. */
  let inFlight: { stepId: string; answered: boolean } | undefined;

  // ---- context pressure: exact usage from the previous model call plus a
  // chars/3 bound on what we appended since. Deterministic on replay because
  // usage rides in LlmCallCompleted and appends are reconstructed identically.
  const contextWindow = agent.contextWindow ?? defaultContextWindow(agent.model);
  let lastUsage: { inputTokens: number; outputTokens: number } | undefined;
  let pendingChars = 0;
  let elidedSavingsTokens = 0;
  const pressure = (): number =>
    lastUsage ? lastUsage.inputTokens + lastUsage.outputTokens + Math.ceil(pendingChars / 3) - elidedSavingsTokens : 0;

  /**
   * The record/replay dance for one model call; identical semantics for the
   * main loop and summarization. Takes a builder, not a request: voided facts
   * must be drained into the conversation BEFORE the request is assembled and
   * digested, and an invalidation mid-call absorbs the voided suffix's facts
   * and rebuilds — the live model must always see the full conversation.
   */
  async function recordedLlmCall(build: () => ModelRequest): Promise<ModelResponse> {
    drainVoidedFacts();
    let request = build();
    const digest = canonicalDigest(request);
    let next = peek();
    if (next?.type === "ContextCompacted") {
      // A recorded compaction the live code no longer performs here: stale suffix.
      await invalidateFrom(next.seq, "compaction decision changed (code or thresholds)");
      absorbRemainingFacts();
      request = build();
      next = peek();
    }
    if (next?.type === "LlmCallStarted" && next.payload.requestDigest !== digest) {
      await invalidateFrom(next.seq, "request digest mismatch (prompt or code changed)");
      absorbRemainingFacts();
      request = build();
      next = peek();
    }
    let response: ModelResponse;
    if (next?.type === "LlmCallStarted") {
      const completed = walk[ptr + 1];
      if (completed?.type === "LlmCallCompleted" && completed.payload.stepId === next.payload.stepId) {
        response = completed.payload.response as ModelResponse; // replayed — zero tokens spent
        ptr += 2;
      } else {
        // Crash window: call was issued but the response never landed. Re-issue
        // (at-least-once), and say so in the log: without this a resumed call
        // reuses the open LlmCallStarted and 200 retries leave no trace of
        // whether the provider was hit 200 times or never (field report 2026-12-14).
        ptr += 1;
        const stepId = String(next.payload.stepId);
        await append([ev("LlmCallReissued", { stepId, attempt })]);
        inFlight = { stepId, answered: false };
        providerCalls += 1;
        response = await withSpan("toren.llm", { "gen_ai.request.model": request.model }, async (span) => {
          const r = scrubNul(await provider.complete(request));
          if (r.usage) span.setAttributes({ "gen_ai.usage.input_tokens": r.usage.inputTokens, "gen_ai.usage.output_tokens": r.usage.outputTokens });
          return r;
        });
        inFlight = { stepId, answered: true };
        await append([ev("LlmCallCompleted", { stepId: next.payload.stepId, response, usage: response.usage })]);
        inFlight = undefined;
      }
    } else {
      const stepId = `s${head + 1}`;
      await append([ev("LlmCallStarted", { stepId, requestDigest: canonicalDigest(request), model: request.model })]);
      inFlight = { stepId, answered: false };
      providerCalls += 1;
      response = await withSpan("toren.llm", { "gen_ai.request.model": request.model }, async (span) => {
          const r = scrubNul(await provider.complete(request));
          if (r.usage) span.setAttributes({ "gen_ai.usage.input_tokens": r.usage.inputTokens, "gen_ai.usage.output_tokens": r.usage.outputTokens });
          return r;
        });
      inFlight = { stepId, answered: true };
      await append([ev("LlmCallCompleted", { stepId, response, usage: response.usage })]);
      inFlight = undefined;
    }
    if (response.usage) {
      lastUsage = response.usage;
      pendingChars = 0;
      elidedSavingsTokens = 0;
    }
    return response;
  }

  /** Old, large tool results not among the last COMPACT_KEEP_RESULTS and not already stubbed. */
  function elidableTargets(): string[] {
    const hits: { id: string; chars: number }[] = [];
    for (const m of messages) {
      if (m.role !== "user") continue;
      for (const b of m.content) {
        if (b.type === "toolResult" && typeof b.content === "string"
          && b.content.length >= COMPACT_MIN_ELIDE_CHARS && !b.content.startsWith(ELIDE_MARK)) {
          hits.push({ id: b.toolUseId, chars: b.content.length });
        }
      }
    }
    return hits.slice(0, Math.max(0, hits.length - COMPACT_KEEP_RESULTS)).map((h) => h.id);
  }

  function toolNameFor(toolUseId: string): string {
    for (const m of messages) {
      if (m.role !== "assistant") continue;
      for (const b of m.content) if (b.type === "toolUse" && b.id === toolUseId) return b.name;
    }
    return "the tool";
  }

  function applyElide(toolUseIds: unknown): void {
    const ids = new Set(Array.isArray(toolUseIds) ? toolUseIds.map(String) : []);
    for (const m of messages) {
      if (m.role !== "user") continue;
      m.content = m.content.map((b) => {
        if (b.type !== "toolResult" || !ids.has(b.toolUseId) || typeof b.content !== "string") return b;
        const name = toolNameFor(b.toolUseId);
        elidedSavingsTokens += Math.floor(b.content.length / 3);
        return {
          ...b,
          content: `${ELIDE_MARK} earlier ${name} result removed to save context. The full output is preserved in the run's event log; call ${name} again if you need it.]`,
        };
      });
    }
  }

  /** Largest boundary landing on an assistant message, keeping at least COMPACT_KEEP_TAIL recent messages. */
  function summaryBoundary(): number {
    for (let b = messages.length - COMPACT_KEEP_TAIL; b >= 1; b--) {
      if (messages[b]!.role === "assistant") return b;
    }
    return 0;
  }

  function applySummary(payload: Record<string, unknown>): void {
    const keepFrom = Number(payload.keepFrom);
    const summary = String(payload.summary ?? "");
    messages.splice(0, keepFrom, {
      role: "user",
      content: [{
        type: "text",
        text: `[The earlier conversation was compacted to save context. Summary of everything before this point:]\n\n${summary}\n\n[Continue the task from here. The recent messages below are verbatim.]`,
      }],
    });
  }

  /**
   * Compaction pass, run before each model call. Both tiers are recorded events:
   * replay applies the recorded payload by value, so the fold is a pure function
   * of the log and survives prompt, threshold, and code changes.
   */
  async function maybeCompact(): Promise<void> {
    if (!contextWindow || !lastUsage || invalidated) return;

    if (pressure() >= COMPACT_ELIDE_AT * contextWindow) {
      const targets = elidableTargets();
      if (targets.length > 0) {
        const next = peek();
        if (next?.type === "ContextCompacted" && next.payload.kind === "elide") {
          ptr += 1;
          applyElide(next.payload.toolUseIds);
        } else {
          // A differing recorded suffix (older code compacted differently) is
          // voided first; the append then lands after the StreamInvalidated cut.
          if (next) { await invalidateFrom(next.seq, "compaction decision changed (code or thresholds)"); absorbRemainingFacts(); }
          await append([ev("ContextCompacted", { kind: "elide", toolUseIds: targets })]);
          applyElide(targets);
        }
      }
    }

    if (pressure() >= COMPACT_SUMMARY_AT * contextWindow) {
      const keepFrom = summaryBoundary();
      if (keepFrom <= 1) return; // nothing worth folding
      const sumRequest: ModelRequest = {
        model: agent.model,
        system: SUMMARIZE_SYSTEM,
        messages: messages.slice(0, keepFrom),
        tools: specs,
        maxTokens: COMPACT_SUMMARY_MAX_TOKENS,
      };
      const sumResponse = await recordedLlmCall(() => sumRequest);
      const summary = sumResponse.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text).join("\n");
      const next = peek();
      if (next?.type === "ContextCompacted" && next.payload.kind === "summary") {
        ptr += 1;
        applySummary(next.payload);
      } else {
        if (next) { await invalidateFrom(next.seq, "compaction decision changed (code or thresholds)"); absorbRemainingFacts(); }
        await append([ev("ContextCompacted", { kind: "summary", keepFrom, summary })]);
        applySummary({ keepFrom, summary });
      }
      // The summary replaces the history the trigger measured; usage resets on the next call.
      lastUsage = undefined;
    }
  }

  async function runHandlerAndComplete(def: ToolDefAny, tu: ToolUseBlock, stepId: string): Promise<ContentBlock> {
    let result: string;
    let isError = false;
    try {
      const parsed = def.input.parse(tu.input);
      const run = () => withSpan("toren.tool", { "toren.tool.name": def.name, "toren.tool.effects": def.effects }, () => def.handler(parsed, { runId, taskId, toolUseId: tu.id, env: agent.env ?? {}, files: args.files, sandbox: args.sandbox, processes: args.processes, agentCalls: args.agentCalls, channels: args.channels }));
      // Per-tool time budget: the handler races a timer. A stuck tool fails
      // fast with an error the model can act on; the run keeps its accounting.
      // (The handler's promise cannot be cancelled; it is abandoned.)
      result = def.timeoutMs
        ? await Promise.race([run(), new Promise<string>((_, rej) => setTimeout(() => rej(new Error(`tool ${def.name} timed out after ${def.timeoutMs}ms (timeoutMs budget)`)), def.timeoutMs).unref?.())])
        : await run();
    } catch (e) {
      result = `tool error: ${e instanceof Error ? e.message : String(e)}`;
      isError = true;
    }
    result = scrubNul(String(result ?? ""));
    await append([ev("ToolCallCompleted", { stepId, toolUseId: tu.id, result, isError })]);
    return { type: "toolResult", toolUseId: tu.id, content: result, ...(isError ? { isError } : {}) };
  }

  // Replays a recorded execution of this toolUse if the walk holds one; null = nothing recorded.
  async function replayRecordedTool(def: ToolDefAny, tu: ToolUseBlock): Promise<ContentBlock | null> {
    const next = peek();
    if (next?.type !== "ToolCallStarted" || next.payload.toolUseId !== tu.id) return null;
    const completed = walk[ptr + 1];
    if (completed?.type === "ToolCallCompleted" && completed.payload.toolUseId === tu.id) {
      ptr += 2;
      const isError = Boolean(completed.payload.isError);
      return { type: "toolResult", toolUseId: tu.id, content: String(completed.payload.result ?? ""), ...(isError ? { isError } : {}) };
    }
    // Crash window: started, never completed. Keyed tools re-run under the same
    // idempotency key (effectively-once downstream); unkeyed tools are documented at-least-once.
    ptr += 1;
    // Per-tool attempt budget: this is start number N for the same call. Past
    // the budget, fail closed with an error the model sees instead of re-running.
    const starts = countToolStarts(eff, tu.id);
    if (def.maxAttempts && starts >= def.maxAttempts) {
      const result = `tool ${def.name} gave up after ${starts} attempts (maxAttempts budget); the last attempt started but never completed`;
      await append([ev("ToolCallCompleted", { stepId: String(next.payload.stepId), toolUseId: tu.id, result, isError: true })]);
      return { type: "toolResult", toolUseId: tu.id, content: result, isError: true };
    }
    return runHandlerAndComplete(def, tu, String(next.payload.stepId));
  }

  async function executeToolLive(def: ToolDefAny, tu: ToolUseBlock): Promise<ContentBlock> {
    const recorded = await replayRecordedTool(def, tu);
    if (recorded) return recorded;
    const stepId = `s${head + 1}`;
    const idempotencyKey = canonicalDigest({ runId, taskId, stepId, tool: def.name, args: tu.input });
    await append([ev("ToolCallStarted", { stepId, toolUseId: tu.id, tool: def.name, args: tu.input, idempotencyKey, effects: def.effects })]);
    return runHandlerAndComplete(def, tu, stepId);
  }

  async function execTool(tu: ToolUseBlock): Promise<ContentBlock | "PARKED"> {
    const def = agent.tools.find((t) => t.name === tu.name);
    if (!def) return { type: "toolResult", toolUseId: tu.id, content: `unknown tool: ${tu.name}`, isError: true };

    const next = peek();
    if (next?.type === "ApprovalRequested" && next.payload.toolUseId === tu.id) {
      ptr += 1;
      const res = resolutions.get(String(next.payload.stepId));
      if (!res) return "PARKED"; // still parked; the recorded request stands
      if (!res.granted) {
        return {
          type: "toolResult", toolUseId: tu.id, isError: true,
          content: `denied by ${res.by ?? "operator"}${res.comment ? `: ${res.comment}` : ""}`,
        };
      }
      return executeToolLive(def, tu);
    }

    const recorded = await replayRecordedTool(def, tu);
    if (recorded) return recorded;

    if (needsApproval(def, tu.input)) {
      const stepId = `s${head + 1}`;
      await append([ev("ApprovalRequested", { stepId, toolUseId: tu.id, tool: tu.name, args: tu.input })]);
      return "PARKED";
    }
    return executeToolLive(def, tu);
  }

  /** Runs the prelude tool the way the model would, minus the model. */
  async function callPrelude(p: NonNullable<AgentSpec["prelude"]>): Promise<string> {
    const def = agent.tools.find((t) => t.name === p.tool);
    if (!def) throw new Error(`prelude tool "${p.tool}" is not one of this agent's tools`);
    try {
      const parsed = def.input.parse(p.args ?? {});
      const run = () => withSpan("toren.prelude", { "toren.tool.name": def.name }, () =>
        def.handler(parsed, { runId, taskId, toolUseId: `prelude-${head + 1}`, env: agent.env ?? {}, files: args.files, sandbox: args.sandbox, processes: args.processes, agentCalls: args.agentCalls, channels: args.channels }));
      const ms = def.timeoutMs ?? 30_000;
      const text = await Promise.race([run(), new Promise<string>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms).unref?.())]);
      return scrubNul(String(text ?? "").trim());
    } catch (e) {
      throw new Error(`prelude ${p.tool} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Turn start: settle this turn's prelude. A recorded PreludeResolved here
   * replays by value. Recorded history with no prelude at this point (turns
   * from before the prelude was configured) replays as it ran, so adding a
   * prelude never re-pays old turns. Only at the live frontier does the tool run.
   */
  async function resolvePrelude(): Promise<void> {
    drainVoidedFacts();
    const next = peek();
    if (next?.type === "PreludeResolved") {
      ptr += 1;
      if (!next.payload.unchanged) prelude = String(next.payload.text ?? "");
      return;
    }
    if (next || !agent.prelude) {
      prelude = "";
      return;
    }
    const text = await callPrelude(agent.prelude);
    // Same text as the turn before: record a marker, not another copy of the document.
    await append([ev("PreludeResolved", text && text === prelude ? { tool: agent.prelude.tool, unchanged: true } : { tool: agent.prelude.tool, text })]);
    prelude = text;
  }

  /**
   * One failed attempt, recorded where the stream itself explains it: what
   * failed, its class, how many provider requests it sent, and when the next
   * attempt may start. Terminal classes and an exhausted attempt budget fail
   * the task now, with the reason in the error, instead of retrying blind.
   */
  async function recordAttemptFailure(e: unknown): Promise<TaskLoopResult> {
    if (e instanceof TaskLeaseLostError || e instanceof InvalidationStormError) throw e;
    const f = classifyFailure(e);
    const exhausted = Boolean(agent.maxTaskAttempts && attempt >= agent.maxTaskAttempts);
    const giveUp = f.terminal || exhausted;
    const delaySeconds = giveUp ? 0 : retryDelaySeconds(attempt, { retryAfterSeconds: f.retryAfterSeconds });
    const failure = {
      attempt, error: f.message, failureClass: f.failureClass,
      ...(f.status !== undefined ? { status: f.status } : {}),
      providerCalls,
      ...(inFlight ? { stepId: inFlight.stepId, ...(inFlight.answered ? { providerAnswered: true } : {}) } : {}),
      ...(giveUp ? {} : { retryInSeconds: Math.round(delaySeconds * 10) / 10, retryAt: new Date(Date.now() + delaySeconds * 1000).toISOString() }),
    };
    const error = f.terminal
      ? `${f.failureClass}: ${f.message} (not retried: the same request would fail the same way)`
      : giveUpMessage(agent.maxTaskAttempts!, f.message);
    try {
      await append([
        ev("TaskAttemptFailed", failure),
        ...(giveUp ? [ev("TaskFailed", { error, willRetry: false, failureClass: f.failureClass })] : []),
      ]);
    } catch {
      // Could not record it (store down, or the failed append had landed and
      // moved the head): surface the original error; the worker retries it.
      throw e;
    }
    if (giveUp) return { status: "failed", error };
    throw new TaskRetryError(f.message, f.failureClass, attempt, delaySeconds);
  }

  try {
    await resolvePrelude();
    while (true) {
      if (++steps > agent.maxSteps) {
        const error = "maxSteps exceeded";
        await append([ev("TaskFailed", { error, willRetry: false })]);
        return { status: "failed", error };
      }

      await maybeCompact();

      const response = await recordedLlmCall(() => ({
        model: agent.model, system: system(), messages: [...messages], tools: specs, maxTokens: agent.maxTokens,
        ...(agent.reasoningEffort ? { reasoningEffort: agent.reasoningEffort } : {}),
      }));

      messages.push({ role: "assistant", content: response.content });

      if (response.stopReason === "toolUse") {
        const toolUses = response.content.filter((b): b is ToolUseBlock => b.type === "toolUse");
        const results: ContentBlock[] = [];
        for (const tu of toolUses) {
          const r = await execTool(tu);
          if (r === "PARKED") return { status: "waitingApproval" };
          results.push(r);
        }
        messages.push({ role: "user", content: results });
        pendingChars += JSON.stringify(results).length;
        continue;
      }

      if (response.stopReason === "refusal") {
        const error = "model refused the request";
        await append([ev("TaskFailed", { error, willRetry: false })]);
        return { status: "failed", error };
      }

      // endTurn / maxTokens → final output
      const text = response.content
        .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
        .map((b) => b.text).join("\n");

      if (args.sessionMode) {
        // Turn boundary: park awaiting the user (or consume their recorded reply and go again).
        const recInput = peek();
        if (recInput?.type === "InputRequested") {
          ptr += 1;
        } else {
          await append([ev("InputRequested", { text })]);
          return { status: "awaitingInput" };
        }
        const userMsg = peek();
        if (userMsg?.type !== "UserMessage") return { status: "awaitingInput" };
        ptr += 1;
        if (userMsg.payload.close) {
          const recordedClose = peek();
          if (recordedClose?.type === "TaskCompleted") {
            ptr += 1;
            return { status: "completed", output: String(recordedClose.payload.result ?? "") };
          }
          await append([ev("TaskCompleted", { result: text })]);
          return { status: "completed", output: text };
        }
        await resolvePrelude();
        messages.push(userTurn(String(userMsg.payload.text ?? "")));
        pendingChars += String(userMsg.payload.text ?? "").length;
        steps = 0; // each user turn gets a fresh step budget
        continue;
      }

      if (agent.outputSchema) {
        try {
          agent.outputSchema.parse(JSON.parse(text));
        } catch (e) {
          messages.push({
            role: "user",
            content: [{ type: "text", text: `Your final answer failed output validation: ${e instanceof Error ? e.message : String(e)}. Reply with a corrected final answer only.` }],
          });
          continue;
        }
      }

      const recordedDone = peek();
      if (recordedDone?.type === "TaskCompleted") {
        ptr += 1;
        return { status: "completed", output: String(recordedDone.payload.result ?? "") };
      }
      await append([ev("TaskCompleted", { result: text })]);
      return { status: "completed", output: text };
    }
  } catch (e) {
    return await recordAttemptFailure(e);
  }
}
