// Regression tests for ci-validate-agents' agent-definition classifier
// (epic #1873 W6/W7). The agent-definition validator must recognize the
// THIRD agent form — an assistant-kind agent that declares via
// cinatra/config.json's `assistant` block instead of a cinatra/oas.json —
// and DEFER its validation to the assistant-declaration gate, WITHOUT opening
// a fail-open hole for a genuinely broken agent.

import { describe, it, expect } from "vitest";
import { classifyAgentDefinition, validateOasDefinition } from "../ci-validate-agents.mjs";

const PKG = "@cinatra-ai/cinatra-assistant";

/** A well-formed assistant declaration (mirrors the real cinatra-assistant
 *  cinatra/config.json; matches the pinned validateAssistantConfig schema). */
const VALID_ASSISTANT = {
  formatVersion: 1,
  assistant: {
    abiVersion: 1,
    displayName: "Cinatra",
    preferredTag: "cinatra",
    persona: "You are the Cinatra AI assistant.",
    skillBundle: ["chat-assistant-core"],
    launch: { kind: "local" },
    delivery: { kind: "host-runtime" },
  },
};

describe("classifyAgentDefinition", () => {
  it("routes an OAS agent to the OAS validator", () => {
    expect(classifyAgentDefinition({ hasOas: true, hasLegacy: false, config: null, packageName: PKG }))
      .toEqual({ verdict: "oas" });
  });

  it("OAS wins even when a config.json is also present (no premature skip)", () => {
    expect(classifyAgentDefinition({ hasOas: true, hasLegacy: false, config: VALID_ASSISTANT, packageName: PKG }))
      .toEqual({ verdict: "oas" });
  });

  it("routes a legacy agent.json agent to the legacy validator", () => {
    // Title kept for the test counter. Since #4920 the old cinatra/agent.json is not read: it fails and names the file to move.
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: true, config: null, packageName: PKG })).toEqual({
      verdict: "old-layout",
      errors: ["move cinatra/agent.json to cinatra/oas.json: the product reads only cinatra/oas.json and does not load cinatra/agent.json"],
    });
  });

  it("SKIPS (defers) a valid config.json-declared assistant", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: VALID_ASSISTANT, packageName: PKG }))
      .toEqual({ verdict: "assistant" });
  });

  it("FAILS a config.json with a MALFORMED assistant block (fail-closed, no green-wash)", () => {
    const bad = { formatVersion: 1, assistant: { ...VALID_ASSISTANT.assistant, preferredTag: "Not A Token" } };
    const res = classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: bad, packageName: PKG });
    expect(res.verdict).toBe("assistant-invalid");
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors.join("\n")).toContain("preferredTag");
  });

  it("FAILS a config.json with NO assistant block (falls through to missing-definition)", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: { formatVersion: 1 }, packageName: PKG }))
      .toEqual({ verdict: "missing" });
  });

  it("FAILS a genuinely broken agent (no oas.json, no agent.json, no config.json)", () => {
    expect(classifyAgentDefinition({ hasOas: false, hasLegacy: false, config: null, packageName: PKG }))
      .toEqual({ verdict: "missing" });
  });
});

// red-first-expect: validateOasDefinition) is not a function
describe("validateOasDefinition", () => {
  // A document that fits the old formatVersion 1 schema in every field, so only the OAS Flow requirement refuses it (#4920).
  const OLD_SCHEMA_DOCUMENT = {
    formatVersion: 1,
    packageName: "@cinatra-ai/made-up-agent",
    packageVersion: "1.0.0",
    name: "Made-up agent",
    description: "A made-up agent.",
    executionMode: "deterministic",
    inputSchema: { type: "object", properties: {} },
    compiledPlan: [],
  };
  const NOT_A_FLOW = 'cinatra/oas.json must be an OAS Flow document (component_type "Flow" with an agentspec_version string)';

  it("refuses a non-Flow oas.json with formatVersion 1", () => {
    expect(validateOasDefinition(OLD_SCHEMA_DOCUMENT)).toEqual([NOT_A_FLOW]);
  });

  it("refuses a document that is not an object", () => {
    expect(validateOasDefinition(null)).toEqual([NOT_A_FLOW]);
  });

  it("accepts an OAS Flow document", () => {
    const flow = {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "made-up-agent",
      name: "Made-up agent",
      metadata: { cinatra: {} },
    };
    expect(validateOasDefinition(flow)).toEqual([]);
  });
});
