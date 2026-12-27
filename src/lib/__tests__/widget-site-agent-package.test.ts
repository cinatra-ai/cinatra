import { expect, it } from "vitest";
import { widgetSiteAgentPackage } from "@/lib/widget-stream-agents.server";

it.each([
  ["wordpress-content-editor", "@cinatra-ai/wordpress-agent"],
  ["drupal-content-editor", "@cinatra-ai/drupal-agent"],
])("resolves the site agent bound to %s at build time", async (slug, packageName) => {
  expect(widgetSiteAgentPackage).toBeTypeOf("function");
  await expect(widgetSiteAgentPackage(slug)).resolves.toBe(packageName);
});

it("returns null for an unknown widget slug without a runtime grant", async () => {
  expect(widgetSiteAgentPackage).toBeTypeOf("function");
  const deps = { metadataGrantDeps: { query: async () => [] } };
  await expect(widgetSiteAgentPackage("unknown-widget", deps)).resolves.toBeNull();
});
