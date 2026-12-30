import { beforeEach, describe, expect, it, vi } from "vitest";
import { findBrokenClosures } from "@cinatra-ai/extensions/dependency-closure";
import { staticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";
import { sampleConfig, sampleDeclaration, samplePackage } from "./sample-assistant-fixture";

type Row = Record<string, unknown> & { id: string; packageName: string; status: string };

const read = vi.fn();
const list = vi.fn();
const install = vi.fn();
const adopt = vi.fn();
const stamp = vi.fn();
const insert = vi.fn();
const seedTemplate = vi.fn();
const required = vi.fn();
const skill = "@example-vendor/sample-skill";
const plainAgent = "@example-vendor/plain-agent";

const needs = (packageName: string, range = "*") => ({
  packageName, kind: "skill", edgeType: "runtime", requirement: "required",
  versionConstraint: { kind: "semver-range", range },
});
// No server entry and not required: only the declared assistant gives these a record.
const record = (packageName: string, kind: string, dependencies: unknown[] = []) => ({
  packageName, kind, version: "1.0.0", serverEntry: null, dependencies,
});
const row = (packageName: string, kind: string, over: Record<string, unknown> = {}): Row => ({
  id: `row-${packageName}`, packageName, kind, status: "active", version: "1.0.0",
  ownerLevel: "platform", organizationId: null, dependencies: [],
  source: staticBundleAnchorSource(packageName, "1.0.0"),
  ...over,
});
const anchor = row(samplePackage, "agent");
const skillAnchor = row(skill, "skill");
const registry = { source: { type: "verdaccio", packageName: samplePackage, version: "1.0.0" } };

const declarations: Record<string, unknown> = {};
let records: ReturnType<typeof record>[];
let rows: Row[];

vi.mock("server-only", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => ({
  get STATIC_EXTENSION_RECORDS() {
    return records;
  },
  GENERATED_ASSISTANT_DECLARATIONS: declarations,
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: read,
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
vi.mock("@cinatra-ai/extensions/required-in-prod", () => ({ isPackageRequiredInProd: required }));
vi.mock("@/lib/bundled-digests", () => ({ readRecordedBundledDigests: () => new Map() }));
vi.mock("@/lib/bundled-fleet", () => ({ BUNDLED_FLEET_DEV: "dev", readBundledFleet: () => "required" }));

async function boot() {
  const { ensureStaticBundleLifecycleAnchors } = await import("@/lib/static-bundle-lifecycle");
  return ensureStaticBundleLifecycleAnchors();
}

describe("built-in assistant declaration", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    records = [
      record(samplePackage, "agent", [needs(skill)]),
      record(skill, "skill"),
      record(plainAgent, "agent"),
    ];
    for (const name of Object.keys(declarations)) delete declarations[name];
    declarations[samplePackage] = sampleConfig;
    rows = [anchor, skillAnchor];
    required.mockReturnValue(false);
    read.mockImplementation(async (name: string) => rows.filter((r) => r.packageName === name));
    list.mockImplementation(async () => [...rows]);
    install.mockImplementation(async (added: Row) => void rows.push(added));
  });
  const installed = () => install.mock.calls.map(([added]) => added.packageName);
  const untouched = () => {
    for (const write of [install, adopt, stamp]) expect(write).not.toHaveBeenCalled();
  };

  it("gives a declared assistant and its required skill a record, and no other agent", async () => {
    rows = [];
    const result = await boot();
    expect(installed()).toEqual([skill, samplePackage]);
    expect(result.seededLive).toEqual([skill, samplePackage]);
    expect(findBrokenClosures(rows as never)).toEqual([]);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledWith(install.mock.calls[1][0].id, sampleDeclaration, expect.anything());
  });

  // The boot closure gate ends a production start on a live record with a broken closure.
  it.each([
    ["is archived", () => { rows = [{ ...skillAnchor, status: "archived" }]; }],
    ["is not in the image", () => { records = records.filter((r) => r.packageName !== skill); }],
    ["is installed in another version", () => {
      records[0] = record(samplePackage, "agent", [needs(skill, "^1.0.0")]);
      rows = [{ ...skillAnchor, source: { ...registry.source, version: "2.0.0" }, ownerLevel: "workspace", version: "2.0.0" }];
    }],
  ])("gives a declared assistant no record when its required skill %s", async (_name, arrange) => {
    rows = [];
    arrange();
    const result = await boot();
    untouched();
    expect(result.assistantDeclarationFailed).toEqual([samplePackage]);
    expect(findBrokenClosures(rows as never)).toEqual([]);
  });

  it("gives a declared assistant no record when the record of its skill cannot be written", async () => {
    rows = [];
    install.mockRejectedValueOnce(new Error("write failed"));
    const result = await boot();
    expect(rows).toEqual([]);
    expect(result.failed).toEqual([skill, samplePackage]);
  });

  it("takes no optional agent when the install records cannot be listed", async () => {
    rows = [];
    list.mockRejectedValue(new Error("list failed"));
    await boot();
    untouched();
  });

  it.each([
    ["archived", { status: "archived" }],
    ["registry", registry],
  ])("does not take an agent the image declares nothing for because of its %s row", async (_name, over) => {
    delete declarations[samplePackage];
    rows = [{ ...anchor, assistantDeclaration: sampleDeclaration, ...over }];
    await boot();
    untouched();
  });

  // Whatever an operator installed or retired stays as it is, and the skill is not brought back for it.
  it.each([
    ["an archived built-in", { status: "archived" }],
    ["an archived registry", { ...registry, status: "archived" }],
    ["a live registry", registry],
    ["a live uploaded workspace", { source: { type: "local", contentDigest: "a" }, ownerLevel: "workspace" }],
    ["an archived organization's", { ...registry, status: "archived", ownerLevel: "organization", organizationId: "org" }],
  ])("leaves %s record alone", async (_name, over) => {
    rows = [{ ...anchor, ...over }];
    await boot();
    untouched();
  });

  it("leaves an installed copy of the required skill alone", async () => {
    rows = [{ ...skillAnchor, ...registry, ownerLevel: "workspace" }];
    await boot();
    expect(installed()).toEqual([samplePackage]);
    expect(adopt).not.toHaveBeenCalled();
  });

  it.each(["existing", "adopted", "fresh", "concurrent"])("stamps the %s live anchor only", async (road) => {
    if (road === "adopted") {
      required.mockImplementation((name: string) => name === samplePackage);
      rows = [{ ...anchor, source: { type: "local", path: "sample" } }, skillAnchor];
    }
    if (road === "fresh") rows = [skillAnchor];
    if (road === "concurrent") {
      rows = [skillAnchor];
      install.mockImplementationOnce(async () => {
        rows.push(anchor);
        throw new Error("concurrent insert");
      });
    }
    const result = await boot();
    expect(result.failed).toEqual([]);
    expect(result.assistantDeclarationFailed).toEqual([]);
    expect(adopt).toHaveBeenCalledTimes(road === "adopted" ? 1 : 0);
    if (road === "adopted") {
      expect(adopt).toHaveBeenCalledWith(anchor.id, anchor.source, expect.objectContaining({ liveOnly: true }));
    }
    expect(stamp).toHaveBeenCalledTimes(1);
    const id = road === "fresh" ? install.mock.calls[0][0].id : anchor.id;
    expect(stamp).toHaveBeenCalledWith(id, sampleDeclaration, expect.anything());
    expect(insert).not.toHaveBeenCalled();
    expect(seedTemplate).not.toHaveBeenCalled();
    expect(result.seededAgentTemplates).toEqual([]);
  });

  it("refreshes the source of a record only while it is live", async () => {
    rows = [{ ...anchor, source: staticBundleAnchorSource(samplePackage, "0.9.0") }, skillAnchor];
    await boot();
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(anchor.id, anchor.source, expect.objectContaining({ liveOnly: true }));
  });

  it("ignores jsonb key order", async () => {
    const { block, assistantConfig, formatVersion } = sampleDeclaration;
    rows = [{ ...anchor, assistantDeclaration: { assistantConfig, block, formatVersion } }, skillAnchor];
    expect((await boot()).assistantDeclarationFailed).toEqual([]);
    expect(stamp).not.toHaveBeenCalled();
  });

  it("clears a removed declaration", async () => {
    delete declarations[samplePackage];
    rows = [{ ...anchor, assistantDeclaration: sampleDeclaration }, skillAnchor];
    await boot();
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledWith(anchor.id, null, expect.anything());
  });

  it("keeps the previous value on malformed input and continues boot", async () => {
    const next = "@example-vendor/second";
    records.push(record(next, "agent"));
    declarations[samplePackage] = { formatVersion: 1, assistant: {} };
    declarations[next] = sampleConfig;
    rows = [{ ...anchor, assistantDeclaration: sampleDeclaration }, skillAnchor];
    const result = await boot();
    expect(result.assistantDeclarationFailed).toEqual([samplePackage]);
    expect(result.seededLive).toEqual([next]);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp).toHaveBeenCalledWith(install.mock.calls[0][0].id, sampleDeclaration, expect.anything());
  });

  it("reports a failed write without failing the anchor", async () => {
    stamp.mockRejectedValueOnce(new Error("write failed"));
    const result = await boot();
    expect(result.assistantDeclarationFailed).toEqual([samplePackage]);
    expect(result.failed).toEqual([]);
  });
});
