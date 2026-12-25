/**
 * The scripted runtime answers a step whose output names no fields (cinatra#7092).
 *
 * The bridge stops a step on a list entry without any field. A scripted answer
 * with such an entry would end every scripted run of the step stopped, although
 * a model fills the entry in. An object the declaration closes gets no field.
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
const rowsOf = (items: object) =>
  answerTo({ type: "object", required: ["rows"], properties: { rows: { type: "array", items } } }).rows;

describe("the scripted answer to an object without named fields", () => {
  it.each([
    ["says nothing more", { type: "object" }],
    ["requires nothing", { type: "object", required: [] }],
    ["has an empty field map", { type: "object", properties: {}, required: [] }],
    ["is open in words", { type: "object", additionalProperties: true }],
  ])("holds one scripted field in a list entry that %s", (_what, items) => {
    expect(rowsOf(items)).toEqual([{ value: expect.stringContaining(UAT_SENTINEL) }]);
  });

  it("gives the field the type the declaration gives to unnamed fields", () => {
    expect(rowsOf({ type: "object", additionalProperties: { type: "integer" } })).toEqual([{ value: 0 }]);
  });

  it.each([
    ["with an empty field map", { type: "object", required: [], properties: {}, additionalProperties: false }],
    ["with nothing else said", { type: "object", additionalProperties: false }],
  ])("leaves an entry that can hold no field out of the list: closed %s", (_what, items) => {
    expect(rowsOf(items)).toEqual([]);
  });

  // red-first-pin: is empty when the declaration closes the object
  it("is empty when the declaration closes the object", () => {
    expect(answerTo({ type: "object", additionalProperties: false })).toEqual({});
  });
});
