import { describe, it, expect, vi } from "vitest";

// #1214 — the in-admin CMS content-editor agent set is DATA-DRIVEN from the
// `relayAgentPackage` bindings (core→extension instance-coupling ban: no
// extension package is named in host code), derived from the widget-stream
// UNION (widget-stream runtime trust, slice 2): the generated build-time map ∪
// the relay agents that the recorded metadata grants name (cinatra#8217) — NEVER
// the raw on-disk manifest. This proves which agents get their declared tools as
// the offer for a run, and which get an offer that is not limited (`tools: null`).

vi.mock("@/lib/generated/extensions.server", () => ({
  GENERATED_WIDGET_STREAM_AGENTS: {
    "wordpress-content-editor": {
      load: async () => ({}),
      packageName: "@cinatra-ai/wordpress-mcp-connector",
      factory: "createWordPressWidgetChatTool",
      label: "WordPress",
      subjectNoun: "post",
      skillCapability: "widget-chat.wordpress-content-editor",
      relayAgentPackage: "@cinatra-ai/wordpress-agent",
      contextFields: [],
      auth: {},
    },
    "drupal-content-editor": {
      load: async () => ({}),
      packageName: "@cinatra-ai/drupal-mcp-connector",
      factory: "createDrupalWidgetChatTool",
      label: "Drupal",
      subjectNoun: "node",
      skillCapability: "widget-chat.drupal-content-editor",
      relayAgentPackage: "@cinatra-ai/drupal-agent",
      contextFields: [],
      auth: {},
    },
    // A widget-stream entry WITHOUT a relayAgentPackage — the host runs the
    // LLM itself (no relay agent), so it contributes no content-editor package.
    "acme-widget": {
      load: async () => ({}),
      packageName: "@cinatra-ai/acme-connector",
      factory: "createAcmeWidgetChatTool",
      label: "Acme",
      subjectNoun: "thing",
      skillCapability: "widget-chat.acme-widget",
      contextFields: [],
      auth: {},
    },
  },
  GENERATED_EXTENSION_CONSUMES_DECLARATIONS: {
    "@cinatra-ai/wordpress-agent": { consumes: [{ primitive: "wp_read", requirement: "required" }] },
    "@cinatra-ai/drupal-agent": { consumes: [{ primitive: "drupal_read", requirement: "required" }] },
  },
}));

import {
  contentEditorToolOffer,
  type WidgetStreamRuntimeResolveDeps,
} from "@/lib/widget-stream-agents.server";
import {
  canonicalJsonStringify,
  computeWidgetStreamBindingHashV2,
  type WidgetStreamMetadataCanonV2,
  type WidgetStreamMetadataGrantClaim,
} from "@/lib/extension-capability-ownership-grants";

const RUNTIME_PKG = "@cinatra-ai/newcms-connector";
const RUNTIME_SLUG = "newcms-content-editor";
const RUNTIME_RELAY = "@cinatra-ai/newcms-agent";
const RUNTIME_TOKEN_KEY = "newcms_widget_auth";
const DIGEST = "c".repeat(64);

function runtimeCanon(): WidgetStreamMetadataCanonV2 {
  return {
    v: 2,
    agentSlug: RUNTIME_SLUG,
    packageName: RUNTIME_PKG,
    moduleExportKey: "./widget-chat-tool",
    factory: "createNewCmsWidgetChatTool",
    relayAgentPackage: RUNTIME_RELAY,
    skillCapability: `widget-chat.${RUNTIME_SLUG}`,
    contextFields: [{ key: "postId", maxLength: 32 }],
    label: "NewCMS",
    subjectNoun: "post",
    auth: {
      tokenConfigKey: RUNTIME_TOKEN_KEY,
      instancesConfigKey: "newcms",
      requiredInstanceFields: ["id", "name"],
      requireUserToken: true,
    },
  };
}

function runtimeClaim(canon = runtimeCanon()): WidgetStreamMetadataGrantClaim {
  return {
    agentSlug: canon.agentSlug,
    packageName: canon.packageName,
    canon,
    canonJson: canonicalJsonStringify(canon),
    bindingHashV2: computeWidgetStreamBindingHashV2(canon),
  };
}

