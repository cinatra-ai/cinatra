// isValidPackageName() checks the scoped npm shape @<scope>/<slug> only; the
// kind is the one the manifest declares (cinatra#5466). It must accept any
// scope and any ending, and reject bare names without a scope and names with
// uppercase or other shape violations.

import { describe, it, expect } from "vitest";

import { isValidPackageName } from "../author-draft";

// red-first-pin: accepts standard @cinatra-ai/<slug>-<kind> across all kinds
// red-first-pin: accepts non-cinatra-ai connector scopes under generic-vendor policy
// red-first-pin: accepts the vendored exact-name allowlist
// red-first-pin: rejects bare names without a scope
// red-first-pin: rejects shape violations the existing regex already caught (uppercase, dot)
describe("isValidPackageName — scoped shape, any ending", () => {
  it("accepts standard @cinatra-ai/<slug>-<kind> across all kinds", () => {
    expect(isValidPackageName("@cinatra-ai/example-agent")).toBe(true);
    expect(isValidPackageName("@cinatra-ai/example-connector")).toBe(true);
    expect(isValidPackageName("@cinatra-ai/example-artifact")).toBe(true);
    expect(isValidPackageName("@cinatra-ai/example-skill")).toBe(true);
    // Accept plural -skills directory-suffix variant too.
    expect(isValidPackageName("@cinatra-ai/example-skills")).toBe(true);
  });

  it("accepts non-cinatra-ai connector scopes under generic-vendor policy", () => {
    expect(isValidPackageName("@example-vendor/blog-connector")).toBe(true);
    expect(isValidPackageName("@acme/widget-connector")).toBe(true);
  });

  it("accepts the vendored exact-name allowlist", () => {
    expect(isValidPackageName("@anthropics/skills")).toBe(true);
  });

  it("accepts a made-up @<scope>/<slug> whose name has no known ending", () => {
    expect(isValidPackageName("@example-org/vellith")).toBe(true);
    expect(isValidPackageName("@cinatra-ai/no-suffix")).toBe(true);
    expect(isValidPackageName("@otherscope/skills")).toBe(true);
  });

  it("rejects bare names without a scope", () => {
    expect(isValidPackageName("example-agent")).toBe(false);
    expect(isValidPackageName("@/example-agent")).toBe(false);
  });

  it("rejects shape violations the existing regex already caught (uppercase, dot)", () => {
    // The widened regex inherits the original shape constraints. A leading
    // dash in the slug is technically allowed by [a-z0-9-]+; the
    // dir-basename match catches mis-shaped names on disk.
    expect(isValidPackageName("@cinatra-ai/Example-agent")).toBe(false);
    expect(isValidPackageName("@cinatra-ai/example.agent")).toBe(false);
  });
});
