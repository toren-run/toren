import { randomUUID } from "node:crypto";
import { effectiveEvents } from "./fold.js";
import { ev } from "./events.js";
import type { PgStateStore } from "./store.js";
import type { QueueAdapter } from "./queue.js";
import type { PgLeases } from "./leases.js";
import type { ModelProvider } from "./model.js";
import type { AgentSpec } from "./loop.js";
import { withSpan } from "./tracing.js";
import {
  createWorkflowCtx, foldRunStream, makeSession,
  RunLeaseLostError, WaveFailedError, WorkflowBlocked,
  type WorkflowFn,
} from "./workflow.js";

export interface TickDeps {
  store: PgStateStore;
  queue: QueueAdapter;
  leases: PgLeases;
  provider: ModelProvider;
  agents: Record<string, AgentSpec>;
  /** Keyed by process name — an agent's named workflows ("main" is the single/default one). */
  workflows: Record<string, WorkflowFn>;
  /** Per-run sandbox provider; enables the bash builtin. */
  sandbox?: import("./tools.js").SandboxProvider;
  /** Deployment file store; enables the read_file builtin. */
  files?: import("./files.js").PgFiles;
  /** Background named-process runs; enables the run_process/check_run builtins. */
  processes?: import("./tools.js").ProcessesCtx;
  /** Beta cross-agent delegation; wired by the fleet runtime where consent edges exist. */
  agentCalls?: import("./tools.js").AgentCallsCtx;
  /** Outbound file delivery to bound chat channels; enables the send_to_channel builtin. */
  channels?: import("./tools.js").ChannelDeliveryProvider;
}

export type TickResult = "leased" | "terminal" | "blocked" | "completed" | "failed";

const SESSION_WORKFLOW: WorkflowFn = async (ctx) => {
  const w = await ctx.wave("session", [ctx.task("main", ctx.input)]);
  return w.results[0]?.output ?? "";
};

export async function startRun(deps: TickDeps, req: { agent: string; input: string; process?: string; runId?: string; mode?: "task" | "session"; channel?: string }): Promise<string> {
  const runId = req.runId ?? randomUUID();
  const process = req.process ?? "main";
  if (req.mode !== "session" && !deps.workflows[process]) {
    throw new Error(`no process "${process}" for ${req.agent} (has: ${Object.keys(deps.workflows).join(", ")})`);
  }
  await deps.store.createRun({ runId, agent: req.agent, input: req.input, mode: req.mode, process, channel: req.channel });
  const r = await deps.store.append(runId, "run", 0, [ev("RunCreated", { agent: req.agent, input: req.input, process })]);
  if (!r.ok) throw new Error("fresh run stream was not empty");
  await deps.queue.send("orchestrator", { kind: "tick", runId, agent: req.agent, dedupeKey: `start-${runId}` });
  return runId;
}

/**
 * Retire a run from outside: appends RunCancelled and marks the row, so every
 * queued hint for it becomes a no-op and retries stop. The escape hatch for a
 * run stuck retrying a permanently broken dependency. Returns false for an
 * unknown run; true if the run is (now) cancelled.
 */
export async function cancelRun(deps: TickDeps, runId: string, reason = "cancelled by operator"): Promise<boolean> {
  for (let i = 0; i < 5; i++) {
    const run = await deps.store.getRun(runId);
    if (!run) return false;
    if (run.status === "cancelled") return true;
    if (run.status === "completed" || run.status === "failed") return false;
    const head = (await deps.store.read(runId, "run")).at(-1)?.seq ?? 0;
    const r = await deps.store.append(runId, "run", head, [ev("RunCancelled", { reason })]);
    if (r.ok) {
      await deps.store.updateRun(runId, { status: "cancelled", error: reason });
      return true;
    }
    // A worker advanced the stream between read and append; look again.
  }
  throw new Error(`could not cancel ${runId}: the run stream kept advancing`);
}

export async function tick(deps: TickDeps, runId: string): Promise<TickResult> {
  return withSpan("toren.run.tick", { "toren.run_id": runId }, () => tickImpl(deps, runId));
}

