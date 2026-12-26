import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import {
  armKnowledgeGraphKeyRefresh as arm,
  requestKnowledgeGraphKeyRefresh as request,
} from "@/lib/knowledge-graph-key-refresh";
import { writeDefaultLlmProvider } from "@/lib/default-llm-provider-write";
import { systemServicesPhases } from "@/lib/boot/phases/system-services";

const writeDefault = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", () => ({ writeDefaultLlmProviderToDatabase: writeDefault }));
const refresh = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn(() => ({ providerKey: "configured" })));
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ refreshKnowledgeGraphIndexerKey: refresh }));
vi.mock("@/lib/knowledge-graph-indexing", () => ({
  readKnowledgeGraphProviderKeyState: probe,
  describeKnowledgeGraphIndexing: () => "configured",
}));

it("ignores unarmed requests, shares a serial queue across bundles and coalesces a burst", async () => {
  expect(request()).toBeUndefined();
  const gate = Promise.withResolvers<void>();
  const run = vi.fn().mockReturnValueOnce(gate.promise).mockRejectedValueOnce(new Error());
  arm(run);
  expect(run).not.toHaveBeenCalled();
  request();
  vi.resetModules();
  const other = await import("@/lib/knowledge-graph-key-refresh");
  other.requestKnowledgeGraphKeyRefresh();
  other.requestKnowledgeGraphKeyRefresh();
  expect(run).toHaveBeenCalledTimes(1);
  gate.resolve();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  run.mockImplementation(() => { throw new Error(); });
  expect(request()).toBeUndefined();
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
});

it("arms at boot and waits for even a failed refresh before probing", async () => {
  const gate = Promise.withResolvers<void>();
  refresh.mockReturnValueOnce(gate.promise);
  const phase = systemServicesPhases().find((p) => p.name === "knowledge-graph-indexing-note")!;
  const boot = phase.run();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(probe).not.toHaveBeenCalled();
  gate.reject(new Error());
  await boot;
  expect(probe).toHaveBeenCalledOnce();
  request();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
});

it("follows a write of the default provider", async () => {
  refresh.mockClear();
  writeDefault.mockImplementationOnce(() => { expect(refresh).not.toHaveBeenCalled(); });
  writeDefaultLlmProvider("demo");
  expect(writeDefault).toHaveBeenCalledWith("demo");
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
});

it.each<[string, RegExp]>([
  ["lib/dev-instance-provisioning/provision-provider-connection.ts", /await phase.run\(\);\s*requestKnowledgeGraphKeyRefresh\(\)/],
  ["lib/dev-instance-provisioning/provision-provider-connection.ts", /if \(!saved\.ok\) \{[^\n]*\n[^\n]*\n\s*\}\s*requestKnowledgeGraphKeyRefresh\(\)/],
])("requests after the write in %s (%#)", (file, pattern) => {
  expect(readFileSync(new URL("../../" + file, import.meta.url), "utf8")).toMatch(pattern);
});
