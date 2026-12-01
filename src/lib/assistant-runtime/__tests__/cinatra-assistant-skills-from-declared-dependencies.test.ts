// The Cinatra assistant's skill list comes from the skill packages its own
// package declares as dependencies (cinatra#1927, step 3b), when core itself
// requires that package. The in-code list stays in core as the fallback.
//
// Rule per case:
//  - the assistant package is not one core requires (not in the host-owned
//    `cinatra.systemExtensions` set; every installation today): the in-code
//    list, the builder's result exactly, no log line, and the resolver is NOT
//    called (no disk scan, no database read) - also when a package that only
//    calls itself by that name is installed;
//  - required, consumer found, every edge resolved, ids in the assistant
//    namespace: the resolved ids in declared order, the first is the system
//    skill;
//  - required but not found: the in-code list, no log line;
//  - required and anything else (a failed edge, no edges, an id outside the
//    namespace, too many ids, a non-consumer kind, a thrown scan): the WHOLE
//    in-code list, never a mix, and one log line naming the cause.
//
// "Required" is set through the real membership function's input: a root
// package.json with `cinatra.systemExtensions`, found from process.cwd(). The
// resolver is mocked with made-up packages; the real tree is not read here.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveDeclaredSkillEdgesForPackage: vi.fn(),
}));

vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgesForPackage: mocks.resolveDeclaredSkillEdgesForPackage,
}));
// The inventory module's store-side siblings (lock/transition helpers) are not
// part of the membership answer; keep their database imports out of the test.
vi.mock("../../../../packages/extensions/src/canonical-store", () => ({
  readInstalledExtensionsByPackageName: vi.fn(),
}));
vi.mock("../../../../packages/extensions/src/lifecycle-primitive", () => ({
  transitionExtensionLifecycle: vi.fn(),
}));
vi.mock("../../../../packages/extensions/src/required-in-prod", () => ({
  readRequiredInProdPackages: vi.fn(() => []),
}));

import { CINATRA_ASSISTANT_SKILL_NAMESPACE } from "../cinatra-assistant-config";
import { BUILTIN_ASSISTANT_ALIAS } from "@/lib/assistant-registry-schema";

type Seam = typeof import("../cinatra-assistant-config");

const NS = CINATRA_ASSISTANT_SKILL_NAMESPACE;

/** A resolved edge of a made-up provider package shipping one bundle. */
function okEdge(provider: string, slug: string, skillId = `${NS}:${slug}`) {
  return {
    ok: true as const,
    packageName: provider,
    bundles: [
      {
        packageName: skillId.split(":")[0]!,
        slug,
        skillId,
        sourcePath: `/made-up/${provider}/skills/${slug}/SKILL.md`,
      },
    ],
  };
}

const FIVE_SLUGS = ["made-up-core", "made-up-two", "made-up-three", "made-up-four", "made-up-five"];
const FIVE_EDGES = FIVE_SLUGS.map((slug) => okEdge(`@made-up/${slug}-skill`, slug));

let warn: ReturnType<typeof vi.spyOn>;
let rootDir: string;
let getCinatraAssistantRuntimeConfig: Seam["getCinatraAssistantRuntimeConfig"];
let buildCinatraAssistantRuntimeConfig: Seam["buildCinatraAssistantRuntimeConfig"];

/**
 * Load a fresh seam whose host root package.json does (or does not) list the
 * assistant package in `cinatra.systemExtensions`; the inventory reads it once
 * at module load, hence the module reset.
 */
async function loadSeam(required: boolean): Promise<void> {
  writeFileSync(
    path.join(rootDir, "package.json"),
    JSON.stringify({
      name: "made-up-host",
      cinatra: {
        systemExtensions: required
          ? ["@made-up/other-extension", BUILTIN_ASSISTANT_ALIAS.packageName]
          : ["@made-up/other-extension"],
      },
    }),
  );
  vi.spyOn(process, "cwd").mockReturnValue(rootDir);
  vi.resetModules();
  const seam: Seam = await import("../cinatra-assistant-config");
  getCinatraAssistantRuntimeConfig = seam.getCinatraAssistantRuntimeConfig;
  buildCinatraAssistantRuntimeConfig = seam.buildCinatraAssistantRuntimeConfig;
}

