/**
 * Hermetic validator coverage.
 *
 * Three test groups:
 *   1. POSITIVE: every authored `extensions/cinatra-ai/<slug>/cinatra/oas.json` in
 *      the repo must produce ZERO blocker findings. New agents are
 *      automatically covered.
 *   2. NEGATIVE: forge five deliberately-broken OAS shapes (one per
 *      invariant) and assert the scanner emits the expected code with a
 *      message that names the offending element.
 *   3. PUBLISH GATES: for every pinned flow, the publishing steps the compiler
 *      lists are the steps the flow runtime's loader puts a gate in front of
 *      (cinatra#4853). Needs `python3`; see the last section of this file.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import { describe, it, expect, vi } from "vitest";

import { scanOasForRuntimeInvariantFindings, scanOasForVisibleInputContractFindings } from "../validate-oas-runtime-invariants";
import { validateOasAgentJson, type ReviewFinding } from "../validate-agent-json";
import { compileOasAgentJson } from "../oas-compiler";
import { KNOWN_BROKEN_AGENTS } from "./__fixtures__/known-broken-agents";
import {
  PLATFORM_SUPPLIED_FLOW_INPUTS,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dependency-free .mjs data module (allowJs)
} from "../../../../scripts/extensions/platform-supplied-flow-inputs.mjs";
import { packCheckout, packFiles, pinnedPacks } from "../../../../scripts/audit/lib/assert-extensions-cloned.mjs";
import { FLOW_REL, forEachPinnedAgentFlow } from "../../../../scripts/audit/outward-tool-publishing-step-gate.mjs";

// The compile of a flow with an optional step asks the running host whether a
// connector registered the step's tool as a read. No connector is registered in
// a test, so the answer is given here; the publish gate section at the end of
// this file, the only one that compiles, does not judge that rule.
vi.mock("@/lib/extension-self-mcp", () => ({ readDeclaredStepOf: async () => "read", readOutwardToolNames: async () => new Set<string>() }));

const HERE = dirname(fileURLToPath(import.meta.url));
// packages/agents/src/__tests__/ → cinatra repo root
const REPO_ROOT = join(HERE, "..", "..", "..", "..");

/**
 * Agents known to violate runtime invariants. Each entry documents the
 * expected scanner findings so the validator can ship independently while
 * each known violation remains explicit and bounded.
 *
 * All authored agents should pass without an allowlist entry unless a
 * deliberate runtime-backed exception is documented here. Keep this map
 * intact — the "unexpected clean" + expectedCodes assertions
 * below stay armed for the next agent that breaks.
 */
// `KNOWN_BROKEN_AGENTS` lives in `__fixtures__/known-broken-agents.ts` so the
// same allowlist is honored by the parity test and blog-*-validates tests too
// (single source of truth for the documented runtime-backed-agent exception).

/** Every pinned agent's flow, read at its pinned commit by the shared reader. */
function loadAuthoredOas(): Array<{ packageName: string; oas: Record<string, unknown> }> {
  const out: Array<{ packageName: string; oas: Record<string, unknown> }> = [];
  forEachPinnedAgentFlow(REPO_ROOT, (packageName: string, oas: Record<string, unknown>) => {
    out.push({ packageName, oas });
  });
  return out;
}

const formatFindings = (findings: ReviewFinding[]): string =>
  findings
    .map((f) => `  [${f.code}] ${f.location ?? "<top>"}: ${f.message.split(".")[0]}.`)
    .join("\n");

