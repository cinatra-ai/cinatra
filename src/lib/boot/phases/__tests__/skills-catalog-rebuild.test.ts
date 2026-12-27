import { describe, expect, it, vi } from "vitest";

const order = vi.hoisted(() => [] as string[]);
vi.mock("@cinatra-ai/skills/skill-installation-restore", () => ({
  writeMissingSkillInstallationEntries: async () => { order.push("restore"); },
}));
vi.mock("@cinatra-ai/skills/skill-packages", () => ({
  rebuildSkillsCatalog: async () => { order.push("rebuild"); },
}));

import { skillsCatalogRebuildPhases } from "../skills-catalog-rebuild";

describe("the skills catalog boot phase", () => {
  it("writes the missing installation entries before it rebuilds the catalog", async () => {
    await skillsCatalogRebuildPhases()[0]!.run();
    expect(order).toEqual(["restore", "rebuild"]);
  });
});
