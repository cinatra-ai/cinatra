import { describe, it, expect, vi, afterEach } from "vitest";
import {
  canonicalJsonStringify,
  computeWidgetStreamBindingHashV2,
  type WidgetStreamMetadataCanonV2,
  type WidgetStreamMetadataGrantClaim,
} from "@/lib/extension-capability-ownership-grants";
import type { WidgetStreamRuntimeResolveDeps } from "@/lib/widget-stream-agents.server";
import type { ConsumesDeclaration } from "@/lib/extension-declared-consumes";
import { resolveAgentRunCinatraMcpAllowedTools } from "../../../packages/mcp-server/src/in-admin-cms-tool-policy";

// cinatra#4530: the in-admin CMS content-editor run's cinatra self-MCP pin is
// read from the declared `cinatra.consumes` of the content-editor agents that
// are active here, no longer from a list kept in core. WHICH runs are pinned is
// unchanged (the bridge's run selection). This file proves:
//   - on the build-time agents (the real generated maps), the declared union is
//     EXACTLY the list core carried before;
//   - an agent installed and approved at run time keeps its declared tools in a
//     build with no build-time content editor;
//   - an unapproved runtime agent, a missing or unreadable declaration, and no
//     content editor at all each give no tool, never all tools.

// The list packages/mcp-server/src/in-admin-cms-tool-policy.ts carried before
// cinatra#4530, copied here as the reference.
const FORMER_PINNED_TOOLS = [
  "wordpress_site_tool_call",
  "wordpress_site_tool_write",
  "wordpress_site_tools_list",
  "drupal_node_get",
  "drupal_node_create_draft_revision",
  "drupal_node_update",
  "drupal_node_publish",
];

const sorted = (list: readonly string[]) => [...list].sort();

// The build-time content editors of THIS tree's real generated map. The
// content-editor agents are optional extensions: a tree with only the required
// extensions compiles none in, and the block on the real maps has nothing to
// compare there. The blocks on made-up agents run in every tree.
const realGenerated = await import("@/lib/generated/extensions.server");
const realBuildTimeEditors = new Set<string>();
for (const entry of Object.values(realGenerated.GENERATED_WIDGET_STREAM_AGENTS)) {
  if (entry.relayAgentPackage) realBuildTimeEditors.add(entry.relayAgentPackage);
}

// ---------------------------------------------------------------------------
// Made-up runtime grant (a connector installed and approved at run time whose
// widget relays to a made-up content-editor agent).
// ---------------------------------------------------------------------------
const RUNTIME_PKG = "@example/runtime-cms-connector";
const RUNTIME_SLUG = "runtime-cms-content-editor";
const RUNTIME_RELAY = "@example/runtime-cms-editor-agent";
const RUNTIME_TOKEN_KEY = "runtime_cms_widget_auth";
const DIGEST = "d".repeat(64);

function runtimeClaim(): WidgetStreamMetadataGrantClaim {
  const canon: WidgetStreamMetadataCanonV2 = {
    v: 2,
    agentSlug: RUNTIME_SLUG,
    packageName: RUNTIME_PKG,
    moduleExportKey: "./widget-chat-tool",
    factory: "createRuntimeCmsWidgetChatTool",
    relayAgentPackage: RUNTIME_RELAY,
    skillCapability: `widget-chat.${RUNTIME_SLUG}`,
    contextFields: [{ key: "postId", maxLength: 32 }],
    label: "RuntimeCMS",
    subjectNoun: "post",
    auth: {
      tokenConfigKey: RUNTIME_TOKEN_KEY,
      instancesConfigKey: "runtime_cms",
      requiredInstanceFields: ["id", "name"],
      requireUserToken: true,
    },
  };
  return {
    agentSlug: canon.agentSlug,
    packageName: canon.packageName,
    canon,
    canonJson: canonicalJsonStringify(canon),
    bindingHashV2: computeWidgetStreamBindingHashV2(canon),
  };
}

type GrantRow = {
  id: string;
  package_name: string;
  org_id: string | null;
  agent_slug: string;
  binding_hash_v2: string;
  canon_json: string;
  status: string;
  approved_by: string | null;
  revoked_by: string | null;
  revoked_at: string | null;
  row_version: number;
};

