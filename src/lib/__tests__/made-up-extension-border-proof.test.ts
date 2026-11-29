// THE BORDER, PROVEN WITH AN EXTENSION CORE DOES NOT KNOW (cinatra#5057, stage 1).
//
// What works for a made-up extension works for any extension. This suite builds
// four packages that occur nowhere in core — one connector, one agent, one
// artifact and one skill, in a scope of their own — signs them with a key it
// makes itself, installs each through the host's run-time install road
// (`runHostExtensionInstallAndActivate`: the real install pipeline, the real
// materializer, the real trust classifier, the real RuntimePackageLoader, the
// real artifact bridge rescan and renderer admission), and then asks, for each
// extension point, whether the package's contribution REACHES ITS CONSUMER IN
// CORE — not only whether a registry holds it.
//
// THE ONE EXPECTED-FAILURE LIST. A point that does not work for a made-up
// package stands in `EXPECTED_FAILURES` with the issue that opens it. A listed
// point must really fail (the test asserts the failure, so a point that starts
// to work forces its removal); an unlisted point must pass. The list only
// shrinks against the base branch (the last describe block, through the shared
// floor base guard of scripts/audit/lib/floor-base-guard.mjs).
//
// WHAT IS STUBBED: only the outermost edges, no product decision.
//   - the database reads of the install state — the canonical install rows, the
//     install anchors' row/grant/journal reads, the artifact install-row reads —
//     answer from ONE in-memory state that the install pipeline itself writes
//     (the same kind of in-memory state `extension-install-e2e.test.ts` uses);
//   - the audit writer (a database write);
//   - the session read (`getAuthSession`, answered "no session");
//   - the skills store behind the skills primitives (a database), answered from
//     the registration the real skill-id derivation gives the installed package.
// No network, no database server, no registry: the tarball bytes are injected.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";

import {
  LLM_TOOLBOX_CAPABILITY,
  CRM_PROVIDER_CAPABILITY,
  PM_PROVIDER_CAPABILITY,
  EMAIL_SEND_CAPABILITY,
  BLOG_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  LLM_PROVIDER_SURFACE_CAPABILITY,
  LLM_PROVIDER_ADAPTER_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { LLM_PROVIDER_ADAPTER_ABI_VERSION } from "@cinatra-ai/sdk-extensions";
import { ARTIFACT_UI_ABI_VERSION } from "@cinatra-ai/sdk-extensions/artifact-contract";
import {
  buildClientBundleSignaturePayload,
  type AdmittedClientBundleTuple,
} from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

// The floor base guard every ratchet gate shares (no workflow change needed: it
// reads the pull request's base branch from the platform's own variable).
import {
  compareFloorWithBase,
  newKeys,
} from "../../../scripts/audit/lib/floor-base-guard.mjs";

// ---------------------------------------------------------------------------
// The made-up extensions. The scope and the slug occur nowhere in core.
// ---------------------------------------------------------------------------
const SCOPE = "@quorvane";
const SLUG = "vellith";
const CONNECTOR = `${SCOPE}/${SLUG}-connector`;
const AGENT = `${SCOPE}/${SLUG}-agent`;
const ARTIFACT = `${SCOPE}/${SLUG}-artifact`;
const SKILL = `${SCOPE}/${SLUG}-skill`;
// A made-up INCUMBENT: the provider already installed for each family, so the
// made-up connector arrives as the SECOND provider (cinatra#5057 family rule).
const INCUMBENT = `${SCOPE}/first-${SLUG}-connector`;
const VERSION = "1.0.0";
const REGISTRY = "https://registry.cinatra.ai";
const TOOL = `${SLUG}_echo`;
const ACTION = `${SLUG}-ping`;
const SKILL_SLUG = `${SLUG}-note`;
const ARTIFACT_TYPE = `${ARTIFACT}:note`;
const ARTIFACT_MIME = `text/x-${SLUG}`;
const DECLARED_TOOL = `${SLUG}_tally`;
const PROVIDER_ID = `${SLUG}-provider`;

// ---------------------------------------------------------------------------
// THE ONE EXPECTED-FAILURE LIST. One line per point: "<point id>": "<issue>".
// The block between the two marker lines is read again at the base branch by the
// shrink guard below — keep one entry per line.
// ---------------------------------------------------------------------------
// BEGIN EXPECTED-FAILURES
const EXPECTED_FAILURES: Readonly<Record<string, string>> = {
  "artifact.create-from-template": "cinatra#5061",
  "skill.step-skill-lookup": "cinatra#5061",
  "family.llm-provider-adapter": "cinatra#4525",
  "family.blog-system": "cinatra#4850",
  "family.social-media-system": "cinatra#4850",
  "artifact.representation-resolution": "NEEDS-ISSUE: a run-time installed artifact renderer is never bound as a representation viewer; providers come only from the build-time renderer map",
  "connector.jobs-worker": "NEEDS-ISSUE: ctx.jobs.registerWorker throws for every extension; the host job dispatcher is a static list",
};
// END EXPECTED-FAILURES

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "..", "..", "..");
const THIS_FILE_REL = path.relative(REPO_ROOT, THIS_FILE).split(path.sep).join("/");

