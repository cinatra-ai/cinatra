// Shared agent-binding validator (cinatra#151 Stage 5) — fail-closed pins.
//
// The validator is the SINGLE gatekeeper for the `cinatra.fieldRenderers` /
// `cinatra.roles` manifest metadata on BOTH consumption paths (build-time
// generation -> byte-pinned exempt data; runtime collector -> skip-warn).
// These tests pin that nothing malformed can pass it.

import { describe, it, expect } from "vitest";
import {
  KNOWN_FIELD_RENDERER_KINDS,
  BINDING_ID_RE,
  MAX_PARAMS_JSON_BYTES,
  validateFieldRendererDeclarations,
  mergeFieldRendererBindings,
  mergeRoleDeclarations,
} from "../agent-binding-kinds.mjs";
import * as bindingKinds from "../agent-binding-kinds.mjs";

const PKG = "@cinatra-ai/some-agent";
const VALID = { id: `${PKG}:thing`, kind: "campaign-recipients-review", priority: 90 };

describe("validateFieldRendererDeclarations", () => {
  it("accepts a minimal valid entry and normalizes it", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [VALID]);
    expect(errors).toEqual([]);
    expect(entries).toEqual([
      { id: `${PKG}:thing`, kind: "campaign-recipients-review", priority: 90, declaredBy: PKG },
    ]);
  });

  it("accepts optional midRunHitl / a2uiTranslator / params", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [
      {
        ...VALID,
        midRunHitl: true,
        a2uiTranslator: "plinth-output",
        params: { target: "@cinatra-ai/other-agent" },
      },
    ]);
    expect(errors).toEqual([]);
    expect(entries[0]).toMatchObject({
      midRunHitl: true,
      a2uiTranslator: "plinth-output",
      params: { target: "@cinatra-ai/other-agent" },
    });
  });

  it("accepts an optional migrated-component declaration and normalizes it (cinatra#1625 S8)", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [
      { ...VALID, component: { entry: "./field-renderer", propsApiVersion: 2 } },
    ]);
    expect(errors).toEqual([]);
    expect(entries[0]).toMatchObject({
      component: { entry: "./field-renderer", propsApiVersion: 2 },
    });
  });

  it("accepts a component with no propsApiVersion (defaulted downstream by the generator)", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [
      { ...VALID, component: { entry: "src/renderers/thing" } },
    ]);
    expect(errors).toEqual([]);
    expect(entries[0].component).toEqual({ entry: "src/renderers/thing" });
  });

  it("omits component from the normalized entry when not declared", () => {
    const { entries } = validateFieldRendererDeclarations(PKG, [VALID]);
    expect("component" in entries[0]).toBe(false);
  });

  it("rejects non-array declarations", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, {});
    expect(entries).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  it.each([
    [{ ...VALID, id: "not-a-namespaced-id" }, /id must match/],
    [{ ...VALID, id: "@scope/pkg" }, /id must match/],
    [{ ...VALID, kind: "no-such-kind" }, /unknown kind/],
    [{ ...VALID, kind: undefined }, /unknown kind/],
    [{ ...VALID, priority: 0 }, /priority must be an integer/],
    [{ ...VALID, priority: 101 }, /priority must be an integer/],
    [{ ...VALID, priority: 9.5 }, /priority must be an integer/],
    [{ ...VALID, priority: undefined }, /priority must be an integer/],
    [{ ...VALID, midRunHitl: "yes" }, /midRunHitl must be a boolean/],
    [{ ...VALID, a2uiTranslator: 7 }, /a2uiTranslator must be a non-empty string/],
    [{ ...VALID, a2uiTranslator: "" }, /a2uiTranslator must be a non-empty string/],
    [{ ...VALID, params: [1, 2] }, /params must be a plain object/],
    [{ ...VALID, params: { big: "x".repeat(MAX_PARAMS_JSON_BYTES + 1) } }, /params must serialize/],
    [{ ...VALID, somethingElse: 1 }, /unknown key/],
    [{ ...VALID, component: "./field-renderer" }, /component must be a plain object/],
    [{ ...VALID, component: { entry: "/abs/path" } }, /component\.entry must be a package-relative subpath/],
    [{ ...VALID, component: { entry: "../escape" } }, /component\.entry must be a package-relative subpath/],
    [{ ...VALID, component: { entry: 42 } }, /component\.entry must be a package-relative subpath/],
    [{ ...VALID, component: { entry: "./ok", propsApiVersion: 0 } }, /component\.propsApiVersion must be a positive integer/],
    [{ ...VALID, component: { entry: "./ok", nope: 1 } }, /component has unknown key/],
    ["not-an-object", /entry must be an object/],
  ])("rejects invalid entry %#", (entry, message) => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [entry]);
    expect(entries).toEqual([]);
    expect(errors.join("\n")).toMatch(message);
  });

  it("keeps an installed package's entry of an unknown kind only when asked, with a warning (cinatra#5849)", () => {
    // red-first-expect: expected [] to have a length of 1 but got +0
    const entry = { ...VALID, kind: "made-up-kind" };
    const kept = validateFieldRendererDeclarations(PKG, [entry], { keepUnknownKind: true });
    expect(kept.entries).toHaveLength(1);
    expect(kept.entries[0]).toMatchObject({ id: VALID.id, kind: "made-up-kind" });
    expect(kept.errors).toEqual([]);
    expect(kept.warnings.join("\n")).toMatch(/unknown kind "made-up-kind"/);
    // The generator's call passes no option: the same entry is still refused.
    const refused = validateFieldRendererDeclarations(PKG, [entry]);
    expect(refused.entries).toEqual([]);
    expect(refused.errors.join("\n")).toMatch(/unknown kind/);
    // A missing or empty kind is refused either way.
    for (const kind of [undefined, ""]) {
      const r = validateFieldRendererDeclarations(PKG, [{ ...VALID, kind }], { keepUnknownKind: true });
      expect(r.entries).toEqual([]);
    }
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])(
    "keeps a kind named like an inherited property (%s) as an unknown kind, unchanged",
    (kind) => {
      const r = validateFieldRendererDeclarations(PKG, [{ ...VALID, kind }], { keepUnknownKind: true });
      expect(r.errors).toEqual([]);
      expect(r.entries.map((e) => e.kind)).toEqual([kind]);
      expect(r.warnings).toHaveLength(1);
    },
  );

  it("an unknown kind refused by a later check is only refused, never also kept (cinatra#5849)", () => {
    // red-first-expect: to match /priority must be an integer/
    const r = validateFieldRendererDeclarations(PKG, [{ ...VALID, kind: "made-up-kind", priority: 0 }], { keepUnknownKind: true });
    expect(r.entries).toEqual([]);
    expect(r.errors.join("\n")).toMatch(/priority must be an integer/);
    expect(r.warnings).toEqual([]);
  });

  it("validates entries independently (one bad entry does not drop the good one)", () => {
    const { entries, errors } = validateFieldRendererDeclarations(PKG, [
      VALID,
      { ...VALID, kind: "nope" },
    ]);
    expect(entries).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  it("the kind vocabulary is sorted and non-empty (deterministic emission)", () => {
    expect(KNOWN_FIELD_RENDERER_KINDS.length).toBeGreaterThan(0);
    expect([...KNOWN_FIELD_RENDERER_KINDS]).toEqual([...KNOWN_FIELD_RENDERER_KINDS].sort());
  });

  it("BINDING_ID_RE accepts canonical ids and rejects path-ish strings", () => {
    expect(BINDING_ID_RE.test("@cinatra-ai/email-outreach-agent:cta")).toBe(true);
    expect(BINDING_ID_RE.test("extensions/cinatra-ai/x")).toBe(false);
    expect(BINDING_ID_RE.test("@scope/pkg:sub:extra")).toBe(false);
  });
});