beforeEach(async () => {
  mocks.resolveDeclaredSkillEdgesForPackage.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  rootDir = mkdtempSync(path.join(tmpdir(), "seam-1927-"));
  await loadSeam(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(rootDir, { recursive: true, force: true });
});

/** The warn lines the seam printed, joined per call. */
function warnLines(): string[] {
  return warn.mock.calls.map((args) => args.map(String).join(" "));
}

describe("getCinatraAssistantRuntimeConfig — only a package core requires may set the list (cinatra#1927 step 3b)", () => {
  // red-first-pin: not required, while a package with the assistant's name declares two of the skills in another order: the in-code config, the resolver is not called
  it("not required, while a package with the assistant's name declares two of the skills in another order: the in-code config, the resolver is not called", async () => {
    await loadSeam(false);
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: true,
      edges: [FIVE_EDGES[4], FIVE_EDGES[1]],
    });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(mocks.resolveDeclaredSkillEdgesForPackage).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  // red-first-pin: not required and not installed: the in-code config, the resolver is not called (no scan, no database read)
  it("not required and not installed: the in-code config, the resolver is not called (no scan, no database read)", async () => {
    await loadSeam(false);
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    const config = await getCinatraAssistantRuntimeConfig();
    expect(JSON.stringify(config)).toBe(JSON.stringify(buildCinatraAssistantRuntimeConfig()));
    expect(mocks.resolveDeclaredSkillEdgesForPackage).not.toHaveBeenCalled();
  });

  it("required, while an uploaded package shadows it (two consumers: the resolver's ambiguous token): the in-code config", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(mocks.resolveDeclaredSkillEdgesForPackage).toHaveBeenCalledTimes(1);
  });
});

describe("getCinatraAssistantRuntimeConfig — skills from the assistant package's declared dependencies (cinatra#1927 step 3b), the package being one core requires", () => {
  it("asks the resolver for the assistant package by the existing constant, the consumer from the bundled root only (step 3c)", async () => {
    // An install-mount or uploaded copy of the same name must not set the list
    // or make the bundled one ambiguous; the resolver applies the restriction.
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    await getCinatraAssistantRuntimeConfig();
    expect(mocks.resolveDeclaredSkillEdgesForPackage).toHaveBeenCalledTimes(1);
    expect(mocks.resolveDeclaredSkillEdgesForPackage).toHaveBeenCalledWith(
      BUILTIN_ASSISTANT_ALIAS.packageName,
      { consumerRoot: "bundled" },
    );
  });

  // red-first-pin: required but not installed: exactly the builder's result and no log line
  it("required but not installed: exactly the builder's result and no log line", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    const config = await getCinatraAssistantRuntimeConfig();
    expect(config).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(JSON.stringify(config)).toBe(JSON.stringify(buildCinatraAssistantRuntimeConfig()));
    expect(warn).not.toHaveBeenCalled();
  });

  it("required and installed with five resolved edges: their ids in declared order, the first is the system skill", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({ ok: true, edges: FIVE_EDGES });
    const config = await getCinatraAssistantRuntimeConfig();
    const expectedIds = FIVE_SLUGS.map((slug) => `${NS}:${slug}`);
    expect(config.skillIds).toEqual(expectedIds);
    expect(config.systemSkillId).toBe(expectedIds[0]);
    // Everything else is what the builder gives: persona, namespace, rounds.
    expect({ ...config, skillIds: [], systemSkillId: "" }).toStrictEqual({
      ...buildCinatraAssistantRuntimeConfig(),
      skillIds: [],
      systemSkillId: "",
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it("an edge that fails: the whole in-code bundle and one log line naming the edge and reason", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: true,
      edges: [
        FIVE_EDGES[0],
        { ok: false, packageName: "@made-up/broken-skill", reason: "provider-not-found-or-ambiguous" },
        FIVE_EDGES[2],
      ],
    });
    const config = await getCinatraAssistantRuntimeConfig();
    expect(config).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnLines()[0]).toContain("@made-up/broken-skill");
    expect(warnLines()[0]).toContain("provider-not-found-or-ambiguous");
  });

  it("no declared skill dependency: the whole in-code bundle and one log line", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({ ok: true, edges: [] });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("an id outside the assistant namespace: the whole in-code bundle and one log line naming it", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: true,
      edges: [FIVE_EDGES[0], okEdge("@made-up/foreign-skill", "foreign", "@made-up/foreign-skill:foreign")],
    });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnLines()[0]).toContain("@made-up/foreign-skill:foreign");
  });

  it("more ids than the size contract allows (7): the whole in-code bundle and one log line", async () => {
    const eight = Array.from({ length: 8 }, (_, i) => okEdge(`@made-up/s${i}-skill`, `made-up-${i}`));
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({ ok: true, edges: eight });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("an installed package of a non-consumer kind: the whole in-code bundle and one log line", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-kind-is-not-an-edge-consumer",
    });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnLines()[0]).toContain("consumer-kind-is-not-an-edge-consumer");
  });

  it("a thrown scan: the whole in-code bundle and one log line naming the error", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockRejectedValue(new Error("made-up scan failure"));
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warnLines()[0]).toContain("made-up scan failure");
  });

  it("a new object per call, in both the resolved and the fallback case", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({ ok: true, edges: FIVE_EDGES });
    const a = await getCinatraAssistantRuntimeConfig();
    const b = await getCinatraAssistantRuntimeConfig();
    expect(a.skillIds).toEqual(FIVE_SLUGS.map((slug) => `${NS}:${slug}`));
    expect(b).toEqual(a);
    expect(b).not.toBe(a);
    expect(b.skillIds).not.toBe(a.skillIds);

    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    const c = await getCinatraAssistantRuntimeConfig();
    const d = await getCinatraAssistantRuntimeConfig();
    expect(d).not.toBe(c);
  });
});
