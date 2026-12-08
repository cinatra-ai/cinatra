import { describe, it, expect } from "vitest";
import { createConnectorExtensionHandler, checkConnectorRealpathMatch } from "../connector-handler";

// Generic-vendor connector policy boundary tests.
//
// Extension management must accept ANY well-formed `@<vendor>/<slug>`
// package whose manifest declares `cinatra.kind: "connector"`, not only
// packages from a single vendor scope and whatever the ending of the name
// (cinatra#5466). The widening must be stricter than a permissive wildcard.
// These tests pin all four guard surfaces:
//   1. the strict scoped-name shape (no uppercase, no nested or dot segment)
//   2. the kind comes from the manifest: a missing or other kind is refused
//   3. package-name↔realpath match + symlink-escape rejection
//   4. the deleted manifest visibility axis stays deleted (cinatra#955)

const baseHandler = createConnectorExtensionHandler();
if (!baseHandler.validate) {
  throw new Error("connector handler must expose validate()");
}
const validate = baseHandler.validate.bind(baseHandler);

describe("validate() reads the kind from the manifest, never from the name ending (cinatra#5466)", () => {
  it("accepts a declared connector whose name ends in another kind, or in no known kind", async () => {
    for (const name of [
      "@example-org/vellith-artifact",
      "@example-org/vellith-skill",
      "@example-org/vellith-agent",
      "@example-org/vellith",
      "@example-org/connector",
    ]) {
      const result = await validate({ name, cinatra: { kind: "connector" } });
      expect({ name, ...result }).toEqual({ name, valid: true, errors: undefined });
    }
  });

  it("refuses a `-connector` name whose manifest declares no kind or another kind", async () => {
    for (const cinatra of [{}, { kind: "artifact" }, { kind: "skill" }, { kind: "agent" }]) {
      const result = await validate({ name: "@example-org/vellith-connector", cinatra });
      expect(result.valid).toBe(false);
      expect(result.errors?.some((e) => e.includes("cinatra.kind"))).toBe(true);
    }
    const noBlock = await validate({ name: "@example-org/vellith-connector" });
    expect(noBlock.valid).toBe(false);
    expect(noBlock.errors?.some((e) => e.includes("cinatra.kind"))).toBe(true);
  });

  it("refuses unscoped / malformed names (no permissive wildcard)", async () => {
    for (const name of [
      "vellith",
      "@/vellith",
      "@-bad/vellith",
      "@Example-Org/Vellith",
      "@example-org/a/b",
      "@example-org/..",
      "@example-org/.vellith",
      "@../vellith",
    ]) {
      const result = await validate({ name, cinatra: { kind: "connector" } });
      expect(result.valid).toBe(false);
      expect(result.errors?.some((e) => e.includes("not a well-formed scoped package name"))).toBe(true);
    }
  });
});

describe("validate() kind gate rejects non-connector packages", () => {
  it("accepts a well-formed generic-vendor connector", async () => {
    const result = await validate({
      name: "@example-vendor/blog-connector",
      cinatra: { kind: "connector" },
    });
    expect(result.valid).toBe(true);
  });

  it("rejects a name-shaped-like-connector package whose kind is agent/skill/artifact", async () => {
    for (const kind of ["agent", "skill", "artifact"]) {
      const result = await validate({
        // The manifest's kind is the only source of the kind.
        name: "@example-vendor/blog-connector",
        cinatra: { kind },
      });
      expect(result.valid).toBe(false);
      expect(result.errors?.some((e) => e.includes("cinatra.kind"))).toBe(true);
    }
  });

  it("rejects cinatra.visibility on PRESENCE — any value, incl. the formerly-legal ones (cinatra#955)", async () => {
    for (const visibility of ["public", "admin", "workspace", null]) {
      const result = await validate({
        name: "@example-vendor/blog-connector",
        cinatra: { kind: "connector", visibility },
      });
      expect(result.valid).toBe(false);
      expect(
        result.errors?.some((e) => e.includes("cinatra.visibility") && e.includes("cinatra/config.json")),
      ).toBe(true);
    }
  });

  it("accepts a connector manifest WITHOUT cinatra.visibility (the only shape post-cutover)", async () => {
    const result = await validate({
      name: "@example-vendor/blog-connector",
      cinatra: { kind: "connector" },
    });
    expect(result.valid).toBe(true);
  });
});

describe("checkConnectorRealpathMatch (package-name↔realpath + symlink escape)", () => {
  const root = "/repo/extensions";

  it("accepts a package whose realpath is <root>/<vendor>/<slug>-connector", () => {
    const r = checkConnectorRealpathMatch({
      packageName: "@example-vendor/blog-connector",
      packageRealpath: "/repo/extensions/example-vendor/blog-connector",
      extensionsRootRealpath: root,
    });
    expect(r.valid).toBe(true);
  });

  it("rejects a package whose realpath points outside the extensions root (symlink escape)", () => {
    const r = checkConnectorRealpathMatch({
      packageName: "@example-vendor/blog-connector",
      packageRealpath: "/tmp/evil/blog-connector",
      extensionsRootRealpath: root,
    });
    expect(r.valid).toBe(false);
  });

  it("rejects a vendor/slug path mismatch (name says example-namespace, path says acme)", () => {
    const r = checkConnectorRealpathMatch({
      packageName: "@example-vendor/blog-connector",
      packageRealpath: "/repo/extensions/acme/blog-connector",
      extensionsRootRealpath: root,
    });
    expect(r.valid).toBe(false);
  });

  it("rejects a slug mismatch (name says blog-connector, path says other-connector)", () => {
    const r = checkConnectorRealpathMatch({
      packageName: "@example-vendor/blog-connector",
      packageRealpath: "/repo/extensions/example-vendor/other-connector",
      extensionsRootRealpath: root,
    });
    expect(r.valid).toBe(false);
  });

  it("accepts a name with no `-connector` ending at its exact path (the kind is the caller's, from the manifest)", () => {
    for (const slug of ["vellith", "vellith-artifact"]) {
      const r = checkConnectorRealpathMatch({
        packageName: `@example-org/${slug}`,
        packageRealpath: `/repo/extensions/example-org/${slug}`,
        extensionsRootRealpath: root,
      });
      expect(r).toEqual({ valid: true });
    }
  });

  it("refuses a name that is not a strict scoped name, even where the path would match", () => {
    for (const [packageName, packageRealpath] of [
      ["@example-org/..", "/repo/extensions"],
      ["@example-org/.", "/repo/extensions/example-org"],
      ["@../extensions", "/repo/extensions"],
      ["@example-org/a/b", "/repo/extensions/example-org/a/b"],
      ["@Example-Org/vellith", "/repo/extensions/Example-Org/vellith"],
      ["example-org/vellith", "/repo/extensions/example-org/vellith"],
    ]) {
      const r = checkConnectorRealpathMatch({ packageName, packageRealpath, extensionsRootRealpath: root });
      expect({ packageName, valid: r.valid }).toEqual({ packageName, valid: false });
    }
  });

  it("refuses a name without a kind ending whose realpath escapes the root or names another directory", () => {
    for (const packageRealpath of [
      "/tmp/evil/vellith",
      "/repo/extensions/example-org/vellith-connector",
      "/repo/extensions/other-org/vellith",
      "/repo/extensions/example-org/vellith/nested",
    ]) {
      const r = checkConnectorRealpathMatch({
        packageName: "@example-org/vellith",
        packageRealpath,
        extensionsRootRealpath: root,
      });
      expect(r.valid).toBe(false);
    }
  });
});
