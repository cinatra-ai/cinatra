/**
 * cinatra#5630: `compileOasAgentJson` reads the package manifest from the text it is given (`packageManifest`) in place
 * of the package.json beside the source. The run dispatch passes the manifest the runtime mounted with the source, so
 * that compile checks the source's artifact bindings against it and keeps the declaration, as the install compile does.
 *
 * Red at main: the option is not read; with no package.json beside the source the compile sees no manifest, so it keeps
 * no declaration and checks no binding against `cinatra.produces`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { compileOasAgentJson, __resetRegistryCacheForTests } from "../oas-compiler";

const BOUND_EXTENSION = "@example-org/made-up-artifact";

const oas = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "test-flow",
  name: "Test Flow",
  metadata: { cinatra: { type: "leaf" } },
  inputs: [{ title: "topic", type: "string" }],
  outputs: [],
  start_node: { $component_ref: "startNode" },
  nodes: [{ $component_ref: "startNode" }, { $component_ref: "endNode" }],
  control_flow_connections: [
    {
      component_type: "ControlFlowEdge",
      name: "start-to-end",
      from_node: { $component_ref: "startNode" },
      to_node: { $component_ref: "endNode" },
    },
  ],
  $referenced_components: {
    startNode: {
      component_type: "StartNode",
      id: "startNode",
      name: "Start",
      inputs: [{ title: "topic", type: "string" }],
    },
    endNode: {
      component_type: "EndNode",
      id: "endNode",
      name: "End",
      outputs: [
        {
          title: "draft",
          type: "string",
          cinatra: {
            artifact: {
              extension: BOUND_EXTENSION,
              contentFrom: "draft",
              declaredMime: "text/markdown",
              titleFrom: "title",
            },
          },
        },
        { title: "title", type: "string" },
      ],
    },
  },
};

const manifest = (produces: unknown) =>
  JSON.stringify({ name: "@example-org/made-up-agent", version: "1.0.0", cinatra: { produces } });

let tempDir: string;
let oasPath: string;

beforeEach(() => {
  __resetRegistryCacheForTests();
  tempDir = mkdtempSync(path.join(tmpdir(), "oas-manifest-5630-"));
  mkdirSync(path.join(tempDir, "cinatra"), { recursive: true });
  oasPath = path.join(tempDir, "cinatra", "oas.json");
  writeFileSync(oasPath, JSON.stringify(oas, null, 2));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

const compile = (packageManifest?: string) =>
  compileOasAgentJson({
    packageName: "@example-org/made-up-agent",
    oasSourcePath: oasPath,
    registryPath: path.join(tempDir, "components.json"),
    ...(packageManifest === undefined ? {} : { packageManifest }),
  });

describe("compileOasAgentJson with the package manifest as text (cinatra#5630)", () => {
  it("keeps the checked declaration when the manifest names the bound type, with no package.json beside the source", async () => {
    const result = await compile(manifest([{ extension: BOUND_EXTENSION, objectTypeId: "made-up-type" }]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hasArtifactBindings).toBe(true);
    expect(result.value.artifactBindings?.bindings).toHaveLength(1);
    expect(result.value.artifactBindings?.producesRefs).toEqual([
      { extension: BOUND_EXTENSION, objectTypeId: "made-up-type" },
    ]);
  });

  it("fails the compile when the manifest does not declare the bound type", async () => {
    const result = await compile(manifest([{ extension: "@example-org/another-artifact" }]));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("artifact output-binding validation failed");
    expect(result.error).toContain(BOUND_EXTENSION);
  });

  it("reads the given text, not the package.json beside the source", async () => {
    writeFileSync(
      path.join(tempDir, "package.json"),
      manifest([{ extension: "@example-org/another-artifact" }]),
    );
    const result = await compile(manifest([{ extension: BOUND_EXTENSION }]));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.artifactBindings?.producesRefs).toEqual([{ extension: BOUND_EXTENSION }]);
  });

  it("keeps no declaration without a manifest and no package.json, as before", async () => {
    const result = await compile();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.artifactBindings).toBeNull();
  });
});
