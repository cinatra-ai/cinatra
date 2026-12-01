// The Cinatra assistant's skill list comes from the skill packages its own
// package declares as dependencies (cinatra#1927, step 3b). Core holds no list
// of them: the seam asks the skills resolver for the assistant package's
// declared skill dependencies and builds the runtime config from them.
//
// Rule per case (the seam's only behaviour change):
//  - consumer found, every edge resolved, ids in the assistant namespace:
//    the resolved ids in declared order, the first one is the system skill;
//  - consumer not found (every installation today): the in-code bundle, the
//    builder's result exactly, no log line;
//  - anything else (a failed edge, no edges, an id outside the namespace, too
//    many ids, a non-consumer kind, a thrown scan): the WHOLE in-code bundle,
//    never a mix, and one log line naming the cause.
//
// The resolver is mocked with made-up packages; the real tree is not read here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveDeclaredSkillEdgesForPackage: vi.fn(),
}));

vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgesForPackage: mocks.resolveDeclaredSkillEdgesForPackage,
}));

import {
  buildCinatraAssistantRuntimeConfig,
  CINATRA_ASSISTANT_SKILL_NAMESPACE,
  getCinatraAssistantRuntimeConfig,
} from "../cinatra-assistant-config";
import { BUILTIN_ASSISTANT_ALIAS } from "@/lib/assistant-registry-schema";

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

beforeEach(() => {
  mocks.resolveDeclaredSkillEdgesForPackage.mockReset();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
});

/** The warn lines the seam printed, joined per call. */
function warnLines(): string[] {
  return warn.mock.calls.map((args) => args.map(String).join(" "));
}

describe("getCinatraAssistantRuntimeConfig — skills from the assistant package's declared dependencies (cinatra#1927 step 3b)", () => {
  it("asks the resolver for the assistant package by the existing constant", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    await getCinatraAssistantRuntimeConfig();
    expect(mocks.resolveDeclaredSkillEdgesForPackage).toHaveBeenCalledTimes(1);
    expect(mocks.resolveDeclaredSkillEdgesForPackage).toHaveBeenCalledWith(
      BUILTIN_ASSISTANT_ALIAS.packageName,
    );
  });

  // red-first-pin: not installed: exactly the builder's result and no log line
  it("not installed: exactly the builder's result and no log line", async () => {
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    const config = await getCinatraAssistantRuntimeConfig();
    expect(config).toStrictEqual(buildCinatraAssistantRuntimeConfig());
    expect(JSON.stringify(config)).toBe(JSON.stringify(buildCinatraAssistantRuntimeConfig()));
    expect(warn).not.toHaveBeenCalled();
  });

  it("installed with five resolved edges: their ids in declared order, the first is the system skill", async () => {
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

  // red-first-pin: an ambiguous consumer: the whole in-code bundle (the resolver's token joins it with not-found)
  it("an ambiguous consumer: the whole in-code bundle (the resolver's token joins it with not-found)", async () => {
    // The resolver returns ONE token for "not found" and "ambiguous"; the seam
    // cannot tell them apart without a resolver change, so both give the
    // in-code bundle and neither logs (not-found is every installation today).
    mocks.resolveDeclaredSkillEdgesForPackage.mockResolvedValue({
      ok: false,
      reason: "consumer-not-found-or-ambiguous",
    });
    expect(await getCinatraAssistantRuntimeConfig()).toStrictEqual(buildCinatraAssistantRuntimeConfig());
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
