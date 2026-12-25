import { describe, it, expect } from "vitest";
import { GENERATED_EXTENSION_SHORT_NAMES_BY_KIND } from "@/lib/generated/extension-short-names";
import {
  RESERVED_WORKSPACE_PACKAGE_SLUGS,
  isReservedWorkspaceSlug,
  assertNotReservedAgentPackageName,
} from "../reserved-workspace-slugs";

describe("reserved-workspace-slugs", () => {
  it("flags @cinatra-ai/<workspace-slug> as reserved", () => {
    expect(isReservedWorkspaceSlug("@cinatra-ai/agents")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/skills")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/trigger")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/chat")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/gmail-connector")).toBe(true);
  });

  it("does NOT flag genuine agent slugs", () => {
    expect(isReservedWorkspaceSlug("@cinatra-ai/web-scrape-agent")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra-ai/trigger-agent")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra-ai/email-test-delivery-agent")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra-ai/author-agent")).toBe(
      false,
    );
  });

  it("only bites the canonical @cinatra-ai scope (operator-vendor scopes have no collision)", () => {
    expect(isReservedWorkspaceSlug("@acme/skills")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra/skills")).toBe(false);
    expect(isReservedWorkspaceSlug("skills")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra-ai/skills/extra")).toBe(false);
    expect(isReservedWorkspaceSlug("@cinatra-ai/Skills")).toBe(false);
  });

  it("assertNotReservedAgentPackageName throws on collision, passes otherwise", () => {
    expect(() =>
      assertNotReservedAgentPackageName("@cinatra-ai/objects"),
    ).toThrow(/reserved workspace/i);
    expect(() =>
      assertNotReservedAgentPackageName("@cinatra-ai/my-cool-agent"),
    ).not.toThrow();
    expect(() =>
      assertNotReservedAgentPackageName("@acme/objects"),
    ).not.toThrow();
  });

  it("the reserved set covers the known workspace packages", () => {
    for (const slug of [
      "agents",
      "skills",
      "chat",
      "objects",
      "registries",
      "llm",
      "mcp-server",
      "trigger",
      "a2a",
    ]) {
      expect(RESERVED_WORKSPACE_PACKAGE_SLUGS.has(slug)).toBe(true);
    }
  });
});

// The reserved set as it stood when the connector names were a hand-written
// list (cinatra#4519), copied here once. The set only grows: a name that was
// reserved stays reserved.
const RESERVED_BEFORE_THE_SHAPE_RULE: readonly string[] = [
  "a2a", "agent-ui-protocol", "agents", "asset-blog", "asset-email", "asset-transcript", "assets",
  "chat", "cli", "connector-apify", "connector-apollo", "connector-claude", "connector-mcp-client",
  "connector-mcp-client-registry", "connector-drupal", "connector-gemini", "connector-github",
  "connector-gmail", "connector-google-appointment-schedules", "connector-google-calendar",
  "connector-linkedin", "connector-media-feeds", "connector-nango", "connector-openai",
  "connector-wordpress", "connector-youtube", "apify-connector", "apollo-connector",
  "drupal-connector", "drupal-mcp-connector", "github-connector", "gmail-connector",
  "google-appointment-schedules-connector", "google-calendar-connector", "linkedin-connector",
  "media-feeds-connector", "wordpress-connector", "wordpress-mcp-connector", "youtube-connector",
  "email-connector", "openai-connector", "gemini-connector", "claude-connector",
  "mcp-client-connector", "mcp-client-registry-connector", "connectors", "copilotkit",
  "dashboards", "entity-accounts", "entity-contacts", "extension-types", "extensions",
  "google-oauth-connection", "lists", "llm", "mcp-client", "mcp-server", "metric-cost-api",
  "metric-usage-api", "objects", "permissions", "projects", "registries", "sdk-dashboard",
  "sdk-extensions", "sdk-ui", "skills", "trigger", "trigger-email-send",
];

describe("reserved-workspace-slugs: connector names are reserved by shape", () => {
  it("still reserves every name that was reserved before", () => {
    expect(RESERVED_BEFORE_THE_SHAPE_RULE).toHaveLength(69);
    const missing = RESERVED_BEFORE_THE_SHAPE_RULE.filter(
      (name) => !isReservedWorkspaceSlug("@cinatra-ai/" + name),
    );
    expect(missing).toEqual([]);
  });

  it("reserves each catalogued connector in both name forms, in a full and in a smaller tree", () => {
    const connectors = GENERATED_EXTENSION_SHORT_NAMES_BY_KIND.connector ?? [];
    expect(connectors.length).toBeGreaterThan(0);
    for (const name of connectors) {
      expect(isReservedWorkspaceSlug("@cinatra-ai/" + name), name).toBe(true);
      if (name.endsWith("-connector")) {
        const reversed = "connector-" + name.slice(0, -"-connector".length);
        expect(isReservedWorkspaceSlug("@cinatra-ai/" + reversed), reversed).toBe(true);
      }
    }
  });

  it("reserves no catalogued extension of another kind (it is already installed, or an agent may take the name)", () => {
    for (const [kind, names] of Object.entries(GENERATED_EXTENSION_SHORT_NAMES_BY_KIND)) {
      if (kind === "connector") continue;
      for (const name of names) {
        expect(isReservedWorkspaceSlug("@cinatra-ai/" + name), `${kind}: ${name}`).toBe(false);
      }
    }
  });

  it("reserves a name that ends in -connector or starts with connector-, whatever the connector", () => {
    expect(isReservedWorkspaceSlug("@cinatra-ai/a-connector")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/some-new-connector")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/connector-some-new")).toBe(true);
    expect(isReservedWorkspaceSlug("@cinatra-ai/connector-some-new-connector")).toBe(true);
    expect(() => assertNotReservedAgentPackageName("@cinatra-ai/some-new-connector")).toThrow(
      /reserved workspace/i,
    );
  });

  it("leaves a name free that only mentions connectors and ends in the suffix of another kind", () => {
    for (const slug of [
      "connector-helper-agent",
      "connector-helper-skill",
      "connector-helper-artifact",
      "connector-helper-artifacts",
      "connector-helper-workflow",
      "connector",
      "connectors-agent",
      "my-connector-agent",
    ]) {
      expect(isReservedWorkspaceSlug("@cinatra-ai/" + slug), slug).toBe(false);
    }
  });

  it("does not touch an operator scope", () => {
    expect(isReservedWorkspaceSlug("@acme/some-new-connector")).toBe(false);
    expect(isReservedWorkspaceSlug("@acme/connector-some-new")).toBe(false);
  });
});
