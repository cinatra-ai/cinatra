import { describe, it, expect, beforeAll } from "vitest";

// ---------------------------------------------------------------------------
// The page snapshot type core once registered for itself is gone (cinatra#9088).
//
// Its writer left core with cinatra#3862 and its target table with
// cinatra#4854. The registration was kept only for older rows, and no
// installation holds such rows, so the type and its retention entry leave.
// ---------------------------------------------------------------------------

import { objectTypeRegistry } from "@cinatra-ai/objects";
import { hasRetentionDeclaration } from "@/lib/object-history/retention-policy";

const RETIRED_TYPE = "@cinatra-ai/objects:cms-content-snapshot";

beforeAll(async () => {
  const { registerAllObjectTypes } = await import("@/lib/register-all-object-types");
  registerAllObjectTypes();
});

describe("the retired page snapshot type is registered nowhere (#9088)", () => {
  it("core registers no type under the retired id", () => {
    expect(objectTypeRegistry.resolve(RETIRED_TYPE)).toBeNull();
  });

  it("no artifact-eligible type carries the retired id", () => {
    const listed = objectTypeRegistry.listArtifacts().map((d) => d.type);
    // The sibling capture type proves the registration ran.
    expect(listed).toContain("@cinatra-ai/objects:cms-preview-capture");
    expect(listed).not.toContain(RETIRED_TYPE);
  });

  it("the retention table has no entry for it", () => {
    expect(hasRetentionDeclaration(RETIRED_TYPE)).toBe(false);
  });
});
