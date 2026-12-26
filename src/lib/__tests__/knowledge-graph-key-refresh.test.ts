import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { systemServicesPhases } from "@/lib/boot/phases/system-services";

const writeDefault = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/database", async (original) => ({
  ...(await original<typeof import("@/lib/database")>()),
  writeDefaultLlmProviderToDatabase: writeDefault,
}));
const raise = vi.hoisted(() => vi.fn());
const refresh = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn(() => ({ providerKey: "configured" })));
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ refreshKnowledgeGraphIndexerKey: refresh, raiseKnowledgeGraphIndexerKey: raise }));
vi.mock("@/lib/knowledge-graph-indexing", () => ({
  readKnowledgeGraphProviderKeyState: probe,
  describeKnowledgeGraphIndexing: () => "configured",
}));

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));

const { armKnowledgeGraphKeyRefresh: arm, requestKnowledgeGraphKeyRefresh: request } =
  await import("@/lib/knowledge-graph-key-refresh").catch(() => ({}) as never);
const { writeDefaultLlmProvider } =
  await import("@/lib/default-llm-provider-write").catch(() => ({}) as never);

beforeEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("cinatra.knowledge-graph-key-refresh"));
  vi.clearAllMocks();
});

it("raises on arming and on every request across bundles, coalescing only reads", async () => {
  expect(request()).toBeUndefined();
  const gate = Promise.withResolvers<void>();
  const run = vi.fn().mockReturnValueOnce(gate.promise).mockRejectedValueOnce(new Error());
  const start = arm(run, raise);
  expect(raise).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  const boot = start();
  vi.resetModules();
  const other = await import("@/lib/knowledge-graph-key-refresh");
  other.requestKnowledgeGraphKeyRefresh();
  other.requestKnowledgeGraphKeyRefresh();
  expect(run).toHaveBeenCalledTimes(1);
  expect(raise).toHaveBeenCalledTimes(3);
  gate.resolve();
  await boot;
  expect(run.mock.calls).toEqual([[false], [false]]);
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
  expect(refresh).toHaveBeenCalledWith(true);
  expect(raise).not.toHaveBeenCalled();
  gate.reject(new Error());
  await boot;
  expect(probe).toHaveBeenCalledOnce();
  request();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
});

it("follows a write of the default provider", async () => {
  arm(refresh, raise);
  writeDefault.mockImplementationOnce(() => {
    expect(raise).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });
  writeDefaultLlmProvider("demo");
  expect(writeDefault).toHaveBeenCalledWith("demo");
  expect(raise).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledWith(false);
});

it("skips the read if the raise still fails and preserves the action error", () => {
  vi.useFakeTimers();
  const failure = new Error();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    arm(refresh, () => { throw new Error(); });
    writeDefault.mockImplementationOnce(() => { throw failure; });
    expect(() => writeDefaultLlmProvider("demo")).toThrow(failure);
    expect(refresh).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    warn.mockRestore();
  }
});

it("follows the save action of the campaign pages, which ends with a redirect", async () => {
  arm(refresh, raise);
  const redirect = new Error("NEXT_REDIRECT");
  registerCapabilityProvider("llm-provider-surface", {
    packageName: "@v/demo-connector",
    impl: { providerId: "openai", actions: { saveConnection: async () => { throw redirect; } } },
  });
  const { saveOpenAIConnectionAction } = await import("@/app/campaigns/actions");
  await expect(saveOpenAIConnectionAction(new FormData())).rejects.toBe(redirect);
  expect(raise).toHaveBeenCalledTimes(2);
  expect(refresh).toHaveBeenCalledWith(false);
});

it("wraps both provisioning writes", () => {
  const source = readFileSync(new URL("../dev-instance-provisioning/provision-provider-connection.ts", import.meta.url), "utf8");
  for (const call of ["phase.run", "saveConnection"]) expect(source).toContain(`withProviderChange(() => ${call}(`);
});