function grantRow(status: "approved" | "pending"): GrantRow {
  const claim = runtimeClaim();
  return {
    id: "g-1",
    package_name: claim.packageName,
    org_id: null,
    agent_slug: claim.agentSlug,
    binding_hash_v2: claim.bindingHashV2,
    canon_json: claim.canonJson,
    status,
    approved_by: status === "approved" ? "admin-1" : null,
    revoked_by: null,
    revoked_at: null,
    row_version: 1,
  };
}

/** Runtime seams: the grant rows, and the declaration the store record of each
 * runtime-installed package carries (`null` = the record carries none). The
 * declaration rides on the verified store dir, as the default store reading
 * hands it over. `defaultStore` leaves the verified-dir seam out, so the real
 * resolver runs over a store double (see `loadWithStore`). */
function runtimeDeps(input: {
  rows: GrantRow[];
  storeDeclarations?: Record<string, ConsumesDeclaration | null>;
  defaultStore?: boolean;
}): WidgetStreamRuntimeResolveDeps {
  const deps: WidgetStreamRuntimeResolveDeps = {
    metadataGrantDeps: {
      query: async <T>(text: string, values?: readonly unknown[]): Promise<T[]> => {
        if (text.includes("SELECT canon_json")) return input.rows as T[];
        if (text.includes("ORDER BY agent_slug")) {
          return input.rows.filter((r) => r.org_id === null && r.status === "approved") as T[];
        }
        if (text.includes("agent_slug = $1 AND org_id IS NULL AND status = 'approved'")) {
          return input.rows
            .filter((r) => r.agent_slug === values?.[0] && r.org_id === null && r.status === "approved")
            .slice(0, 2) as T[];
        }
        if (text.includes("package_name = $1 AND agent_slug = $2")) {
          return input.rows
            .filter((r) => r.package_name === values?.[0] && r.agent_slug === values?.[1])
            .slice(0, 1) as T[];
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    },
    ownershipGrantDeps: {
      query: async <T>(text: string, values?: readonly unknown[]): Promise<T[]> => {
        if (text.includes("token_config_key = $1")) {
          return (values?.[0] === RUNTIME_TOKEN_KEY ? [{ package_name: RUNTIME_PKG }] : []) as T[];
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    },
    isSignedActivated: (pkg) => pkg === RUNTIME_PKG,
    resolveInstallAnchor: async () => ({
      integrity: "sha512-trusted",
      contentHash: "trusted-content-hash",
      registryUrl: null,
      digest: DIGEST,
      kind: "connector",
    }),
    resolveVerifiedStoreDir: async (pkg) => {
      const declarations = input.storeDeclarations ?? {};
      return {
        storeDir: `/data/${pkg}/${DIGEST}`,
        digest: DIGEST,
        consumesDeclaration: Object.prototype.hasOwnProperty.call(declarations, pkg) ? declarations[pkg]! : null,
      };
    },
    readClaimsFromStore: async () => [runtimeClaim()],
  };
  if (input.defaultStore) delete deps.resolveVerifiedStoreDir;
  return deps;
}

function relayEntry(relayAgentPackage?: string) {
  return {
    load: async () => ({}),
    packageName: "@example/build-cms-connector",
    factory: "createWidgetChatTool",
    label: "CMS",
    subjectNoun: "page",
    skillCapability: "widget-chat.example",
    ...(relayAgentPackage ? { relayAgentPackage } : {}),
    contextFields: [],
    auth: {},
  };
}

/** The widget-stream module over a made-up generated map: the build-time
 * widget-stream agents and the compiled-in consumes declarations. */
async function loadWith(agents: Record<string, unknown>, declarations: Record<string, ConsumesDeclaration>) {
  vi.resetModules();
  vi.doMock("@/lib/generated/extensions.server", () => ({
    GENERATED_WIDGET_STREAM_AGENTS: agents,
    GENERATED_EXTENSION_CONSUMES_DECLARATIONS: declarations,
  }));
  return import("@/lib/widget-stream-agents.server");
}

/** The widget-stream module over a made-up generated map AND a store double:
 * the REAL resolver of the verified store dir runs over `discoverStoreRecordsV2`
 * and `verifyMaterializedPackageIntegrity` as the double answers them. */
async function loadWithStore(store: {
  discover: () => Record<string, unknown>[];
  verify: (record: unknown) => boolean;
}) {
  vi.resetModules();
  vi.doMock("@/lib/generated/extensions.server", () => ({
    GENERATED_WIDGET_STREAM_AGENTS: { c: relayEntry() },
    GENERATED_EXTENSION_CONSUMES_DECLARATIONS: {},
  }));
  vi.doMock("@/lib/extension-data-root", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/extension-data-root")>()),
    resolveExtensionDataRoot: () => "/data",
  }));
  vi.doMock("@/lib/extension-store-io", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/extension-store-io")>()),
    discoverStoreRecordsV2: async () => store.discover(),
  }));
  vi.doMock("@/lib/extension-package-store", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/extension-package-store")>()),
    verifyMaterializedPackageIntegrity: async (record: unknown) => store.verify(record),
  }));
  return import("@/lib/widget-stream-agents.server");
}

