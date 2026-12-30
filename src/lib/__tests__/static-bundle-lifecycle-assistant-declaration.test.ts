import { beforeEach, describe, expect, it, vi } from "vitest";
import { staticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";
import { sampleConfig, sampleDeclaration, samplePackage } from "./sample-assistant-fixture";

const read = vi.fn();
const list = vi.fn();
const install = vi.fn();
const adopt = vi.fn();
const stamp = vi.fn();
const insert = vi.fn();
const seedTemplate = vi.fn();
const declarations: Record<string, unknown> = {};
const packages = [samplePackage];
const skill = "@example-vendor/sample-skill";
const anchor = {
  id: "row",
  packageName: samplePackage,
  kind: "agent",
  status: "active",
  ownerLevel: "platform",
  source: staticBundleAnchorSource(samplePackage, "1.0.0"),
};

const skillAnchor = { ...anchor, id: "skill-row", packageName: skill, kind: "skill", source: staticBundleAnchorSource(skill, "1.0.0") };
let skillRows = [skillAnchor];

vi.mock("server-only", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => ({
  get STATIC_EXTENSION_RECORDS() {
    // No server entry and not required: only the declared assistant gives these a record.
    const plain = { version: "1.0.0", serverEntry: null, dependencies: [] };
    return [
      ...packages.map((packageName) => ({
        ...plain, packageName, kind: "agent",
        dependencies: packageName === samplePackage
          ? [{
              packageName: skill, kind: "skill", edgeType: "runtime", requirement: "required",
              versionConstraint: { kind: "semver-range", range: "*" },
            }]
          : [],
      })),
      { ...plain, packageName: skill, kind: "skill" },
      { ...plain, packageName: "@example-vendor/plain-agent", kind: "agent" },
    ];
  },
  GENERATED_ASSISTANT_DECLARATIONS: declarations,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (packageName: string) => (packageName === skill ? skillRows : read(packageName)),
  listInstalledExtensions: list,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  installExtensionManifest: install,
  sourceSwitchExtension: adopt,
  recordExtensionAccessDeclaration: vi.fn(),
  recordExtensionAssistantDeclaration: stamp,
}));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: { insert } }));
vi.mock("@cinatra-ai/agents/seed-bundled-agent-template", () => ({
  ensureBundledAgentTemplateRecord: seedTemplate,
}));
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({ isPackageRequiredInProd: () => false }));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@/lib/bundled-fleet", () => ({ BUNDLED_FLEET_DEV: "dev", readBundledFleet: () => "required" }));

async function boot() {
  const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
  return ensureStaticBundleLifecycleAnchors();
}

describe("built-in assistant declaration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    packages.length = 1;
    declarations[samplePackage] = sampleConfig;
    read.mockResolvedValue([anchor]);
    list.mockResolvedValue([]);
    skillRows = [skillAnchor];
  });

  it("gives a declared assistant and its required skill a record, and no other agent", async () => {
    read.mockResolvedValue([]);
    skillRows = [];
    const result = await boot();
    expect(result.seededLive).toEqual([samplePackage, skill]);
    expect(install.mock.calls.map(([row]) => row.packageName)).toEqual([samplePackage, skill]);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledWith(install.mock.calls[0][0].id, sampleDeclaration, expect.anything());
  });

  it("stamps a declared assistant when the install records cannot be listed", async () => {
    list.mockRejectedValue(new Error("list failed"));
    await boot();
    expect(stamp).toHaveBeenCalledWith(anchor.id, sampleDeclaration, expect.anything());
  });

  it.each([
    ["archived", { status: "archived" }],
    ["registry", { source: { type: "verdaccio" } }],
  ])("does not take an agent the image declares nothing for because of its %s row", async (_name, over) => {
    delete declarations[samplePackage];
    list.mockResolvedValue([{ ...anchor, assistantDeclaration: sampleDeclaration, ...over }]);
    await boot();
    expect(read).not.toHaveBeenCalled();
    expect(stamp).not.toHaveBeenCalled();
  });

  it.each(["existing", "adopted", "fresh", "concurrent"])("stamps the %s live anchor only", async (road) => {
    if (road === "adopted") read.mockResolvedValue([{ ...anchor, source: { type: "local", path: "sample" } }]);
    if (road === "fresh") read.mockResolvedValue([]);
    if (road === "concurrent") {
      read.mockResolvedValueOnce([]);
      install.mockRejectedValueOnce(new Error("concurrent insert"));
    }
    const result = await boot();
    expect(result.failed).toEqual([]);
    expect(result.assistantDeclarationFailed).toEqual([]);
    expect(adopt).toHaveBeenCalledTimes(road === "adopted" ? 1 : 0);
    expect(stamp).toHaveBeenCalledTimes(1);
    const id = road === "fresh" ? install.mock.calls[0][0].id : anchor.id;
    expect(stamp).toHaveBeenCalledWith(id, sampleDeclaration, expect.anything());
    expect(insert).not.toHaveBeenCalled();
    expect(seedTemplate).not.toHaveBeenCalled();
    expect(result.seededAgentTemplates).toEqual([]);
  });

  it("ignores jsonb key order", async () => {
    const { block, assistantConfig, formatVersion } = sampleDeclaration;
    read.mockResolvedValue([{ ...anchor, assistantDeclaration: { assistantConfig, block, formatVersion } }]);
    expect((await boot()).assistantDeclarationFailed).toEqual([]);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("clears a removed declaration", async () => {
    delete declarations[samplePackage];
    read.mockResolvedValue([{ ...anchor, assistantDeclaration: sampleDeclaration }]);
    list.mockResolvedValue([{ ...anchor, assistantDeclaration: sampleDeclaration }]);
    await boot();
    expect(stamp).toHaveBeenCalledWith(anchor.id, null, expect.anything());
  });

  it("keeps the previous value on malformed input and continues boot", async () => {
    const next = "@example-vendor/second";
    packages.push(next);
    declarations[samplePackage] = { formatVersion: 1, assistant: {} };
    declarations[next] = sampleConfig;
    read.mockResolvedValueOnce([{ ...anchor, assistantDeclaration: sampleDeclaration }]).mockResolvedValue([]);
    const result = await boot();
    expect(result.assistantDeclarationFailed).toEqual([samplePackage]);
    expect(result.seededLive).toContain(next);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledWith(install.mock.calls[0][0].id, sampleDeclaration, expect.anything());
  });

  it("reports a failed write without failing the anchor", async () => {
    stamp.mockRejectedValueOnce(new Error("write failed"));
    const result = await boot();
    expect(result.assistantDeclarationFailed).toEqual([samplePackage]);
    expect(result.failed).toEqual([]);
  });

  it("leaves an archived anchor untouched", async () => {
    read.mockResolvedValue([{ ...anchor, status: "archived" }]);
    await boot();
    expect(stamp).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });
});
