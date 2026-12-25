/**
 * The scripted runtime answers a step whose output names no fields (cinatra#7092).
 *
 * The bridge stops a step on a list entry without any field. Without a field in
 * the scripted answer, every scripted run of a step with such an output would end
 * stopped, although a model fills the entry in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runScriptedBridgeCompletion,
  SCRIPTED_TEST_PROVIDER_ENV,
  SCRIPTED_TEST_PROVIDER_VALUE,
  UAT_SENTINEL,
} from "../scripted-test-provider";

beforeEach(() => {
  vi.stubEnv(SCRIPTED_TEST_PROVIDER_ENV, SCRIPTED_TEST_PROVIDER_VALUE);
  vi.stubEnv("CINATRA_RUNTIME_MODE", "development");
});
afterEach(() => vi.unstubAllEnvs());

const answerTo = (outputSchema: Record<string, unknown>) =>
  JSON.parse(runScriptedBridgeCompletion({ user: "u", outputSchema }).text ?? "");

describe("the scripted answer to an object without named fields", () => {
  it("holds one scripted field", () => {
    const rows = { type: "array", items: { type: "object" } };
    expect(answerTo({ type: "object", required: ["rows"], properties: { rows } })).toEqual({
      rows: [{ value: expect.stringContaining(UAT_SENTINEL) }],
    });
  });

  // red-first-pin: is empty when the declaration closes the object
  it("is empty when the declaration closes the object", () => {
    expect(answerTo({ type: "object", required: [], properties: {}, additionalProperties: false })).toEqual({});
  });
});
