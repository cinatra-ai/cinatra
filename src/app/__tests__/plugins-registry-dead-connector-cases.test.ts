// cinatra#4519. Two connector branches of the plugins registry could not change
// what a request got and were removed. One loaded a settings-page module that
// its connector no longer ships, so it answered the same as the default branch.
// The other sat behind a redirect that the `[apiSlug]` route makes before it
// calls the registry. Both connectors are served by the generic connector
// setup route.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(resolve(__dirname, "../plugins-registry.tsx"), "utf8");

describe("plugins registry: the dead connector branches stay removed", () => {
  it.each(["apollo", "drupal"])("has no switch case for %s", (slug) => {
    expect(source).not.toContain(`case "${slug}"`);
  });

  it.each(["apollo-connector", "drupal-mcp-connector"])("does not name %s", (name) => {
    expect(source).not.toContain(name);
  });
});