// ---------------------------------------------------------------------------
// One in-memory install state: the pipeline WRITES it, every reader READS it.
// ---------------------------------------------------------------------------
type MemInstall = {
  id: string;
  kind: string;
  version: string;
  source: { integrity: string; contentHash: string; signature: string } | null;
  grant: { status: string; approvedPorts: string[] } | null;
  journal: { phase: string; digest: string | null } | null;
};
const mem = vi.hoisted(() => ({
  installs: new Map<string, MemInstall>(),
  // The skills the real skill-id derivation registered for installed packages.
  skills: new Map<string, { id: string; name: string; description: string; packageName: string }>(),
}));

function canonicalRowFor(packageName: string) {
  const row = mem.installs.get(packageName);
  if (!row) return null;
  return {
    id: row.id,
    packageName,
    ownerLevel: "platform" as const,
    ownerId: null,
    organizationId: null,
    kind: row.kind,
    status: "active" as const,
    version: row.version,
    isDefault: true,
    source: {
      type: "verdaccio" as const,
      registryUrl: REGISTRY,
      version: row.version,
      integrity: row.source?.integrity ?? "pending-resolution",
      ...(row.source ? { contentHash: row.source.contentHash, signature: row.source.signature } : {}),
    },
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

// Database edge 1: the canonical install rows.
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readInstalledExtensionsByPackageName: async (packageName: string) => {
      const row = canonicalRowFor(packageName);
      return row ? [row] : [];
    },
    listInstalledExtensions: async () =>
      [...mem.installs.keys()].map((name) => canonicalRowFor(name)).filter(Boolean),
  };
});

// Database edge 2: the anchor factories read rows, grants and journal rows from
// the database. The REAL `resolveInstallAnchor` decides over the in-memory reads.
vi.mock("@/lib/extension-install-anchor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-anchor")>();
  const depsFor = (orgId: string | null) => ({
    orgId,
    readActiveInstall: async (packageName: string) => {
      const row = mem.installs.get(packageName);
      if (!row?.source) return null;
      return {
        id: row.id,
        status: "active",
        kind: row.kind,
        organizationId: null,
        source: {
          type: "verdaccio",
          registryUrl: REGISTRY,
          integrity: row.source.integrity,
          contentHash: row.source.contentHash,
          version: row.version,
          signature: row.source.signature,
        },
      };
    },
    readGrant: async (packageName: string) => {
      const g = mem.installs.get(packageName)?.grant;
      return g ? { status: g.status, approvedPorts: g.approvedPorts, orgId: null } : null;
    },
    readInstallOp: async (packageName: string) => mem.installs.get(packageName)?.journal ?? null,
  });
  return {
    ...actual,
    makeDefaultInstallAnchorResolver: async (orgId: string | null = null) => (packageName: string) =>
      actual.resolveInstallAnchor(packageName, depsFor(orgId)),
    makeDefaultInstallAnchorsResolver: async (orgId: string | null = null) => async (packageName: string) => {
      const anchor = await actual.resolveInstallAnchor(packageName, depsFor(orgId));
      return anchor ? [anchor] : [];
    },
  };
});

// Database edge 3: the artifact install-row reads of the bridge rescan.
vi.mock("@/lib/artifacts/artifact-extension-access", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const live = async (packageName: string) => mem.installs.get(packageName)?.journal?.phase === "finalized";
  return { ...actual, isArtifactExtensionWriteAllowed: live, hasLiveInstallRow: live };
});

// Database edge 4: the audit writer.
vi.mock("@/lib/authz/audit", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, logAuditEvent: async () => undefined };
});

// Session edge: no signed-in session.
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAuthSession: async () => null, getActorContext: async () => null };
});

// Database edge 5: the skills store behind the skills primitives.
vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({
  createSkillsPrimitiveHandlers: () => ({
    skills_installed_get: async (request: { input: { skillId?: unknown } }) =>
      mem.skills.get(String(request.input?.skillId ?? "")) ?? null,
  }),
}));