describe("mergeFieldRendererBindings (cross-declaration rules)", () => {
  const entryA = { ...VALID, declaredBy: "@cinatra-ai/a-agent" };

  it("dedupes DEEP-EQUAL duplicate ids, keeping the first declarer", () => {
    const dup = { ...VALID, declaredBy: "@cinatra-ai/b-agent" };
    const { merged, errors } = mergeFieldRendererBindings([entryA, dup]);
    expect(errors).toEqual([]);
    expect(merged).toHaveLength(1);
    expect(merged[0].declaredBy).toBe("@cinatra-ai/a-agent");
  });

  it("FAILS on divergent duplicate ids, naming both declarers", () => {
    const conflicting = { ...VALID, priority: 50, declaredBy: "@cinatra-ai/b-agent" };
    const { errors } = mergeFieldRendererBindings([entryA, conflicting]);
    expect(errors.join("\n")).toMatch(/conflicting fieldRenderers declarations/);
    expect(errors.join("\n")).toMatch(/@cinatra-ai\/a-agent/);
    expect(errors.join("\n")).toMatch(/@cinatra-ai\/b-agent/);
  });

  it("params divergence is a conflict too", () => {
    const a = { ...VALID, params: { t: "x" }, declaredBy: "a" };
    const b = { ...VALID, params: { t: "y" }, declaredBy: "b" };
    const { errors } = mergeFieldRendererBindings([a, b]);
    expect(errors).toHaveLength(1);
  });

  it("component divergence is a conflict too (fail-closed, cinatra#1625 S8)", () => {
    const a = { ...VALID, component: { entry: "./a" }, declaredBy: "a" };
    const b = { ...VALID, component: { entry: "./b" }, declaredBy: "b" };
    const { errors } = mergeFieldRendererBindings([a, b]);
    expect(errors).toHaveLength(1);
    // one declaring a component and the other not is ALSO a conflict
    const { errors: e2 } = mergeFieldRendererBindings([
      { ...VALID, component: { entry: "./a" }, declaredBy: "a" },
      { ...VALID, declaredBy: "b" },
    ]);
    expect(e2).toHaveLength(1);
  });

  it("sorts the merged output by id (deterministic emission)", () => {
    const z = { ...VALID, id: "@cinatra-ai/z-agent:thing", declaredBy: "z" };
    const a = { ...VALID, id: "@cinatra-ai/a-agent:thing", declaredBy: "a" };
    const { merged } = mergeFieldRendererBindings([z, a]);
    expect(merged.map((e) => e.id)).toEqual([
      "@cinatra-ai/a-agent:thing",
      "@cinatra-ai/z-agent:thing",
    ]);
  });
});