afterEach(() => {
  vi.doUnmock("@/lib/generated/extensions.server");
  vi.doUnmock("@/lib/extension-data-root");
  vi.doUnmock("@/lib/extension-store-io");
  vi.doUnmock("@/lib/extension-package-store");
  vi.resetModules();
  vi.restoreAllMocks();
});

// Before cinatra#4530 the host had no reader of the agents' declared tools:
// red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
describe.skipIf(realBuildTimeEditors.size === 0)("the pin on the build-time agents (real generated maps)", () => {
  it("the agents' declared union is exactly the list core carried before", async () => {
    vi.resetModules();
    const widgetStream = await import("@/lib/widget-stream-agents.server");
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools(runtimeDeps({ rows: [] }));
    expect(sorted(tools)).toEqual(sorted(FORMER_PINNED_TOOLS));
    expect(new Set(tools).size).toBe(tools.length);
  });

  it("each build-time agent's own declaration reads", async () => {
    vi.resetModules();
    const { declaredPrimitivesOf } = await import("@/lib/extension-declared-consumes");
    for (const agent of realBuildTimeEditors) {
      const own = await declaredPrimitivesOf(agent, undefined);
      expect(own, agent).not.toBeNull();
      expect(own!.length, agent).toBeGreaterThan(0);
    }
  });
});

