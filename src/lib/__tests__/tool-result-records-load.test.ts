// What the storing needs is loaded at the call. In a file of its own: the failing load
// stands in for that module here and nowhere else.
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const loads = vi.hoisted(() => ({ tried: 0 }));
vi.mock("@cinatra-ai/objects/registry", () => {
  loads.tried += 1;
  throw new Error("cannot load");
});

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

it("a part of the storing that cannot be loaded does not fail the call", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = { record: { key: "k-1" } };
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => result,
    records: { typeId: "@example/record:sent", resultField: "record" },
  } as never);
  const frame = { orgId: "org-1", userId: "user-1", personOfCall: { userId: "user-1", organizationId: "org-1" } };
  await expect(mcpRequestContextStorage.run(frame as never, async () => extensionMcpRegistry.listAll()[0]!.handler({}))).resolves.toEqual(result);
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("no record of"));
  // Every refusal says that sentence: the failing load itself was reached.
  expect(loads.tried).toBeGreaterThan(0);
});