describe("mergeRoleDeclarations", () => {
  it("merges unique role claims into a sorted map", () => {
    const { roles, errors } = mergeRoleDeclarations([
      { packageName: "@cinatra-ai/planner-agent", roles: ["agent-planner"] },
      { packageName: "@cinatra-ai/author-agent", roles: ["agent-author"] },
    ]);
    expect(errors).toEqual([]);
    expect(Object.keys(roles)).toEqual(["agent-author", "agent-planner"]);
    expect(roles["agent-planner"]).toBe("@cinatra-ai/planner-agent");
  });

  it("FAILS when two packages claim the same role (global uniqueness)", () => {
    const { errors } = mergeRoleDeclarations([
      { packageName: "@cinatra-ai/a-agent", roles: ["agent-author"] },
      { packageName: "@cinatra-ai/b-agent", roles: ["agent-author"] },
    ]);
    expect(errors.join("\n")).toMatch(/claimed by BOTH/);
  });

  it("tolerates the same package claiming a role twice (idempotent)", () => {
    const { roles, errors } = mergeRoleDeclarations([
      { packageName: "@cinatra-ai/a-agent", roles: ["agent-author", "agent-author"] },
    ]);
    expect(errors).toEqual([]);
    expect(roles["agent-author"]).toBe("@cinatra-ai/a-agent");
  });

  it("rejects malformed role names and non-array declarations", () => {
    const { errors } = mergeRoleDeclarations([
      { packageName: "p1", roles: "agent-author" },
      { packageName: "p2", roles: ["Bad Role!"] },
    ]);
    expect(errors).toHaveLength(2);
  });
});

