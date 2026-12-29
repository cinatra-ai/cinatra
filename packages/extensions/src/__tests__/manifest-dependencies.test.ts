// Dual-read manifest dependency reader tests (#180 item 9, read seam).
import { describe, expect, it, vi, beforeEach } from "vitest";

import type { ExtensionDependency } from "../canonical-types";
import {
  ManifestDependencyError,
  parseManifestDependencyEdges,
  validateExtensionDependencyShape,
  resolveLiveCanonicalEdgeTargets,
  writeDependencyEdgesToCanonicalRows,
} from "../manifest-dependencies";

function edge(
  packageName: string,
  over: Partial<ExtensionDependency> = {},
): ExtensionDependency {
  return {
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    ...over,
  };
}

function manifest(cinatra: Record<string, unknown>): unknown {
  return { name: "@cinatra-ai/root", version: "1.0.0", cinatra };
}

describe("parseManifestDependencyEdges — dual-read matrix", () => {
  it("neither vocabulary present → no edges, source 'none'", () => {
    expect(parseManifestDependencyEdges(manifest({}))).toEqual({ edges: [], source: "none" });
    expect(parseManifestDependencyEdges({ name: "x" })).toEqual({ edges: [], source: "none" });
  });

  it("canonical only → canonical edges verbatim (incl. the kind field)", () => {
    const deps = [edge("@cinatra-ai/b", { kind: "connector" }), edge("@cinatra-ai/c", { edgeType: "peer", requirement: "optional" })];
    const r = parseManifestDependencyEdges(manifest({ dependencies: deps }));
    expect(r.source).toBe("canonical");
    expect(r.edges).toEqual(deps);
  });

  it("canonical empty array → [] with source 'canonical' (declared-empty, never a silent default)", () => {
    const r = parseManifestDependencyEdges(manifest({ dependencies: [] }));
    expect(r).toEqual({ edges: [], source: "canonical" });
  });

  it("explicit null is MALFORMED on both vocabularies (only an ABSENT key means 'not declared')", () => {
    expect(() => parseManifestDependencyEdges(manifest({ dependencies: null }))).toThrow(
      ManifestDependencyError,
    );
    expect(() => parseManifestDependencyEdges(manifest({ dependencies: null }))).toThrow(/null/);
    expect(() => parseManifestDependencyEdges(manifest({ agentDependencies: null }))).toThrow(
      ManifestDependencyError,
    );
    expect(() => parseManifestDependencyEdges(manifest({ agentDependencies: null }))).toThrow(/null/);
  });

  it("legacy only → projected required runtime semver-range edges WITHOUT a guessed kind", () => {
    const r = parseManifestDependencyEdges(
      manifest({ agentDependencies: { "@cinatra-ai/b": "^1.0.0", "@cinatra-ai/c": "*" } }),
    );
    expect(r.source).toBe("legacy-agent");
    expect(r.edges).toEqual([
      {
        packageName: "@cinatra-ai/b",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "^1.0.0" },
        requirement: "required",
      },
      {
        packageName: "@cinatra-ai/c",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
      },
    ]);
    expect(r.edges.every((e) => e.kind === undefined)).toBe(true);
  });

  it("BOTH present and AGREEING → canonical wins (richer superset + range differences allowed)", () => {
    // Mirrors the real first-party shape (email-outreach-agent): canonical
    // declares MORE edges than the legacy map, and canonical ranges ('*')
    // differ from legacy ranges ('^0.1.0') — neither is a conflict.
    const canonical = [
      edge("@cinatra-ai/b", { kind: "agent" }),
      edge("@cinatra-ai/extra", { kind: "agent" }), // canonical-only edge
    ];
    const r = parseManifestDependencyEdges(
      manifest({ dependencies: canonical, agentDependencies: { "@cinatra-ai/b": "^0.1.0" } }),
    );
    expect(r.source).toBe("canonical");
    expect(r.edges).toEqual(canonical);
  });

  it("CONFLICT: a legacy name missing from the canonical array fails LOUD", () => {
    expect(() =>
      parseManifestDependencyEdges(
        manifest({ dependencies: [edge("@cinatra-ai/b")], agentDependencies: { "@cinatra-ai/dropped": "^1.0.0" } }),
      ),
    ).toThrowError(ManifestDependencyError);
    try {
      parseManifestDependencyEdges(
        manifest({ dependencies: [edge("@cinatra-ai/b")], agentDependencies: { "@cinatra-ai/dropped": "^1.0.0" } }),
      );
    } catch (e) {
      expect((e as ManifestDependencyError).code).toBe("CONFLICT");
      expect((e as Error).message).toContain("@cinatra-ai/dropped");
    }
  });

  it("CONFLICT: a legacy name weakened to optional/peer in the canonical array fails LOUD", () => {
    for (const weak of [
      edge("@cinatra-ai/b", { requirement: "optional" }),
      edge("@cinatra-ai/b", { edgeType: "peer" }),
    ]) {
      expect(() =>
        parseManifestDependencyEdges(
          manifest({ dependencies: [weak], agentDependencies: { "@cinatra-ai/b": "*" } }),
        ),
      ).toThrowError(/disagree/);
    }
  });

  it("legacy required install-time canonical edge is NOT a conflict (still install-blocking)", () => {
    const canonical = [edge("@cinatra-ai/b", { edgeType: "install-time" })];
    const r = parseManifestDependencyEdges(
      manifest({ dependencies: canonical, agentDependencies: { "@cinatra-ai/b": "*" } }),
    );
    expect(r.edges).toEqual(canonical);
  });

  it("MALFORMED canonical entries fail LOUD (never silently dropped)", () => {
    const bad: unknown[] = [
      "not-an-object",
      { packageName: "", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
      { packageName: "@cinatra-ai/b", edgeType: "compile-time", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required" },
      { packageName: "@cinatra-ai/b", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "mandatory" },
      { packageName: "@cinatra-ai/b", edgeType: "runtime", versionConstraint: { kind: "tag", tag: "latest" }, requirement: "required" },
      { packageName: "@cinatra-ai/b", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "" }, requirement: "required" },
      { packageName: "@cinatra-ai/b", edgeType: "runtime", versionConstraint: { kind: "semver-range", range: "*" }, requirement: "required", kind: "plugin" },
    ];
    for (const entry of bad) {
      expect(() => parseManifestDependencyEdges(manifest({ dependencies: [entry] }))).toThrowError(
        ManifestDependencyError,
      );
    }
    // non-array canonical / non-object legacy
    expect(() => parseManifestDependencyEdges(manifest({ dependencies: {} }))).toThrowError(/must be an array/);
    expect(() => parseManifestDependencyEdges(manifest({ agentDependencies: ["x"] }))).toThrowError(/map/);
  });

  it("self-edges and duplicates fail LOUD on both vocabularies", () => {
    expect(() =>
      parseManifestDependencyEdges(manifest({ dependencies: [edge("@cinatra-ai/root")] })),
    ).toThrowError(/self-edge/);
    expect(() =>
      parseManifestDependencyEdges(manifest({ agentDependencies: { "@cinatra-ai/root": "*" } })),
    ).toThrowError(/self-edge/);
    expect(() =>
      parseManifestDependencyEdges(manifest({ dependencies: [edge("@cinatra-ai/b"), edge("@cinatra-ai/b")] })),
    ).toThrowError(/duplicate/);
  });

  // -------------------------------------------------------------------------
  // The EDGE-ROLE vocabulary (cinatra#2090 S3). Additive and OPTIONAL, but
  // fail-LOUD when present and wrong: a typo'd role silently stops resolving,
  // and an artifact whose `matcher` edge does not resolve classifies nothing.
  // -------------------------------------------------------------------------
  it("accepts the declared skill-edge roles on a kind:\"skill\" edge", () => {
    expect(
      validateExtensionDependencyShape(edge("@x/b", { kind: "skill", role: "matcher" })),
    ).toEqual([]);
    expect(
      validateExtensionDependencyShape(edge("@x/b", { kind: "skill", role: "authoring" })),
    ).toEqual([]);
    // absent role stays valid — every edge authored before the vocabulary
    expect(validateExtensionDependencyShape(edge("@x/b", { kind: "skill" }))).toEqual([]);
  });

  it("REFUSES an unknown role value", () => {
    expect(
      validateExtensionDependencyShape(
        edge("@x/b", { kind: "skill", role: "matchr" } as never),
      ),
    ).toEqual([expect.stringContaining("role, when present, must be one of matcher|authoring")]);
  });

  it("REFUSES a role on a non-skill edge", () => {
    expect(
      validateExtensionDependencyShape(edge("@x/b", { kind: "connector", role: "matcher" })),
    ).toEqual([expect.stringContaining('role is only meaningful on a kind:"skill" edge')]);
    expect(validateExtensionDependencyShape(edge("@x/b", { role: "matcher" }))).toEqual([
      expect.stringContaining('role is only meaningful on a kind:"skill" edge'),
    ]);
  });

  it("carries the role through parseManifestDependencyEdges verbatim", () => {
    const deps = [
      edge("@cinatra-ai/blog-idea-matcher-skill", { kind: "skill", role: "matcher" }),
      edge("@cinatra-ai/blog-idea-authoring-skill", { kind: "skill", role: "authoring" }),
    ];
    const r = parseManifestDependencyEdges(manifest({ dependencies: deps }));
    expect(r.source).toBe("canonical");
    expect(r.edges.map((e) => e.role)).toEqual(["matcher", "authoring"]);
  });

  it("a malformed role fails the whole manifest read LOUDLY (never a silent drop)", () => {
    expect(() =>
      parseManifestDependencyEdges(
        manifest({ dependencies: [edge("@cinatra-ai/b", { kind: "skill", role: "nope" } as never)] }),
      ),
    ).toThrowError(ManifestDependencyError);
  });

  it("validateExtensionDependencyShape accepts all three versionConstraint kinds", () => {
    expect(validateExtensionDependencyShape(edge("@x/b"))).toEqual([]);
    expect(
      validateExtensionDependencyShape(edge("@x/b", { versionConstraint: { kind: "exact", version: "1.2.3" } })),
    ).toEqual([]);
    expect(
      validateExtensionDependencyShape(edge("@x/b", { versionConstraint: { kind: "git-ref", ref: "abc123" } })),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resolveLiveCanonicalEdgeTargets + writeDependencyEdgesToCanonicalRows (the agent-path finalize-seam writer)
// ---------------------------------------------------------------------------

const readRows = vi.fn();
const record = vi.fn();
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: (...a: unknown[]) => readRows(...a),
}));
vi.mock("../lifecycle-primitive", () => ({
  recordExtensionDependencies: (...a: unknown[]) => record(...a),
}));

function row(id: string, status: string, organizationId: string | null, over: Record<string, unknown> = {}) {
  return { id, packageName: "@cinatra-ai/root", status, organizationId, ownerLevel: "organization", ownerId: organizationId, ...over };
}
const bundled = { source: { type: "bundled", packageName: "@cinatra-ai/root", version: "1.0.0" } };

describe("the installation an agent install writes its dependencies to", () => {
  beforeEach(() => {
    readRows.mockReset();
    record.mockReset();
    record.mockResolvedValue(undefined);
  });
  const targets = async (input: Partial<Parameters<typeof resolveLiveCanonicalEdgeTargets>[0]> = {}) =>
    (await resolveLiveCanonicalEdgeTargets({ packageName: "@cinatra-ai/root", organizationId: null, ...input })).map((t) => t.id);

  it("is the named row, and only at its scope", async () => {
    readRows.mockResolvedValue([row("r1", "active", "org-1"), row("r2", "active", "org-1"), row("r3", "active", null)]);
    expect(await targets({ installedRowId: "r2", organizationId: "org-1" })).toEqual(["r2"]);
    expect(await targets({ installedRowId: "r2" })).toEqual([]);
  });

  it("is the installation in use when no row is named: the workspace's, the organization's, the platform's", async () => {
    const rest = [
      row("image", "active", null, bundled), row("beside", "active", null, { isDefault: false }),
      row("old", "archived", null, { ownerLevel: "workspace" }),
    ];
    const [workspace, platform] = ["workspace", "platform"].map((ownerLevel) => row(ownerLevel, "active", null, { ownerLevel }));
    // A locked installation of an organization stays when the workspace installs the package.
    const own = row("own", "locked", "org-1");
    readRows.mockResolvedValue([...rest, own, platform, workspace]);
    for (const organizationId of [null, "org-1", "org-2"]) expect(await targets({ organizationId })).toEqual(["workspace"]);
    readRows.mockResolvedValue([...rest, platform, own]);
    expect(await targets({ organizationId: "org-1" })).toEqual(["own"]);
    for (const organizationId of [null, "org-2"]) expect(await targets({ organizationId })).toEqual(["platform"]);
  });

  it("is never the installation of another organization", async () => {
    readRows.mockResolvedValue([row("other", "active", "org-1"), row("image", "active", null, bundled)]);
    expect(await targets({ organizationId: "org-2" })).toEqual([]);
  });

  it("is none when only the bundled copy is there", async () => {
    readRows.mockResolvedValue([row("image", "active", null, bundled)]);
    expect(await targets()).toEqual([]);
  });

  it("is the one of the owner among several, and refuses without a clear one", async () => {
    readRows.mockResolvedValue([row("r1", "active", "org-1"), row("r2", "active", "org-1", { ownerLevel: "team", ownerId: "t1" })]);
    expect(await targets({ organizationId: "org-1", owner: { ownerLevel: "team", ownerId: "t1" } })).toEqual(["r2"]);
    await expect(targets({ organizationId: "org-1" })).rejects.toThrow("none is clearly the one to write");
  });

  it("a FAILED write on an existing row throws (the invariant is not best-effort)", async () => {
    record.mockRejectedValue(new Error("write refused"));
    await expect(
      writeDependencyEdgesToCanonicalRows([{ id: "r1", packageName: "@cinatra-ai/root" }], []),
    ).rejects.toThrow("write refused");
  });

  it("SPLIT PHASES (r2): resolve is the fail-loud read (inert pre-write window); write lands on the PRE-RESOLVED targets without re-reading", async () => {
    // resolve: fail-loud on store failure, BEFORE the caller's own writes.
    readRows.mockRejectedValueOnce(new Error("store down"));
    await expect(resolveLiveCanonicalEdgeTargets({ packageName: "@cinatra-ai/root", organizationId: null })).rejects.toThrow(
      "store down",
    );
    // resolve: live rows only.
    readRows.mockResolvedValue([row("r1", "active", null), row("r3", "archived", null)]);
    const targets = await resolveLiveCanonicalEdgeTargets({ packageName: "@cinatra-ai/root", organizationId: null });
    expect(targets).toEqual([{ id: "r1", packageName: "@cinatra-ai/root" }]);
    // write: consumes the targets, never re-reads the store.
    readRows.mockClear();
    const edges = [edge("@cinatra-ai/b")];
    const res = await writeDependencyEdgesToCanonicalRows(targets, edges);
    expect(res.patchedRowIds).toEqual(["r1"]);
    expect(readRows).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledWith("r1", edges, expect.objectContaining({ actor: { source: "runtime-installer" } }));
  });
});
