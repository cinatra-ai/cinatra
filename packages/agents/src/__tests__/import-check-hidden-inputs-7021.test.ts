// cinatra#7021: the check of an imported archive knows the hidden inputs that a known
// caller fills, as the roads on which an agent is written do.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({ readInstalledExtensionsByPackageNames: async () => new Map() }));

import { OAS_RUNTIME_014_EXEMPTIONS } from "../../../../scripts/extensions/platform-supplied-flow-inputs.mjs";
import { checkImportedArchive } from "../import-check";
import { createZipBuffer } from "../zip-helpers";

const [NAMED, [FILLED]] = Object.entries(OAS_RUNTIME_014_EXEMPTIONS)[0] as [string, readonly string[]];

async function warned(name: string, title: string) {
  const inputs = [{ title, type: "string" }];
  const ref = (id: string) => ({ $component_ref: id });
  const oas = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "made-up-agent",
    metadata: { cinatra: { packageName: name, type: "leaf" } },
    inputs,
    outputs: [],
    start_node: ref("start"),
    nodes: [ref("start"), ref("end")],
    control_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", inputs, metadata: { cinatra: { hidden: [title] } } },
      end: { component_type: "EndNode", id: "end", outputs: [] },
    },
  };
  const manifest = { name, version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent" } };
  const zip = createZipBuffer([
    { name: "package.json", content: JSON.stringify(manifest) },
    { name: "cinatra/oas.json", content: JSON.stringify(oas) },
  ]);
  const { findings, ...rest } = await checkImportedArchive(zip.toString("base64"));
  expect(rest.state, rest.reason).toBe("checked");
  return (findings ?? []).filter((f) => f.rule === "flow.hidden-input-not-supplied").map(({ severity, file, message }) => ({ severity, file, message }));
}

const warning = (name: string, title: string) => ({
  severity: "warning",
  file: "cinatra/oas.json",
  message: expect.stringContaining(`The application refuses this flow when an agent is written or changed there (OAS-RUNTIME-014): ${name}: hidden Flow input "${title}" can never be supplied`),
});

describe("the check of an imported archive", () => {
  it("warns of a hidden input that nothing supplies, and not of one that a known caller fills", async () => {
    // red-first-expect: to deeply equal
    expect(await warned("@example-org/made-up-agent", FILLED!)).toEqual([warning("@example-org/made-up-agent", FILLED!)]);
    expect(await warned(NAMED, "topic")).toEqual([warning(NAMED, "topic")]);
    expect(await warned(NAMED, FILLED!)).toEqual([]);
  });
});
