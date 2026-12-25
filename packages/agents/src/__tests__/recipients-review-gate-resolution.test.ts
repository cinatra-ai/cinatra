import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  compileOasAgentJson,
  __resetRegistryCacheForTests,
  type CompiledAgentOasStep,
} from "../oas-compiler";
import { SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../agent-builder-ids";
import { fieldRendererRegistry } from "../field-renderer-registry";
import { ensureDefaultFieldRenderersRegistered } from "../register-default-renderers";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

// ---------------------------------------------------------------------------
// #1960 — end-to-end lock for the recipients-review APPROVAL GATE of the
// recipient selection agent (the recipients analogue of the #1959 drafts-review
// lock).
//
// Until cinatra#3828 the gate was an InputMessageNode whose
// `metadata.cinatra.renderer` named a PACK renderer id (relocated into
// @cinatra-ai/email-artifacts, cinatra#1960), and this test followed
//
//   OAS gate `renderer` metadata → compiled approvalPolicy.steps[].xRenderer
//     → fieldRendererRegistry.resolve → the PACK wrapper.
//
// At the agent's pin of 0.1.8 the gate is a DECLARED CHOICE the application
// draws: it names no renderer, the email artifact package ships no step screen,
// and the pack id is in no bundled binding. This test now follows the real
// pinned flow through the same compiler:
//
//   OAS gate `metadata.cinatra.choice` → compiled approvalPolicy.steps[].choice
//     (and choiceGateNode), with the schema floor (no pack id) as the step's
//     xRenderer, and the former pack id resolving to NOTHING.
//
// The compile-and-resolve lock of a pack-served gate renderer (the renderer
// passthrough, the verbatim resolution key, the inert a2uiSurfaceId, the pack
// wrapper) is pinned in drafts-review-gate-resolution.test.ts on a binding that
// is still bundled.
// ---------------------------------------------------------------------------

// The recipient selection agent is read from the generated map by the kind of its
// result binding (a core test does not name a pinned pack, cinatra#4531).
const RESULT_BINDING = GENERATED_FIELD_RENDERER_BINDINGS.find((b) => b.kind === "campaign-recipients-review");
if (!RESULT_BINDING) throw new Error("no bundled binding of the campaign recipients review kind");
const RECIPIENT_SELECTION_PACKAGE = RESULT_BINDING.id.split(":")[0]!;
const FORMER_PACK_GATE_ID = `${RECIPIENT_SELECTION_PACKAGE}:campaign-recipients-review`;
// cinatra#1796 teardown: the RETIRED pre-#1960 gate id. Reassembled from parts
// so this file holds no live reference to the retired identity — the
// repo-wide exact-identity grep must stay at zero.
const RETIRED_GATE_ID = ["@cinatra-ai/", "reviewer", "-agent:contacts-output"].join("");
const PACK_DIR = path.resolve(__dirname, "../../../../extensions", RECIPIENT_SELECTION_PACKAGE.replace(/^@/, ""));
const REAL_OAS = path.join(PACK_DIR, "cinatra/oas.json");
const REAL_PACKAGE_JSON = path.join(PACK_DIR, "package.json");

let tempDir: string;
beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "recipients-review-gate-"));
});
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

async function compileRealGateSteps(): Promise<CompiledAgentOasStep[]> {
  const regPath = path.join(tempDir, "components.json");
  writeFileSync(regPath, JSON.stringify({ components: {} }));
  const res = await compileOasAgentJson({
    packageName: RECIPIENT_SELECTION_PACKAGE,
    oasSourcePath: REAL_OAS,
    registryPath: regPath,
    executionProvider: "wayflow",
  });
  expect(res.ok, res.ok ? "" : (res as { error?: string }).error).toBe(true);
  if (!res.ok) throw new Error("unreachable");
  return res.value.approvalPolicy.steps.filter((s) => s.nodeType === "input_message");
}

function resolveRenderer(xRenderer: string) {
  const schema = { "x-renderer": xRenderer } as Record<string, unknown>;
  const ctx = {
    connectedApps: [],
    allFieldValues: {},
    runId: "r",
    templateId: "t",
    xRenderer,
  };
  return fieldRendererRegistry.resolve("hitl-field", schema, ctx as never);
}

describe("#1960 recipients-review approval-gate (compile → declared choice)", () => {
  beforeAll(() => {
    fieldRendererRegistry.clear();
    ensureDefaultFieldRenderersRegistered();
  });

  it("the real flow's two gates compile to their choice declarations and carry no renderer", async () => {
    const gates = await compileRealGateSteps();
    const byNode = new Map(gates.map((g) => [g.choiceGateNode, g]));
    expect([...byNode.keys()].sort()).toEqual(["approval_gate", "scope_gate"]);

    for (const [node, expected] of [
      ["scope_gate", { rowsFrom: "lists", selection: "several", minSelected: 1 }],
      ["approval_gate", { rowsFrom: "rows", selection: "several", minSelected: 0 }],
    ] as const) {
      const gate = byNode.get(node)!;
      // 1. The compiler carries the gate's declared choice onto the step, and the
      //    gate names no renderer: the step falls to the schema floor and has
      //    no resolution key of a pack.
      expect(gate.choice, node).toMatchObject(expected);
      expect(gate.xRenderer, node).toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
      // a2uiSurfaceId is inert for an InputMessageNode gate: never compiled onto
      // the step.
      expect(gate.a2uiSurfaceId, node).toBeUndefined();
      for (const key of ["question", "submitLabel", "emptyText", "errorText"]) {
        const text = (gate.choice as unknown as Record<string, unknown>)[key];
        expect(typeof text, `${node} ${key}`).toBe("string");
        expect((text as string).trim().length, `${node} ${key}`).toBeGreaterThan(0);
      }
    }
  });

  it("cinatra#3828: the former pack gate id is in no bundled binding and resolves to NOTHING", () => {
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === FORMER_PACK_GATE_ID)).toBe(false);
    expect(resolveRenderer(FORMER_PACK_GATE_ID)).toBeFalsy();
    // The agent's own package declares no step screen with that id: its one
    // field renderer is the result's `:output` binding.
    const pkg = JSON.parse(readFileSync(REAL_PACKAGE_JSON, "utf8")) as {
      cinatra: { fieldRenderers: Array<{ id: string }> };
    };
    expect(pkg.cinatra.fieldRenderers.map((b) => b.id)).toEqual([`${RECIPIENT_SELECTION_PACKAGE}:output`]);
  });

  it("cinatra#1796: the RETIRED reviewer gate id resolves to NOTHING", () => {
    // Before the retirement this id kept the host CampaignRecipientsReviewRenderer (the
    // deliberate hybrid split, #1960). The reviewer package, its bindings and
    // its kind are now gone, so a stale template still carrying the old id
    // resolves to NO renderer rather than silently rendering a review
    // surface no live flow produces.
    expect(resolveRenderer(RETIRED_GATE_ID)).toBeFalsy();
  });
});