// The install pipeline's persistence seams answer from the in-memory state; every
// store reader and the in-process activator are the production ones.
vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  return {
    ...actual,
    makeDefaultInstallPipelineDeps: async () => {
      const { materializePackageToStore } = await import("@/lib/extension-package-store");
      const { readRequestedHostPortsFromStore } = await import("@/lib/extension-host-port-grants");
      const { readConnectorAccessDeclarationFromStore } = await import("@/lib/connector-access-config-host");
      const { readSkillPackagingSignalsFromStore } = await import("@/lib/skill-packaging-install-gate");
      const { readAssistantInstallSignalsFromStore } = await import("@/lib/assistant-declaration-host");
      const real = await import("@/lib/extension-runtime-activate");
      const packed = (globalThis as { __madeUpPacked?: Map<string, { bytes: Buffer; integrity: string; signature: string }> })
        .__madeUpPacked!;
      return actual.makeTestInstallPipelineDeps({
        // The made-up packages are SIGNED, so the transition lever stays off.
        allowMarketplaceBootstrapTrust: () => false,
        resolveIntegrity: async (packageName: string) => {
          const p = packed.get(packageName)!;
          return { integrity: p.integrity, registryUrl: REGISTRY, signature: p.signature };
        },
        materialize: async (i) => {
          const p = packed.get(i.packageName)!;
          const m = await materializePackageToStore(
            {
              packageName: i.packageName,
              version: i.version,
              expectedIntegrity: i.expectedIntegrity,
              registryUrl: i.registryUrl,
              storeRoot: i.storeRoot,
              expectedKind: i.expectedKind,
            },
            { fetchTarball: async () => ({ bytes: p.bytes, integrity: p.integrity }), now: () => "2026-11-29T00:00:00.000Z" },
          );
          return { storeDir: m.storeDir, digest: m.digest, integrity: m.integrity, contentHash: m.contentHash };
        },
        readRequestedPorts: (storeDir: string) => readRequestedHostPortsFromStore(storeDir),
        readAccessDeclaration: (storeDir: string) => readConnectorAccessDeclarationFromStore(storeDir),
        readSkillPackagingSignals: (storeDir: string) => readSkillPackagingSignalsFromStore(storeDir),
        readAssistantInstallSignals: (storeDir: string) => readAssistantInstallSignalsFromStore(storeDir),
        recordProvenance: async (p) => {
          const row = mem.installs.get(p.packageName)!;
          row.source = { integrity: p.integrity, contentHash: p.contentHash, signature: packed.get(p.packageName)!.signature };
        },
        recordRequestedGrant: async (g) => {
          mem.installs.get(g.packageName)!.grant = { status: "pending", approvedPorts: [] };
        },
        approveGrant: async (g) => {
          mem.installs.get(g.packageName)!.grant = { status: "approved", approvedPorts: [...g.approvedPorts] };
        },
        beginInstallOp: async (b) => {
          mem.installs.get(b.packageName)!.journal = { phase: "materialized", digest: b.digest ?? null };
        },
        advanceInstallOpPhase: async (a) => {
          for (const row of mem.installs.values()) {
            if (row.journal && row.journal.phase !== "finalized") row.journal.phase = a.phase;
          }
        },
        finalizeInstallOp: async () => {
          for (const row of mem.installs.values()) {
            if (row.journal) row.journal.phase = "finalized";
          }
        },
        activateInProcess: async (i) => {
          const results = await real.activateInstalledPackageInProcess(i.packageName, i.orgId, {
            currentStoreDir: i.storeDir,
            ...(i.storeRoot ? { storeRoot: i.storeRoot } : {}),
          });
          const { activated, reason } = real.summarizeActivation(results, i.packageName);
          return reason === undefined ? { activated } : { activated, reason };
        },
      });
    },
  };
});