type Row = {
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

function approvedRow(claim = runtimeClaim(), overrides?: Partial<Row>): Row {
  return {
    id: "g-1",
    package_name: claim.packageName,
    org_id: null,
    agent_slug: claim.agentSlug,
    binding_hash_v2: claim.bindingHashV2,
    canon_json: claim.canonJson,
    status: "approved",
    approved_by: "admin-1",
    revoked_by: null,
    revoked_at: null,
    row_version: 1,
    ...overrides,
  };
}

function depsFor(input: {
  rows: Row[];
  claims?: WidgetStreamMetadataGrantClaim[];
}): WidgetStreamRuntimeResolveDeps {
  return {
    metadataGrantDeps: {
      query: async <T>(text: string, values?: readonly unknown[]): Promise<T[]> => {
        if (text.includes("org_id IS NULL OR org_id = $1")) {
          return input.rows.filter((r) => r.org_id === null || r.org_id === values?.[0]) as T[];
        }
        if (text.includes("ORDER BY agent_slug")) {
          return input.rows.filter((r) => r.org_id === null && r.status === "approved") as T[];
        }
        if (text.includes("agent_slug = $1 AND org_id IS NULL AND status = 'approved'")) {
          return input.rows
            .filter(
              (r) =>
                r.agent_slug === values?.[0] && r.org_id === null && r.status === "approved",
            )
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
    resolveVerifiedStoreDir: async (pkg) => ({
      storeDir: "/data/x/" + DIGEST,
      digest: DIGEST,
      consumesDeclaration:
        pkg === RUNTIME_RELAY ? { consumes: [{ primitive: "newcms_read", requirement: "required" }] } : null,
    }),
    readClaimsFromStore: async () => input.claims ?? [runtimeClaim()],
  };
}

// red-first-expect: contentEditorToolOffer is not a function
describe("the offer of tools for a run (#1214, cinatra#8217)", () => {
  const toolsOf = async (pkg: string | null | undefined, deps: WidgetStreamRuntimeResolveDeps, orgId: string | null = "org-1") =>
    [...((await contentEditorToolOffer({ packageName: pkg, orgId, editorSource: false }, deps)) ?? ["not limited"])].sort();

  it("a build-time relay agent gets the declared tools", async () => {
    const unreadable = depsFor({ rows: [] });
    unreadable.metadataGrantDeps = { query: async () => { throw new Error("db down"); } };
    for (const deps of [depsFor({ rows: [] }), unreadable]) {
      for (const pkg of ["@cinatra-ai/wordpress-agent", "@cinatra-ai/drupal-agent"]) {
        expect(await toolsOf(pkg, deps)).toEqual(["drupal_read", "wp_read"]);
      }
    }
  });

  it("a relay agent that a recorded entry names gets the declared tools", async () => {
    const other = runtimeCanon();
    other.label = "NewCMS EDITED";
    const recorded = [
      ...["approved", "pending", "revoked"].flatMap((status) => [
        depsFor({ rows: [approvedRow(runtimeClaim(), { status })] }),
        depsFor({ rows: [approvedRow(runtimeClaim(), { status, org_id: "org-1" })] }),
      ]),
      depsFor({ rows: [approvedRow()], claims: [runtimeClaim(other)] }),
    ];
    for (const deps of recorded) expect(await toolsOf(RUNTIME_RELAY, deps)).toEqual(["drupal_read", "newcms_read", "wp_read"]);
  });

  it("an entry of another organization does not limit the offer", async () => {
    for (const status of ["approved", "pending", "revoked"]) {
      const deps = depsFor({ rows: [approvedRow(runtimeClaim(), { status, org_id: "org-1" })] });
      for (const orgId of ["org-2", null]) expect(await toolsOf(RUNTIME_RELAY, deps, orgId)).toEqual(["not limited"]);
    }
  });

  it("is limited to the build-time declarations when the entries give no answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = depsFor({ rows: [] });
    deps.metadataGrantDeps = { query: async () => { throw new Error("db down"); } };
    const canon = runtimeCanon();
    const { relayAgentPackage: _, ...withoutRelay } = canon;
    const unreadable = [
      "{",
      "null",
      "{}",
      JSON.stringify(withoutRelay),
      ...[7, "", {}, "not a package"].map((relayAgentPackage) => JSON.stringify({ ...canon, relayAgentPackage })),
      JSON.stringify(canon).replace(/}$/, ',"relayAgentPackage":null}'),
    ].map((canon_json) => depsFor({ rows: [approvedRow(runtimeClaim(), { status: "pending", canon_json })] }));
    for (const each of [deps, ...unreadable]) {
      for (const pkg of [RUNTIME_RELAY, "@example/ordinary-agent", "", null, undefined]) {
        expect(await toolsOf(pkg, each)).toEqual(["drupal_read", "wp_read"]);
      }
    }
  });

  it("a recorded entry on a widget of the build adds nothing to the list", async () => {
    const canon = runtimeCanon();
    canon.agentSlug = "wordpress-content-editor";
    canon.skillCapability = "widget-chat.wordpress-content-editor";
    const claim = runtimeClaim(canon);
    const deps = depsFor({ rows: [approvedRow(claim)], claims: [claim] });
    const offer = await contentEditorToolOffer({ packageName: null, orgId: "org-1", editorSource: true }, deps);
    expect(offer?.sort()).toEqual(["drupal_read", "wp_read"]);
  });

  it("an entry that names no agent does not limit the offer", async () => {
    const claim = runtimeClaim({ ...runtimeCanon(), relayAgentPackage: null });
    expect(await toolsOf(RUNTIME_RELAY, depsFor({ rows: [approvedRow(claim)], claims: [claim] }))).toEqual(["not limited"]);
  });

  it("does not limit the offer for any other / absent package", async () => {
    const deps = depsFor({ rows: [approvedRow()] });
    for (const pkg of [
      "@cinatra-ai/apollo-prospecting-agent",
      "@cinatra-ai/wordpress-mcp-connector", // the connector, not the relay agent
      "@cinatra-ai/acme-connector", // relay-less widget's connector
      "wordpress-agent", // unscoped — not the real package name
      "",
      null,
      undefined,
    ]) {
      expect(await contentEditorToolOffer({ packageName: pkg, orgId: "org-1", editorSource: false }, deps)).toBeNull();
    }
  });
});
