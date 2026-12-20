/**
 * cinatra#5365: an extension tool is classified and offered in chat with no
 * line in core.
 *
 * - its access class comes from its own MCP markings (`readOnlyHint: true`
 *   gives `read`, otherwise `execute`); a stricter class declared on the
 *   registration wins, a looser one is ignored;
 * - the one install pipeline records the chat class each tool of the installed
 *   version declared, so the delegated-chat evaluator admits it; a tool that
 *   declares no chat class is not admitted.
 *
 * The extensions and tool names are made up.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostMcpToolRegistration } from "@cinatra-ai/sdk-extensions";
import { evaluateDelegatedChatAdmission } from "@cinatra-ai/mcp-server/delegated-chat-admission";

import * as auditModule from "@/lib/authz/audit";
import { enforceMcpBoundary } from "@/lib/authz/mcp-boundary";
import {
  _resetExtensionMcpForTests,
  buildReplayedExtensionToolConfig,
  createSelfPrimitiveRecordingServer,
  listExtensionMcpTools,
  markEffectiveExtensionMcpTools,
  registerExtensionMcpTool,
  type CapturedHostPrimitive,
} from "@/lib/extension-mcp-registry";
import {
  __setDelegatedChatAdmissionStoreIoForTests,
  loadDelegatedChatAdmissionSnapshot,
} from "@/lib/delegated-chat-admission-store";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { admitInstalledExtensionChatTools } from "@/lib/extension-install-pipeline-deps";

const PKG = "@acme-test/ledger-pack";
const VERSION = "1.4.0";
const memberCtx = () => ({ orgId: "org-1", userId: "user-1", platformRole: undefined as never });

const handler = async () => ({ content: [] });

/** A registration as an extension's `register(ctx)` writes it; the markings and class ride as written. */
function tool(name: string, extra: Record<string, unknown> = {}): HostMcpToolRegistration {
  return { name, description: name, handler, ...extra } as HostMcpToolRegistration;
}

const READ_ONLY = { title: "t", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { title: "t", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

/** Register `tools` for the made-up package and make them effective, as a server build does. */
function registerPack(tools: HostMcpToolRegistration[], packageName = PKG, version = VERSION): void {
  for (const t of tools) registerExtensionMcpTool(packageName, t, { resolvedVersion: version });
  markEffectiveExtensionMcpTools(tools.map((t) => ({ name: t.name, packageName })));
}

/** The boundary's audit row for one call of `name`. */
async function boundaryAudit(name: string, auditSpy: ReturnType<typeof vi.spyOn>) {
  const decision = await enforceMcpBoundary({ primitiveName: name, ctx: memberCtx(), delegatedRestricted: false });
  const row = auditSpy.mock.calls
    .map((c: unknown[]) => c[0] as { operation?: string; metadata?: Record<string, unknown> })
    .find((r: { operation?: string }) => r?.operation === name);
  return { decision, metadata: row?.metadata ?? {} };
}

describe("an extension tool's access class comes from its markings (cinatra#5365)", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    _resetExtensionMcpForTests();
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
  });
  afterEach(() => {
    auditSpy.mockRestore();
    _resetExtensionMcpForTests();
  });

  it("a read-only-marked tool is classified read: its permission is enforced at the boundary", async () => {
    registerPack([tool("acme_ledger_entries_get", { annotations: READ_ONLY })]);
    const { decision, metadata } = await boundaryAudit("acme_ledger_entries_get", auditSpy);
    expect(decision.allowed).toBe(true);
    expect(metadata).toMatchObject({ mode: "enforced", requiredPermission: "settings.read" });
    expect(metadata).not.toHaveProperty("effect");
    expect(metadata).not.toHaveProperty("deferredToHandler");
  });

  it("an unmarked tool and a tool marked as writing are classified execute", async () => {
    registerPack([tool("acme_ledger_entry_post"), tool("acme_ledger_entry_book", { annotations: WRITES })]);
    for (const name of ["acme_ledger_entry_post", "acme_ledger_entry_book"]) {
      const { decision, metadata } = await boundaryAudit(name, auditSpy);
      expect(decision.allowed).toBe(true);
      expect(metadata).toMatchObject({ effect: "execute", classificationSource: "extension_mcp_registry", packageName: PKG });
    }
  });

  it("a declared admin class stays admin, also on a read-only-marked tool", async () => {
    registerPack([
      tool("acme_ledger_period_close", { access: "admin" }),
      tool("acme_ledger_audit_get", { annotations: READ_ONLY, access: "admin" }),
    ]);
    for (const name of ["acme_ledger_period_close", "acme_ledger_audit_get"]) {
      const { metadata } = await boundaryAudit(name, auditSpy);
      expect(metadata).toMatchObject({ effect: "admin", requiredPermission: "settings.update", packageName: PKG });
    }
  });

  it("a declared class looser than the markings is ignored; list is taken on a read-only-marked tool", async () => {
    registerPack([
      tool("acme_ledger_entry_import", { access: "read" }),
      tool("acme_ledger_accounts_list", { annotations: READ_ONLY, access: "list" }),
      tool("acme_ledger_entry_merge", { access: "everything" }),
    ]);
    expect((await boundaryAudit("acme_ledger_entry_import", auditSpy)).metadata).toMatchObject({ effect: "execute" });
    expect((await boundaryAudit("acme_ledger_entry_merge", auditSpy)).metadata).toMatchObject({ effect: "execute" });
    const listed = await boundaryAudit("acme_ledger_accounts_list", auditSpy);
    expect(listed.metadata).toMatchObject({ requiredPermission: "settings.read" });
    expect(listed.metadata).not.toHaveProperty("effect");
  });
});

