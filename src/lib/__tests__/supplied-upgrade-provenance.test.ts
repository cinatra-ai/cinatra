/**
 * THE ROW OF AN UPLOADED EXTENSION ACROSS AN UPGRADE (cinatra#5567).
 *
 * The production writers of the supplied install pipeline, over one row in
 * memory: the upgrade records the new version with the new source, and the put-back
 * the pipeline does after a failure writes the old row again, as it was.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({ row: {} as Row }));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => [state.row],
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({
  sourceSwitchExtension: async (_id: string, source: unknown, opts: { version?: string }) => {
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
});
