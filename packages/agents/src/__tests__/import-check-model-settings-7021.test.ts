// cinatra#7021: the check of an imported archive gives the names of the model providers, so
// a name that no provider has is a warning there, as it is refused where an agent is written.

import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageNames: async () => new Map() }));

import { checkImportedArchive } from "../import-check";
import { createZipBuffer } from "../zip-helpers";

const NAME = "@example-org/made-up-agent";

async function warned(preferredProvider: string) {
  const ref = (id: string) => ({ $component_ref: id });
  const oas = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "made-up-agent",
    metadata: { cinatra: { packageName: NAME, type: "leaf", llm: { preferredProvider } } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: [ref("start"), ref("end")],
    control_flow_connections: [],
    $referenced_components: { start: { component_type: "StartNode", id: "start", inputs: [] }, end: { component_type: "EndNode", id: "end", outputs: [] } },
  };
  const manifest = { name: NAME, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent" } };
  const zip = createZipBuffer([
    { name: "package.json", content: JSON.stringify(manifest) },
    { name: "cinatra/oas.json", content: JSON.stringify(oas) },
  ]);
  const { findings, ...rest } = await checkImportedArchive(zip.toString("base64"));
  expect(rest.state, rest.reason).toBe("checked");
  return (findings ?? []).filter((f) => f.rule === "flow.model-settings-form").map(({ severity, file, message }) => ({ severity, file, message }));
}

it("an imported archive gets a warning for a provider that is not known, and none for one that is", async () => {
  expect(await warned("made-up")).toEqual([{ severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining("Unknown preferredProvider: ") }]);
  expect(await warned("openai")).toEqual([]);
});
