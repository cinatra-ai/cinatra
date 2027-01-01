// cinatra#7019: an installation takes a version that carries a finding of the rules that came as warnings,
// also of those that now refuse in the check of a repository and at a submission. Each case first shows
// what the check of the repository says, so a case does not pass where its rule does not run.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { installExtensionFromRegistry, makeTestInstallPipelineDeps, type InstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { runConformanceGate } from "../../../scripts/extensions/conformance-gate.mjs";

const NAME = "@made-up/new-rules-probe";
const INTEGRITY = sriForBytes(Buffer.from("made-up-tarball"));
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const ref = (id: string) => ({ $component_ref: id });
const ask = (data: unknown) => ({ component_type: "ApiNode", id: "ask", name: "ask", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data, inputs: [], outputs: [] });
function flow(components: Record<string, unknown> = {}) {
  const ids = ["start", ...Object.keys(components), "end"];
  return {
    component_type: "Flow",
    agentspec_version: "26.1.0",
    id: "new-rules-probe",
    name: "Made up",
    metadata: { cinatra: { packageName: NAME, type: "leaf" } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: ids.map(ref),
    control_flow_connections: ids.slice(1).map((id, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: ref(ids[i]!), to_node: ref(id) })),
    $referenced_components: { start: { component_type: "StartNode", id: "start", name: "start", inputs: [] }, ...components, end: { component_type: "EndNode", id: "end", name: "end", outputs: [] } },
  };
}
const need = { preferredProvider: "example-a" };
const entry = { packageName: "@made-up/other", edgeType: "runtime", requirement: "optional", versionConstraint: { kind: "semver-range", range: "*" }, kind: "workflow" };

/** A made-up agent package unpacked on disk, as the store holds it. */
function madeUp(cinatra: Record<string, unknown>, document: unknown = flow()): string {
  const dir = mkdtempSync(join(tmpdir(), "new-rules-install-"));
  roots.push(dir);
  mkdirSync(join(dir, "cinatra"));
  const manifest = { name: NAME, version: "1.0.0", cinatra: { kind: "agent", sdkAbiRange: "^2", dependencies: [], ...cinatra } };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "cinatra", "oas.json"), JSON.stringify(document));
  return dir;
}

async function install(storeDir: string) {
  const calls = { begun: 0, gced: [] as string[] };
  const deps: InstallPipelineDeps = {
    ...makeTestInstallPipelineDeps(),
    resolveIntegrity: async () => ({ integrity: INTEGRITY, registryUrl: "https://registry.cinatra.ai" }),
    materialize: async () => ({ storeDir, digest: "dgst", integrity: INTEGRITY, contentHash: "ch" }),
    beginInstallOp: async () => {
      calls.begun += 1;
    },
    gcStoreDir: async (dir) => {
      calls.gced.push(dir);
    },
  };
  let error: unknown = null;
  try {
    await installExtensionFromRegistry({ packageName: NAME, version: "1.0.0", orgId: null }, deps);
  } catch (err) {
    error = err;
  }
  return { ...calls, error };
}

type Case = [string, string, "blocking" | "advisory", () => string];

const CASES: Case[] = [
  ["a flow that the compile refuses", "flow.compile-refused", "blocking", () => madeUp({}, { ...flow(), id: undefined })],
  ["an address of the environment in a step", "flow.environment-placeholder", "blocking", () => madeUp({}, flow({ call: { ...ask({}), id: "call", name: "call", url: "{{INTERNAL_URL}}/x" } }))],
  ["step data written as a text", "flow.model-step-data-as-text", "blocking", () => madeUp({}, flow({ ask: ask("{{ payload }}") }))],
  ["another written need for a model", "manifest.agent-llm-requirements-differs", "blocking", () => madeUp({ llmRequirements: [{ preferredProvider: "example-b" }] }, flow({ ask: ask({ cinatra_llm: need }) }))],
  ["a written need in another form", "manifest.agent-llm-requirements-malformed", "blocking", () => madeUp({ llmRequirements: "example-a" })],
  ["the retired kind", "manifest.kind-retired", "blocking", () => madeUp({ kind: "workflow" })],
  ["a dependency entry of the retired kind", "manifest.dependency-kind-retired", "blocking", () => madeUp({ dependencies: [entry] })],
  ["no SDK version statement", "manifest.sdk-abi-range-missing", "advisory", () => madeUp({ sdkAbiRange: undefined })],
  ["no written need for a model", "manifest.agent-llm-requirements-missing", "advisory", () => madeUp({}, flow({ ask: ask({ cinatra_llm: need }) }))],
];

describe("install road × the rules of cinatra#7019", () => {
  it.each(CASES)("installs a version with %s (%s)", async (_case, rule, list, make) => {
    const dir = make();
    const gate = runConformanceGate({ packageDir: dir, sdkRoot: process.cwd(), baseline: {} });
    expect(gate.infra).toBe(false);
    expect((gate[list] ?? []).map((f: { rule: string }) => f.rule)).toContain(rule);

    const result = await install(dir);
    expect(result.error).toBeNull();
    expect(result.begun).toBe(1);
    expect(result.gced).toEqual([]);
  });
});