describe("install records the chat class each tool declares (cinatra#5365)", () => {
  let stored: string | null;
  beforeEach(() => {
    _resetExtensionMcpForTests();
    stored = null;
    __setDelegatedChatAdmissionStoreIoForTests({
      readRaw: () => stored,
      read: <T>(_key: string, fallback: T) => (stored === null ? fallback : (JSON.parse(stored) as T)),
      cas: (_key, value, expectedRaw) => {
        if (stored !== expectedRaw) return false;
        stored = JSON.stringify(value);
        return true;
      },
      insertIfAbsent: (_key, value) => {
        if (stored === null) stored = JSON.stringify(value);
      },
      write: (_key, value) => {
        stored = JSON.stringify(value);
      },
    });
  });
  afterEach(() => {
    __setDelegatedChatAdmissionStoreIoForTests(null);
    _resetExtensionMcpForTests();
  });

  /** The chat decision for one registered tool of the made-up package, as the live transport plans it. */
  async function chatDecision(name: string) {
    const entry = listExtensionMcpTools().find((t) => t.name === name);
    if (!entry) throw new Error(`no registration for ${name}`);
    const handlers = new Map<string, CapturedHostPrimitive>();
    const server = createSelfPrimitiveRecordingServer(handlers);
    server.registerTool(
      name,
      buildReplayedExtensionToolConfig(name, entry, { ownerPackage: entry.packageName, resolvedVersion: entry.resolvedVersion }),
      handler as never,
    );
    const planned = handlers.get(name)!.planned;
    return evaluateDelegatedChatAdmission(planned, await loadDelegatedChatAdmissionSnapshot());
  }

  /** Install the made-up package through the install pipeline; its activation runs its `register(ctx)`. */
  async function install(tools: HostMcpToolRegistration[], version = VERSION) {
    return installExtensionFromRegistry(
      { packageName: PKG, version, orgId: null },
      makeTestInstallPipelineDeps({
        resolveIntegrity: async () => ({ integrity: "sha512-acme", registryUrl: "https://registry.example.test" }),
        activateInProcess: async () => {
          _resetExtensionMcpForTests();
          registerPack(tools, PKG, version);
          return { activated: true };
        },
        admitInstalledChatTools: admitInstalledExtensionChatTools,
      }),
    );
  }

  it("a read-only-marked tool that declares a chat class is offered in chat after install", async () => {
    const before = [tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })];
    registerPack(before);
    expect(await chatDecision("acme_ledger_entries_get")).toMatchObject({ allowed: false });

    const r = await install(before);
    expect(r.activated).toBe(true);
    expect(await chatDecision("acme_ledger_entries_get")).toEqual({ allowed: true, admittedClass: "read" });
  });

  it("a tool without a declared chat class, or that declines chat, is not admitted", async () => {
    await install([
      tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" }),
      tool("acme_ledger_accounts_get", { annotations: READ_ONLY }),
      tool("acme_ledger_totals_get", { annotations: READ_ONLY, delegatedChat: "none" }),
    ]);
    expect(await chatDecision("acme_ledger_entries_get")).toMatchObject({ allowed: true });
    expect(await chatDecision("acme_ledger_accounts_get")).toMatchObject({ allowed: false, reason: "undeclared" });
    expect(await chatDecision("acme_ledger_totals_get")).toMatchObject({ allowed: false });
  });

  it("a reinstall of the same version replaces the set: a tool that stopped declaring a chat class loses its admission", async () => {
    await install([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })]);
    await install([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "discovery" })]);
    expect(await chatDecision("acme_ledger_entries_get")).toEqual({ allowed: true, admittedClass: "discovery" });
    const records = (JSON.parse(stored!) as { records: { primitiveName: string; admittedClass: string; revoked: boolean }[] })
      .records.filter((rec) => rec.primitiveName === "acme_ledger_entries_get");
    expect(records.filter((rec) => !rec.revoked).map((rec) => rec.admittedClass)).toEqual(["discovery"]);
  });

  it("an update records the new version's classes; an activation that did not take records nothing", async () => {
    await install([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })], "2.0.0");
    expect(await chatDecision("acme_ledger_entries_get")).toMatchObject({ allowed: true });

    _resetExtensionMcpForTests();
    const r = await installExtensionFromRegistry(
      { packageName: PKG, version: "2.1.0", orgId: null },
      makeTestInstallPipelineDeps({
        resolveIntegrity: async () => ({ integrity: "sha512-acme", registryUrl: "https://registry.example.test" }),
        activateInProcess: async () => {
          registerPack([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })], PKG, "2.1.0");
          return { activated: false, reason: "failed" };
        },
        admitInstalledChatTools: admitInstalledExtensionChatTools,
      }),
    );
    expect(r.activated).toBe(false);
    expect(await chatDecision("acme_ledger_entries_get")).toMatchObject({ allowed: false, reason: "stale_version" });
  });
});
