import { describe, it, expect, vi } from "vitest";

// The handler imports the objects registry for its listActive facet; validate()
// never touches it. Mock the barrel so this UNIT test stays leaf-light (the
// artifact-handler-list-active precedent).
vi.mock("@cinatra-ai/objects", () => ({
  objectTypeRegistry: { listArtifacts: () => [] },
}));

import { createArtifactExtensionHandler } from "../artifact-handler";

// Generic-vendor ARTIFACT policy boundary (cinatra#1425 multi-vendor fix —
// the connector-handler precedent applied to kind:"artifact"). Extension
// management must accept ANY well-formed `@<vendor>/<slug>` package whose
// manifest declares `cinatra.kind: "artifact"`, not only first-party ones and
// whatever the ending of the name (cinatra#5466); the widening stays stricter
// than a permissive wildcard and the metadata-only gates are unchanged.

const handler = createArtifactExtensionHandler();
if (!handler.validate) {
  throw new Error("artifact handler must expose validate()");
}
const validate = handler.validate.bind(handler);

const DESCRIPTOR = { accepts: { file: { mimeTypes: ["text/markdown"] } } };

describe("validate() reads the kind from the manifest, never from the name ending (cinatra#5466)", () => {
  it("accepts a declared artifact whose name ends in another kind, or in no known kind", async () => {
    for (const name of [
      "@example-org/vellith-connector",
      "@example-org/vellith-skill",
      "@example-org/vellith-notes",
      "@example-org/vellith",
      "@example-org/artifacts",
    ]) {
      const result = await validate({ name, cinatra: { kind: "artifact", artifact: DESCRIPTOR } });
      expect({ name, ...result }).toEqual({ name, valid: true, errors: undefined });
    }
  });

  it("refuses an `-artifact` name whose manifest declares no kind or another kind", async () => {
    for (const kind of [undefined, "connector", "skill", "agent"]) {
      const result = await validate({
        name: "@example-org/vellith-artifact",
        cinatra: { ...(kind ? { kind } : {}), artifact: DESCRIPTOR },
      });
      expect(result.valid).toBe(false);
      expect(result.errors?.some((e) => e.includes("cinatra.kind"))).toBe(true);
    }
  });

  it("refuses unscoped / malformed names (no permissive wildcard)", async () => {
    for (const name of [
      "vellith-artifact",
      "@/vellith-artifact",
      "@-bad/vellith-artifact",
      "@Example-Org/Vellith-Artifact",
      "@example-org/a/b-artifact",
      "@example-org/..",
      "@example-org/.vellith",
    ]) {
      const result = await validate({ name, cinatra: { kind: "artifact", artifact: DESCRIPTOR } });
      expect(result.valid).toBe(false);
      expect(result.errors?.some((e) => e.includes("not a well-formed scoped package name"))).toBe(true);
    }
  });
});

describe("validate() accepts third-vendor artifact packages (AC-5, handler half)", () => {
  it("accepts a well-formed THIRD-VENDOR artifact manifest", async () => {
    const result = await validate({
      name: "@acme-vendor/competitor-teardown-artifact",
      cinatra: {
        kind: "artifact",
        artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      },
    });
    expect(result.valid, result.errors?.join("; ")).toBe(true);
  });

  it("accepts a well-formed PLURAL-named artifact manifest (cinatra#1453)", async () => {
    const result = await validate({
      name: "@cinatra-ai/email-artifacts",
      cinatra: {
        kind: "artifact",
        artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      },
    });
    expect(result.valid, result.errors?.join("; ")).toBe(true);
  });

  it("still rejects a wrong-kind or agent-payload-carrying package", async () => {
    const wrongKind = await validate({
      name: "@acme-vendor/competitor-teardown-artifact",
      cinatra: { kind: "agent" },
    });
    expect(wrongKind.valid).toBe(false);

    const agentPayload = await validate({
      name: "@acme-vendor/competitor-teardown-artifact",
      cinatra: {
        kind: "artifact",
        oas: {},
        artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      },
    });
    expect(agentPayload.valid).toBe(false);
  });
});
