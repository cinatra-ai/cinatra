import { describe, expect, it, vi } from "vitest";

// The handler imports the objects registry for its listActive facet; validate()
// never touches it.
vi.mock("@cinatra-ai/objects", () => ({ objectTypeRegistry: { listArtifacts: () => [] } }));

import { createArtifactExtensionHandler } from "../artifact-handler";

/** Whether the install takes an artifact with this `satisfies`. */
async function takes(satisfies: unknown): Promise<boolean> {
  const artifact = { accepts: { file: { mimeTypes: ["text/plain"] } }, satisfies };
  const result = await createArtifactExtensionHandler().validate!({ name: "@example-org/voice-artifact", cinatra: { kind: "artifact", artifact } });
  return result.valid;
}

describe("satisfies of an artifact at the install (cinatra#7743)", () => {
  it.each([[undefined], [[]], [["@example-org/tone-artifact"]]])("takes %j", async (satisfies) => {
    expect(await takes(satisfies)).toBe(true);
  });

  it.each([[["voice"]], [[""]], [["@example-org/tone-artifact", "voice"]], [["@Example/tone"]], [["@example-org/tone-artifact\n"]]])(
    "refuses %j", async (satisfies) => {
      expect(await takes(satisfies)).toBe(false);
    });
});
