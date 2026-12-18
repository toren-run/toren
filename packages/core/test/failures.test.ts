import { expect, test } from "vitest";
import { classifyFailure } from "../src/failures.js";

const httpError = (status: number, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { status, ...extra });

test("provider 4xx other than 429 is terminal: the same request fails the same way", () => {
  for (const status of [400, 401, 403, 404, 413, 422]) {
    const f = classifyFailure(httpError(status, `${status} nope`));
    expect(f).toMatchObject({ failureClass: "provider_rejected", terminal: true, status });
  }
});

test("429 retries and carries Retry-After from either header shape", () => {
  // OpenAI/Anthropic v4-style plain record
  expect(classifyFailure(httpError(429, "429 slow down", { headers: { "retry-after": "7" } })))
    .toMatchObject({ failureClass: "rate_limit", terminal: false, retryAfterSeconds: 7 });
  // fetch Headers (newer SDKs), millisecond variant preferred
  const headers = new Headers({ "retry-after-ms": "2500", "retry-after": "9" });
  expect(classifyFailure(httpError(429, "429", { headers })).retryAfterSeconds).toBe(2.5);
  // No header: still a retryable rate limit, backoff decides
  expect(classifyFailure(httpError(429, "429 insufficient_quota"))).toEqual({
    failureClass: "rate_limit", message: "429 insufficient_quota", terminal: false, status: 429,
  });
});

test("timeouts, conflicts, 5xx and overload retry", () => {
  for (const status of [408, 409, 500, 502, 503, 529]) {
    expect(classifyFailure(httpError(status, "x"))).toMatchObject({ failureClass: "provider_error", terminal: false });
  }
});

test("AWS SDK errors classify by $metadata", () => {
  const throttled = Object.assign(new Error("Too many requests"), { name: "ThrottlingException", $metadata: { httpStatusCode: 429 } });
  expect(classifyFailure(throttled).failureClass).toBe("rate_limit");
  const invalid = Object.assign(new Error("Input is too long"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
  expect(classifyFailure(invalid)).toMatchObject({ failureClass: "provider_rejected", terminal: true });
});

test("connection failures are network; anything else is internal and retried", () => {
  expect(classifyFailure(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })).failureClass).toBe("network");
  expect(classifyFailure(Object.assign(new Error("Connection error."), { name: "APIConnectionError" })).failureClass).toBe("network");
  expect(classifyFailure(new Error("unsupported Unicode escape sequence"))).toMatchObject({ failureClass: "internal", terminal: false });
  expect(classifyFailure("a string")).toMatchObject({ failureClass: "internal", message: "a string" });
  // A wrapper that hides the HTTP error on .cause still classifies by it
  const wrapped = new Error("request failed", { cause: httpError(400, "bad") });
  expect(classifyFailure(wrapped)).toMatchObject({ failureClass: "provider_rejected", status: 400 });
});
