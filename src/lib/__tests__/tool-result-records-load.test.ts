// The storing code is loaded at the call. In a file of its own: the failing load stands
// in for the module here and nowhere else.
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/tool-result-records", () => {
  throw new Error("cannot load");
});

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

it("a storing code that cannot be loaded does not fail the call", async () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const result = { record: { key: "k-1" } };
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => result,
    records: { typeId: "@example/record:sent", resultField: "record" },
  } as never);
  await expect(extensionMcpRegistry.listAll()[0]!.handler({})).resolves.toBe(result);
  expect(warned).toHaveBeenCalledWith(expect.stringContaining("could not be stored"), "@example/connector", expect.any(String));
});
