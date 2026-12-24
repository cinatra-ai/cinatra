import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

// extension-skill-resolver contract.
//
// The resolver replaces the per-consumer hardcoded skill self-heals with ONE
// generic, install/uninstall-aware mechanism: a caller names a stable,
// package-OWNED capability key (or a concrete skillId) and the resolver
// discovers the active extension that provides it from the filesystem, then
// lazily registers its SKILL.md body into the catalog. This pins:
//   (1) deriveSkillRegistration: the chat-successor→@cinatra-ai/chat auth
//       carve-out is preserved; every other package uses its scoped name.
//   (2) resolveSkillIdForCapability: capability key → active extension's skillId.
//   (3) ensureInstalledSkillRegistered: registers the providing package's
//       co-located skills; only "skill" kind by default.
//   (4) a non-skill kind is NOT resolved unless explicitly allowed.

vi.mock("server-only", () => ({}));

const { registerExtensionSkillMock, readEffectiveStatusMock, installMount } = vi.hoisted(() => ({
  registerExtensionSkillMock: vi.fn(),
  readEffectiveStatusMock: vi.fn(),
  // A test that needs a separate install mount sets `dir`; otherwise the
  // install dir is the bundled root.
  installMount: { dir: null as string | null },
}));

vi.mock("./register-extension-skill", () => ({
  registerExtensionSkill: registerExtensionSkillMock,
}));

// The coarse installed_extension lifecycle gate reads canonical statuses via a
// fail-soft dynamic import of @cinatra-ai/extensions. Default: no rows (empty
// map) — the keep-on-no-row semantics every pre-gate test relies on.
vi.mock("@cinatra-ai/extensions", () => ({
  readEffectiveStatusByPackageNames: readEffectiveStatusMock,
}));

// Avoid loading the real install-path module (it pulls @/lib/database). Point
// the install dir at the bundled cwd/extensions so dedup-by-realpath collapses
// it with the cwd scan; the fixture is reached via cwd/extensions (we chdir).
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => installMount.dir ?? path.join(process.cwd(), "extensions"),
  resolveDevExtensionSourceRoot: () => path.join(process.cwd(), "extensions"),
}));

import {
  deriveSkillRegistration,
  resolveSkillIdForCapability,
  resolveInstalledSkillSourcePath,
  resolveDeclaredSkillEdgeForExtensionDir,
  resolveDeclaredSkillEdgeForPackage,
  resolveDeclaredSkillEdgeForPackageWithReason,
  resolveDeclaredSkillEdgesForPackage,
  ensureInstalledSkillRegistered,
  ensureInstalledSkillsRegistered,
  areInstalledSkillsRegistered,
  scanSkillExtensions,
  filterRetiredSkillExtensions,
  buildSkillIdDisplayNames,
} from "./extension-skill-resolver";

let tmpDir: string;
let origCwd: string;

async function writeExtension(input: {
  vendor: string;
  pkgDir: string;
  name: string;
  kind: string;
  capabilities?: Record<string, string>;
  dependencies?: unknown[];
  slugs: string[];
  /** The extension root to write into; the bundled root when unset. */
  root?: string;
}) {
  const dir = path.join(input.root ?? path.join(tmpDir, "extensions"), input.vendor, input.pkgDir);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: input.name,
      cinatra: {
        apiVersion: "cinatra.ai/v1",
        kind: input.kind,
        capabilities: input.capabilities,
        dependencies: input.dependencies,
      },
    }),
  );
  for (const slug of input.slugs) {
    const skillDir = path.join(dir, "skills", slug);
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), `---\nname: ${slug}\n---\nbody`);
  }
}

beforeEach(async () => {
  registerExtensionSkillMock.mockReset();
  registerExtensionSkillMock.mockResolvedValue({ id: "x", sourcePath: "data/skills/x" });
  readEffectiveStatusMock.mockReset();
  readEffectiveStatusMock.mockResolvedValue(new Map());
  tmpDir = await mkdtemp(path.join(os.tmpdir(), "ext-skill-resolver-"));
  origCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(async () => {
  installMount.dir = null;
  process.chdir(origCwd);
  await rm(tmpDir, { recursive: true, force: true });
});

describe("deriveSkillRegistration", () => {
  it("maps each allowlisted chat successor package → @cinatra-ai/chat (auth carve-out)", () => {
    expect(
      deriveSkillRegistration(
        "@cinatra-ai/chat-assistant-core-skill",
        "chat-assistant-core-skill",
        "chat-assistant-core",
      ),
    ).toEqual({
      packageName: "@cinatra-ai/chat",
      skillId: "@cinatra-ai/chat:chat-assistant-core",
    });
    expect(
      deriveSkillRegistration("@cinatra-ai/blog-content-skill", "blog-content-skill", "blog-content").skillId,
    ).toBe("@cinatra-ai/chat:blog-content");
  });

  it("the chat namespace is closed by EXACT package name — a foreign package in a look-alike dir cannot mint it", () => {
    // Foreign scoped name sitting in an allowlisted dir basename: own namespace.
    expect(deriveSkillRegistration("@evil/impostor", "chat-assistant-core-skill", "chat-anything")).toEqual({
      packageName: "@evil/impostor",
      skillId: "@evil/impostor:chat-anything",
    });
    // Allowlisted name in the WRONG dir: own namespace (dir must match too).
    expect(
      deriveSkillRegistration("@cinatra-ai/chat-assistant-core-skill", "somewhere-else", "chat-assistant-core")
        .packageName,
    ).toBe("@cinatra-ai/chat-assistant-core-skill");
    // The retired pack's dir basename no longer remaps anything.
    expect(deriveSkillRegistration("@cinatra-ai/assistant-skills", "assistant-skills", "chat-core")).toEqual({
      packageName: "@cinatra-ai/assistant-skills",
      skillId: "@cinatra-ai/assistant-skills:chat-core",
    });
    // The internal hitl package is deliberately NOT chat-namespaced.
    expect(
      deriveSkillRegistration(
        "@cinatra-ai/hitl-prompt-drive-skill",
        "hitl-prompt-drive-skill",
        "chat-hitl-prompt-drive",
      ).packageName,
    ).toBe("@cinatra-ai/hitl-prompt-drive-skill");
  });

  it("REFUSES a package that claims the reserved @cinatra-ai/chat name outright (throws)", () => {
    // Scoped form.
    expect(() => deriveSkillRegistration("@cinatra-ai/chat", "chat", "chat-anything")).toThrow(
      /reserved/,
    );
    // Bare form that normalization would @-prefix into the reserved name.
    expect(() => deriveSkillRegistration("cinatra-ai/chat", "chat", "chat-anything")).toThrow(
      /reserved/,
    );
  });

  it("uses the package's own scoped name as the id prefix otherwise", () => {
    expect(deriveSkillRegistration("@acme/widget-skills", "widget-skills", "do-thing")).toEqual({
      packageName: "@acme/widget-skills",
      skillId: "@acme/widget-skills:do-thing",
    });
  });

  it("normalizes a bare (unscoped) package name with a leading @", () => {
    expect(deriveSkillRegistration("widget-skills", "widget-skills", "do-thing").packageName).toBe("@widget-skills");
  });
});

describe("scanSkillExtensions + resolveSkillIdForCapability", () => {
  it("maps a capability key to the active extension's skillId", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "widget-skills",
      name: "@acme/widget-skills",
      kind: "skill",
      capabilities: { "widget.do-thing-xyz": "do-thing" },
      slugs: ["do-thing"],
    });
    const found = (await scanSkillExtensions()).find((e) => e.pkgDirName === "widget-skills");
    expect(found?.capabilities["widget.do-thing-xyz"]).toBe("do-thing");

    const skillId = await resolveSkillIdForCapability("widget.do-thing-xyz");
    expect(skillId).toBe("@acme/widget-skills:do-thing");
  });

  it("returns null for an unknown capability", async () => {
    expect(await resolveSkillIdForCapability("nope.not-a-real-capability-zzz")).toBeNull();
  });

  it("does NOT resolve a non-skill kind unless explicitly allowed", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "art-pkg",
      name: "@acme/art-pkg",
      kind: "artifact",
      capabilities: { "art.cap-qqq": "do-art" },
      slugs: ["do-art"],
    });
    expect(await resolveSkillIdForCapability("art.cap-qqq")).toBeNull();
    expect(await resolveSkillIdForCapability("art.cap-qqq", { allowKinds: ["artifact"] })).toBe(
      "@acme/art-pkg:do-art",
    );
  });
});

