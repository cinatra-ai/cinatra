/**
 * cinatra#2396 — the batch request checks, the schema pass and the tallies.
 *
 * Everything here is free of adapters, registries and mocks; the routing
 * decisions are pinned separately in `__tests__/batch-v2-routing.test.ts`.
 */
import { describe, it, expect } from "vitest";
import * as batchV2 from "./batch-v2";
import {
  assertValidBatchV2Requests,
  countOutcomes,
  sanitizeBatchV2Requests,
} from "./batch-v2";
import type { LlmBatchV2ErrorCode, LlmBatchV2Request } from "./types";

const REQUEST: LlmBatchV2Request = {
  customId: "row-1",
  model: "gpt-4o-mini",
  system: "You are terse.",
  messages: [{ role: "user", content: "hi" }],
};

describe("assertValidBatchV2Requests", () => {
  it("accepts a well-formed batch", () => {
    expect(() => assertValidBatchV2Requests([REQUEST])).not.toThrow();
  });

  it("rejects an empty batch", () => {
    expect(() => assertValidBatchV2Requests([])).toThrow(/at least one request/);
  });

  it("rejects a missing / empty customId", () => {
    expect(() =>
      assertValidBatchV2Requests([{ ...REQUEST, customId: "" }]),
    ).toThrow(/non-empty `customId`/);
  });

  it("rejects a customId over the 64-character provider cap", () => {
    expect(() =>
      assertValidBatchV2Requests([{ ...REQUEST, customId: "x".repeat(65) }]),
    ).toThrow(/exceeds 64 characters/);
  });

  it("rejects DUPLICATE customIds — an unordered result row would be unattributable", () => {
    expect(() => assertValidBatchV2Requests([REQUEST, { ...REQUEST }])).toThrow(
      /Duplicate batch request customId "row-1"/,
    );
  });

  it("rejects a request with no messages", () => {
    expect(() => assertValidBatchV2Requests([{ ...REQUEST, messages: [] }])).toThrow(
      /needs at least one message/,
    );
  });
});

describe("sanitizeBatchV2Requests — the batch half of the cinatra#2339 seam", () => {
  const schema = {
    type: "object",
    properties: { confidence: { type: "number", minimum: 0, maximum: 1 } },
  };

  it("ANTHROPIC: strips the rejected numeric keywords and restates them in `description`", () => {
    const [sanitized] = sanitizeBatchV2Requests("anthropic", [
      { ...REQUEST, outputSchema: schema },
    ]);
    const confidence = (
      sanitized.outputSchema as { properties: { confidence: Record<string, unknown> } }
    ).properties.confidence;
    expect(confidence.minimum).toBeUndefined();
    expect(confidence.maximum).toBeUndefined();
    expect(String(confidence.description)).toContain("minimum 0 (inclusive)");
    expect(String(confidence.description)).toContain("maximum 1 (inclusive)");
  });

  it("OPENAI: no policy ⇒ the schema is the SAME REFERENCE (request bytes provably unchanged)", () => {
    const [sanitized] = sanitizeBatchV2Requests("openai", [
      { ...REQUEST, outputSchema: schema },
    ]);
    expect(sanitized.outputSchema).toBe(schema);
  });

  it("never mutates the caller's request objects", () => {
    const input = { ...REQUEST, outputSchema: schema };
    sanitizeBatchV2Requests("anthropic", [input]);
    expect(input.outputSchema).toBe(schema);
    expect(
      (schema.properties.confidence as { minimum?: number }).minimum,
    ).toBe(0);
  });

  it("NARROWS messages to {role, content} — a smuggled resolvedAttachments file id never crosses", () => {
    const smuggled = {
      ...REQUEST,
      messages: [
        {
          role: "user" as const,
          content: "hi",
          // Structurally compatible caller object carrying provider-native file ids.
          resolvedAttachments: [
            { nativeKind: "input_file", providerFileId: "file_leak", mime: "application/pdf" },
          ],
        },
      ],
    } as unknown as LlmBatchV2Request;
    const [sanitized] = sanitizeBatchV2Requests("anthropic", [smuggled]);
    expect(sanitized.messages[0]).toEqual({ role: "user", content: "hi" });
    expect(JSON.stringify(sanitized)).not.toContain("file_leak");
  });

  it("omits absent optional fields rather than emitting explicit undefined", () => {
    const [sanitized] = sanitizeBatchV2Requests("openai", [
      { customId: "row-1", messages: [{ role: "user", content: "hi" }] },
    ]);
    expect(Object.keys(sanitized)).toEqual(["customId", "messages"]);
  });
});

describe("countOutcomes", () => {
  it("tallies a MIXED batch across all four outcome kinds", () => {
    expect(
      countOutcomes([
        { customId: "a", status: "succeeded", text: "x", model: null, stopReason: null, rawBody: "{}" },
        {
          customId: "b",
          status: "errored",
          error: { code: "invalid_request", message: "m", providerCode: null, providerStatus: null },
          rawBody: null,
        },
        { customId: "c", status: "canceled" },
        { customId: "d", status: "expired" },
      ]),
    ).toEqual({ total: 4, processing: 0, succeeded: 1, errored: 1, canceled: 1, expired: 1 });
  });
});

describe("the module", () => {
  it("exports the neutral checks only", () => {
    expect(Object.keys(batchV2).sort()).toEqual([
      "BATCH_V2_CUSTOM_ID_MAX_LENGTH",
      "assertValidBatchV2Requests",
      "countOutcomes",
      "sanitizeBatchV2Requests",
    ]);
  });
});

describe("the normalized error vocabulary", () => {
  it("DRIFT GUARD: the normalized error vocabulary is exactly these eleven codes", () => {
    // Adding a code is a CONTRACT change: every v2 adapter maps into this set,
    // so a silent addition would make one connector emit a code its peers and
    // its consumers do not know. The record must name each code of the union, so
    // the typecheck refuses this file when one is added or taken away.
    const codes: Record<LlmBatchV2ErrorCode, true> = {
      invalid_request: true,
      authentication: true,
      permission: true,
      not_found: true,
      rate_limit: true,
      request_too_large: true,
      overloaded: true,
      timeout: true,
      billing: true,
      provider_error: true,
      unknown: true,
    };
    expect(Object.keys(codes)).toHaveLength(11);
  });
});