describe("pyagentspec runtime invariants", () => {
  // -------------------------------------------------------------------------
  // POSITIVE — every shipped OAS must pass.
  // -------------------------------------------------------------------------
  describe("authored OAS files in extensions/cinatra-ai/**/cinatra/oas.json", () => {
    it("produces zero blocker findings for every authored agent", () => {
      const authored = loadAuthoredOas();
      expect(authored.length).toBeGreaterThan(0); // sanity: discovery worked

      const breakdown: Array<{
        packageName: string;
        blockers: ReviewFinding[];
      }> = [];

      const unexpectedClean: string[] = [];
      const codeDrift: Array<{
        packageName: string;
        expected: string[];
        actual: string[];
      }> = [];
      const countDrift: Array<{
        packageName: string;
        expectedCount: number;
        actualCount: number;
      }> = [];
      for (const { packageName, oas } of authored) {
        const findings = scanOasForRuntimeInvariantFindings(oas);
        const blockers = findings.filter((f) => f.severity === "blocker");
        const allowlistEntry = KNOWN_BROKEN_AGENTS[packageName];
        if (blockers.length > 0) {
          if (allowlistEntry) {
            // Tighten: the actual codes must exactly match the allowlist's
            // expectedCodes (set equality). A new code = new bug surfacing
            // through the allowlist — fail loudly so the operator updates
            // the entry rather than silently masking the regression.
            const actualCodes = [...new Set(blockers.map((b) => b.code))].sort();
            const expected = [...new Set(allowlistEntry.expectedCodes)].sort();
            if (
              actualCodes.length !== expected.length ||
              actualCodes.some((c, i) => c !== expected[i])
            ) {
              codeDrift.push({ packageName, expected, actual: actualCodes });
            }
            // Also track count. Set-equality on unique codes hides
            // "3 of 4 blockers disappeared" — useful for catching partial
            // regressions in agents with multiple instances of the same code
            // (e.g. 4 A2AAgents = 4 OAS-RUNTIME-008 blockers).
            if (blockers.length !== allowlistEntry.expectedBlockerCount) {
              countDrift.push({
                packageName,
                expectedCount: allowlistEntry.expectedBlockerCount,
                actualCount: blockers.length,
              });
            }
            continue; // intentional, tracked.
          }
          breakdown.push({ packageName, blockers });
        } else if (allowlistEntry) {
          unexpectedClean.push(packageName);
        }
      }

      if (breakdown.length > 0) {
        const detail = breakdown
          .map(
            (b) =>
              `${b.packageName}:\n${formatFindings(b.blockers)}`,
          )
          .join("\n\n");
        throw new Error(
          `${breakdown.length} authored agent(s) produced blocker ` +
            `findings — the live runtime will reject them at mount. Fix the ` +
            `OAS or update the scanner if the case is a false positive:\n\n${detail}`,
        );
      }

      // If any known-broken agent now passes cleanly, the entry in
      // KNOWN_BROKEN_AGENTS must be removed in the same PR. This prevents
      // the allowlist from rotting into a permanent hide-the-bug map.
      if (unexpectedClean.length > 0) {
        throw new Error(
          `The following agent(s) listed in KNOWN_BROKEN_AGENTS ` +
            `now pass cleanly. Delete their KNOWN_BROKEN_AGENTS entries in ` +
            `this PR so the allowlist stays minimal: ` +
            unexpectedClean.join(", "),
        );
      }

      // If an allowed agent's blocker codes drifted from the tracked set
      // (new code surfaced OR one of the expected codes stopped firing),
      // fail so the entry is reviewed before continuing.
      if (codeDrift.length > 0) {
        const detail = codeDrift
          .map(
            (d) =>
              `${d.packageName}: expected codes [${d.expected.join(", ")}], ` +
              `actual codes [${d.actual.join(", ")}].`,
          )
          .join("\n");
        throw new Error(
          `The following allowlisted agent(s) emit a different set ` +
            `of blocker codes than declared in KNOWN_BROKEN_AGENTS.expectedCodes. ` +
            `Update the entry (or fix the agent) so the allowlist remains a ` +
            `precise, intentional record of what's tracked:\n${detail}`,
        );
      }

      // Count drift catches the case where some (but not all) blocker
      // instances were silently fixed. Set-equality on codes wouldn't notice.
      if (countDrift.length > 0) {
        const detail = countDrift
          .map(
            (d) =>
              `${d.packageName}: expectedBlockerCount=${d.expectedCount}, actualBlockerCount=${d.actualCount}.`,
          )
          .join("\n");
        throw new Error(
          `The following allowlisted agent(s) emit a different ` +
            `number of blocker findings than declared in ` +
            `KNOWN_BROKEN_AGENTS.expectedBlockerCount. Update the entry (or ` +
            `fix the remaining blockers) so the allowlist tracks the real ` +
            `regression scope:\n${detail}`,
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  // NEGATIVE — forged fixtures, one per code. Each fixture is the MINIMUM
  // shape that triggers the invariant; the assertion checks that the
  // expected code is emitted and that the message names the offender.
  // -------------------------------------------------------------------------
  describe("negative fixtures (each invariant code triggers as expected)", () => {
    it("OAS-RUNTIME-001 — extra input not in placeholder set", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "seedUrls", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "seedUrls", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "seedUrls", type: "string" },
          // dead input — not referenced as bare {{ extraInput }}
          { title: "extraInput", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          // Only references {{ seedUrls }} but NOT {{ extraInput }}; the
          // filtered `{{ seedUrls | tojson }}` is invisible to the regex,
          // but the bare placeholder above keeps seedUrls in the inferred
          // set.
          user: "scrape {{ seedUrls }} via {{ seedUrls | tojson }}; agent_run_id={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_seedUrls_to_api_seedUrls",
            source: "start",
            sourceOutput: "seedUrls",
            destination: "api",
            destinationInput: "seedUrls",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-001");
      const msg = findings.find((f) => f.code === "OAS-RUNTIME-001")!.message;
      expect(msg).toContain("extraInput");
    });

    it("OAS-RUNTIME-001 — sentinel comment SHOULD pass (filtered + sentinel = valid)", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "seedUrls", type: "array" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "seedUrls", type: "array" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "seedUrls", type: "array" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          user:
            "{# pyagentspec-input-hint: {{ seedUrls }} #}scrape {{ seedUrls | tojson }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_seedUrls_to_api_seedUrls",
            source: "start",
            sourceOutput: "seedUrls",
            destination: "api",
            destinationInput: "seedUrls",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
    });

    it("OAS-RUNTIME-002 — JS-style ternary in template body", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "title", type: "string", default: "" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "title", type: "string", default: "" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "title", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          // JS-style ternary — invalid Jinja AND invisible to regex.
          user: "Transcribe.{{ title ? ' Title: ' + title : '' }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_title_to_api_title",
            source: "start",
            sourceOutput: "title",
            destination: "api",
            destinationInput: "title",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-002");
    });

    it("OAS-RUNTIME-003 — number type with integer literal default", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "count", type: "number", default: 5 },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "count", type: "number", default: 5 },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "count", type: "number" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          user: "count={{ count }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_count_to_api_count",
            source: "start",
            sourceOutput: "count",
            destination: "api",
            destinationInput: "count",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-003");
      const msg = findings.find((f) => f.code === "OAS-RUNTIME-003")!.message;
      expect(msg).toContain('"count"');
    });

    it("OAS-RUNTIME-003 — integer type passes; same default integer 5", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "count", type: "integer", default: 5 },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "count", type: "integer", default: 5 },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "count", type: "integer" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          user: "count={{ count }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_count_to_api_count",
            source: "start",
            sourceOutput: "count",
            destination: "api",
            destinationInput: "count",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
    });

    it("OAS-RUNTIME-004 — agent_run_id in template but no DFE feeds it", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "x", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          user: "x={{ x }} runId={{ agent_run_id }}",
        },
        // Deliberately MISSING the DFE that would source agent_run_id.
        dfes: [
          {
            name: "start_x_to_api_x",
            source: "start",
            sourceOutput: "x",
            destination: "api",
            destinationInput: "x",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-004");
    });

    it("OAS-RUNTIME-005 — EndNode declares output with no source", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "x", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiOutputs: [{ title: "result", type: "string" }],
        // EndNode declares "ghost" but nothing produces it.
        endOutputs: [
          { title: "result", type: "string" },
          { title: "ghost", type: "string" },
        ],
        apiData: {
          user: "x={{ x }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_x_to_api_x",
            source: "start",
            sourceOutput: "x",
            destination: "api",
            destinationInput: "x",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
          {
            name: "api_result_to_end_result",
            source: "api",
            sourceOutput: "result",
            destination: "end",
            destinationInput: "result",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-005");
      const msg = findings.find((f) => f.code === "OAS-RUNTIME-005")!.message;
      expect(msg).toContain('"ghost"');
    });

    it("nested-subflow recursion — invariant violation inside a Flow nested in $referenced_components is caught", () => {
      // The OUTER Flow is clean. The INNER Flow (a subflow stored under
      // outer.$referenced_components.inner_flow) carries a deliberate
      // OAS-RUNTIME-003 violation: `count` with "type":"number" + integer
      // default. Without recursive subflow traversal, the inner violation
      // is invisible.
      const innerFlow: Record<string, unknown> = {
        agentspec_version: "26.1.0",
        component_type: "Flow",
        id: "inner-flow",
        name: "Inner",
        inputs: [
          { title: "count", type: "number", default: 7 }, // OAS-RUNTIME-003
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        outputs: [{ title: "result", type: "string" }],
        start_node: { $component_ref: "inner_start" },
        nodes: [
          { $component_ref: "inner_start" },
          { $component_ref: "inner_end" },
        ],
        control_flow_connections: [],
        data_flow_connections: [
          {
            component_type: "DataFlowEdge",
            name: "trivial",
            source_node: { $component_ref: "inner_start" },
            source_output: "cinatra_run_id",
            destination_node: { $component_ref: "inner_end" },
            destination_input: "result",
          },
        ],
        $referenced_components: {
          inner_start: {
            component_type: "StartNode",
            id: "inner_start",
            name: "Inner inputs",
            inputs: [
              { title: "count", type: "number", default: 7 },
              { title: "cinatra_run_id", type: "string", default: "" },
            ],
          },
          inner_end: {
            component_type: "EndNode",
            id: "inner_end",
            name: "Inner end",
            outputs: [{ title: "result", type: "string" }],
          },
        },
      };
      const outerOas = baseFlow({
        flowInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "x", type: "string" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "x", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiData: {
          user: "x={{ x }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_x_to_api_x",
            source: "start",
            sourceOutput: "x",
            destination: "api",
            destinationInput: "x",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
        ],
      });
      const refs = outerOas.$referenced_components as Record<string, unknown>;
      refs.inner_flow = innerFlow;

      const findings = scanOasForRuntimeInvariantFindings(outerOas);
      const codes = findings.map((f) => f.code);
      expect(codes).toContain("OAS-RUNTIME-003");
      const msg = findings.find((f) => f.code === "OAS-RUNTIME-003")!.message;
      // The message names the offending input title — proves traversal
      // reached into the inner flow.
      expect(msg).toContain('"count"');
    });

    it("OAS-RUNTIME-005 — EndNode output trickled via Flow input + StartNode passes", () => {
      const oas = baseFlow({
        flowInputs: [
          { title: "x", type: "string" },
          { title: "kind", type: "string", default: "" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        startInputs: [
          { title: "x", type: "string" },
          { title: "kind", type: "string", default: "" },
          { title: "cinatra_run_id", type: "string", default: "" },
        ],
        apiInputs: [
          { title: "x", type: "string" },
          { title: "agent_run_id", type: "string" },
        ],
        apiOutputs: [{ title: "result", type: "string" }],
        endOutputs: [
          { title: "result", type: "string" },
          { title: "kind", type: "string" },
        ],
        apiData: {
          user: "x={{ x }} runId={{ agent_run_id }}",
        },
        dfes: [
          {
            name: "start_x_to_api_x",
            source: "start",
            sourceOutput: "x",
            destination: "api",
            destinationInput: "x",
          },
          {
            name: "start_cinatra_run_id_to_api_agent_run_id",
            source: "start",
            sourceOutput: "cinatra_run_id",
            destination: "api",
            destinationInput: "agent_run_id",
          },
          {
            name: "api_result_to_end_result",
            source: "api",
            sourceOutput: "result",
            destination: "end",
            destinationInput: "result",
          },
          // Explicit passthrough — same name on both sides.
          {
            name: "start_kind_to_end_kind",
            source: "start",
            sourceOutput: "kind",
            destination: "end",
            destinationInput: "kind",
          },
        ],
      });
      const findings = scanOasForRuntimeInvariantFindings(oas);
      expect(findings.filter((f) => f.severity === "blocker")).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// Invariant 6 — cinatra_llm in source for every /api/llm-bridge ApiNode
// ---------------------------------------------------------------------------

describe("OAS-RUNTIME-006 — cinatra_llm must live in source for bridge ApiNodes (when top-level llm declared)", () => {
  function addTopLevelLlm(oas: Record<string, unknown>): void {
    oas.metadata = {
      cinatra: {
        llm: {
          preferredProvider: "openai",
          preferredModel: "gpt-5",
        },
      },
    };
  }

  it("emits a blocker when top-level llm IS declared but a /api/llm-bridge ApiNode lacks data.cinatra_llm", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { agent_id: "test", user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelLlm(oas);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code006 = findings.filter((f) => f.code === "OAS-RUNTIME-006");
    expect(code006).toHaveLength(1);
    expect(code006[0]!.severity).toBe("blocker");
    expect(code006[0]!.message).toContain("data.cinatra_llm");
    expect(code006[0]!.message).toContain("top-level metadata.cinatra.llm");
    expect(code006[0]!.location).toContain("$referenced_components.api");
  });

  it("passes when /api/llm-bridge ApiNode declares data.cinatra_llm in source", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: {
        agent_id: "test",
        user: "x={{ x }}",
        cinatra_llm: { preferredProvider: "openai", preferredModel: "gpt-5" },
      },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelLlm(oas);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code006 = findings.filter((f) => f.code === "OAS-RUNTIME-006");
    expect(code006).toEqual([]);
  });

  it("does NOT fire when top-level metadata.cinatra.llm is absent (legitimate passthrough)", () => {
    // 12 cinatra agents (agent-code-reviewer, email-drafting, reviewer-agent,
    // etc.) call /api/llm-bridge WITHOUT declaring metadata.cinatra.llm —
    // they use the OpenAI passthrough default deliberately. The rule only
    // fires when top-level llm IS declared (then source-side data.cinatra_llm
    // must mirror it).
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { agent_id: "test", user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    // NO addTopLevelLlm call — passthrough is fine here.
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code006 = findings.filter((f) => f.code === "OAS-RUNTIME-006");
    expect(code006).toEqual([]);
  });

  it("does not fire on non-bridge ApiNodes (other URLs are out of scope)", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelLlm(oas);
    // baseFlow defaults to `http://example/api` — confirm OAS-RUNTIME-006
    // never fires when the URL isn't the bridge.
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code006 = findings.filter((f) => f.code === "OAS-RUNTIME-006");
    expect(code006).toEqual([]);
  });

  it("emits one finding per missing-cinatra_llm bridge ApiNode at any nesting depth (when top-level llm declared)", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelLlm(oas);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "http://localhost:3000/api/llm-bridge";
    refs.api2 = {
      component_type: "ApiNode",
      id: "api2",
      name: "Second bridge",
      url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
      http_method: "POST",
      data: { user: "y={{ x }}" },
      inputs: [{ title: "x", type: "string" }],
      outputs: [{ title: "result", type: "string" }],
    };
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code006 = findings.filter((f) => f.code === "OAS-RUNTIME-006");
    expect(code006.map((f) => f.location).sort()).toEqual([
      "$.$referenced_components.api",
      "$.$referenced_components.api2",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Invariant 7 — toolbox_ids in source for every /api/llm-bridge ApiNode
// ---------------------------------------------------------------------------

describe("OAS-RUNTIME-007 — toolbox_ids must live in source when top-level toolboxes declared", () => {
  function addTopLevelToolboxes(oas: Record<string, unknown>, toolboxes: string[]): void {
    const md = (oas.metadata as Record<string, unknown> | undefined) ?? {};
    const cinatra = (md.cinatra as Record<string, unknown> | undefined) ?? {};
    cinatra.toolboxes = toolboxes;
    md.cinatra = cinatra;
    oas.metadata = md;
  }

  it("emits a blocker when top-level toolboxes IS declared but a /api/llm-bridge ApiNode lacks data.toolbox_ids", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { agent_id: "test", user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelToolboxes(oas, ["web_search"]);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code007 = findings.filter((f) => f.code === "OAS-RUNTIME-007");
    expect(code007).toHaveLength(1);
    expect(code007[0]!.severity).toBe("blocker");
    expect(code007[0]!.message).toContain("data.toolbox_ids");
    expect(code007[0]!.message).toContain("top-level metadata.cinatra.toolboxes");
    expect(code007[0]!.location).toContain("$referenced_components.api");
  });

  it("passes when /api/llm-bridge ApiNode declares data.toolbox_ids in source", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: {
        agent_id: "test",
        user: "x={{ x }}",
        toolbox_ids: ["web_search"],
      },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelToolboxes(oas, ["web_search"]);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-007")).toEqual([]);
  });

  it("does NOT fire when top-level metadata.cinatra.toolboxes is absent (passthrough default)", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { agent_id: "test", user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    // NO addTopLevelToolboxes — agent defaults to ["cinatra-mcp"] at runtime.
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-007")).toEqual([]);
  });

  it("does not fire on non-bridge ApiNodes", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelToolboxes(oas, ["web_search"]);
    // baseFlow url default is http://example/api — not the bridge.
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-007")).toEqual([]);
  });

  it("ignores an empty toolboxes array (treated as no declaration)", () => {
    const oas = baseFlow({
      flowInputs: [{ title: "x", type: "string" }],
      startInputs: [{ title: "x", type: "string" }],
      apiInputs: [{ title: "x", type: "string" }],
      apiData: { agent_id: "test", user: "x={{ x }}" },
      dfes: [
        { name: "start_x_to_api", source: "start", sourceOutput: "x", destination: "api", destinationInput: "x" },
      ],
    });
    addTopLevelToolboxes(oas, []);
    const refs = oas.$referenced_components as Record<string, Record<string, unknown>>;
    refs.api.url = "{{CINATRA_BASE_URL}}/api/llm-bridge";
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-007")).toEqual([]);
  });
});

describe("OAS-RUNTIME-008 — internal A2AAgent composition forbidden (use FlowNode inlining or MCP primitive)", () => {
  function flowWithA2a(agentUrl: string): Record<string, unknown> {
    return {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "a2a-fixture-flow",
      name: "A2A Fixture",
      inputs: [],
      outputs: [{ title: "result", type: "string" }],
      start_node: { $component_ref: "start" },
      nodes: [
        { $component_ref: "start" },
        { $component_ref: "agent_node" },
        { $component_ref: "end" },
      ],
      control_flow_connections: [],
      data_flow_connections: [],
      $referenced_components: {
        start: {
          component_type: "StartNode",
          id: "start",
          name: "Inputs",
          inputs: [],
        },
        agent_node: {
          component_type: "AgentNode",
          id: "agent_node",
          name: "Run external agent",
          agent: { $component_ref: "external_a2a" },
        },
        external_a2a: {
          component_type: "A2AAgent",
          id: "external_a2a",
          name: "External A2A target",
          agent_url: agentUrl,
        },
        end: {
          component_type: "EndNode",
          id: "end",
          name: "End",
          outputs: [{ title: "result", type: "string" }],
        },
      },
    };
  }

  it("flags A2AAgent targeting {{CINATRA_BASE_URL}} as blocker", () => {
    const oas = flowWithA2a("{{CINATRA_BASE_URL}}/api/a2a/extensions/example/flow-lint-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code008 = findings.filter((f) => f.code === "OAS-RUNTIME-008");
    expect(code008).toHaveLength(1);
    expect(code008[0]?.severity).toBe("blocker");
    expect(code008[0]?.message).toMatch(/internal sub-agent composition/i);
    expect(code008[0]?.message).toMatch(/FlowNode/);
  });

  it("names the agent and its place, and says the same for each internal URL", () => {
    const said = (url: string) => {
      const oas = flowWithA2a(url);
      const found = scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-008");
      expect(validateOasAgentJson(oas).filter((text) => text.startsWith("OAS-RUNTIME-008 "))).toEqual(found.map((f) => `OAS-RUNTIME-008 at ${f.location}: ${f.message}`));
      return found.map((f) => [f.location, f.message]);
    };
    const first = said("{{CINATRA_BASE_URL}}/api/a2a/agents/example/one");
    expect(first).toEqual([["$.$referenced_components.external_a2a", expect.stringMatching(/^A2AAgent "external_a2a" at \$\.\$referenced_components\.external_a2a targets an internal URL in its agent_url\. /)]]);
    for (const url of ["http://localhost:3000/a2a", "https://example.com/api/a2a/agents/example/two?view=full"]) expect(said(url)).toEqual(first);
  });

  it("flags A2AAgent targeting localhost as blocker", () => {
    const oas = flowWithA2a("http://localhost:3000/api/a2a/extensions/example/flow-planner-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code008 = findings.filter((f) => f.code === "OAS-RUNTIME-008");
    expect(code008).toHaveLength(1);
    expect(code008[0]?.severity).toBe("blocker");
  });

  it("flags A2AAgent targeting 127.0.0.1 as blocker", () => {
    const oas = flowWithA2a("http://127.0.0.1:3000/api/a2a/extensions/example/flow-planner-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });

  it("flags A2AAgent targeting host.docker.internal as blocker", () => {
    const oas = flowWithA2a("http://host.docker.internal:3000/api/a2a/extensions/cinatra-ai/x");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });

  it("flags A2AAgent targeting IPv6 loopback ([::1]) as blocker", () => {
    const oas = flowWithA2a("http://[::1]:3000/api/a2a/extensions/example/flow-planner-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });

  it("flags /api/a2a/agents/ on ANY host as blocker (Cinatra internal proxy route)", () => {
    // The scanner matches the literal /api/a2a/agents/ route prefix used by
    // the Cinatra internal WayFlow proxy at src/app/api/a2a/agents/[...slug],
    // not an /api/a2a/extensions/ path (which mirrors the on-disk layout,
    // not a route).
    const oas = flowWithA2a("https://otherinstance.example.com/api/a2a/agents/example/flow-planner-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    const code008 = findings.filter((f) => f.code === "OAS-RUNTIME-008");
    expect(code008).toHaveLength(1);
    expect(code008[0]?.severity).toBe("blocker");
  });

  it("flags relative /api/a2a/agents/ URLs (no scheme) as blocker", () => {
    const oas = flowWithA2a("/api/a2a/agents/example/flow-planner-agent");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });

  it("does NOT flag a genuinely external A2AAgent (no Cinatra route prefix, no local host)", () => {
    const oas = flowWithA2a("https://external-agent.example.com/agent-api");
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008")).toEqual([]);
  });

  it("walks INLINE A2AAgent (under AgentNode.agent, not in $referenced_components)", () => {
    const oas = {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "inline-fixture",
      name: "Inline A2A Fixture",
      start_node: { $component_ref: "start" },
      nodes: [{ $component_ref: "start" }],
      control_flow_connections: [],
      data_flow_connections: [],
      $referenced_components: {
        start: { component_type: "StartNode", id: "start", name: "S", inputs: [] },
        wrapper_node: {
          component_type: "AgentNode",
          id: "wrapper_node",
          name: "wrapper",
          // Inline A2AAgent — NOT a $component_ref. Must still be flagged.
          agent: {
            component_type: "A2AAgent",
            id: "inline_a2a",
            name: "Inline A2A",
            agent_url: "{{CINATRA_BASE_URL}}/api/a2a/extensions/example/flow-planner-agent",
          },
        },
      },
    };
    const findings = scanOasForRuntimeInvariantFindings(oas);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });

  it("walks nested $referenced_components (subflow-embedded A2AAgent)", () => {
    const inner = flowWithA2a("{{CINATRA_BASE_URL}}/api/a2a/extensions/example/flow-planner-agent");
    const wrappingFlow = {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "wrapper",
      name: "Wrapper",
      start_node: { $component_ref: "wrapper_start" },
      nodes: [{ $component_ref: "wrapper_start" }],
      control_flow_connections: [],
      data_flow_connections: [],
      $referenced_components: {
        wrapper_start: {
          component_type: "StartNode",
          id: "wrapper_start",
          name: "Inputs",
          inputs: [],
        },
        sub: inner,
      },
    };
    const findings = scanOasForRuntimeInvariantFindings(wrappingFlow);
    expect(findings.filter((f) => f.code === "OAS-RUNTIME-008" && f.severity === "blocker")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// OAS-RUNTIME-014 — a hidden Flow input the run can never carry (cinatra#3003).
// ---------------------------------------------------------------------------

/**
 * Minimal Flow whose StartNode declares `metadata.cinatra.{required,hidden}`.
 * Mirrors the real bundled runtime-agent shape: every declared input is fed to
 * one `/api/llm-bridge` ApiNode, so only the satisfiability invariant can fire.
 */
function flowWithStartMeta(spec: {
  packageName?: string;
  packageVersion?: string;
  inputs: Array<{ title: string; type: string; default?: unknown }>;
  required?: string[];
  hidden?: string[];
}): Record<string, unknown> {
  const titles = spec.inputs.map((i) => i.title);
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: spec.packageName ?? "@acme/fixture-agent",
    name: "Fixture Agent",
    metadata: {
      cinatra: {
        type: "node",
        ...(spec.packageName ? { packageName: spec.packageName } : {}),
        ...(spec.packageVersion ? { packageVersion: spec.packageVersion } : {}),
      },
    },
    inputs: spec.inputs,
    outputs: [{ title: "result", type: "string" }],
    start_node: { $component_ref: "start" },
    nodes: [
      { $component_ref: "start" },
      { $component_ref: "api" },
      { $component_ref: "end" },
    ],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "start_to_api",
        from_node: { $component_ref: "start" },
        to_node: { $component_ref: "api" },
      },
      {
        component_type: "ControlFlowEdge",
        name: "api_to_end",
        from_node: { $component_ref: "api" },
        to_node: { $component_ref: "end" },
      },
    ],
    data_flow_connections: [
      ...titles.map((t) => ({
        component_type: "DataFlowEdge",
        name: `start_${t}_to_api_${t}`,
        source_node: { $component_ref: "start" },
        source_output: t,
        destination_node: { $component_ref: "api" },
        destination_input: t,
      })),
      {
        component_type: "DataFlowEdge",
        name: "api_result_to_end_result",
        source_node: { $component_ref: "api" },
        source_output: "result",
        destination_node: { $component_ref: "end" },
        destination_input: "result",
      },
    ],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "Inputs",
        metadata: {
          cinatra: {
            ...(spec.required ? { required: spec.required } : {}),
            ...(spec.hidden ? { hidden: spec.hidden } : {}),
          },
        },
        inputs: spec.inputs,
      },
      api: {
        component_type: "ApiNode",
        id: "api",
        name: "Call",
        inputs: spec.inputs.map((i) => ({ title: i.title, type: i.type })),
        outputs: [{ title: "result", type: "string" }],
        data: {
          user: titles.map((t) => `${t}={{ ${t} }}`).join(" "),
        },
        url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
        http_method: "POST",
      },
      end: {
        component_type: "EndNode",
        id: "end",
        name: "Outputs",
        inputs: [{ title: "result", type: "string" }],
        outputs: [{ title: "result", type: "string" }],
      },
    },
  };
}

const findings014 = (oas: Record<string, unknown>): ReviewFinding[] =>
  scanOasForRuntimeInvariantFindings(oas).filter(
    (f) => f.code === "OAS-RUNTIME-014",
  );

describe("OAS-RUNTIME-014 — a hidden input nothing can supply (cinatra#3003)", () => {
  // The exact shape an author agent once shipped at 0.1.1: three inputs, no
  // defaults anywhere, `spec` required, `agent_run_id` + `packageSlug` hidden.
  const AUTHOR_AGENT_0_1_1 = () =>
    flowWithStartMeta({
      packageName: "@example/flow-author-agent",
      packageVersion: "0.1.1",
      inputs: [
        { title: "agent_run_id", type: "string" },
        { title: "packageSlug", type: "string" },
        { title: "spec", type: "string" },
      ],
      required: ["spec"],
      hidden: ["agent_run_id", "packageSlug"],
    });

  it("refuses the author agent's 0.1.1 shape, naming the agent and packageSlug", () => {
    const found = findings014(AUTHOR_AGENT_0_1_1());
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe("blocker");
    expect(found[0].message).toContain("packageSlug");
    // The message must name the agent as vendor/package@version so an operator
    // reading a failed gate knows which package to fix.
    expect(found[0].message).toContain("@example/flow-author-agent@0.1.1");
    expect(found[0].location).toContain("packageSlug");
  });

  it("does NOT flag agent_run_id in that same shape — dispatch supplies it", () => {
    const found = findings014(AUTHOR_AGENT_0_1_1());
    expect(found.map((f) => f.message).join(" ")).not.toContain(
      'hidden Flow input "agent_run_id"',
    );
  });

  it("passes the sibling runtime agents' shape (every hidden input defaulted)", () => {
    // The planner and the two reviewer agents all ship exactly this: oasJson required, the three hidden inputs defaulted.
    const oas = flowWithStartMeta({
      packageName: "@example/flow-planner-agent",
      packageVersion: "0.1.1",
      inputs: [
        { title: "agent_run_id", type: "string", default: "" },
        { title: "oasJson", type: "string" },
        { title: "packageSlug", type: "string", default: "" },
        { title: "reviewContext", type: "string", default: "{}" },
      ],
      required: ["oasJson"],
      hidden: ["agent_run_id", "packageSlug", "reviewContext"],
    });
    expect(findings014(oas)).toHaveLength(0);
  });

  it("passes the author agent's FIXED shape (0.1.2 — hidden inputs defaulted)", () => {
    const oas = flowWithStartMeta({
      packageName: "@example/flow-author-agent",
      packageVersion: "0.1.2",
      inputs: [
        { title: "agent_run_id", type: "string", default: "" },
        { title: "packageSlug", type: "string", default: "" },
        { title: "spec", type: "string" },
      ],
      required: ["spec"],
      hidden: ["agent_run_id", "packageSlug"],
    });
    expect(findings014(oas)).toHaveLength(0);
  });

  it("`\"default\": \"\"` counts — presence, not truthiness, satisfies the runtime", () => {
    const oas = flowWithStartMeta({
      packageName: "@acme/falsy-default-agent",
      inputs: [
        { title: "visible", type: "string" },
        { title: "flag", type: "string", default: "" },
      ],
      required: ["visible"],
      hidden: ["flag"],
    });
    expect(findings014(oas)).toHaveLength(0);
  });

  it("does not fire on a VISIBLE undeclared input — a caller that sees it can pre-supply it", () => {
    const oas = flowWithStartMeta({
      packageName: "@acme/visible-agent",
      inputs: [
        { title: "topic", type: "string" },
        { title: "tone", type: "string" },
      ],
      required: ["topic"],
      hidden: [],
    });
    expect(findings014(oas)).toHaveLength(0);
  });

  it("STILL fires when the input is both required and hidden — `required` is not a door", () => {
    // Naming a hidden input `required` does not get it collected: `execution.ts`
    // filters `pendingFields` down to required names and then drops every
    // `x-hidden` one, and neither the `agent_run` tool nor a published agent
    // tool enforces a template's required list. Honouring `required` here would
    // silence the check without making a single run satisfiable, so the only
    // way to say "a specific caller pre-supplies this" is a written-down
    // exemption.
    const oas = flowWithStartMeta({
      packageName: "@acme/required-hidden-agent",
      inputs: [{ title: "campaignId", type: "string" }],
      required: ["campaignId"],
      hidden: ["campaignId"],
    });
    const found = findings014(oas);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("campaignId");
    // ...and the diagnosis must not send the author down the road that fails.
    expect(found[0].message).toContain(
      "Naming it in metadata.cinatra.required does NOT work",
    );
  });

  it("reads the FLOW descriptor: a StartNode-only default does NOT clear it", () => {
    // pyagentspec starts the conversation from the Flow's own `inputs`, so a
    // default that exists only on the StartNode copy the host compiler reads
    // leaves the runtime demanding the input.
    const oas = flowWithStartMeta({
      packageName: "@acme/start-only-default-agent",
      inputs: [
        { title: "visible", type: "string" },
        { title: "ghost", type: "string" },
      ],
      required: ["visible"],
      hidden: ["ghost"],
    });
    const start = (oas.$referenced_components as Record<string, { inputs: Array<Record<string, unknown>> }>)
      .start;
    start.inputs = start.inputs.map((i) =>
      i.title === "ghost" ? { ...i, default: "" } : i,
    );
    expect(findings014(oas)).toHaveLength(1);
  });

  it("a Flow-descriptor default clears it, whatever the StartNode copy says", () => {
    const oas = flowWithStartMeta({
      packageName: "@acme/flow-only-default-agent",
      inputs: [
        { title: "visible", type: "string" },
        { title: "ghost", type: "string", default: "" },
      ],
      required: ["visible"],
      hidden: ["ghost"],
    });
    const start = (oas.$referenced_components as Record<string, { inputs: Array<Record<string, unknown>> }>)
      .start;
    start.inputs = start.inputs.map((i) => {
      if (i.title !== "ghost") return i;
      const copy = { ...i };
      delete copy.default;
      return copy;
    });
    expect(findings014(oas)).toHaveLength(0);
  });

  // The load-bearing proof for the SHARED constant: this shape is satisfiable
  // ONLY because dispatch writes those keys AND they survive the container
  // loader into `start_conversation(inputs=...)`. Remove a title from
  // PLATFORM_SUPPLIED_FLOW_INPUTS and this test goes red — which is exactly the
  // false refusal the constant exists to prevent.
  it("passes hidden, undefaulted inputs that the PLATFORM supplies", () => {
    for (const supplied of PLATFORM_SUPPLIED_FLOW_INPUTS as readonly string[]) {
      const oas = flowWithStartMeta({
        packageName: "@acme/platform-fed-agent",
        inputs: [
          { title: "topic", type: "string" },
          { title: supplied, type: "string" },
        ],
        required: ["topic"],
        hidden: [supplied],
      });
      expect(
        findings014(oas),
        `${supplied} is in PLATFORM_SUPPLIED_FLOW_INPUTS and must not be refused`,
      ).toHaveLength(0);
    }
  });

  it("names the flow id when the OAS omits the optional packageVersion", () => {
    const oas = flowWithStartMeta({
      packageName: "@acme/versionless-agent",
      inputs: [
        { title: "visible", type: "string" },
        { title: "ghost", type: "string" },
      ],
      required: ["visible"],
      hidden: ["ghost"],
    });
    const found = findings014(oas);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("@acme/versionless-agent");
    expect(found[0].message).toContain("ghost");
  });

  it("honours the bounded per-(package, input) exemption and nothing wider", () => {
    const shape = (packageName: string, hiddenInput: string) =>
      flowWithStartMeta({
        packageName,
        inputs: [
          { title: "campaignId", type: "string" },
          { title: hiddenInput, type: "string" },
        ],
        required: ["campaignId"],
        hidden: [hiddenInput],
      });
    // The one recorded entry.
    expect(
      findings014(shape("@cinatra-ai/email-drafting-agent", "confirmedRecipients")),
    ).toHaveLength(0);
    // A DIFFERENT input on the SAME package is still refused.
    expect(
      findings014(shape("@cinatra-ai/email-drafting-agent", "somethingElse")),
    ).toHaveLength(1);
    // The SAME input on a DIFFERENT package is still refused.
    expect(
      findings014(shape("@acme/copycat-agent", "confirmedRecipients")),
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Helpers — build minimal Flow shapes for negative fixtures.
// ---------------------------------------------------------------------------

interface Descriptor {
  title: string;
  type: string;
  default?: unknown;
}

interface DataFlowEdgeSpec {
  name: string;
  source: string;
  sourceOutput: string;
  destination: string;
  destinationInput: string;
}

interface BaseFlowSpec {
  flowInputs: Descriptor[];
  startInputs: Descriptor[];
  apiInputs: Descriptor[];
  apiOutputs?: Descriptor[];
  endOutputs?: Descriptor[];
  apiData: Record<string, unknown>;
  dfes: DataFlowEdgeSpec[];
}

function baseFlow(spec: BaseFlowSpec): Record<string, unknown> {
  // Always wire the default api.result → end.result edge unless the test
  // explicitly provided it or overrode `apiOutputs` / `endOutputs`. This
  // makes the negative fixtures focus on the invariant under test.
  const defaultDfes: DataFlowEdgeSpec[] = [];
  const userDfes = spec.dfes;
  const hasApiResultEdge = userDfes.some(
    (e) =>
      e.source === "api" &&
      e.sourceOutput === "result" &&
      e.destination === "end" &&
      e.destinationInput === "result",
  );
  if (!hasApiResultEdge && !spec.apiOutputs && !spec.endOutputs) {
    defaultDfes.push({
      name: "api_result_to_end_result",
      source: "api",
      sourceOutput: "result",
      destination: "end",
      destinationInput: "result",
    });
  }
  const finalDfes = [...userDfes, ...defaultDfes];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "negative-fixture-flow",
    name: "Negative Fixture",
    inputs: spec.flowInputs,
    outputs: spec.endOutputs ?? [{ title: "result", type: "string" }],
    start_node: { $component_ref: "start" },
    nodes: [
      { $component_ref: "start" },
      { $component_ref: "api" },
      { $component_ref: "end" },
    ],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "start_to_api",
        from_node: { $component_ref: "start" },
        to_node: { $component_ref: "api" },
      },
      {
        component_type: "ControlFlowEdge",
        name: "api_to_end",
        from_node: { $component_ref: "api" },
        to_node: { $component_ref: "end" },
      },
    ],
    data_flow_connections: finalDfes.map((e) => ({
      component_type: "DataFlowEdge",
      name: e.name,
      source_node: { $component_ref: e.source },
      source_output: e.sourceOutput,
      destination_node: { $component_ref: e.destination },
      destination_input: e.destinationInput,
    })),
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "Inputs",
        inputs: spec.startInputs,
        metadata: { cinatra: { required: spec.startInputs.map(input => input.title) } },
      },
      api: {
        component_type: "ApiNode",
        id: "api",
        name: "Call bridge",
        url: "http://example/api",
        http_method: "POST",
        data: spec.apiData,
        inputs: spec.apiInputs,
        outputs: spec.apiOutputs ?? [{ title: "result", type: "string" }],
      },
      end: {
        component_type: "EndNode",
        id: "end",
        name: "End",
        outputs: spec.endOutputs ?? [{ title: "result", type: "string" }],
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Invariant 13 — HITL gate mountability on the pinned runtime (cinatra#2140).
//
// Each case below mirrors an OBSERVED pyagentspec==26.1.2 outcome; the same
// cases are asserted against the real runtime in
// docker/wayflow/tests/test_gate_mount_both_paths.py, so the host rule and the
// container rule cannot drift apart silently.
// ---------------------------------------------------------------------------

describe("OAS-RUNTIME-013 — InputMessageNode gate must be mountable on the pinned runtime", () => {
  function gateFlow(gate: Record<string, unknown>): Record<string, unknown> {
    return {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "gate_flow",
      name: "Gate flow",
      metadata: { cinatra: { packageName: "@cinatra-ai/probe-agent" } },
      inputs: [{ title: "seed", type: "string" }],
      outputs: [{ title: "userResponse", type: "string" }],
      start_node: { $component_ref: "start" },
      nodes: [
        { $component_ref: "start" },
        { $component_ref: "gate" },
        { $component_ref: "end" },
      ],
      control_flow_connections: [
        {
          component_type: "ControlFlowEdge",
          name: "s2g",
          from_node: { $component_ref: "start" },
          to_node: { $component_ref: "gate" },
        },
        {
          component_type: "ControlFlowEdge",
          name: "g2e",
          from_node: { $component_ref: "gate" },
          to_node: { $component_ref: "end" },
        },
      ],
      data_flow_connections: [
        {
          component_type: "DataFlowEdge",
          name: "g2e_userResponse",
          source_node: { $component_ref: "gate" },
          source_output: "userResponse",
          destination_node: { $component_ref: "end" },
          destination_input: "userResponse",
        },
      ],
      $referenced_components: {
        start: {
          component_type: "StartNode",
          id: "start",
          name: "Start",
          inputs: [{ title: "seed", type: "string" }],
        },
        end: {
          component_type: "EndNode",
          id: "end",
          name: "End",
          outputs: [{ title: "userResponse", type: "string" }],
        },
        gate,
      },
    };
  }

  const code013 = (oas: Record<string, unknown>) =>
    scanOasForRuntimeInvariantFindings(oas).filter((f) => f.code === "OAS-RUNTIME-013");

  it("PASSES the canonical authored form (declared inputs, plain unique identifier titles)", () => {
    // The shape both email agents ship — the shim reconciles it and it mounts.
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      name: "Review and approve",
      inputs: [{ title: "draftBundle", type: "object" }],
      outputs: [{ title: "userResponse", type: "string" }],
    });
    expect(code013(oas)).toEqual([]);
  });

  it("PASSES a native gate that declares no inputs (the inlined-subflow encoding)", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "drafts-approval_gate",
      name: "Approval gate",
      outputs: [{ title: "userResponse", type: "string" }],
    });
    expect(code013(oas)).toEqual([]);
  });

  it("PASSES a declared-inputs gate that also carries a `message` (the shim still repairs it)", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "payload", type: "string" }],
      outputs: [{ title: "userResponse", type: "string" }],
      message: "Please review {{ payload }}",
    });
    expect(code013(oas)).toEqual([]);
  });

  it("BLOCKS a declared input title that is not a plain Jinja identifier", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "pay-load", type: "string" }],
      outputs: [{ title: "userResponse", type: "string" }],
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("blocker");
    expect(found[0]!.message).toContain("pay-load");
    expect(found[0]!.message).toContain("did not expect any properties");
  });

  it("BLOCKS duplicate declared input titles", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [
        { title: "payload", type: "string" },
        { title: "payload", type: "string" },
      ],
      outputs: [{ title: "userResponse", type: "string" }],
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("duplicate input");
    expect(found[0]!.message).toContain("payload");
  });

  it("BLOCKS declared inputs alongside an author-supplied message_template (the shim skips it)", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "payload", type: "string" }],
      outputs: [{ title: "userResponse", type: "string" }],
      message_template: "hello",
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("message_template");
  });

  it.each([null, false, 0, "", [] as unknown[], {} as Record<string, unknown>])(
    "PASSES a FALSY message_template (%p) — the shim overwrites it and the gate mounts",
    (falsy) => {
      // Python truthiness, not JS: `bool(obj.get("message_template"))` is False
      // for each of these, so the shim rewrites the node and the gate mounts.
      // Flagging them would red a currently-mountable agent.
      const oas = gateFlow({
        component_type: "InputMessageNode",
        id: "approval_gate",
        inputs: [{ title: "payload", type: "string" }],
        outputs: [{ title: "userResponse", type: "string" }],
        message_template: falsy,
      });
      expect(code013(oas)).toEqual([]);
    },
  );

  it("BLOCKS an empty outputs[] (the runtime demands the single resume payload)", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "payload", type: "string" }],
      outputs: [],
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("user_provided_input");
  });

  it("BLOCKS a single output declared as a non-string type", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      outputs: [{ title: "userResponse", type: "object" }],
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("Expected an output of type string");
  });

  it("PASSES a gate with NO outputs field (the runtime defaults it; the compiler owns that rule)", () => {
    const oas = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "payload", type: "string" }],
    });
    expect(code013(oas)).toEqual([]);
  });

  it("BLOCKS a multi-output gate (the one-string-output rule) with or without declared inputs", () => {
    const withInputs = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      inputs: [{ title: "payload", type: "string" }],
      outputs: [
        { title: "userResponse", type: "string" },
        { title: "excludedIds", type: "array" },
      ],
    });
    const foundWith = code013(withInputs);
    expect(foundWith).toHaveLength(1);
    expect(foundWith[0]!.message).toContain("EXACTLY ONE string output");

    const nativeMulti = gateFlow({
      component_type: "InputMessageNode",
      id: "approval_gate",
      outputs: [
        { title: "userResponse", type: "string" },
        { title: "excludedIds", type: "array" },
      ],
    });
    expect(code013(nativeMulti)).toHaveLength(1);
  });

  it("BLOCKS a directly-authored PluginInputMessageNode (mounts, but the host cannot see the gate)", () => {
    const oas = gateFlow({
      component_type: "PluginInputMessageNode",
      id: "approval_gate",
      outputs: [{ title: "userResponse", type: "string" }],
      message_template: "{% if payload %}{% endif %}",
    });
    const found = code013(oas);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("PluginInputMessageNode");
    expect(found[0]!.message).toContain("oas-compiler.ts");
  });

  it("reaches a gate nested inside an inlined subflow (the orchestrated encoding)", () => {
    // email-outreach-agent inlines each child flow under
    // `$referenced_components.<child>-subflow.$referenced_components.<gate>`.
    // The scan must reach that depth or the orchestrated path stays unchecked.
    const inner = gateFlow({
      component_type: "InputMessageNode",
      id: "drafts-approval_gate",
      inputs: [{ title: "draft-bundle", type: "object" }],
      outputs: [{ title: "userResponse", type: "string" }],
    });
    const orchestrator = {
      agentspec_version: "26.1.0",
      component_type: "Flow",
      id: "orchestrator",
      name: "Orchestrator",
      $referenced_components: {
        "email-drafting-subflow": inner,
      },
    } as Record<string, unknown>;
    const found = code013(orchestrator);
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("draft-bundle");
  });
});


