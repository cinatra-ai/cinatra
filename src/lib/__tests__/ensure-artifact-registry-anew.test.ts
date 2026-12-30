// A caller that misses a type asks the store discovery again, although an
// earlier discovery has marked the process ready.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/register-all-object-types", () => ({ registerAllObjectTypes: () => {} }));
const rescan = vi.fn(async () => ({ registered: [], registeredRecords: [], skippedNotActive: [] }));
vi.mock("@/lib/extension-artifact-bridge-rescan", () => ({ rescanArtifactBridgeFromStore: rescan }));

import { ensureArtifactTypesRegisteredWithStore } from "@/lib/artifacts/ensure-artifact-registry";

describe("the warm that reads the store", () => {
  it("reads once, and again only for a caller that asks anew", async () => {
    await ensureArtifactTypesRegisteredWithStore();
    await ensureArtifactTypesRegisteredWithStore();
    expect(rescan).toHaveBeenCalledTimes(1);
    await ensureArtifactTypesRegisteredWithStore({ anew: true });
    expect(rescan).toHaveBeenCalledTimes(2);
  });
});