// --- product modules (imported after the edge stubs) -----------------------
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { sriForBytes } from "@/lib/extension-package-store-core";
import {
  listExtensionMcpTools,
  buildReplayedExtensionToolConfig,
  markEffectiveExtensionMcpTools,
  UNRESOLVED_EXTENSION_VERSION,
} from "@/lib/extension-mcp-registry";
import {
  planExtensionToolDiscovery,
  dispatchPlannedExtensionMcpTool,
  wrapExtensionToolResult,
} from "@/lib/extension-edge-bound-serving";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "../../../packages/mcp-server/src/request-context";
import { registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { buildToolboxProviderTools } from "@/lib/llm-toolbox-providers";
import { getLlmProviderSurface, getLlmProviderAdapterSurface } from "@/lib/llm-provider-surfaces";
import { findEmailSendProvider } from "@/lib/email-send-providers";
import { resolveBlogSystem } from "@/lib/blog-system-provider";
import { resolveSocialMediaSystem } from "@/lib/social-media-system-provider";
import "@/lib/register-crm-providers";
import "@/lib/register-pm-providers";
import { lookupCrmProvider, lookupPmProvider } from "@cinatra-ai/sdk-extensions";
import { resolveExtensionUiAction } from "@/lib/extension-ui-registry";
import { objectTypeRegistry } from "@cinatra-ai/objects";
import {
  resolveSemanticDispatch,
  resolveRepresentationDispatch,
  classifyLoadablePath,
} from "@/app/artifacts/[id]/renderer-resolution";
import { createArtifactFromTemplate } from "@/app/artifacts/library-import-actions";
import { deriveSkillRegistration } from "../../../packages/skills/src/extension-skill-resolver";
import { fetchSkillsBySlug } from "../../../packages/agents/src/skill-actions";
import { dispatchExtensionTool } from "@/lib/extension-tool-dispatch";
import { resolveRuntimeConnectorUiRecord } from "@/lib/extension-install-resolution";
import { chooseConnectorUiRender } from "@/lib/connector-ui-render";
import type { ActorContext } from "@/lib/authz/actor-context";

// ---------------------------------------------------------------------------
// The package builders. The shapes follow tests/e2e/extensions-upload/
// upload-any-kind.spec.ts and src/lib/__tests__/extension-install-e2e.test.ts;
// nothing is derived from a first-party pack.
// ---------------------------------------------------------------------------
const signingKeys = generateExtensionSigningKeyPair();

const CONNECTOR_PORTS = ["mcp", "capabilities", "ui", "jobs"];

// The connector's register(ctx): one contribution per extension point. The
// capability ids are the SDK's contract ids, which any extension writes.
const CONNECTOR_REGISTER = `
globalThis.__vellithEvents ??= {};
export function register(ctx) {
  ctx.mcp.registerTool({
    name: ${JSON.stringify(TOOL)},
    description: "Echo a text back with the connector's own prefix.",
    handler: async (input) => ({ answer: "vellith:" + String((input && input.text) ?? "") }),
  });
  ctx.ui.registerAction({ id: ${JSON.stringify(ACTION)}, handler: async (input) => ({ pong: input }) });
  ctx.capabilities.registerProvider(${JSON.stringify(LLM_TOOLBOX_CAPABILITY)}, {
    impl: {
      toolboxId: ${JSON.stringify(`${SLUG}-toolbox`)},
      build: async () => [{ type: "mcp", serverLabel: ${JSON.stringify(SLUG)}, serverUrl: "https://${SLUG}.invalid/mcp" }],
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(LLM_PROVIDER_SURFACE_CAPABILITY)}, {
    impl: { providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up" },
  });
  try {
    ctx.capabilities.registerProvider(${JSON.stringify(LLM_PROVIDER_ADAPTER_CAPABILITY)}, {
      impl: { providerId: ${JSON.stringify(PROVIDER_ID)}, abiVersion: ${JSON.stringify(LLM_PROVIDER_ADAPTER_ABI_VERSION)}, createAdapter: () => ({}) },
    });
  } catch (e) {
    globalThis.__vellithEvents.adapterRefused = String(e && e.message);
  }
  ctx.capabilities.registerProvider(${JSON.stringify(CRM_PROVIDER_CAPABILITY)}, {
    impl: { providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up" },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(PM_PROVIDER_CAPABILITY)}, {
    impl: {
      providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up",
      upsertTriggerTask: async () => ({}), deleteTriggerTask: async () => ({}), readTriggerTask: async () => null,
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(EMAIL_SEND_CAPABILITY)}, {
    impl: {
      definition: { connectorId: ${JSON.stringify(PROVIDER_ID)}, name: "Vellith mail" }, marker: "made-up",
      send: async () => ({}), findReply: async () => null, getStatus: async () => ({}),
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(BLOG_SYSTEM_CAPABILITY)}, {
    impl: {
      marker: "made-up",
      buildDraftPayload: () => ({}), materializeBlogImage: async () => null, getWordPressContentConverter: () => null,
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(SOCIAL_MEDIA_SYSTEM_CAPABILITY)}, {
    impl: { marker: "made-up", publishPost: async () => ({}) },
  });
  try {
    ctx.jobs.registerWorker(${JSON.stringify(`${SLUG}-job`)}, async () => undefined);
    globalThis.__vellithEvents.workerAccepted = true;
  } catch (e) {
    globalThis.__vellithEvents.workerRefused = String(e && e.message);
  }
}
`;

const AGENT_FLOW = JSON.stringify({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: `${SLUG}-agent-flow`,
  name: "Vellith Agent",
  description: "A deterministic flow of a made-up agent.",
  inputs: [{ title: "note", type: "string" }],
  outputs: [{ title: "note", type: "string" }],
  start_node: { $component_ref: `${SLUG}-start` },
  nodes: [{ $component_ref: `${SLUG}-start` }, { $component_ref: `${SLUG}-end` }],
  control_flow_connections: [
    {
      component_type: "ControlFlowEdge",
      id: `${SLUG}-start->end`,
      name: "start->end",
      from_node: { $component_ref: `${SLUG}-start` },
      to_node: { $component_ref: `${SLUG}-end` },
    },
  ],
  data_flow_connections: [],
  $referenced_components: {
    [`${SLUG}-start`]: {
      component_type: "StartNode",
      id: `${SLUG}-start`,
      name: "start",
      inputs: [{ title: "note", type: "string" }],
      outputs: [{ title: "note", type: "string" }],
      branches: ["next"],
    },
    [`${SLUG}-end`]: {
      component_type: "EndNode",
      id: `${SLUG}-end`,
      name: "end",
      inputs: [{ title: "note", type: "string" }],
      outputs: [{ title: "note", type: "string" }],
      branches: [],
      branch_name: "next",
    },
  },
});

const BUNDLE_BYTES = Buffer.from("export default function VellithNote(){return null}\n", "utf8");

function rendererTuple(): AdmittedClientBundleTuple {
  return {
    packageName: ARTIFACT,
    slot: "detail",
    digest: createHash("sha512").update(BUNDLE_BYTES).digest("hex"),
    entry: "bundle.js",
    propsApiVersion: 1,
    sdkAbiRange: "^2.4.0",
    reactPeerRange: "^19.0.0",
    reactDomPeerRange: "^19.0.0",
    tokenModuleAbi: "1.0.0",
  };
}

function signRendererBundle(t: AdmittedClientBundleTuple, integrity: string): string {
  const key = createPrivateKey({
    key: Buffer.from(signingKeys.privateKeyPkcs8DerB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(buildClientBundleSignaturePayload({ ...t, integrity }), "utf8"), key).toString(
    "base64",
  );
}

type PackageFiles = { manifest: Record<string, unknown>; files: Array<{ name: string; content: string | Buffer }> };

function packageFiles(kind: "connector" | "agent" | "artifact" | "skill"): PackageFiles {
  if (kind === "connector") {
    return {
      manifest: {
        name: CONNECTOR,
        version: VERSION,
        cinatra: {
          kind: "connector",
          serverEntry: "./register.mjs",
          requestedHostPorts: CONNECTOR_PORTS,
          sdkAbiRange: "^2",
          uiSurface: "schema-config",
          configSchema: {
            title: "Vellith connector",
            description: "A made-up connector.",
            fields: [{ kind: "text", key: "endpoint", label: "Endpoint" }],
          },
        },
      },
      files: [
        { name: "register.mjs", content: CONNECTOR_REGISTER },
        {
          name: "cinatra/config.json",
          content: JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
        },
      ],
    };
  }
  if (kind === "agent") {
    return {
      manifest: {
        name: AGENT,
        version: VERSION,
        cinatra: {
          kind: "agent",
          packageType: "agent",
          manifestVersion: 1,
          sourceTemplateId: `${SLUG}-template`,
          sourceVersionId: `${SLUG}-version`,
          sourceVersionNumber: 1,
          riskLevel: "low",
          hasApprovalGates: false,
          toolAccess: [],
          ownerOrgId: null,
          tools: [{ name: DECLARED_TOOL, module: "./tools/tally.mjs" }],
        },
      },
      files: [
        { name: "cinatra/oas.json", content: AGENT_FLOW },
        {
          name: "tools/tally.mjs",
          content:
            "export async function extensionTool({ input }) {\n" +
            "  const items = Array.isArray(input.items) ? input.items : [];\n" +
            "  return { tally: items.length, by: 'vellith' };\n" +
            "}\n",
        },
      ],
    };
  }
  if (kind === "artifact") {
    const accepts = { file: { mimeTypes: [ARTIFACT_MIME] } };
    const objectTypes = [{ type: ARTIFACT_TYPE, claim: "dedicated" }];
    const ui = {
      abiVersion: ARTIFACT_UI_ABI_VERSION,
      sdkAbiRange: "^2",
      renderers: { detail: { entry: "./bundle.js", propsApiVersion: 1, representations: [ARTIFACT_MIME] } },
    };
    const t = rendererTuple();
    const integrity = `sha512-${createHash("sha512").update(BUNDLE_BYTES).digest("base64")}`;
    return {
      manifest: { name: ARTIFACT, version: VERSION, cinatra: { kind: "artifact", artifact: { accepts, objectTypes, ui } } },
      files: [
        { name: "cinatra/artifact.json", content: JSON.stringify({ accepts, objectTypes, ui }) },
        { name: "bundle.js", content: BUNDLE_BYTES },
        {
          name: "client-bundle.manifest.json",
          content: JSON.stringify({
            tuple: t,
            integrity,
            signature: signRendererBundle(t, integrity),
            scheme: "cinatra-artifact-client-bundle/v1",
          }),
        },
      ],
    };
  }
  return {
    manifest: { name: SKILL, version: VERSION, cinatra: { kind: "skill" } },
    files: [
      {
        name: `skills/${SKILL_SLUG}/SKILL.md`,
        content: `---\nname: ${SKILL_SLUG}\ndescription: A skill of a made-up package.\n---\nWrite a vellith note.\n`,
      },
    ],
  };
}

let workDir: string;
let storeRoot: string;
const packed = new Map<string, { bytes: Buffer; integrity: string; signature: string }>();
const installResults = new Map<string, Awaited<ReturnType<typeof runHostExtensionInstallAndActivate>>>();
const savedEnv: Record<string, string | undefined> = {};

async function pack(kind: "connector" | "agent" | "artifact" | "skill"): Promise<string> {
  const { manifest, files } = packageFiles(kind);
  const name = String(manifest.name);
  const src = path.join(workDir, "src", kind, "package");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify(manifest));
  for (const f of files) {
    await mkdir(path.dirname(path.join(src, f.name)), { recursive: true });
    await writeFile(path.join(src, f.name), f.content);
  }
  const out = path.join(workDir, `${kind}.tgz`);
  await tar.c({ gzip: true, cwd: path.join(workDir, "src", kind), file: out, portable: true, mtime: new Date(0) }, ["package"]);
  const bytes = await readFile(out);
  const integrity = sriForBytes(bytes, "sha512");
  packed.set(name, {
    bytes,
    integrity,
    signature: signExtension({ packageName: name, version: VERSION, integrity }, signingKeys.privateKeyPkcs8DerB64),
  });
  return name;
}

// The dispatcher's placeholder row, then the host's install-and-activate hook.
async function install(packageName: string, kind: string): Promise<void> {
  mem.installs.set(packageName, {
    id: `iext_${packageName.split("/")[1]}`,
    kind,
    version: VERSION,
    source: null,
    grant: null,
    journal: null,
  });
  installResults.set(packageName, await runHostExtensionInstallAndActivate(packageName, null, VERSION));
}

function setEnv(name: string, value: string | undefined) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

declare global {
  // eslint-disable-next-line no-var
  var __vellithEvents: { adapterRefused?: string; workerAccepted?: boolean; workerRefused?: string } | undefined;
  // eslint-disable-next-line no-var
  var __madeUpPacked: Map<string, { bytes: Buffer; integrity: string; signature: string }> | undefined;
}

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "cinatra-made-up-border-"));
  storeRoot = path.join(workDir, "data", "extensions");
  setEnv("CINATRA_EXTENSION_DATA_ROOT", storeRoot);
  setEnv("CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS", signingKeys.publicKeyDerB64);
  setEnv("CINATRA_EXTENSION_REQUIRE_SIGNATURES", undefined);
  setEnv("CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP", undefined);
  globalThis.__vellithEvents = {};
  globalThis.__madeUpPacked = packed;

  // The incumbent of each singleton/selectable family, already installed.
  const incumbent = { packageName: INCUMBENT };
  registerCapabilityProvider(BLOG_SYSTEM_CAPABILITY, {
    ...incumbent,
    impl: { marker: "incumbent", buildDraftPayload: () => ({}), materializeBlogImage: async () => null, getWordPressContentConverter: () => null },
  });
  registerCapabilityProvider(SOCIAL_MEDIA_SYSTEM_CAPABILITY, {
    ...incumbent,
    impl: { marker: "incumbent", publishPost: async () => ({}) },
  });
  registerCapabilityProvider(CRM_PROVIDER_CAPABILITY, { ...incumbent, impl: { providerId: `first-${SLUG}`, marker: "incumbent" } });
  registerCapabilityProvider(PM_PROVIDER_CAPABILITY, {
    ...incumbent,
    impl: { providerId: `first-${SLUG}`, marker: "incumbent", upsertTriggerTask: async () => ({}), deleteTriggerTask: async () => ({}), readTriggerTask: async () => null },
  });
  registerCapabilityProvider(EMAIL_SEND_CAPABILITY, {
    ...incumbent,
    impl: { definition: { connectorId: `first-${SLUG}`, name: "First" }, marker: "incumbent", send: async () => ({}), findReply: async () => null, getStatus: async () => ({}) },
  });
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { ...incumbent, impl: { providerId: `first-${SLUG}`, marker: "incumbent" } });

  for (const kind of ["connector", "agent", "artifact", "skill"] as const) {
    const name = await pack(kind);
    await install(name, kind);
  }

  // The skill: the REAL skill-id derivation over the installed package's own
  // skills folder is what the skills store registers it under.
  const skillDirs = await readdir(path.join(storeRoot, "skill"), { recursive: true });
  const skillMd = skillDirs.find((p) => String(p).endsWith(`skills/${SKILL_SLUG}/SKILL.md`));
  if (skillMd) {
    const reg = deriveSkillRegistration(SKILL, SKILL.split("/")[1], SKILL_SLUG);
    mem.skills.set(reg.skillId, {
      id: reg.skillId,
      name: SKILL_SLUG,
      description: "A skill of a made-up package.",
      packageName: reg.packageName,
    });
  }
}, 60_000);