async function tickImpl(deps: TickDeps, runId: string): Promise<TickResult> {
  const lease = await deps.leases.acquire(runId, "run", `orch-${randomUUID()}`, 60);
  if (!lease) return "leased";

  try {
    const run = await deps.store.getRun(runId);
    if (!run) return "terminal";
    if (run.status === "completed" || run.status === "failed" || run.status === "cancelled") return "terminal";

    // Sessions always converse with the crew's root agent through the
    // implicit single-task workflow. A crew's custom batch workflow (which
    // may parse structured input, fan out waves, etc.) never sees a chat.
    const workflow = run.mode === "session" ? SESSION_WORKFLOW : deps.workflows[run.process ?? "main"];
    if (!workflow) throw new Error(`no process "${run.process ?? "main"}" for agent ${run.agent} (has: ${Object.keys(deps.workflows).join(", ")})`);

    let raw = await deps.store.read(runId, "run");
    let head = raw.at(-1)?.seq ?? 0;
    let eff = effectiveEvents(raw);
    let folded = foldRunStream(eff);

    if (folded.terminal) {
      await deps.store.updateRun(runId, { status: folded.terminal.status, output: folded.terminal.output, error: folded.terminal.error });
      return "terminal";
    }

    const appendRun = async (events: Parameters<PgStateStore["append"]>[3]) => {
      const r = await deps.store.append(runId, "run", head, events);
      if (!r.ok) throw new RunLeaseLostError("run stream advanced concurrently");
      head = r.lastSeq;
    };

    if (!folded.started) await appendRun([ev("RunStarted", {})]);

    // Absorb task terminal states into the run stream;
    // track parked tasks so waves don't re-nudge work waiting on a human.
    const parkedTasks = new Set<string>();
    // A task whose last attempt failed (TaskAttemptFailed with no clean marker
    // since) is retrying: the run keeps the worker's recorded reason until then.
    let retrying = false;
    for (const w of folded.waves) {
      if (w.settled) continue;
      for (const t of w.tasks) {
        if (w.settledTasks.has(t.taskId)) continue;
        const taskEff = effectiveEvents(await deps.store.read(runId, `task:${t.taskId}`));
        const completed = taskEff.find((e) => e.type === "TaskCompleted");
        const failed = taskEff.find((e) => e.type === "TaskFailed" && !e.payload.willRetry);
        if (completed) {
          await appendRun([ev("WaveTaskSettled", { waveId: w.waveId, taskId: t.taskId, status: "completed", output: completed.payload.result })]);
        } else if (failed) {
          await appendRun([ev("WaveTaskSettled", { waveId: w.waveId, taskId: t.taskId, status: "failed", error: failed.payload.error })]);
        } else {
          const resolved = new Set(taskEff.filter((e) => e.type === "ApprovalResolved").map((e) => String(e.payload.stepId)));
          const parkedOnApproval = taskEff.some((e) => e.type === "ApprovalRequested" && !resolved.has(String(e.payload.stepId)));
          // Sessions park at the turn boundary: an InputRequested with no
          // later UserMessage means the agent is waiting for a human.
          let lastInputSeq = 0, lastUserSeq = 0, lastFailSeq = 0, lastCleanSeq = 0;
          for (const e of taskEff) {
            if (e.type === "InputRequested") lastInputSeq = e.seq;
            else if (e.type === "UserMessage") lastUserSeq = e.seq;
            if (e.type === "TaskAttemptFailed") lastFailSeq = e.seq;
            else if (e.type === "InputRequested" || e.type === "ApprovalRequested" || e.type === "TaskCompleted") lastCleanSeq = e.seq;
          }
          if (lastFailSeq > lastCleanSeq) retrying = true;
          const parkedOnInput = lastInputSeq > 0 && lastUserSeq < lastInputSeq;
          if (parkedOnApproval || parkedOnInput) parkedTasks.add(t.taskId);
        }
      }
    }

    // Re-read so the workflow sees absorbed settlements.
    raw = await deps.store.read(runId, "run");
    eff = effectiveEvents(raw);
    const session = makeSession(deps.store, runId, String(run.input ?? ""), raw, eff, parkedTasks);
    const ctx = createWorkflowCtx(session);

    const flush = async () => {
      for (const d of session.pendingDispatch) {
        await deps.queue.send(d.queue, { ...d.msg, agent: run.agent }, { delaySeconds: d.delaySeconds });
      }
      session.pendingDispatch = [];
    };

    try {
      const output = await workflow(ctx);
      const r = await deps.store.append(runId, "run", session.head, [ev("RunCompleted", { output })]);
      if (!r.ok) throw new RunLeaseLostError("run stream advanced concurrently");
      await deps.store.updateRun(runId, { status: "completed", output, error: null });
      await flush();
      return "completed";
    } catch (e) {
      if (e instanceof WorkflowBlocked) {
        await flush();
        // Parking cleanly is progress: a transient error recorded by a worker
        // retry is stale now. A task still retrying is not parked cleanly —
        // clearing its error every sweep hid the reason within seconds.
        await deps.store.updateRun(runId, retrying ? { status: "running" } : { status: "running", error: null });
        return "blocked";
      }
      if (e instanceof RunLeaseLostError) throw e;
      const error = e instanceof WaveFailedError ? e.message : `workflow error: ${e instanceof Error ? e.message : String(e)}`;
      const r = await deps.store.append(runId, "run", session.head, [ev("RunFailed", { error })]);
      if (r.ok) await deps.store.updateRun(runId, { status: "failed", error });
      await flush();
      return "failed";
    }
  } finally {
    await deps.leases.release(lease);
  }
}

/** Locates a planned task's spec by scanning the run stream (workers use this). */
export async function findTaskSpec(store: PgStateStore, runId: string, taskId: string): Promise<{ agentRef: string; input: string } | null> {
  const eff = effectiveEvents(await store.read(runId, "run"));
  for (const e of eff) {
    if (e.type !== "WavePlanned") continue;
    const tasks = e.payload.tasks as { taskId: string; agentRef: string; input: string }[];
    const hit = tasks.find((t) => t.taskId === taskId);
    if (hit) return { agentRef: hit.agentRef, input: hit.input };
  }
  return null;
}
