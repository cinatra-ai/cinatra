import { expect, it, vi } from "vitest";

// Made-up entries: the proof holds with any extension tree on disk.
vi.mock("@/lib/generated/extensions.server", () => ({
  GENERATED_WIDGET_STREAM_AGENTS: Object.fromEntries(
    ["first", "second"].map((name) => [
      `${name}-content-editor`,
      {
        resolution: "guardedOptional",
        packageName: `@example/${name}-connector`,
        label: name,
        subjectNoun: "entry",
        skillCapability: `widget-chat.${name}-content-editor`,
        relayAgentPackage: `@example/${name}-agent`,
        contextFields: [],
        auth: {
          tokenConfigKey: `${name}_widget_auth`,
          instancesConfigKey: name,
          requiredInstanceFields: [],
        },
      },
    ]),
  ),
}));

import { widgetSiteAgentPackage } from "@/lib/widget-stream-agents.server";

it.each(["first", "second"])("resolves the site agent bound to the %s editor at build time", async (name) => {
  expect(widgetSiteAgentPackage).toBeTypeOf("function");
  await expect(widgetSiteAgentPackage(`${name}-content-editor`)).resolves.toBe(`@example/${name}-agent`);
});

it("returns null for an unknown widget slug without a runtime grant", async () => {
  expect(widgetSiteAgentPackage).toBeTypeOf("function");
  const deps = { metadataGrantDeps: { query: async () => [] } };
  await expect(widgetSiteAgentPackage("unknown-widget", deps)).resolves.toBeNull();
});