afterAll(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

// ---------------------------------------------------------------------------
// The points. Each throws (an assertion) when the made-up contribution does not
// reach its consumer in core.
// ---------------------------------------------------------------------------
const member: McpRequestContext = { orgId: "org-made-up", userId: "user-made-up" } as McpRequestContext;
const actor: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-made-up",
  organizationId: null as unknown as string,
  platformRole: "platform_admin",
  authSource: "ui",
  policyVersion: "v2",
} as ActorContext;

type ToolResult = { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown; isError?: boolean };

const POINTS: Record<string, () => Promise<void>> = {
  // (a) The tool goes the road a `ctx.mcp.registerTool` tool takes to the MCP
  // server: the default registry, the per-request discovery plan, the replayed
  // config, the runtime server's one choke point and the real boundary.
  "connector.mcp-tool-call": async () => {
    const discovery = await planExtensionToolDiscovery(listExtensionMcpTools(), {});
    const entry = discovery.entries.find((e) => e.tool.name === TOOL);
    expect(entry?.mode, "the made-up tool is in the discovery plan").toBe("default");
    if (entry?.mode !== "default") return;
    const registration = entry.tool;
    expect(registration.packageName).toBe(CONNECTOR);
    const resolvedVersion = registration.resolvedVersion ?? null;
    const runtime = await createMcpRuntimeServer({
      name: "made-up-border-proof",
      version: "0.0.0",
      registerCapabilities: (server) => {
        (server.registerTool as unknown as (n: string, c: unknown, h: (i: unknown) => unknown) => unknown)(
          TOOL,
          buildReplayedExtensionToolConfig(TOOL, registration, {
            ownerPackage: CONNECTOR,
            resolvedVersion,
            dispatchTarget: {
              kind: "extension-default",
              packageName: CONNECTOR,
              version: resolvedVersion ?? UNRESOLVED_EXTENSION_VERSION,
              name: TOOL.toLowerCase(),
            },
          }),
          async (input: unknown) =>
            wrapExtensionToolResult(await dispatchPlannedExtensionMcpTool({ expected: "default", tool: registration }, input)),
        );
      },
    });
    // The server build publishes the effective set the boundary keys on.
    markEffectiveExtensionMcpTools([{ name: TOOL, packageName: CONNECTOR }]);
    const served = (runtime as unknown as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })
      ._registeredTools[TOOL];
    expect(served, "the runtime server serves the made-up tool").toBeTruthy();
    const result = (await mcpRequestContextStorage.run(member, () =>
      served!.handler({ text: "hello" }, {}),
    )) as ToolResult;
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toEqual({ answer: "vellith:hello" });
  },

  // (b) A capability the connector provides is the one a core consumer resolves.
  "connector.capability-consumer": async () => {
    const tools = await buildToolboxProviderTools(`${SLUG}-toolbox`, "openai");
    expect(tools).toEqual([{ type: "mcp", serverLabel: SLUG, serverUrl: `https://${SLUG}.invalid/mcp` }]);
  },

  // Added from the inventory: a `ctx.ui.registerAction` action is resolved by id
  // the way the extension action route resolves it, and answers.
  "connector.ui-action": async () => {
    const action = resolveExtensionUiAction(CONNECTOR, ACTION);
    expect(action, "the action route resolves the made-up action").toBeTruthy();
    await expect(action!.handler({ n: 1 })).resolves.toEqual({ pong: { n: 1 } });
  },

  // Added from the inventory: a `ctx.jobs.registerWorker` worker is accepted.
  "connector.jobs-worker": async () => {
    expect(globalThis.__vellithEvents?.workerRefused, "registerWorker refused the made-up worker").toBeUndefined();
    expect(globalThis.__vellithEvents?.workerAccepted).toBe(true);
  },

  // (f) The connector's schema-config setup surface resolved from its manifest
  // through the trusted runtime record, and the render decision it drives.
  "connector.schema-config-setup": async () => {
    const record = await resolveRuntimeConnectorUiRecord(CONNECTOR, actor);
    expect(record, "the trusted runtime UI record of the made-up connector").toBeTruthy();
    const decision = chooseConnectorUiRender(record);
    expect(decision.kind).toBe("schema-config");
    if (decision.kind !== "schema-config") return;
    expect(JSON.stringify(decision.surface)).toContain('"endpoint"');
  },

  // (c) The artifact's object type is listed.
  "artifact.object-type-listed": async () => {
    expect(objectTypeRegistry.listArtifacts().map((t) => t.type)).toContain(ARTIFACT_TYPE);
    expect(objectTypeRegistry.getTypesForPackage(ARTIFACT)).toContain(ARTIFACT_TYPE);
  },

  // (c) Its renderer is the one the renderer resolution picks, and it is
  // loadable through the runtime (digest-pinned) road.
  "artifact.renderer-resolution": async () => {
    const res = resolveSemanticDispatch(ARTIFACT_TYPE, { kind: "extension", extension: ARTIFACT } as never);
    expect(res, "the semantic dispatch resolves a renderer for the made-up type").toBeTruthy();
    expect(res!.packageName).toBe(ARTIFACT);
    expect(res!.built, "the made-up renderer is loadable").toBe(true);
    expect(classifyLoadablePath(res!.generatedKey)).toBe("runtime");
  },

  // Added from the inventory: the representation viewer for the MIME type the
  // artifact accepts and its renderer declares is the made-up renderer.
  "artifact.representation-resolution": async () => {
    const res = resolveRepresentationDispatch("org-made-up", ARTIFACT_MIME, "detail");
    expect(res, "the representation dispatch resolves a viewer for the made-up MIME type").toBeTruthy();
    expect(res!.packageName).toBe(ARTIFACT);
    expect(res!.built).toBe(true);
  },

  // "Create from template" accepts the made-up artifact package.
  "artifact.create-from-template": async () => {
    const result = await createArtifactFromTemplate(ARTIFACT);
    expect(result.ok === false ? result.reason : "ok").not.toBe("invalid-extension");
  },

  // (d) The made-up skill is found by the lookup a flow step uses.
  "skill.step-skill-lookup": async () => {
    expect(mem.skills.size, "the skill registered from the installed package").toBe(1);
    const found = await fetchSkillsBySlug(SKILL_SLUG, SKILL.split("/")[1]);
    expect(found.map((s) => s.packageName)).toEqual([SKILL]);
  },

  // (e) The agent's declared tool module is dispatched through `extension_tool`.
  "agent.extension-tool": async () => {
    const result = await dispatchExtensionTool({
      packageName: AGENT,
      packageVersion: VERSION,
      orgId: null,
      cinatra: packageFiles("agent").manifest.cinatra as Record<string, unknown>,
      request: { name: DECLARED_TOOL, input: { items: ["a", "b", "c"] } },
      ports: {} as never,
    });
    expect(result).toEqual({ tally: 3, by: "vellith" });
  },

  // (g) The family contracts: the made-up SECOND provider registers and a
  // generic consumer chooses it.
  "family.llm-provider-surface": async () => {
    expect((getLlmProviderSurface(PROVIDER_ID) as { marker?: string } | null)?.marker).toBe("made-up");
  },
  "family.llm-provider-adapter": async () => {
    expect(globalThis.__vellithEvents?.adapterRefused, "the adapter registration was refused").toBeUndefined();
    expect(getLlmProviderAdapterSurface(PROVIDER_ID)).not.toBeNull();
  },
  "family.crm-provider": async () => {
    expect((lookupCrmProvider(PROVIDER_ID) as { marker?: string } | null)?.marker).toBe("made-up");
  },
  "family.pm-provider": async () => {
    expect((lookupPmProvider(PROVIDER_ID) as { marker?: string } | null)?.marker).toBe("made-up");
  },
  "family.email-send": async () => {
    expect((findEmailSendProvider(PROVIDER_ID) as { marker?: string } | null)?.marker).toBe("made-up");
  },
  "family.blog-system": async () => {
    expect((resolveBlogSystem() as { marker?: string } | null)?.marker).toBe("made-up");
  },
  "family.social-media-system": async () => {
    expect((resolveSocialMediaSystem() as { marker?: string } | null)?.marker).toBe("made-up");
  },
};

