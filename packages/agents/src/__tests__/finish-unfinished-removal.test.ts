/**
 * An uninstall that stopped is finished before the same agent comes back, on the
 * two roads that write an agent without the extension dispatcher. The rest of
 * both roads is not reached here: finishing it fails, and nothing may be written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UnfinishedRemoval } from "@cinatra-ai/extensions";

const PACKAGE = "@acme/half-removed-agent";
const finish = vi.hoisted(() => vi.fn());
const wrote = vi.hoisted(() => vi.fn());
/** Its import registers the handlers that finishing needs. */
const handlers = vi.hoisted(() => ({ registered: false }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => {
  handlers.registered = true;
  return {};
});
vi.mock("@cinatra-ai/extensions", () => ({ extensionRegistry: { finishUnfinishedRemoval: finish } }));
vi.mock("@/lib/extension-store-payload", () => ({ resolveFinalizedStorePayload: wrote }));
vi.mock("../agent-template-identity", async (original) => ({
  ...(await original<object>()),
  resolveAgentTemplateIdentityClaim: wrote,
}));
vi.mock("../oas-compiler", async (original) => ({
  ...(await original<object>()),
  compileOasAgentJson: async () => ({
    ok: true,
    value: { packageName: PACKAGE, packageVersion: "1.0.0", inputSchema: {}, approvalPolicy: { steps: [] }, compiledPlan: [], agentDependencies: {} },
  }),
}));
vi.mock("../validate-oas-runtime-invariants", async (original) => ({
  ...(await original<object>()),
  scanOasForInstallFindings: () => [],
}));

import { saveRemoval } from "@/lib/extension-removal-store";
import { importAgentTemplateCore } from "../import-agent-core";
import { installAgentFromPackage } from "../install-from-package";
import { createZipBuffer } from "../zip-helpers";

const archive = createZipBuffer([
  { name: "cinatra/oas.json", content: JSON.stringify({ agentspec_version: "26.1.0", component_type: "Flow", name: "x" }) },
  { name: "manifest.json", content: JSON.stringify({ version: 1 }) },
  { name: "package.json", content: JSON.stringify({ name: PACKAGE, version: "1.0.0", license: "Apache-2.0", cinatra: { type: "flow" } }) },
]).toString("base64");

describe("an agent whose uninstall stopped", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    finish.mockRejectedValue(new Error("not finished yet"));
    await saveRemoval({ id: "removal", packageName: PACKAGE } as UnfinishedRemoval);
  });

  it.each([
    ["an upload", () => importAgentTemplateCore(archive, undefined, { redirect: false, status: "published" })],
    ["an install", () => installAgentFromPackage({ packageName: PACKAGE, packageVersion: "1.0.0" } as never, {} as never)],
  ])("is not brought back by %s before that uninstall is finished", async (_road, bringBack) => {
    const outcome = await bringBack().then(() => "success", (error: Error) => error.message);
    expect(outcome).toBe("not finished yet");
    expect(finish).toHaveBeenCalledWith(PACKAGE, "install");
    expect(handlers.registered).toBe(true);
    expect(wrote).not.toHaveBeenCalled();
  });
});
