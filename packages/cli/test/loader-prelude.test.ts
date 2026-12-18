import { expect, test } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentDir } from "../src/loader.js";

const SOUL_TOOL = `
import { defineTool } from "@toren-run/core";
import { z } from "zod";
export default defineTool({
  name: "read_soul",
  description: "Read the soul document",
  input: z.object({ section: z.string().optional() }),
  effects: "none",
  idempotency: "none",
  approval: "never",
  handler: async () => "soul",
});
`;

function agent(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "toren-prelude-"));
  writeFileSync(join(dir, "agent.yaml"), `name: preludeload\nmodel: mock/echo\n${yaml}`);
  mkdirSync(join(dir, "tools"));
  writeFileSync(join(dir, "tools", "soul.ts"), SOUL_TOOL);
  return dir;
}

test("prelude: a tool name, or a tool with fixed args", async () => {
  expect((await loadAgentDir(agent("prelude: read_soul\n"))).agents.main!.prelude).toEqual({ tool: "read_soul" });
  const withArgs = await loadAgentDir(agent("prelude:\n  tool: read_soul\n  args: { section: tone }\n"));
  expect(withArgs.agents.main!.prelude).toEqual({ tool: "read_soul", args: { section: "tone" } });
  expect((await loadAgentDir(agent(""))).agents.main!.prelude).toBeUndefined();
});

test("a prelude naming a tool the agent lacks fails at load, not on the first message", async () => {
  await expect(loadAgentDir(agent("prelude: read_sole\n"))).rejects.toThrow(/prelude tool "read_sole" is not one of this agent's tools \(has: read_soul\)/);
  await expect(loadAgentDir(agent("prelude: { args: {} }\n"))).rejects.toThrow(/prelude must name a tool/);
});

test("telegram.session_max_idle_hours loads, and nonsense is refused", async () => {
  expect((await loadAgentDir(agent("telegram:\n  session_max_idle_hours: 24\n"))).telegramSessionMaxIdleHours).toBe(24);
  expect((await loadAgentDir(agent(""))).telegramSessionMaxIdleHours).toBeUndefined();
  await expect(loadAgentDir(agent("telegram:\n  session_max_idle_hours: 0\n"))).rejects.toThrow(/positive number of hours/);
  await expect(loadAgentDir(agent("telegram:\n  session_max_idle_hours: a day\n"))).rejects.toThrow(/positive number of hours/);
});

test("tail lines explain the new events in one glance", async () => {
  const { tailLine } = await import("../src/commands.js");
  const at = new Date("2026-12-14T10:12:02Z");
  expect(tailLine({ streamId: "task:w0t0", seq: 9, type: "TaskAttemptFailed", recordedAt: at, payload: { attempt: 3, failureClass: "rate_limit", error: "429 Rate limit reached", retryInSeconds: 20 } }))
    .toBe("10:12:02  task:w0t0  TaskAttemptFailed  attempt 3 [rate_limit] 429 Rate limit reached (retry in 20s)");
  expect(tailLine({ streamId: "task:w0t0", seq: 10, type: "LlmCallReissued", recordedAt: at, payload: { stepId: "s516", attempt: 4 } }))
    .toBe("10:12:02  task:w0t0  LlmCallReissued  s516 re-sent (attempt 4)");
  expect(tailLine({ streamId: "task:w0t0", seq: 11, type: "PreludeResolved", recordedAt: at, payload: { tool: "read_soul", unchanged: true } }))
    .toBe("10:12:02  task:w0t0  PreludeResolved  read_soul (unchanged)");
});