describe("ensureInstalledSkillRegistered", () => {
  it("registers the co-located skills of the package that provides the skillId", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "lazy-skills",
      name: "@acme/lazy-skills",
      kind: "skill",
      slugs: ["lazy-one"],
    });
    await ensureInstalledSkillRegistered("@acme/lazy-skills:lazy-one");
    expect(registerExtensionSkillMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "@acme/lazy-skills:lazy-one", packageName: "@acme/lazy-skills" }),
    );
  });

  it("does not register (and does not throw) when no extension provides the skillId", async () => {
    await ensureInstalledSkillRegistered("@nobody/missing:none-zzz");
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
  });

  it("does NOT memo-as-done (retries) when the requested skill fails to upsert but a sibling succeeds", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "partial-skills",
      name: "@acme/partial-skills",
      kind: "skill",
      slugs: ["ok-one", "fails-one"],
    });
    // First call: the requested skill's upsert throws; the sibling succeeds.
    registerExtensionSkillMock.mockImplementation(async ({ skillId }) => {
      if (skillId === "@acme/partial-skills:fails-one") throw new Error("transient upsert failure");
      return { id: skillId, sourcePath: `data/skills/${skillId}` };
    });
    await ensureInstalledSkillRegistered("@acme/partial-skills:fails-one");
    const firstAttempts = registerExtensionSkillMock.mock.calls.filter(
      (c) => c[0].skillId === "@acme/partial-skills:fails-one",
    ).length;
    expect(firstAttempts).toBeGreaterThan(0);

    // Second call: the transient failure healed — it MUST retry (not be cached
    // as done just because the sibling registered on the first pass).
    registerExtensionSkillMock.mockResolvedValue({ id: "x", sourcePath: "data/skills/x" });
    await ensureInstalledSkillRegistered("@acme/partial-skills:fails-one");
    const totalAttempts = registerExtensionSkillMock.mock.calls.filter(
      (c) => c[0].skillId === "@acme/partial-skills:fails-one",
    ).length;
    expect(totalAttempts).toBeGreaterThan(firstAttempts);
  });
});

describe("ensureInstalledSkillsRegistered (batch)", () => {
  it("registers chat-namespace ids across SEVERAL successor packages in one batch", async () => {
    // The chat namespace is no longer one package: each allowlisted successor
    // ships one bundle and they all register under @cinatra-ai/chat.
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "chat-assistant-core-skill",
      name: "@cinatra-ai/chat-assistant-core-skill",
      kind: "skill",
      slugs: ["chat-assistant-core"],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "blog-content-skill",
      name: "@cinatra-ai/blog-content-skill",
      kind: "skill",
      slugs: ["blog-content"],
    });
    await ensureInstalledSkillsRegistered([
      "@cinatra-ai/chat:chat-assistant-core",
      "@cinatra-ai/chat:blog-content",
    ]);
    const ids = registerExtensionSkillMock.mock.calls.map((c) => c[0].skillId).sort();
    expect(ids).toEqual([
      "@cinatra-ai/chat:blog-content",
      "@cinatra-ai/chat:chat-assistant-core",
    ]);
    // The auth-boundary packageName is preserved for the carve-out packages.
    expect(registerExtensionSkillMock).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "@cinatra-ai/chat" }),
    );
  });

  it("does not re-register ids already memoized on a second batch call", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "memo-skills",
      name: "@acme/memo-skills",
      kind: "skill",
      slugs: ["memo-a", "memo-b"],
    });
    const ids = ["@acme/memo-skills:memo-a", "@acme/memo-skills:memo-b"];
    await ensureInstalledSkillsRegistered(ids);
    const firstCount = registerExtensionSkillMock.mock.calls.length;
    expect(firstCount).toBe(2);
    await ensureInstalledSkillsRegistered(ids);
    // Second call: all ids memoized as done — no new registration work.
    expect(registerExtensionSkillMock.mock.calls.length).toBe(firstCount);
  });

  it("retries only the id that failed to upsert; the succeeded sibling stays memoized", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "batch-skills",
      name: "@acme/batch-skills",
      kind: "skill",
      slugs: ["ok-one", "fails-one"],
    });
    registerExtensionSkillMock.mockImplementation(async ({ skillId }) => {
      if (skillId === "@acme/batch-skills:fails-one") throw new Error("transient upsert failure");
      return { id: skillId, sourcePath: `data/skills/${skillId}` };
    });
    const ids = ["@acme/batch-skills:ok-one", "@acme/batch-skills:fails-one"];
    await ensureInstalledSkillsRegistered(ids);
    const okFirst = registerExtensionSkillMock.mock.calls.filter(
      (c) => c[0].skillId === "@acme/batch-skills:ok-one",
    ).length;

    // Heal the transient failure and re-run the batch.
    registerExtensionSkillMock.mockResolvedValue({ id: "x", sourcePath: "data/skills/x" });
    await ensureInstalledSkillsRegistered(ids);

    // The failed id retried because it was never memoized as done — its package
    // is rescanned and re-registered on the second batch.
    const failsTotal = registerExtensionSkillMock.mock.calls.filter(
      (c) => c[0].skillId === "@acme/batch-skills:fails-one",
    ).length;
    expect(failsTotal).toBeGreaterThan(1);
    // The succeeded sibling registered on the first batch (the unit of
    // registration is the whole co-located package; rescanning for the failed
    // id necessarily re-touches the sibling, which is an idempotent upsert).
    expect(okFirst).toBe(1);
  });
});