describe("a made-up extension of each kind installs through the run-time road", () => {
  it.each([CONNECTOR, AGENT, ARTIFACT, SKILL])("%s finalizes", (name) => {
    const r = installResults.get(name);
    expect(r?.finalized, JSON.stringify(r)).toBe(true);
  });

  it("the connector activates in process with its signed grant", () => {
    const r = installResults.get(CONNECTOR);
    expect(r?.activated, JSON.stringify(r)).toBe(true);
    expect(mem.installs.get(CONNECTOR)?.grant).toEqual({ status: "approved", approvedPorts: CONNECTOR_PORTS });
  });
});

describe("each extension point reaches its consumer in core, or stands on the expected-failure list", () => {
  it("every listed point names a point of this suite and an issue", () => {
    for (const [id, issue] of Object.entries(EXPECTED_FAILURES)) {
      expect(Object.keys(POINTS), `listed point ${id}`).toContain(id);
      expect(issue).toMatch(/^(cinatra#\d+|NEEDS-ISSUE: .+)$/);
    }
  });

  for (const [id, run] of Object.entries(POINTS)) {
    const issue = EXPECTED_FAILURES[id];
    if (issue === undefined) {
      it(`${id} — passes`, async () => {
        await run();
      });
    } else {
      it(`${id} — fails as listed (${issue}); remove it from the list once it passes`, async () => {
        let passed = false;
        try {
          await run();
          passed = true;
        } catch {
          passed = false;
        }
        expect(passed, `${id} now PASSES: remove it from EXPECTED_FAILURES (${issue})`).toBe(false);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// THE LIST ONLY SHRINKS against the base branch.
// ---------------------------------------------------------------------------
const BEGIN = "// BEGIN EXPECTED-FAILURES";
const END = "// END EXPECTED-FAILURES";

/** The point ids of the expected-failure block in a copy of this file. */
export function parseExpectedFailureIds(text: string): string[] {
  const lines = text.split("\n");
  const begin = lines.findIndex((l) => l.trim() === BEGIN);
  const end = lines.findIndex((l) => l.trim() === END);
  if (begin < 0 || end < begin) throw new Error("the expected-failure block markers are missing");
  const ids: string[] = [];
  for (const line of lines.slice(begin + 1, end)) {
    const m = /^\s*"([^"]+)":\s*"[^"]*",?\s*$/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

describe("the expected-failure list only shrinks against the base branch", () => {
  const head = parseExpectedFailureIds(readFileSync(THIS_FILE, "utf8"));

  it("the block in this file is the list the suite runs", () => {
    expect([...head].sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
  });

  it("a point added at head is growth; a point removed is not", () => {
    expect(newKeys(["a", "b"], ["a"])).toEqual([]);
    expect(newKeys(["a"], ["a", "c"])).toEqual(["c"]);
  });

  it("no point joins the list against the base", () => {
    const result = compareFloorWithBase({
      gate: "made-up-extension-border-proof",
      floorPath: THIS_FILE_REL,
      headFloor: head,
      parse: (text: string) => parseExpectedFailureIds(text),
      grown: (base: string[], headIds: string[]) => newKeys(base, headIds),
      repoRoot: REPO_ROOT,
    });
    // The pull request that introduces this file has no copy on its base: the
    // list is new, so it cannot have grown. Every other unreadable base fails.
    const introduced =
      result.status === "unreadable" && result.lines.some((l: string) => l.includes(`${THIS_FILE_REL} is not on the base`));
    expect(result.ok || introduced, result.lines.join("\n")).toBe(true);
  }, 90_000);
});