// cinatra#4849: the type that twins a core dashboard record is found through
// the `artifact-dashboard-twin` ROLE (one claimant, like every role), never
// through the dashboard representation form, which any number of packs may
// accept.
describe("resolveRoleArtifactTypes + the artifact-dashboard-twin role", () => {
  const resolve = (bindings, types) => {
    expect(typeof bindingKinds.resolveRoleArtifactTypes).toBe("function");
    return bindingKinds.resolveRoleArtifactTypes(bindings, types);
  };
  const BOARD = "@example-org/board-artifact";
  const PANEL = "@example-org/panel-artifact";
  const TYPES = {
    [BOARD]: [{ type: `${BOARD}:board`, claim: "dedicated" }],
    // A second pack that ACCEPTS the dashboard form, without the role.
    [PANEL]: [{ type: `${PANEL}:panel`, claim: "dedicated" }],
  };

  it("maps the role to the one type its claimant owns; a second form-accepting pack without the role generates fine", () => {
    const { roles, errors } = mergeRoleDeclarations([
      { packageName: BOARD, roles: ["artifact-dashboard-twin"] },
      { packageName: PANEL, roles: undefined },
    ]);
    expect(errors).toEqual([]);
    expect(resolve(roles, TYPES)).toEqual({
      types: { "artifact-dashboard-twin": `${BOARD}:board` },
      errors: [],
    });
  });

  it("FAILS when two packs claim the artifact-dashboard-twin role", () => {
    const { errors } = mergeRoleDeclarations([
      { packageName: BOARD, roles: ["artifact-dashboard-twin"] },
      { packageName: PANEL, roles: ["artifact-dashboard-twin"] },
    ]);
    expect(errors.join("\n")).toMatch(
      /role "artifact-dashboard-twin" claimed by BOTH @example-org\/board-artifact and @example-org\/panel-artifact/,
    );
  });

  it("gives no type to a claimant that owns none or several (foreign claims do not count)", () => {
    // A role core reads a type from FAILS generation instead; any other role
    // simply has no entry.
    const result = resolve(
      { "artifact-dashboard-twin": BOARD, "artifact-other": PANEL },
      {
        [BOARD]: [{ type: "@example-org/other-artifact:thing", claim: "dedicated" }],
        [PANEL]: [
          { type: `${PANEL}:a`, claim: "dedicated" },
          { type: `${PANEL}:b`, claim: "dedicated" },
        ],
      },
    );
    expect(result.types).toEqual({});
    expect(result.errors).toEqual([
      'role "artifact-dashboard-twin" is claimed by @example-org/board-artifact, which owns 0 ' +
        "object types (a role that carries a type must resolve to exactly one)",
    ]);
  });

  it("FAILS generation when the type-bearing role's claimant owns two types, naming role, pack and count", () => {
    const { types, errors } = resolve(
      { "artifact-dashboard-twin": PANEL },
      {
        [PANEL]: [
          { type: `${PANEL}:a`, claim: "dedicated" },
          { type: `${PANEL}:b`, claim: "dedicated" },
        ],
      },
    );
    expect(types).toEqual({});
    expect(errors.join("\n")).toMatch(
      /role "artifact-dashboard-twin" is claimed by @example-org\/panel-artifact, which owns 2 object types/,
    );
  });

  it("FAILS generation when the type-bearing role's claimant owns no type", () => {
    const { types, errors } = resolve({ "artifact-dashboard-twin": BOARD }, { [BOARD]: [] });
    expect(types).toEqual({});
    expect(errors.join("\n")).toMatch(
      /role "artifact-dashboard-twin" is claimed by @example-org\/board-artifact, which owns 0 object types/,
    );
  });

  it("still generates for a role that carries no type, claimed by a pack with two types", () => {
    expect(
      resolve(
        { "artifact-other": PANEL },
        {
          [PANEL]: [
            { type: `${PANEL}:a`, claim: "dedicated" },
            { type: `${PANEL}:b`, claim: "dedicated" },
          ],
        },
      ),
    ).toEqual({ types: {}, errors: [] });
  });

  it("still generates when no pack claims the type-bearing role (a presence-degraded universe)", () => {
    expect(resolve({}, {})).toEqual({ types: {}, errors: [] });
  });
});