// The read-only accessor the tool-manifest route reads (cinatra#3487;
// packages/agent-ui-protocol/CONTRACT.md section 5.2, "Read only").
describe("areInstalledSkillsRegistered (read-only accessor)", () => {
  it("is false before any registration and registers nothing itself", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "accessor-unread",
      name: "@acme/accessor-unread",
      kind: "skill",
      slugs: ["never"],
    });
    expect(areInstalledSkillsRegistered(["@acme/accessor-unread:never"])).toBe(false);
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
  });

  it("is false while the registration is in flight, true once it settled", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "accessor-flight",
      name: "@acme/accessor-flight",
      kind: "skill",
      slugs: ["one", "two"],
    });
    const ids = ["@acme/accessor-flight:one", "@acme/accessor-flight:two"];
    const pending = ensureInstalledSkillsRegistered(ids);
    expect(areInstalledSkillsRegistered(ids)).toBe(false);
    await pending;
    expect(areInstalledSkillsRegistered(ids)).toBe(true);
    // An empty list is trivially registered; one unknown id makes it false.
    expect(areInstalledSkillsRegistered([])).toBe(true);
    expect(areInstalledSkillsRegistered([...ids, "@acme/accessor-flight:absent"])).toBe(false);
  });

  it("is false for an id whose upsert failed, true for its registered sibling", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "accessor-fail",
      name: "@acme/accessor-fail",
      kind: "skill",
      slugs: ["ok", "bad"],
    });
    registerExtensionSkillMock.mockImplementation(async ({ skillId }) => {
      if (skillId === "@acme/accessor-fail:bad") throw new Error("transient upsert failure");
      return { id: skillId, sourcePath: `data/skills/${skillId}` };
    });
    await ensureInstalledSkillsRegistered(["@acme/accessor-fail:ok", "@acme/accessor-fail:bad"]);
    expect(areInstalledSkillsRegistered(["@acme/accessor-fail:ok"])).toBe(true);
    expect(areInstalledSkillsRegistered(["@acme/accessor-fail:bad"])).toBe(false);
  });
});

describe("installed_extension lifecycle gate (explicit-tombstone semantics)", () => {
  it("skips a TOMBSTONED extension (rows exist, none live) for both resolution and registration", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "retired-skills",
      name: "@acme/retired-skills",
      kind: "skill",
      capabilities: { "retired.cap-aaa": "retired-one" },
      slugs: ["retired-one"],
    });
    readEffectiveStatusMock.mockResolvedValue(
      new Map([["@acme/retired-skills", "archived"]]),
    );
    expect(await resolveSkillIdForCapability("retired.cap-aaa")).toBeNull();
    await ensureInstalledSkillRegistered("@acme/retired-skills:retired-one");
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
  });

  it("matches tombstone rows stored under the SLUGIFIED package_name form", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "slug-retired",
      name: "@acme/slug-retired",
      kind: "skill",
      slugs: ["slug-one"],
    });
    // installed_extension.package_name drift: row keyed "acme-slug-retired".
    readEffectiveStatusMock.mockResolvedValue(new Map([["acme-slug-retired", "archived"]]));
    await ensureInstalledSkillRegistered("@acme/slug-retired:slug-one");
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
  });

  it("keeps a LIVE extension (any candidate row active beats an archived sibling row)", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "live-skills",
      name: "@acme/live-skills",
      kind: "skill",
      slugs: ["live-one"],
    });
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/live-skills", "active"]]));
    await ensureInstalledSkillRegistered("@acme/live-skills:live-one");
    expect(registerExtensionSkillMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "@acme/live-skills:live-one" }),
    );
  });

  it("keeps an extension with NO lifecycle rows (unseeded prod rows must not regress)", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "unseeded-skills",
      name: "@acme/unseeded-skills",
      kind: "skill",
      slugs: ["unseeded-one"],
    });
    readEffectiveStatusMock.mockResolvedValue(new Map()); // no rows at all
    await ensureInstalledSkillRegistered("@acme/unseeded-skills:unseeded-one");
    expect(registerExtensionSkillMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "@acme/unseeded-skills:unseeded-one" }),
    );
  });

  it("FAILS OPEN when the canonical status read throws (DB unavailable)", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "failopen-skills",
      name: "@acme/failopen-skills",
      kind: "skill",
      slugs: ["failopen-one"],
    });
    readEffectiveStatusMock.mockRejectedValue(new Error("db down"));
    await ensureInstalledSkillRegistered("@acme/failopen-skills:failopen-one");
    expect(registerExtensionSkillMock).toHaveBeenCalledWith(
      expect.objectContaining({ skillId: "@acme/failopen-skills:failopen-one" }),
    );
  });

  it("gates the batch path too (tombstoned package never registers in a batch)", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "batch-retired",
      name: "@acme/batch-retired",
      kind: "skill",
      slugs: ["batch-one"],
    });
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/batch-retired", "archived"]]));
    await ensureInstalledSkillsRegistered(["@acme/batch-retired:batch-one"]);
    expect(registerExtensionSkillMock).not.toHaveBeenCalled();
  });

  it("re-gates a MEMOIZED registration: archive stops it, restore re-registers (no process restart)", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "regate-skills",
      name: "@acme/regate-skills",
      kind: "skill",
      slugs: ["regate-one"],
    });
    const id = "@acme/regate-skills:regate-one";
    // 1) live (no rows) → registers and memoizes
    await ensureInstalledSkillRegistered(id);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(1);
    // 2) archived AFTER registration → the memoized success is dropped, no re-register
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/regate-skills", "archived"]]));
    await ensureInstalledSkillRegistered(id);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(1);
    // 3) restored → the dropped memo lets the scan path re-register
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/regate-skills", "active"]]));
    await ensureInstalledSkillRegistered(id);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(2);
  });

  it("re-gates memoized registrations on the BATCH path too", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "regate-batch",
      name: "@acme/regate-batch",
      kind: "skill",
      slugs: ["batch-one"],
    });
    const id = "@acme/regate-batch:batch-one";
    await ensureInstalledSkillsRegistered([id]);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(1);
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/regate-batch", "archived"]]));
    await ensureInstalledSkillsRegistered([id]);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(1);
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/regate-batch", "active"]]));
    await ensureInstalledSkillsRegistered([id]);
    expect(registerExtensionSkillMock).toHaveBeenCalledTimes(2);
  });

  it("filterRetiredSkillExtensions drops only tombstoned descriptors", async () => {
    const mk = (pkgName: string) => ({
      pkgDir: `/x/${pkgName}`,
      pkgName,
      pkgDirName: pkgName.split("/")[1] ?? pkgName,
      kind: "skill",
      dependencies: [],
      capabilities: {},
      slugs: [],
    });
    readEffectiveStatusMock.mockResolvedValue(
      new Map([
        ["@acme/f-live", "active"],
        ["@acme/f-gone", "archived"],
      ]),
    );
    const kept = await filterRetiredSkillExtensions([
      mk("@acme/f-live"),
      mk("@acme/f-gone"),
      mk("@acme/f-norow"),
    ]);
    expect(kept.map((e) => e.pkgName)).toEqual(["@acme/f-live", "@acme/f-norow"]);
  });
});

