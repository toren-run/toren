/**
 * Failure classes for a task attempt that threw. The class decides what the
 * runtime does next: retry with backoff, wait out a rate limit, or stop
 * because the same input will fail the same way every time.
 *
 * Provider SDKs disagree on error shapes, so this reads them structurally:
 * `status` (OpenAI, Anthropic), `statusCode`, or `$metadata.httpStatusCode`
 * (AWS SDK v3), with Retry-After from whichever headers object is present.
 */
export type FailureClass =
  /** HTTP 429. Retried, honouring Retry-After when the provider sends one. */
  | "rate_limit"
  /** Any other provider 4xx: bad request, auth, not found, context too long. Terminal. */
  | "provider_rejected"
  /** Provider 5xx or overloaded (529). Retried with backoff. */
  | "provider_error"
  /** No HTTP answer at all: connection reset, DNS, timeout. Retried with backoff. */
  | "network"
  /** Anything else thrown inside the runtime (store, file store, a bug). Retried with backoff. */
  | "internal";

export interface ClassifiedFailure {
  failureClass: FailureClass;
  message: string;
  /** True when retrying cannot help: the attempt fails the task now. */
  terminal: boolean;
  status?: number;
  /** Seconds the provider asked us to wait (Retry-After), when it said. */
  retryAfterSeconds?: number;
}

/** 4xx statuses that describe a passing condition, not a bad request. */
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);
const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]);
const NETWORK_NAMES = new Set(["APIConnectionError", "APIConnectionTimeoutError", "AbortError", "TimeoutError", "FetchError"]);

type Loose = Record<string, unknown> | undefined;

function statusOf(e: Loose): number | undefined {
  for (const v of [e?.status, e?.statusCode, (e?.$metadata as Loose)?.httpStatusCode]) {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    if (Number.isInteger(n) && n >= 100 && n < 600) return n;
  }
  return undefined;
}

function header(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const h = headers as { get?: (k: string) => string | null } & Record<string, unknown>;
  if (typeof h.get === "function") return h.get(name) ?? undefined;
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === name && v != null) return String(v);
  return undefined;
}

function retryAfterOf(e: Loose): number | undefined {
  const sources = [e?.headers, (e?.$response as Loose)?.headers, (e?.response as Loose)?.headers];
  for (const hs of sources) {
    const ms = Number(header(hs, "retry-after-ms"));
    if (Number.isFinite(ms) && ms > 0) return ms / 1000;
    const raw = header(hs, "retry-after");
    if (raw === undefined) continue;
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) return secs;
    const at = Date.parse(raw); // HTTP-date form
    if (Number.isFinite(at)) return Math.max(0, (at - Date.now()) / 1000);
  }
  return undefined;
}

export function classifyFailure(err: unknown): ClassifiedFailure {
  const e = (err && typeof err === "object" ? err : undefined) as Loose;
  const message = err instanceof Error ? err.message : String(err);
  // Some wrappers put the HTTP error on .cause; prefer whichever carries a status.
  const cause = (e?.cause && typeof e.cause === "object" ? e.cause : undefined) as Loose;
  const status = statusOf(e) ?? statusOf(cause);
  const carrier = statusOf(e) !== undefined ? e : cause;

  if (status === 429) {
    const retryAfterSeconds = retryAfterOf(carrier);
    return { failureClass: "rate_limit", message, terminal: false, status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
  }
  if (status !== undefined && status >= 400 && status < 500) {
    if (RETRYABLE_4XX.has(status)) return { failureClass: "provider_error", message, terminal: false, status };
    return { failureClass: "provider_rejected", message, terminal: true, status };
  }
  if (status !== undefined && status >= 500) {
    const retryAfterSeconds = retryAfterOf(carrier);
    return { failureClass: "provider_error", message, terminal: false, status, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
  }
  const code = String(e?.code ?? cause?.code ?? "");
  const name = String(e?.name ?? (err instanceof Error ? err.constructor.name : ""));
  if (NETWORK_CODES.has(code) || NETWORK_NAMES.has(name) || NETWORK_NAMES.has(String(cause?.name ?? ""))) {
    return { failureClass: "network", message, terminal: false };
  }
  return { failureClass: "internal", message, terminal: false };
}

export const RETRY_BASE_SECONDS = 0.2;
export const RETRY_CAP_SECONDS = 300;
/** Longest Retry-After honoured; SQS cannot delay a message longer. */
export const RETRY_AFTER_CAP_SECONDS = 900;

/**
 * Backoff for the Nth consecutive failed attempt: exponential from 0.2s,
 * capped at 5 minutes, with equal jitter (half fixed, half random) so a fleet
 * of failing runs does not retry in lockstep. A provider's Retry-After wins.
 */
export function retryDelaySeconds(attempt: number, opts: { retryAfterSeconds?: number; random?: () => number } = {}): number {
  if (opts.retryAfterSeconds !== undefined) return Math.min(RETRY_AFTER_CAP_SECONDS, Math.max(1, opts.retryAfterSeconds));
  const ceiling = Math.min(RETRY_CAP_SECONDS, RETRY_BASE_SECONDS * 2 ** Math.max(0, attempt - 1));
  const r = (opts.random ?? Math.random)();
  return ceiling / 2 + (ceiling / 2) * r;
}
