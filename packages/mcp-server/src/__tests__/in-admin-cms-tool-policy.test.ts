import { describe, it, expect } from "vitest";
import { resolveAgentRunCinatraMcpAllowedTools } from "../in-admin-cms-tool-policy";
import { isCoreDelegatedChatAdmitted } from "../core-delegated-chat-surface";
import { isDelegatedWidgetMcpToolAllowed } from "../delegated-widget-tool-policy";

// #1214 boundary gap: the in-admin CMS content-editor agents must reach the CMS
// ONLY via the MCP integration. This policy pins their cinatra self-MCP access
// to the tools they declare. A false-allow re-opens the direct-REST reach (the
// exact violation #1214 closes); a false-deny breaks the ratified in-admin edit
// path. Pin both directions + fail-closed on a missing list.
//
// cinatra#4530: the policy keeps no tool list of its own. The HOST reads the
// content-editor agents' declared consumes and passes the list in (that reading
// and its equality with the former list on the pinned agents are covered by
// src/lib/__tests__/in-admin-cms-declared-tools.test.ts). Here the resolver
// takes the already-decided boolean and the already-read list.
const EDITOR_TOOLS = ["editor_read", "editor_write", "editor_list"];

describe("resolveAgentRunCinatraMcpAllowedTools", () => {
  it("returns the host's declared list for a content-editor run, null otherwise", () => {
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null, EDITOR_TOOLS)).toEqual(EDITOR_TOOLS);
    // Unrestricted (unchanged) for every other agent run, whatever list is passed.
    expect(resolveAgentRunCinatraMcpAllowedTools(false)).toBeNull();
    expect(resolveAgentRunCinatraMcpAllowedTools(false, null, EDITOR_TOOLS)).toBeNull();
  });

  // red-first-expect: AssertionError: expected [ 'wordpress_site_tool_call', …(6) ] to deeply equal []
  it("fails closed: a content-editor run without a list gets no tool, never all tools", () => {
    expect(resolveAgentRunCinatraMcpAllowedTools(true)).toEqual([]);
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null)).toEqual([]);
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null, [])).toEqual([]);
  });

  it("returns a fresh mutable copy each call, each tool once (no shared-array aliasing)", () => {
    const a = resolveAgentRunCinatraMcpAllowedTools(true, null, EDITOR_TOOLS);
    const b = resolveAgentRunCinatraMcpAllowedTools(true, null, EDITOR_TOOLS);
    expect(a).not.toBe(b);
    expect(a).not.toBe(EDITOR_TOOLS);
    a!.push("mutated");
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null, EDITOR_TOOLS)).not.toContain("mutated");
    expect(EDITOR_TOOLS).not.toContain("mutated");
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null, ["editor_read", "editor_read"])).toEqual([
      "editor_read",
    ]);
  });
});

describe("a served tool list for a step that declares tools (cinatra#4150)", () => {
  const SERVED = ["artifact_get", "editor_read", "editor_list", "artifact_get"];

  it("an ordinary run gets exactly the served list", () => {
    expect(resolveAgentRunCinatraMcpAllowedTools(false, SERVED)).toEqual(["artifact_get",
      "editor_read", "editor_list"]);
    expect(resolveAgentRunCinatraMcpAllowedTools(false, [])).toEqual([]);
  });

  it("an in-admin CMS editor run gets the intersection, never a tool outside either list", () => {
    expect(resolveAgentRunCinatraMcpAllowedTools(true, SERVED, EDITOR_TOOLS)).toEqual(["editor_read",
      "editor_list"]);
    expect(resolveAgentRunCinatraMcpAllowedTools(true, [], EDITOR_TOOLS)).toEqual([]);
  });
});

// cinatra#3745: the connector splits the proxy, and every ability other than a
// read moves to `wordpress_site_tool_write`. "write" is a denied verb token on
// the chat perimeter and the host declares no chat class for it, so the write
// tool stays off chat and off the widget perimeter. It reaches the in-admin
// content editor's agent run only, where its outward declaration holds it.
const WRITE = "wordpress_site_tool_write";

describe("the write tool of the split proxy stays off every delegated perimeter (cinatra#3745)", () => {
  it("delegated-chat perimeter denies it", () => {
    expect(isCoreDelegatedChatAdmitted(WRITE)).toBe(false);
  });

  it("delegated-widget perimeter (both kinds) denies it", () => {
    for (const kind of ["wordpress", "drupal"] as const) {
      expect(isDelegatedWidgetMcpToolAllowed(kind, WRITE), kind).toBe(false);
    }
  });
});
