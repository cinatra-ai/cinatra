import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { resolveExtensionRole, requireExtensionRole } from "@/lib/extension-roles";
import { GENERATED_AGENT_ROLE_BINDINGS } from "@/lib/generated/agent-bindings";

/** The string members of the type `OptionalExtensionRole`: the roles that core names. */
function namedRoles(): string[] {
  const text = readFileSync(new URL("../extension-roles.ts", import.meta.url), "utf8");
  const source = ts.createSourceFile("extension-roles.ts", text, ts.ScriptTarget.Latest);
  const type = source.statements.filter(ts.isTypeAliasDeclaration).find((t) => t.name.text === "OptionalExtensionRole")?.type;
  if (!type || !ts.isUnionTypeNode(type)) throw new Error("OptionalExtensionRole is no union type");
  return type.types.map((t) => {
    if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) return t.literal.text;
    throw new Error("OptionalExtensionRole has a member that is no string");
  });
}

// Optional-surface role resolution pins (cinatra#151 Stage 6). The committed
// generated bindings are the FULL-universe emission, so the present-case pins
// hold wherever this suite runs; absence is pinned through a role name no
// extension claims.
describe("extension-roles — optional-surface role resolution", () => {
  it("resolves each Stage-6 role to its single manifest claimant (committed full-universe bindings)", () => {
    expect(resolveExtensionRole("artifact-blog-post-body")).toBe("@cinatra-ai/blog-post-artifact");
    // Core names neither of these two, so they are read in the bindings themselves.
    expect(GENERATED_AGENT_ROLE_BINDINGS["artifact-blog-idea-summary"]).toBe("@cinatra-ai/blog-idea-artifact");
    expect(GENERATED_AGENT_ROLE_BINDINGS["artifact-blog-image"]).toBe("@cinatra-ai/blog-image-artifact");
  });

  // Extensions still claim both roles, so the generated bindings hold them. No code in core asks
  // for them, so core does not name them (cinatra#8164).
  it.each(["artifact-blog-idea-summary", "artifact-blog-image"])("core does not name the role %s, which it never asks for", (role) => {
    expect(namedRoles()).not.toContain(role);
  });

  it("returns undefined for an unclaimed role (the NORMAL reduced-universe state)", () => {
    // `blog-operator-dashboard` is host-neutral vocabulary whose optional
    // claimant was retired with the archived workflow dev-extensions — a
    // well-typed role with no present claimant, so it resolves like any
    // reduced-universe absence.
    expect(resolveExtensionRole("blog-operator-dashboard")).toBeUndefined();
    expect(
      resolveExtensionRole("artifact-fixture-unclaimed" as Parameters<typeof resolveExtensionRole>[0]),
    ).toBeUndefined();
  });

  it("requireExtensionRole fails LOUD and descriptive on absence", () => {
    expect(() =>
      requireExtensionRole("artifact-fixture-unclaimed" as Parameters<typeof requireExtensionRole>[0]),
    ).toThrowError(/no present extension claims the role "artifact-fixture-unclaimed"/);
    expect(() =>
      requireExtensionRole("artifact-fixture-unclaimed" as Parameters<typeof requireExtensionRole>[0]),
    ).toThrowError(/generate-extension-manifest\.mjs/);
  });
});
