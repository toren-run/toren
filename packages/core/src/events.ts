export type StreamId = "run" | `task:${string}`;

export type EventType =
  | "RunCreated" | "RunStarted" | "SideEffectRecorded" | "TimerSet" | "TimerFired"
  | "WavePlanned" | "WaveDispatched" | "WaveTaskSettled" | "WaveSettled"
  | "RunCompleted" | "RunFailed" | "RunCancelled"
  | "TaskStarted" | "TaskAttemptFailed" | "LlmCallStarted" | "LlmCallReissued" | "LlmCallCompleted"
  | "ToolCallStarted" | "ToolCallCompleted"
  | "ApprovalRequested" | "ApprovalResolved"
  | "StreamInvalidated"
  | "TaskCompleted" | "TaskFailed"
  | "InputRequested" | "UserMessage"
  | "ContextCompacted" | "PreludeResolved";

export interface NewEvent { type: EventType; payload: Record<string, unknown> & { v: 1 } }
export interface RecordedEvent extends NewEvent { seq: number; recordedAt: Date }

export const ev = (type: EventType, payload: Record<string, unknown>): NewEvent =>
  ({ type, payload: { v: 1, ...payload } });

export function isInvalidation(e: RecordedEvent): e is RecordedEvent & { payload: { v: 1; fromSeq: number; reason: string } } {
  return e.type === "StreamInvalidated" && typeof e.payload.fromSeq === "number";
}

/**
 * Postgres jsonb cannot hold U+0000, so one NUL anywhere in a payload (a PDF
 * page, a spreadsheet cell, a model reply echoing either) fails the append,
 * and the same content fails every retry the same way. NULs become U+FFFD:
 * visible, harmless, storable. The loop scrubs tool results and model replies
 * before using them, so the live conversation and its replay stay identical;
 * the store scrubs again as a backstop.
 */
export function scrubNul<T>(value: T): T {
  if (typeof value === "string") return (value.includes("\u0000") ? value.replace(/\u0000/g, "\uFFFD") : value) as T;
  if (Array.isArray(value)) return value.map(scrubNul) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubNul(v);
    return out as T;
  }
  return value;
}

/** JSON.stringify for jsonb columns: NULs replaced, everything else untouched. */
export const toJsonb = (value: unknown): string =>
  JSON.stringify(value, (_k, v) => (typeof v === "string" && v.includes("\u0000") ? v.replace(/\u0000/g, "\uFFFD") : v));