describe("the pin reads the active content-editor agents' declarations (made-up agents)", () => {
  // red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
  it("build-time agents: the union of their declarations, an optional entry included", async () => {
    const widgetStream = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent"), c: relayEntry() },
      {
        "@example/a-agent": { consumes: [{ primitive: "a_read", requirement: "required" }] },
        "@example/b-agent": {
          consumes: [
            { primitive: "b_write", requirement: "required" },
            { primitive: "b_list", requirement: "optional" },
            { primitive: "a_read", requirement: "optional" },
          ],
        },
        "@example/unrelated-agent": { consumes: [{ primitive: "unrelated_tool", requirement: "required" }] },
      },
    );
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools(runtimeDeps({ rows: [] }));
    expect(sorted(tools)).toEqual(["a_read", "b_list", "b_write"]);
  });

  // red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
  it("a build with no build-time content editor keeps the tools of one installed and approved at run time", async () => {
    const widgetStream = await loadWith({ c: relayEntry() }, {});
    const deps = runtimeDeps({
      rows: [grantRow("approved")],
      storeDeclarations: {
        [RUNTIME_RELAY]: {
          consumes: [
            { primitive: "runtime_read", requirement: "required" },
            { primitive: "runtime_write", requirement: "optional" },
          ],
        },
      },
    });
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools(deps);
    expect(
      await widgetStream.contentEditorToolOffer({ packageName: RUNTIME_RELAY, orgId: null, editorSource: false }, deps),
    ).toEqual(tools);
    expect(sorted(tools)).toEqual(["runtime_read", "runtime_write"]);
    // The list applies only to the runs the selection pins; any other run stays unrestricted.
    expect(sorted(resolveAgentRunCinatraMcpAllowedTools(true, null, tools)!)).toEqual(["runtime_read", "runtime_write"]);
    expect(resolveAgentRunCinatraMcpAllowedTools(false, null, tools)).toBeNull();
  });

  // red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
  it("build-time and runtime agents together give the union of both", async () => {
    const widgetStream = await loadWith(
      { a: relayEntry("@example/a-agent") },
      { "@example/a-agent": { consumes: [{ primitive: "a_read", requirement: "required" }] } },
    );
    const deps = runtimeDeps({
      rows: [grantRow("approved")],
      storeDeclarations: { [RUNTIME_RELAY]: { consumes: [{ primitive: "runtime_read", requirement: "required" }] } },
    });
    expect(sorted(await widgetStream.inAdminCmsContentEditorDeclaredTools(deps))).toEqual(["a_read", "runtime_read"]);
  });

  // red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
  it("the same runtime agent, not approved, gives no tool", async () => {
    const widgetStream = await loadWith({ c: relayEntry() }, {});
    const deps = runtimeDeps({
      rows: [grantRow("pending")],
      storeDeclarations: { [RUNTIME_RELAY]: { consumes: [{ primitive: "runtime_read", requirement: "required" }] } },
    });
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools(deps)).toEqual([]);
  });

  // The declaration is taken from the store record that was integrity-verified,
  // never from a second lookup of the store after the verification.
  // red-first-expect: TypeError: widgetStream.inAdminCmsContentEditorDeclaredTools is not a function
  it("a store record that changes after its verification adds only the verified record's tools", async () => {
    // The connector's own install (the approved grant) and the content-editor
    // agent's install (whose declaration the pin reads) are both in the store.
    const records = (primitive: string) =>
      [RUNTIME_PKG, RUNTIME_RELAY].map((packageName) => ({
        packageName,
        kind: "connector",
        declaredDigest: DIGEST,
        storeDir: `/data/${packageName}/${DIGEST}`,
        consumesDeclaration: { consumes: [{ primitive, requirement: "required" }] },
      }));
    // The store holds the verified record until `replaceAfter` verifications
    // are done, then a different record (a manifest swapped after the check).
    const run = async (replaceAfter: number) => {
      let verifications = 0;
      const widgetStream = await loadWithStore({
        discover: () => records(verifications >= replaceAfter ? "injected_write" : "verified_read"),
        verify: () => {
          verifications += 1;
          return true;
        },
      });
      const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools(
        runtimeDeps({ rows: [grantRow("approved")], defaultStore: true }),
      );
      return { tools, verifications };
    };
    const baseline = await run(Number.POSITIVE_INFINITY);
    expect(baseline.tools).toEqual(["verified_read"]);
    const swapped = await run(baseline.verifications);
    expect(swapped.tools).toEqual(["verified_read"]);
  });

  it.each([
    ["no declaration in its store record", null],
    ["a non-array consumes", { consumes: "runtime_read" }],
    ["a malformed entry", { consumes: [{ primitive: "runtime_read" }] }],
  ])("an approved runtime agent with %s gives no tool", async (_label, declaration) => {
    const widgetStream = await loadWith({ c: relayEntry() }, {});
    const deps = runtimeDeps({
      rows: [grantRow("approved")],
      storeDeclarations: { [RUNTIME_RELAY]: declaration as ConsumesDeclaration | null },
    });
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools(deps)).toEqual([]);
  });

  it.each([
    ["no generated declaration", undefined],
    ["a null consumes", { consumes: null }],
    ["a duplicate entry", {
      consumes: [
        { primitive: "a_read", requirement: "required" },
        { primitive: "a_read", requirement: "optional" },
      ],
    }],
  ])("a build-time agent with %s adds nothing, and the others still count", async (_label, declaration) => {
    const widgetStream = await loadWith(
      { a: relayEntry("@example/a-agent"), b: relayEntry("@example/b-agent") },
      {
        ...(declaration ? { "@example/a-agent": declaration as ConsumesDeclaration } : {}),
        "@example/b-agent": { consumes: [{ primitive: "b_write", requirement: "required" }] },
      },
    );
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools(runtimeDeps({ rows: [] }))).toEqual(["b_write"]);
  });

  it("a single build-time agent with no generated declaration gives no tool", async () => {
    const widgetStream = await loadWith({ a: relayEntry("@example/a-agent") }, {});
    expect(await widgetStream.inAdminCmsContentEditorDeclaredTools(runtimeDeps({ rows: [] }))).toEqual([]);
  });

  it("no content editor at all gives no tool, and the pinned run gets none", async () => {
    const widgetStream = await loadWith({ c: relayEntry() }, {});
    const tools = await widgetStream.inAdminCmsContentEditorDeclaredTools(runtimeDeps({ rows: [] }));
    expect(tools).toEqual([]);
    expect(resolveAgentRunCinatraMcpAllowedTools(true, null, tools)).toEqual([]);
  });
});