describe("visible_input_setup_omission — visible inputs omitted from setup", () => {
  const scan = (spec: Parameters<typeof flowWithStartMeta>[0]) =>
    scanOasForRuntimeInvariantFindings(flowWithStartMeta(spec)).filter(f => f.code === "visible_input_setup_omission");

  it("refuses a visible input without a default or required declaration, naming the input", () => {
    const findings = scan({ inputs: [{ title: "brief", type: "string" }] });
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ severity: "blocker", source: "deterministic" });
    expect(findings[0].message).toContain('"brief"');
  });

  it.each(["", null, false, 0, []])("an explicit default %j permits omission", defaultValue => {
    expect(scan({ inputs: [{ title: "brief", type: "string", default: defaultValue }] })).toEqual([]);
  });

  it("keeps required, hidden and platform-supplied inputs on their existing roads", () => {
    expect(scan({ inputs: [
      { title: "required", type: "string" }, { title: "hidden", type: "string" },
      { title: "cinatra_run_id", type: "string" }, { title: "agent_run_id", type: "string" },
    ], required: ["required"], hidden: ["hidden"] })).toEqual([]);
  });

  // red-first-expect: agent-flow-inputs.mjs
  it("gives the finding of the shared extension check, whatever the package is called", async () => {
    const { visibleInputFindings } = await import("../../../extensions/check/src/agent-flow-inputs.mjs");
    const document = flowWithStartMeta({ inputs: [{ title: "brief", type: "string" }] });
    for (const name of ["@example-org/first-agent", "@other-org/second-agent", "constructor"]) {
      const findings = scanOasForVisibleInputContractFindings(document, name);
      expect(findings).toHaveLength(1);
      expect(findings).toEqual(visibleInputFindings(document, name));
      expect(findings[0].message.startsWith(`${name}: `)).toBe(true);
    }
  });

  it("lets neither the scrubbed token nor the hidden exemptions pass", () => {
    expect(scan({ inputs: [{ title: "__cinatra_run_token__", type: "string" }] })).toHaveLength(1);
    expect(scan({ packageName: "@cinatra-ai/email-drafting-agent", inputs: [{ title: "campaignId", type: "string" }] })).toHaveLength(1);
  });

  it("does not apply a root-start rule to an embedded subflow", () => {
    const child = flowWithStartMeta({ inputs: [{ title: "from_parent", type: "string" }] });
    const root = flowWithStartMeta({ inputs: [] });
    (root.$referenced_components as Record<string, unknown>).child = child;
    expect(scanOasForRuntimeInvariantFindings(root).filter(f => f.code === "visible_input_setup_omission")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// cinatra#4853 — a pack marks the node that publishes; the compiler lists the
// marked nodes (`publishingSteps`) and the flow runtime's loader puts one gate
// in front of each. Both readings run here over the SAME flow of every pinned
// pack, so a pin that moves to a flow the two read differently is red.
//
// What it reads: every pack of both extension locks and
// `cinatra.devExtensions` at its pinned commit (git objects, not the working
// tree). The files a mount or a compile of an agent reads (AGENT_FILES) are
// written byte for byte, as git holds them, into a temporary agents folder, and
// both sides read them there with the product's own readers. No flow passes
// through a parse, a decoding or a re-serialisation of this test: each of those
// hides something the product refuses (a byte that is no UTF-8, a placeholder
// under a repeated key, a file above the loader's size limit).
//
// EVERY flow is compiled, one without a publishing step too: the compiler
// refuses, for example, publish rows left behind on a node that lost its mark.
// A refusal of either side fails, with the pack's name and the refusal.
//
// The loader's side is the loader's own code, not a copy of its rule: python3
// imports docker/wayflow/agent_loader.py and does with that folder what its
// start does: `_backfill_missing_markers`, `discover_agents`, `_mount_one_sync`.
// The flow library is not needed: the object the mount hands the finished flow
// text to keeps the text and ends the mount there. The web framework that file
// imports at its top is replaced by empty modules. That the real runtime mounts
// the text is the WayFlow mount guard's proof, not this one's.
//
// Which packs are on disk is the shared reader's judgement
// (`forEachPinnedAgentFlow`): it refuses a missing pack of the required lock and
// a folder that lacks its pinned commit, and names each pack pinned only for
// development whose folder is absent. Here such packs may be absent only all
// together: that is the tree the required-only job runs this file on. There the
// flows present are compared.
//
// Not read: an agent without a flow (scripts/ci-validate-agents.mjs, in the same
// workflow, accepts one only with a valid assistant declaration).
// ---------------------------------------------------------------------------
describe("publish gates of the pinned flows: compiler and runtime loader agree (cinatra#4853)", () => {
  type GateReading = { gates: string[] } | { error: string };
  const GATE_PREFIX = "cinatra_publish_gate__";

  /** What a mount or a compile reads of an agent's folder. */
  const AGENT_FILES = [FLOW_REL, "package.json", "cinatra.json", ".cinatra-published.json", ".cinatra-in-progress.json"];

  /** The bytes of a file at a commit, undecoded. Only git objects are read, as in the shared reader. */
  function pinnedBytes(dir: string, sha: string, rel: string): Buffer {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    return execFileSync("git", ["--no-replace-objects", "-C", dir, "cat-file", "blob", `${sha}:${rel}`], {
      env: { ...env, GIT_NO_LAZY_FETCH: "1" } as unknown as NodeJS.ProcessEnv,
      maxBuffer: 64 << 20,
    });
  }

  /** Writes every pinned agent below `agentsDir` as `<vendor>/<slug>` and gives their names. */
  function writePinnedAgents(agentsDir: string): { names: string[]; fullTree: boolean } {
    const agents = new Set<string>();
    const { notRead } = forEachPinnedAgentFlow(REPO_ROOT, (name: string) => {
      agents.add(name);
    }) as { notRead: string[] };

    const pins = pinnedPacks(REPO_ROOT) as Array<{ name: string; sha: string }>;
    if (notRead.length > 0) {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")) as {
        packages: Array<{ packageName: string }>;
      };
      const required = new Set(lock.packages.map((p) => p.packageName));
      const onDisk = pins.map((p) => p.name).filter((name) => !required.has(name) && !notRead.includes(name));
      if (onDisk.length > 0) {
        throw new Error(
          `the tree is neither the full pinned set nor the required set alone; not checked out: ${notRead.join(", ")}; ` +
            `checked out although not required: ${onDisk.join(", ")}; run \`node scripts/ci/sync-dev-extensions.mjs --pinned\``,
        );
      }
    }

    for (const { name, sha } of pins) {
      if (notRead.includes(name)) continue;
      const { dir, rel } = packCheckout(REPO_ROOT, name, sha);
      const entries = new Map((packFiles(dir, sha, rel) as Array<{ rel: string; link: boolean }>).map((e) => [e.rel, e]));
      if (!agents.has(name)) {
        // The loader mounts a flow whatever the kind of its pack, so one outside an agent may not go unread.
        if (entries.has(FLOW_REL)) throw new Error(`${name} ships ${FLOW_REL} but is not of kind "agent"`);
        continue;
      }
      for (const file of AGENT_FILES) {
        const entry = entries.get(file);
        if (!entry) continue;
        if (entry.link) throw new Error(`${name}: ${file} is a link, not a file`);
        const target = join(agentsDir, name.slice(1), file);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, pinnedBytes(dir, sha, file));
      }
    }
    return { names: [...agents], fullTree: notRead.length === 0 };
  }

  const LOADER_PROGRAM = `
import json, pathlib, sys, types

class Empty(types.ModuleType):
    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return type(name, (), {})

for name in ("uvicorn", "starlette", "starlette.applications", "starlette.requests", "starlette.responses", "starlette.routing"):
    sys.modules[name] = Empty(name)
sys.modules["wayflowcore"] = None

out, sys.stdout = sys.stdout, sys.stderr
sys.path.insert(0, sys.argv[1])
import agent_loader

class FlowText(Exception):
    pass

class KeepText:
    def load_json(self, text):
        raise FlowText(text)

agents_dir = pathlib.Path(sys.argv[2])
agent_loader._backfill_missing_markers(agents_dir, marker_state_root=None)
readings = {}
for vendor, slug, oas_path, fingerprint in agent_loader.discover_agents(agents_dir, marker_state_root=None):
    folder = oas_path.parent.parent
    name = f"@{folder.parent.name}/{folder.name}"
    try:
        agent_loader._mount_one_sync(KeepText(), vendor, slug, oas_path, fingerprint, "http://localhost")
        readings[name] = {"error": "the mount ended without loading a flow"}
    except FlowText as mounted:
        refs = [node.get("$component_ref") for node in json.loads(str(mounted))["nodes"]]
        readings[name] = {"gates": [r for r in refs if isinstance(r, str) and r.startswith(agent_loader.PUBLISH_GATE_ID_PREFIX)]}
    except Exception as e:
        readings[name] = {"error": f"{type(e).__name__}: {e}"}
json.dump(readings, out)
`;

  function gatesOfTheLoader(agentsDir: string, names: string[]): Record<string, GateReading> {
    const run = spawnSync("python3", ["-B", "-c", LOADER_PROGRAM, join(REPO_ROOT, "docker", "wayflow"), agentsDir], {
      encoding: "utf8",
      maxBuffer: 64 << 20,
    });
    if (run.error) throw run.error;
    expect(run.status, run.stderr).toBe(0);
    const readings = JSON.parse(run.stdout) as Record<string, GateReading>;
    for (const name of names) {
      // An agent the discovery skips is only named in the loader's log.
      if (!readings[name]) {
        const log = run.stderr.split("\n").filter((line) => line.includes(`${name.slice(1)}/`) || line.includes(`${name.slice(1)}:`));
        throw new Error(`${name}: the loader does not mount the flow:\n${log.join("\n")}`);
      }
    }
    return readings;
  }

  it("the loader inserts a gate for exactly the steps the compiler lists, in the same order", async () => {
    const temp = mkdtempSync(join(tmpdir(), "cinatra-4853-"));
    try {
      const agentsDir = join(temp, "agents");
      const { names, fullTree } = writePinnedAgents(agentsDir);
      expect(names.length).toBeGreaterThan(0);

      const compiler: Record<string, GateReading> = {};
      let publishing = 0;
      for (const name of names) {
        const oasSourcePath = join(agentsDir, name.slice(1), FLOW_REL);
        const compiled = await compileOasAgentJson({
          packageName: name,
          oasSourcePath,
          oasSource: readFileSync(oasSourcePath),
          registryPath: join(temp, "no-shared-components.json"),
        });
        if (!compiled.ok) throw new Error(`${name}: ${compiled.error}`);
        const steps = compiled.value.publishingSteps;
        if (steps.length > 0) publishing += 1;
        compiler[name] = { gates: steps.map((step) => `${GATE_PREFIX}${step}`) };
      }
      expect(gatesOfTheLoader(agentsDir, names)).toEqual(compiler);
      // Only the required set alone may hold no publishing step.
      if (fullTree) expect(publishing, "no pinned flow declares a publishing step").toBeGreaterThan(0);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 120_000);
});