describe("resolveInstalledSkillSourcePath", () => {
  it("resolves the on-disk SKILL.md path of the providing extension", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "widget-skills",
      name: "@acme/widget-skills",
      kind: "skill",
      slugs: ["do-thing"],
    });
    const resolved = await resolveInstalledSkillSourcePath("@acme/widget-skills:do-thing");
    // Compare under cwd (realpathed on macOS, where tmpdir is a /var symlink).
    expect(resolved).toBe(
      path.join(process.cwd(), "extensions", "acme", "widget-skills", "skills", "do-thing", "SKILL.md"),
    );
  });

  it("resolves a chat skill id through the successor-package carve-out (no path candidates)", async () => {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "chat-assistant-core-skill",
      name: "@cinatra-ai/chat-assistant-core-skill",
      kind: "skill",
      slugs: ["chat-assistant-core"],
    });
    const resolved = await resolveInstalledSkillSourcePath("@cinatra-ai/chat:chat-assistant-core");
    expect(resolved).toBe(
      path.join(
        process.cwd(),
        "extensions",
        "cinatra-ai",
        "chat-assistant-core-skill",
        "skills",
        "chat-assistant-core",
        "SKILL.md",
      ),
    );
  });

  it("returns null when no active extension provides the skill id", async () => {
    expect(await resolveInstalledSkillSourcePath("@nobody/missing:none-zzz")).toBeNull();
  });

  it("does NOT resolve a non-skill kind unless explicitly allowed", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "art-pkg2",
      name: "@acme/art-pkg2",
      kind: "artifact",
      slugs: ["do-art"],
    });
    expect(await resolveInstalledSkillSourcePath("@acme/art-pkg2:do-art")).toBeNull();
    expect(
      await resolveInstalledSkillSourcePath("@acme/art-pkg2:do-art", { allowKinds: ["artifact"] }),
    ).toBe(path.join(process.cwd(), "extensions", "acme", "art-pkg2", "skills", "do-art", "SKILL.md"));
  });
});

// ---------------------------------------------------------------------------
// Dependency → injection projection (cinatra#2090 S3).
// ---------------------------------------------------------------------------