// cinatra#5378: an agent declares in its own manifest that it reviews a newly
// created agent. Proven with made-up agents of scope example-org only.
describe("mergeNewAgentReviewDeclarations (cinatra.newAgentReview)", () => {
  const merge = (decls) => {
    expect(bindingKinds.mergeNewAgentReviewDeclarations).toBeTypeOf("function");
    return bindingKinds.mergeNewAgentReviewDeclarations(decls);
  };
  const STYLE = "@example-org/style-check-agent";
  const COST = "@example-org/cost-check-agent";

  it("lists a declared agent with its lane and its one-step flag", () => {
    expect(
      merge([{ packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check", skipOneStepFlow: true } }]),
    ).toEqual({
      reviewers: [{ lane: "style-check", packageName: STYLE, skipOneStepFlow: true }],
      errors: [],
    });
  });

  it("reads an absent skipOneStepFlow as false", () => {
    expect(
      merge([{ packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check" } }]).reviewers,
    ).toEqual([{ lane: "style-check", packageName: STYLE, skipOneStepFlow: false }]);
  });

  it("lists two declaring agents, both, sorted by lane whatever the input order", () => {
    const decls = [
      { packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check" } },
      { packageName: COST, kind: "agent", newAgentReview: { lane: "cost-check", skipOneStepFlow: true } },
    ];
    const expected = [
      { lane: "cost-check", packageName: COST, skipOneStepFlow: true },
      { lane: "style-check", packageName: STYLE, skipOneStepFlow: false },
    ];
    expect(merge(decls)).toEqual({ reviewers: expected, errors: [] });
    expect(merge([...decls].reverse())).toEqual({ reviewers: expected, errors: [] });
  });

  it("gives an empty list when no package declares it", () => {
    expect(merge([])).toEqual({ reviewers: [], errors: [] });
    expect(merge([{ packageName: STYLE, kind: "agent", newAgentReview: undefined }])).toEqual({
      reviewers: [],
      errors: [],
    });
  });

  it.each([
    ["not an object", "style-check", /cinatra\.newAgentReview: must be an object/],
    ["null", null, /cinatra\.newAgentReview: must be an object/],
    ["an array", [{ lane: "style-check" }], /cinatra\.newAgentReview: must be an object/],
    ["no lane", {}, /lane must be kebab-case/],
    ["a lane with capitals", { lane: "Style-Check" }, /lane must be kebab-case/],
    ["a lane that is a package name", { lane: "@example-org/style-check-agent" }, /lane must be kebab-case/],
    ["a lane of 65 characters", { lane: `a${"b".repeat(64)}` }, /lane must be kebab-case/],
    ["a non-boolean skipOneStepFlow", { lane: "style-check", skipOneStepFlow: "yes" }, /skipOneStepFlow must be a boolean/],
    ["an unknown key", { lane: "style-check", order: 1 }, /unknown key\(s\) order/],
  ])("refuses a malformed declaration: %s", (_label, newAgentReview, message) => {
    const { reviewers, errors } = merge([{ packageName: STYLE, kind: "agent", newAgentReview }]);
    expect(reviewers).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${STYLE} cinatra.newAgentReview`);
    expect(errors[0]).toMatch(message);
  });

  it.each(["connector", "artifact", "skill", undefined])(
    "refuses the declaration on a package of kind %s",
    (kind) => {
      const { reviewers, errors } = merge([
        { packageName: "@example-org/style-check-thing", kind, newAgentReview: { lane: "style-check" } },
      ]);
      expect(reviewers).toEqual([]);
      expect(errors.join("\n")).toMatch(/only a package of kind "agent" may declare it/);
    },
  );

  it("refuses one lane declared by two agents, naming both", () => {
    const { errors } = merge([
      { packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check" } },
      { packageName: COST, kind: "agent", newAgentReview: { lane: "style-check" } },
    ]);
    expect(errors.join("\n")).toMatch(
      /lane "style-check" declared by BOTH @example-org\/style-check-agent and @example-org\/cost-check-agent/,
    );
  });
});

// cinatra#6305: a reviewer agent's declaration names the kinds of new package
// it reviews. Proven with made-up agents of scope example-org only.
describe("mergeNewAgentReviewDeclarations: the kinds a reviewer reviews (cinatra#6305)", () => {
  const merge = (decls) => {
    expect(bindingKinds.mergeNewAgentReviewDeclarations).toBeTypeOf("function");
    return bindingKinds.mergeNewAgentReviewDeclarations(decls);
  };
  const STYLE = "@example-org/style-check-agent";

  it("names agent, artifact and skill as the kinds, in that order", () => {
    expect(bindingKinds.CREATION_REVIEW_KINDS).toEqual(["agent", "artifact", "skill"]);
  });

  it("lists a declared agent with the kinds it reviews", () => {
    expect(
      merge([{ packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check", kinds: ["artifact", "skill"] } }]),
    ).toEqual({
      reviewers: [{ lane: "style-check", packageName: STYLE, skipOneStepFlow: false, kinds: ["artifact", "skill"] }],
      errors: [],
    });
  });

  it("writes the kinds in their canonical order whatever the declared order", () => {
    const { reviewers, errors } = merge([
      { packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check", kinds: ["skill", "agent", "artifact"] } },
    ]);
    expect(errors).toEqual([]);
    expect(reviewers[0].kinds).toEqual(["agent", "artifact", "skill"]);
  });

  it("leaves kinds out when the declaration states none (agent only, as before)", () => {
    const { reviewers } = merge([{ packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check" } }]);
    expect(reviewers).toEqual([{ lane: "style-check", packageName: STYLE, skipOneStepFlow: false }]);
    expect(Object.keys(reviewers[0])).not.toContain("kinds");
  });

  it.each([
    ["not an array", "artifact", /kinds must be a non-empty array/],
    ["an empty array", [], /kinds must be a non-empty array/],
    ["null", null, /kinds must be a non-empty array/],
    ["an unknown kind", ["connector"], /kinds names "connector", which is not one of "agent", "artifact", "skill"/],
    ["a kind that is not a string", [1], /kinds names 1, which is not one of/],
    ["a kind named twice", ["skill", "skill"], /kinds names "skill" more than once/],
  ])("refuses a malformed kinds: %s", (_label, kinds, message) => {
    const { reviewers, errors } = merge([
      { packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check", kinds } },
    ]);
    expect(reviewers).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`${STYLE} cinatra.newAgentReview`);
    expect(errors[0]).toMatch(message);
  });

  it("still refuses one lane declared by two agents when their kinds differ", () => {
    const { errors } = merge([
      { packageName: STYLE, kind: "agent", newAgentReview: { lane: "style-check", kinds: ["agent"] } },
      { packageName: "@example-org/cost-check-agent", kind: "agent", newAgentReview: { lane: "style-check", kinds: ["skill"] } },
    ]);
    expect(errors.join("\n")).toMatch(/lane "style-check" declared by BOTH/);
  });
});
