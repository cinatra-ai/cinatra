/**
 * THE ROW OF AN UPLOADED EXTENSION ACROSS AN UPGRADE (cinatra#5567).
 *
 * The production writers of the supplied install pipeline, over one row in
 * memory: the upgrade records the new version with the new source, and the put-back
 * the pipeline does after a failure writes the old row again, as it was.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({ row: {} as Row, beneath: [] as Row[] }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => [state.row, ...state.beneath],
  readInstalledExtensionById: async (id: string) => [state.row, ...state.beneath].find((row) => row.id === id) ?? null,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  sourceSwitchExtension: async (id: string, source: unknown, opts: { version?: string; liveOnly?: boolean }) => {
    const beneath = state.beneath.find((row) => row.id === id);
    if (beneath) return void Object.assign(beneath, { source });
    if (opts.liveOnly && state.row.status === "archived") throw new Error("not live");
    state.row = { ...state.row, source, ...(opts.version ? { version: opts.version } : {}) };
  },
}));

import { makeDefaultSuppliedInstallPipelineDeps } from "@/lib/extension-install-pipeline-deps";

const PKG = "@acme/thing-connector";
const OLD = "a".repeat(64);
const NEW = "c".repeat(64);
const installed = (): Row => ({
  id: "iext_1",
  packageName: PKG,
  kind: "connector",
  status: "active",
  ownerLevel: "organization",
  ownerId: "org-1",
  organizationId: "org-1",
  version: "1.0.0",
  source: {
    type: "local",
    path: "old.tgz",
    resolvedCommitOrTreeHash: OLD,
    contentDigest: OLD,
    activeDigest: "1".repeat(128),
    integrity: "sha512-old",
    contentHash: "old-tree",
  },
});

const upgrade = (deps: Awaited<ReturnType<typeof makeDefaultSuppliedInstallPipelineDeps>>) =>
  deps.recordSuppliedProvenance({
    packageName: PKG,
    orgId: "org-1",
    version: "1.1.0",
    integrity: "sha512-new",
    contentHash: "new-tree",
    digest: "2".repeat(128),
    provenance: { type: "local", path: "new.tgz", contentDigest: NEW },
  } as never);

beforeEach(() => {
  state.row = installed();
  state.beneath = [];
});

describe("an uploaded version over an uploaded version", () => {
  // red-first-expect: to match object
  it("records the new version with the new source", async () => {
    await upgrade(await makeDefaultSuppliedInstallPipelineDeps());
    expect(state.row).toMatchObject({ version: "1.1.0", source: { contentDigest: NEW } });
  });

  // red-first-expect: to match object
  it("gives the pipeline the old source to put back, and puts the row back as it was", async () => {
    const deps = await makeDefaultSuppliedInstallPipelineDeps();
    const prior = await deps.readCurrentSource?.(PKG, "org-1");
    expect({ prior }).toMatchObject({ prior: { version: "1.0.0", activeDigest: "1".repeat(128) } });
    await upgrade(deps);
    await deps.recordProvenance({
      packageName: PKG,
      orgId: "org-1",
      ...prior!,
      contentHash: prior!.contentHash ?? "",
      digest: prior!.activeDigest ?? null,
    });
    expect(state.row).toEqual(installed());
  });

  // The row is archived while the upload is installed; another row of the package is then its live one.
  it("refuses the row it chose once that is archived, and leaves the other row alone", async () => {
    const other = { ...installed(), id: "iext_2", source: { type: "bundled", packageName: PKG, version: "0.9.0" } };
    const deps = await makeDefaultSuppliedInstallPipelineDeps();
    await deps.chooseInstallRow?.(PKG, "org-1");
    state.row = { ...state.row, status: "archived" };
    state.beneath = [structuredClone(other)];
    const written = await upgrade(deps).then(() => "written", (err: Error) => err.message);
    expect([state.row, ...state.beneath]).toEqual([{ ...installed(), status: "archived" }, other]);
    expect(written).toBe("not live");
  });
});