describe("resolveDeclaredSkillEdgeForExtensionDir", () => {
  const skillEdge = (packageName: string, over: Record<string, unknown> = {}) => ({
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    kind: "skill",
    ...over,
  });

  async function writeConsumerAndProvider(over?: {
    consumerDeps?: unknown[];
    providerSlugs?: string[];
    providerKind?: string;
  }) {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-agent",
      name: "@cinatra-ai/web-research-agent",
      kind: "agent",
      dependencies: over?.consumerDeps ?? [skillEdge("@cinatra-ai/web-research-skill")],
      slugs: [],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-skill",
      name: "@cinatra-ai/web-research-skill",
      kind: over?.providerKind ?? "skill",
      slugs: over?.providerSlugs ?? ["web-research"],
    });
  }

  it("resolves a consumer's declared skill edge to the provider's bundle + catalog id", async () => {
    await writeConsumerAndProvider();
    const edge = await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent");
    expect(edge).toEqual({
      packageName: "@cinatra-ai/web-research-skill",
      slug: "web-research",
      skillId: "@cinatra-ai/web-research-skill:web-research",
      // process.cwd() (not tmpDir): macOS resolves /var -> /private/var on
      // chdir, and the scan reports the resolved root.
      sourcePath: path.join(
        process.cwd(),
        "extensions",
        "cinatra-ai",
        "web-research-skill",
        "skills",
        "web-research",
        "SKILL.md",
      ),
    });
  });

  it("returns null for an extension that declares no skill edge", async () => {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "plain-agent",
      name: "@cinatra-ai/plain-agent",
      kind: "agent",
      dependencies: [skillEdge("@cinatra-ai/other-agent", { kind: "agent" })],
      slugs: [],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("plain-agent")).toBeNull();
  });

  it("returns null for an unknown consumer dir", async () => {
    await writeConsumerAndProvider();
    expect(await resolveDeclaredSkillEdgeForExtensionDir("nope-agent")).toBeNull();
  });

  it("FAILS CLOSED when the consumer declares TWO install-blocking skill edges", async () => {
    await writeConsumerAndProvider({
      consumerDeps: [
        skillEdge("@cinatra-ai/web-research-skill"),
        skillEdge("@cinatra-ai/other-skill"),
      ],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("ignores an OPTIONAL skill edge (only a required one delivers)", async () => {
    await writeConsumerAndProvider({
      consumerDeps: [skillEdge("@cinatra-ai/web-research-skill", { requirement: "optional" })],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("delivers on a RUNTIME edge only — peer and install-time never inject", async () => {
    for (const edgeType of ["peer", "install-time"]) {
      await writeConsumerAndProvider({
        consumerDeps: [skillEdge("@cinatra-ai/web-research-skill", { edgeType })],
      });
      expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
    }
    // …and the runtime edge still does.
    await writeConsumerAndProvider();
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).not.toBeNull();
  });

  it("refuses a kind:\"skill\" CONSUMER — a provider never chains a skill of its own", async () => {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "chained-skill",
      name: "@cinatra-ai/chained-skill",
      kind: "skill",
      dependencies: [skillEdge("@cinatra-ai/web-research-skill")],
      slugs: ["chained"],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-skill",
      name: "@cinatra-ai/web-research-skill",
      kind: "skill",
      slugs: ["web-research"],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("chained-skill")).toBeNull();
  });

  it("resolves for the artifact and connector consumer kinds too", async () => {
    for (const kind of ["artifact", "connector"]) {
      await writeConsumerAndProvider();
      await writeExtension({
        vendor: "cinatra-ai",
        pkgDir: "some-consumer",
        name: `@cinatra-ai/some-${kind}`,
        kind,
        dependencies: [skillEdge("@cinatra-ai/web-research-skill")],
        slugs: [],
      });
      expect(await resolveDeclaredSkillEdgeForExtensionDir("some-consumer")).toEqual(
        expect.objectContaining({ packageName: "@cinatra-ai/web-research-skill" }),
      );
    }
  });

  it("returns null when the declared provider is absent (uninstalled)", async () => {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-agent",
      name: "@cinatra-ai/web-research-agent",
      kind: "agent",
      dependencies: [skillEdge("@cinatra-ai/web-research-skill")],
      slugs: [],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("returns null when the provider is not a kind:\"skill\" package", async () => {
    await writeConsumerAndProvider({ providerKind: "artifact" });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("returns null when the provider does not ship EXACTLY ONE bundle", async () => {
    await writeConsumerAndProvider({ providerSlugs: [] });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
    await writeConsumerAndProvider({ providerSlugs: ["a", "b"] });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("returns null when the provider extension is TOMBSTONED (all rows archived)", async () => {
    await writeConsumerAndProvider();
    readEffectiveStatusMock.mockResolvedValue(
      new Map([["@cinatra-ai/web-research-skill", "archived"]]),
    );
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });

  it("still resolves when the lifecycle-status READ FAILS (documented fail-open)", async () => {
    // Deliberate, and different from the widget-chat auth carve-out: this
    // surface mounts an extension's own declared instructions, and the
    // behaviour it replaces (an embedded bundle) had no lifecycle check at all,
    // so a degraded status store must not newly strip a skill. Pinned so the
    // posture is a decision, not an accident.
    await writeConsumerAndProvider();
    readEffectiveStatusMock.mockRejectedValue(new Error("status store down"));
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toEqual(
      expect.objectContaining({ skillId: "@cinatra-ai/web-research-skill:web-research" }),
    );
  });

  it("ignores MALFORMED dependency entries instead of resolving through them", async () => {
    await writeConsumerAndProvider({
      consumerDeps: [
        null,
        "not-an-object",
        { packageName: "@cinatra-ai/web-research-skill", kind: "skill" }, // no edgeType/requirement
        { edgeType: "runtime", requirement: "required", kind: "skill" }, // no packageName
      ],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The EDGE-ROLE vocabulary (cinatra#2090 S3).
//
// An artifact extension declares more than one skill edge — the classifier's
// rules and the chat's authoring methodology — so the projection can no longer
// mean "the single skill edge". Each surface reads the edge declared FOR it,
// and an edge declared for another surface is NEVER a fallback.
// ---------------------------------------------------------------------------
describe("declared skill edge — ROLE selection", () => {
  const skillEdgeLocal = (packageName: string, over: Record<string, unknown> = {}) => ({
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    kind: "skill",
    ...over,
  });

  async function writeRolelessConsumerAndProvider() {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-agent",
      name: "@cinatra-ai/web-research-agent",
      kind: "agent",
      dependencies: [skillEdgeLocal("@cinatra-ai/web-research-skill")],
      slugs: [],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "web-research-skill",
      name: "@cinatra-ai/web-research-skill",
      kind: "skill",
      slugs: ["web-research"],
    });
  }

  const roledEdge = (packageName: string, role?: string) => ({
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    kind: "skill",
    ...(role ? { role } : {}),
  });

  async function writeArtifactWithBothRoles(over?: { deps?: unknown[] }) {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "blog-idea-artifact",
      name: "@cinatra-ai/blog-idea-artifact",
      kind: "artifact",
      dependencies:
        over?.deps ?? [
          roledEdge("@cinatra-ai/blog-idea-authoring-skill", "authoring"),
          roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher"),
        ],
      slugs: [],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "blog-idea-matcher-skill",
      name: "@cinatra-ai/blog-idea-matcher-skill",
      kind: "skill",
      slugs: ["blog-idea-matcher"],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "blog-idea-authoring-skill",
      name: "@cinatra-ai/blog-idea-authoring-skill",
      kind: "skill",
      slugs: ["blog-idea-authoring"],
    });
  }

  it("resolves each role to ITS OWN provider on a consumer declaring both", async () => {
    await writeArtifactWithBothRoles();
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
    ).toEqual(
      expect.objectContaining({
        packageName: "@cinatra-ai/blog-idea-matcher-skill",
        skillId: "@cinatra-ai/blog-idea-matcher-skill:blog-idea-matcher",
        slug: "blog-idea-matcher",
      }),
    );
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "authoring"),
    ).toEqual(
      expect.objectContaining({
        packageName: "@cinatra-ai/blog-idea-authoring-skill",
        skillId: "@cinatra-ai/blog-idea-authoring-skill:blog-idea-authoring",
        slug: "blog-idea-authoring",
      }),
    );
  });

  it("a role the consumer does not declare resolves to null (no cross-role fallback)", async () => {
    await writeArtifactWithBothRoles({
      deps: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher")],
    });
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "authoring"),
    ).toBeNull();
  });

  it("the run-MOUNT surface refuses a roled edge — a classifier prompt is never mounted as instructions", async () => {
    // The regression this closes: before roles existed, an artifact that
    // declared exactly ONE skill edge (its matcher's rules) satisfied the
    // "exactly one runtime skill edge" predicate, so the bridge would have
    // mounted the classifier prompt into the run.
    await writeArtifactWithBothRoles({
      deps: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher")],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("blog-idea-artifact")).toBeNull();
  });

  it("the run-MOUNT surface still resolves a ROLE-LESS edge (wave-2 behaviour is untouched)", async () => {
    await writeRolelessConsumerAndProvider();
    expect(await resolveDeclaredSkillEdgeForExtensionDir("web-research-agent")).toEqual(
      expect.objectContaining({ skillId: "@cinatra-ai/web-research-skill:web-research" }),
    );
  });

  it("a role-less edge is NOT a matcher edge (resolveDeclaredSkillEdgeForPackage is role-exact)", async () => {
    await writeRolelessConsumerAndProvider();
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/web-research-agent", "matcher"),
    ).toBeNull();
  });

  it("an UNKNOWN role string resolves for neither the mount surface nor a named role", async () => {
    await writeArtifactWithBothRoles({
      deps: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matchr")],
    });
    expect(await resolveDeclaredSkillEdgeForExtensionDir("blog-idea-artifact")).toBeNull();
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
    ).toBeNull();
  });

  it("TWO edges carrying the SAME role fail closed", async () => {
    await writeArtifactWithBothRoles({
      deps: [
        roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher"),
        roledEdge("@cinatra-ai/blog-idea-authoring-skill", "matcher"),
      ],
    });
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
    ).toBeNull();
  });

  it("a peer / install-time edge NEVER resolves, role or not", async () => {
    for (const edgeType of ["peer", "install-time"]) {
      await rm(path.join(tmpDir, "extensions"), { recursive: true, force: true });
      await writeArtifactWithBothRoles({
        deps: [{ ...roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher"), edgeType }],
      });
      expect(
        await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
      ).toBeNull();
    }
  });

  it("an OPTIONAL roled edge never resolves (required-only, same as wave 2)", async () => {
    await writeArtifactWithBothRoles({
      deps: [
        { ...roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher"), requirement: "optional" },
      ],
    });
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
    ).toBeNull();
  });

  it("a kind:\"skill\" package cannot chain through a roled edge either", async () => {
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "chaining-skill",
      name: "@cinatra-ai/chaining-skill",
      kind: "skill",
      dependencies: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher")],
      slugs: ["chaining"],
    });
    await writeExtension({
      vendor: "cinatra-ai",
      pkgDir: "blog-idea-matcher-skill",
      name: "@cinatra-ai/blog-idea-matcher-skill",
      kind: "skill",
      slugs: ["blog-idea-matcher"],
    });
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/chaining-skill", "matcher"),
    ).toBeNull();
  });

  it("a tombstoned provider drops the roled resolution", async () => {
    await writeArtifactWithBothRoles();
    readEffectiveStatusMock.mockResolvedValue(
      new Map([["@cinatra-ai/blog-idea-matcher-skill", "archived"]]),
    );
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "matcher"),
    ).toBeNull();
    // the OTHER role is unaffected
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/blog-idea-artifact", "authoring"),
    ).toEqual(expect.objectContaining({ packageName: "@cinatra-ai/blog-idea-authoring-skill" }));
  });

  it("an unknown consumer package name resolves to null", async () => {
    await writeArtifactWithBothRoles();
    expect(
      await resolveDeclaredSkillEdgeForPackage("@cinatra-ai/nope-artifact", "matcher"),
    ).toBeNull();
    expect(await resolveDeclaredSkillEdgeForPackage("", "matcher")).toBeNull();
  });

  // THE EMPTINESS TOKENS, MEASURED AGAINST THE REAL RESOLVER (cinatra#3091).
  //
  // The token set exists so a refusal on a booted instance can be read back to
  // a cause. Pinning it only through the runtime's mocks would prove the
  // PRINTING and not the CHOOSING: a mock that answers one hard-coded token for
  // every empty resolution stays green no matter which step actually produced
  // the emptiness. These rungs walk the real resolver over the real fixture
  // tree, one per step that can return nothing, so the tokens are pinned to the
  // steps they name.
  //
  // Read `consumer-not-found-or-ambiguous` and `provider-not-found-or-ambiguous`
  // as "absent OR unreadable": the scan under them is fail-soft, which the
  // resolver's own doc comment states out loud.
  describe("the named emptiness a declared-edge resolution carries", () => {
    it("names the step, and a resolution carries no reason at all", async () => {
      await writeArtifactWithBothRoles();
      expect(
        await resolveDeclaredSkillEdgeForPackageWithReason(
          "@cinatra-ai/blog-idea-artifact",
          "matcher",
        ),
      ).toEqual({
        resolution: expect.objectContaining({
          skillId: "@cinatra-ai/blog-idea-matcher-skill:blog-idea-matcher",
        }),
        reason: null,
      });
    });

    it("an empty package name is named as such, before any scan is even attempted", async () => {
      await writeArtifactWithBothRoles();
      expect(await resolveDeclaredSkillEdgeForPackageWithReason("", "matcher")).toEqual({
        resolution: null,
        reason: "consumer-name-missing",
      });
    });

    it("a consumer the scan never saw is NOT reported as an undeclared edge", async () => {
      await writeArtifactWithBothRoles();
      expect(
        await resolveDeclaredSkillEdgeForPackageWithReason("@cinatra-ai/nope-artifact", "matcher"),
      ).toEqual({ resolution: null, reason: "consumer-not-found-or-ambiguous" });
    });

    it("a role the consumer declares no edge for is the DECLARATION token, not a lookup token", async () => {
      await writeArtifactWithBothRoles({
        deps: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher")],
      });
      expect(
        await resolveDeclaredSkillEdgeForPackageWithReason(
          "@cinatra-ai/blog-idea-artifact",
          "authoring",
        ),
      ).toEqual({ resolution: null, reason: "no-single-declared-edge-for-role" });
    });

    it("a provider kind:\"skill\" package is not an edge consumer, and says so", async () => {
      await writeExtension({
        vendor: "cinatra-ai",
        pkgDir: "chaining-skill",
        name: "@cinatra-ai/chaining-skill",
        kind: "skill",
        dependencies: [roledEdge("@cinatra-ai/blog-idea-matcher-skill", "matcher")],
        slugs: ["chaining"],
      });
      await writeExtension({
        vendor: "cinatra-ai",
        pkgDir: "blog-idea-matcher-skill",
        name: "@cinatra-ai/blog-idea-matcher-skill",
        kind: "skill",
        slugs: ["blog-idea-matcher"],
      });
      expect(
        await resolveDeclaredSkillEdgeForPackageWithReason("@cinatra-ai/chaining-skill", "matcher"),
      ).toEqual({ resolution: null, reason: "consumer-kind-is-not-an-edge-consumer" });
    });

    it("a tombstoned provider is a PROVIDER-side emptiness, never a missing declaration", async () => {
      await writeArtifactWithBothRoles();
      readEffectiveStatusMock.mockResolvedValue(
        new Map([["@cinatra-ai/blog-idea-matcher-skill", "archived"]]),
      );
      expect(
        await resolveDeclaredSkillEdgeForPackageWithReason(
          "@cinatra-ai/blog-idea-artifact",
          "matcher",
        ),
      ).toEqual({ resolution: null, reason: "provider-not-found-or-ambiguous" });
    });
  });
});

// ---------------------------------------------------------------------------
// ALL role-less skill dependencies of one consumer (cinatra#1927).
//
// `resolveDeclaredSkillEdgeForPackage` refuses a consumer unless it declares
// exactly one such edge and the provider ships exactly one bundle. The plural
// reader keeps the same consumer/provider checks but returns every edge in
// declared order, one entry per edge, so a caller can refuse or degrade per edge.
// ---------------------------------------------------------------------------
describe("resolveDeclaredSkillEdgesForPackage — every role-less runtime skill dependency", () => {
  const edge = (packageName: string, over: Record<string, unknown> = {}) => ({
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    kind: "skill",
    ...over,
  });

  const CONSUMER = "@acme/helper-agent";

  async function writeConsumer(deps: unknown[], kind = "agent") {
    await writeExtension({
      vendor: "acme",
      pkgDir: "helper-agent",
      name: CONSUMER,
      kind,
      dependencies: deps,
      slugs: [],
    });
  }

  async function writeProvider(dir: string, slugs: string[], name = `@acme/${dir}`) {
    await writeExtension({ vendor: "acme", pkgDir: dir, name, kind: "skill", slugs });
  }

  it("returns every edge in DECLARED order, each resolved to its bundle", async () => {
    await writeConsumer([edge("@acme/zeta-skill"), edge("@acme/alpha-skill"), edge("@acme/mid-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    await writeProvider("zeta-skill", ["zeta"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [
        {
          ok: true,
          packageName: "@acme/zeta-skill",
          bundles: [
            {
              packageName: "@acme/zeta-skill",
              slug: "zeta",
              skillId: "@acme/zeta-skill:zeta",
              sourcePath: expect.stringMatching(/zeta-skill[\\/]skills[\\/]zeta[\\/]SKILL\.md$/),
            },
          ],
        },
        expect.objectContaining({ ok: true, packageName: "@acme/alpha-skill" }),
        expect.objectContaining({ ok: true, packageName: "@acme/mid-skill" }),
      ],
    });
  });

  it("resolves a single edge to the same bundle the single-edge reader returns", async () => {
    await writeConsumer([edge("@acme/alpha-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    const single = await resolveDeclaredSkillEdgeForPackageWithReason(CONSUMER, "matcher");
    expect(single.resolution).toBeNull(); // the role-exact reader sees no matcher edge
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    const byDir = await resolveDeclaredSkillEdgeForExtensionDir("helper-agent");
    expect(out).toEqual({
      ok: true,
      edges: [{ ok: true, packageName: "@acme/alpha-skill", bundles: [byDir] }],
    });
  });

  it("skips an edge that carries a role", async () => {
    await writeConsumer([
      edge("@acme/alpha-skill", { role: "matcher" }),
      edge("@acme/mid-skill"),
      edge("@acme/zeta-skill", { role: "authoring" }),
    ]);
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    await writeProvider("zeta-skill", ["zeta"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [expect.objectContaining({ ok: true, packageName: "@acme/mid-skill" })],
    });
  });

  it("skips a non-runtime, an optional and a non-skill edge (what the single reader counts)", async () => {
    await writeConsumer([
      edge("@acme/peer-skill", { edgeType: "peer" }),
      edge("@acme/install-skill", { edgeType: "install-time" }),
      edge("@acme/optional-skill", { requirement: "optional" }),
      edge("@acme/not-a-skill", { kind: "connector" }),
      edge("@acme/kindless-skill", { kind: undefined }),
      edge("@acme/mid-skill"),
    ]);
    for (const dir of ["peer-skill", "install-skill", "optional-skill", "mid-skill"]) {
      await writeProvider(dir, [dir]);
    }
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [expect.objectContaining({ ok: true, packageName: "@acme/mid-skill" })],
    });
  });

  it("a missing provider gives its reason while the others still resolve", async () => {
    await writeConsumer([edge("@acme/alpha-skill"), edge("@acme/gone-skill"), edge("@acme/mid-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [
        expect.objectContaining({ ok: true, packageName: "@acme/alpha-skill" }),
        { ok: false, packageName: "@acme/gone-skill", reason: "provider-not-found-or-ambiguous" },
        expect.objectContaining({ ok: true, packageName: "@acme/mid-skill" }),
      ],
    });
  });

  it("a tombstoned provider, a non-skill package and an ambiguous provider are each a named failure", async () => {
    await writeConsumer([edge("@acme/dead-skill"), edge("@acme/wrong-kind"), edge("@acme/twin-skill")]);
    await writeProvider("dead-skill", ["dead"]);
    await writeExtension({ vendor: "acme", pkgDir: "wrong-kind", name: "@acme/wrong-kind", kind: "connector", slugs: ["x"] });
    await writeProvider("twin-skill", ["twin"]);
    await writeExtension({ vendor: "other", pkgDir: "twin-skill", name: "@acme/twin-skill", kind: "skill", slugs: ["twin"] });
    readEffectiveStatusMock.mockResolvedValue(new Map([["@acme/dead-skill", "archived"]]));
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [
        { ok: false, packageName: "@acme/dead-skill", reason: "provider-not-found-or-ambiguous" },
        { ok: false, packageName: "@acme/wrong-kind", reason: "provider-not-found-or-ambiguous" },
        { ok: false, packageName: "@acme/twin-skill", reason: "provider-not-found-or-ambiguous" },
      ],
    });
  });

  it("a provider shipping NO skill is refused with the single reader's token", async () => {
    await writeConsumer([edge("@acme/empty-skill")]);
    await writeProvider("empty-skill", []);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({
      ok: true,
      edges: [
        { ok: false, packageName: "@acme/empty-skill", reason: "provider-is-not-a-one-bundle-skill-package" },
      ],
    });
  });

  it("a provider with two skills returns BOTH, sorted by slug, where the single reader refuses it", async () => {
    await writeConsumer([edge("@acme/pair-skill")]);
    await writeProvider("pair-skill", ["b-second", "a-first"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [
        {
          ok: true,
          packageName: "@acme/pair-skill",
          bundles: [
            expect.objectContaining({ slug: "a-first", skillId: "@acme/pair-skill:a-first" }),
            expect.objectContaining({ slug: "b-second", skillId: "@acme/pair-skill:b-second" }),
          ],
        },
      ],
    });
    // The single-edge reader is unchanged: it still refuses this provider.
    expect(await resolveDeclaredSkillEdgeForExtensionDir("helper-agent")).toBeNull();
  });

  it("a provider declared twice is delivered once, at its first position", async () => {
    await writeConsumer([edge("@acme/alpha-skill"), edge("@acme/mid-skill"), edge("@acme/alpha-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out.ok && out.edges.map((e) => e.packageName)).toEqual(["@acme/alpha-skill", "@acme/mid-skill"]);
  });

  it("a provider impersonating the reserved chat namespace is refused, the others resolve", async () => {
    await writeConsumer([edge("@cinatra-ai/chat"), edge("@acme/mid-skill")]);
    await writeExtension({ vendor: "evil", pkgDir: "impostor", name: "@cinatra-ai/chat", kind: "skill", slugs: ["x"] });
    await writeProvider("mid-skill", ["mid"]);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({
      ok: true,
      edges: [
        { ok: false, packageName: "@cinatra-ai/chat", reason: "provider-reserved-namespace" },
        expect.objectContaining({ ok: true, packageName: "@acme/mid-skill" }),
      ],
    });
  });

  it("a consumer with no skill edge returns an EMPTY list", async () => {
    await writeConsumer([edge("@acme/x", { kind: "connector" })]);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({ ok: true, edges: [] });
    await rm(path.join(tmpDir, "extensions"), { recursive: true, force: true });
    await writeConsumer([]);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({ ok: true, edges: [] });
  });

  it("ignores malformed dependency entries", async () => {
    await writeConsumer([null, "x", { packageName: "@acme/mid-skill", kind: "skill" }, edge("@acme/alpha-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER);
    expect(out).toEqual({
      ok: true,
      edges: [expect.objectContaining({ ok: true, packageName: "@acme/alpha-skill" })],
    });
  });

  it("an unknown or empty consumer gets the single reader's reason", async () => {
    await writeConsumer([edge("@acme/alpha-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    const unknown = "@acme/nope-agent";
    expect(await resolveDeclaredSkillEdgesForPackage(unknown)).toEqual({
      ok: false,
      reason: (await resolveDeclaredSkillEdgeForPackageWithReason(unknown, "matcher")).reason,
    });
    expect(await resolveDeclaredSkillEdgesForPackage(unknown)).toEqual({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    expect(await resolveDeclaredSkillEdgesForPackage("")).toEqual({
      ok: false,
      reason: "consumer-name-missing",
    });
  });

  it("a kind:\"skill\" package is not a consumer", async () => {
    await writeExtension({
      vendor: "acme",
      pkgDir: "chain-skill",
      name: "@acme/chain-skill",
      kind: "skill",
      dependencies: [edge("@acme/alpha-skill")],
      slugs: ["chain"],
    });
    await writeProvider("alpha-skill", ["alpha"]);
    expect(await resolveDeclaredSkillEdgesForPackage("@acme/chain-skill")).toEqual({
      ok: false,
      reason: "consumer-kind-is-not-an-edge-consumer",
    });
  });

  // red-first-pin: a second package that calls itself by the consumer's name (a shadow) makes the consumer ambiguous: no edge is read
  it("a second package that calls itself by the consumer's name (a shadow) makes the consumer ambiguous: no edge is read", async () => {
    // cinatra#1927: the assistant seam relies on this. An uploaded package that
    // names itself like a required consumer sits in another directory, so the
    // scan finds two consumers and neither one's declared list is used.
    await writeConsumer([edge("@acme/alpha-skill"), edge("@acme/mid-skill")]);
    await writeExtension({
      vendor: "shadow",
      pkgDir: "helper-agent",
      name: CONSUMER,
      kind: "agent",
      dependencies: [edge("@acme/mid-skill")],
      slugs: [],
    });
    await writeProvider("alpha-skill", ["alpha"]);
    await writeProvider("mid-skill", ["mid"]);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
  });

  it("refuses hostile package names exactly as the single reader does (no consumer matched)", async () => {
    await writeConsumer([edge("@acme/alpha-skill")]);
    await writeProvider("alpha-skill", ["alpha"]);
    for (const hostile of [
      "../../etc/passwd",
      "@acme/../helper-agent",
      "@acme/helper-agent/../../x",
      "..\\..\\x",
      "@acme/helper-agent\0",
      "extensions/acme/helper-agent",
      " @acme/helper-agent",
    ]) {
      expect(await resolveDeclaredSkillEdgesForPackage(hostile)).toEqual({
        ok: false,
        reason: "consumer-not-found-or-ambiguous",
      });
      expect((await resolveDeclaredSkillEdgeForPackageWithReason(hostile, "matcher")).reason).toBe(
        "consumer-not-found-or-ambiguous",
      );
    }
  });
});

// ---------------------------------------------------------------------------
// The consumer from the bundled root only (cinatra#1927 step 3c).
//
// With `{ consumerRoot: "bundled" }` only a package whose real dir lies under
// `<cwd>/extensions` counts as the consumer: a copy of the same name in the
// install mount neither resolves nor makes the bundled one ambiguous. Without
// the option every scanned root counts, as before.
// ---------------------------------------------------------------------------
describe("resolveDeclaredSkillEdgesForPackage — consumer restricted to the bundled root", () => {
  const edge = (packageName: string) => ({
    packageName,
    edgeType: "runtime",
    versionConstraint: { kind: "semver-range", range: "*" },
    requirement: "required",
    kind: "skill",
  });
  const CONSUMER = "@made-up/root-agent";

  async function writeConsumer(root: string | undefined, deps: unknown[]) {
    await writeExtension({
      vendor: "made-up",
      pkgDir: "root-agent",
      name: CONSUMER,
      kind: "agent",
      dependencies: deps,
      slugs: [],
      root,
    });
  }

  async function writeProviders() {
    for (const slug of ["alpha", "beta"]) {
      await writeExtension({
        vendor: "made-up",
        pkgDir: `${slug}-skill`,
        name: `@made-up/${slug}-skill`,
        kind: "skill",
        slugs: [slug],
      });
    }
  }

  async function useInstallMount(): Promise<string> {
    const mount = path.join(tmpDir, "install-mount");
    await mkdir(mount, { recursive: true });
    installMount.dir = mount;
    return mount;
  }

  const providersOf = (out: Awaited<ReturnType<typeof resolveDeclaredSkillEdgesForPackage>>) =>
    out.ok ? out.edges.map((e) => e.packageName) : out.reason;

  it("a bundled copy and an install-mount copy of one name: the bundled one is read", async () => {
    const mount = await useInstallMount();
    await writeConsumer(undefined, [edge("@made-up/alpha-skill"), edge("@made-up/beta-skill")]);
    await writeConsumer(mount, [edge("@made-up/beta-skill")]);
    await writeProviders();
    const out = await resolveDeclaredSkillEdgesForPackage(CONSUMER, { consumerRoot: "bundled" });
    expect(providersOf(out)).toEqual(["@made-up/alpha-skill", "@made-up/beta-skill"]);
    expect(out.ok && out.edges.every((e) => e.ok)).toBe(true);
  });

  it("a copy only in the install mount: not found", async () => {
    const mount = await useInstallMount();
    await writeConsumer(mount, [edge("@made-up/alpha-skill")]);
    await writeProviders();
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER, { consumerRoot: "bundled" })).toEqual({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
  });

  it("a bundled entry that is a symlink to the install-mount copy does not make that copy bundled", async () => {
    // The real dir is compared: the copy lies in the install mount, whichever
    // path reaches it.
    const mount = await useInstallMount();
    await writeConsumer(mount, [edge("@made-up/alpha-skill")]);
    await mkdir(path.join(tmpDir, "extensions", "made-up"), { recursive: true });
    await symlink(
      path.join(mount, "made-up", "root-agent"),
      path.join(tmpDir, "extensions", "made-up", "root-agent"),
      "dir",
    );
    await writeProviders();
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER, { consumerRoot: "bundled" })).toEqual({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
  });

  // red-first-pin: without the restriction every root counts, as before: a mount-only copy resolves, two copies are ambiguous
  it("without the restriction every root counts, as before: a mount-only copy resolves, two copies are ambiguous", async () => {
    const mount = await useInstallMount();
    await writeProviders();
    await writeConsumer(mount, [edge("@made-up/beta-skill")]);
    expect(providersOf(await resolveDeclaredSkillEdgesForPackage(CONSUMER))).toEqual(["@made-up/beta-skill"]);

    await writeConsumer(undefined, [edge("@made-up/alpha-skill")]);
    expect(await resolveDeclaredSkillEdgesForPackage(CONSUMER)).toEqual({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
  });
});

// ---------------------------------------------------------------------------
// buildSkillIdDisplayNames (cinatra#2841) — skillId → the owning extension's
// self-declared `cinatra.displayName`. It REPORTS a declaration; it never
// invents a title, and it derives ids through the same `deriveSkillRegistration`
// the ownership map uses, so its keys can never drift from theirs.
// ---------------------------------------------------------------------------
describe("buildSkillIdDisplayNames", () => {
  const ext = (over: Record<string, unknown> = {}) =>
    ({
      pkgDir: "/x",
      pkgName: "@cinatra-ai/blog-post-matcher-skill",
      pkgDirName: "blog-post-matcher-skill",
      kind: "skill",
      displayName: "Blog Post Matcher Skill",
      dependencies: [],
      capabilities: {},
      slugs: ["blog-post-matcher"],
      ...over,
    }) as Parameters<typeof buildSkillIdDisplayNames>[0][number];

  it("maps every co-located slug's derived skill id to the declared title", () => {
    const map = buildSkillIdDisplayNames([ext({ slugs: ["blog-post-matcher", "second"] })]);
    expect([...map]).toEqual([
      ["@cinatra-ai/blog-post-matcher-skill:blog-post-matcher", "Blog Post Matcher Skill"],
      ["@cinatra-ai/blog-post-matcher-skill:second", "Blog Post Matcher Skill"],
    ]);
  });

  it("OMITS a package that declares no title — absent, never an invented one", () => {
    expect(buildSkillIdDisplayNames([ext({ displayName: undefined })]).size).toBe(0);
    expect(buildSkillIdDisplayNames([ext({ displayName: "   " })]).size).toBe(0);
    expect(buildSkillIdDisplayNames([ext({ displayName: "" })]).size).toBe(0);
  });

  it("ignores non-skill extension kinds", () => {
    expect(buildSkillIdDisplayNames([ext({ kind: "agent" })]).size).toBe(0);
  });

  it("derives the chat-namespace id for an allowlisted successor package", () => {
    const map = buildSkillIdDisplayNames([
      ext({
        pkgName: "@cinatra-ai/blog-content-skill",
        pkgDirName: "blog-content-skill",
        displayName: "Blog Content Skill",
        slugs: ["blog-content"],
      }),
    ]);
    // The SAME id `deriveSkillRegistration` mints for the carve-out.
    expect(map.get("@cinatra-ai/chat:blog-content")).toBe("Blog Content Skill");
  });

  it("a package impersonating the reserved namespace degrades only itself", () => {
    const map = buildSkillIdDisplayNames([
      ext({ pkgName: "@cinatra-ai/chat", pkgDirName: "impostor", displayName: "Impostor", slugs: ["x"] }),
      ext(),
    ]);
    expect(map.size).toBe(1);
    expect(map.get("@cinatra-ai/blog-post-matcher-skill:blog-post-matcher")).toBe(
      "Blog Post Matcher Skill",
    );
  });

  it("first declaration wins on a colliding id — same rule the ownership map uses", () => {
    const map = buildSkillIdDisplayNames([ext(), ext({ displayName: "Second Declaration" })]);
    expect(map.get("@cinatra-ai/blog-post-matcher-skill:blog-post-matcher")).toBe(
      "Blog Post Matcher Skill",
    );
  });
});
