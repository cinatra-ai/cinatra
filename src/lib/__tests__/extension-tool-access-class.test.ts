/**
 * cinatra#5365: an extension tool is classified and offered in chat with no
 * line in core.
 *
 * - its access class comes from its own MCP markings (`readOnlyHint: true`
 *   gives `read`, otherwise `execute`); a stricter class declared on the
 *   registration wins, a looser one is ignored;
 * - the one install pipeline records the chat class each tool of the installed
 *   version declared, so the delegated-chat evaluator admits it; a tool that
 *   declares no chat class is not admitted; the chat class is never looser
 *   than the markings (a tool not marked read-only that declares `read` or
 *   `discovery` is admitted as `dispatch`).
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
  replaceDelegatedChatAdmissionsForVersion,
} from "@/lib/delegated-chat-admission-store";
import { installExtensionFromRegistry, makeTestInstallPipelineDeps } from "@/lib/extension-install-pipeline";
import { admitInstalledExtensionChatTools } from "@/lib/extension-install-pipeline-deps";
import { beginVersionKeyedRegistration, clearVersionKeyedServingForPackage } from "@/lib/extension-version-keyed-serving";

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

  it("a tool marked as writing, or unmarked, that declares a read-type chat class is admitted as dispatch, never as read", async () => {
    await install([
      tool("acme_ledger_entry_book", { annotations: WRITES, delegatedChat: "read" }),
      tool("acme_ledger_entry_reconcile", { delegatedChat: "discovery" }),
      tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" }),
    ]);
    expect(await chatDecision("acme_ledger_entry_book")).toEqual({ allowed: true, admittedClass: "dispatch" });
    expect(await chatDecision("acme_ledger_entry_reconcile")).toEqual({ allowed: true, admittedClass: "dispatch" });
    expect(await chatDecision("acme_ledger_entries_get")).toEqual({ allowed: true, admittedClass: "read" });
    const admitted = Object.fromEntries(
      (JSON.parse(stored!) as { records: { ownerPackage: string; primitiveName: string; admittedClass: string; revoked: boolean }[] })
        .records.filter((rec) => rec.ownerPackage === PKG && !rec.revoked).map((rec) => [rec.primitiveName, rec.admittedClass]),
    );
    expect(admitted).toEqual({
      acme_ledger_entry_book: "dispatch",
      acme_ledger_entry_reconcile: "dispatch",
      acme_ledger_entries_get: "read",
    });
  });

  it("the admission writer itself never records a read-type class for a tool not marked read-only", async () => {
    expect(await replaceDelegatedChatAdmissionsForVersion(PKG, VERSION, [
      { ownerPackage: PKG, resolvedVersion: VERSION, primitiveName: "acme_ledger_entry_book", declaredClass: "read", readOnlyMarked: false },
      { ownerPackage: PKG, resolvedVersion: VERSION, primitiveName: "acme_ledger_entry_reconcile", declaredClass: "discovery", readOnlyMarked: false },
      { ownerPackage: PKG, resolvedVersion: VERSION, primitiveName: "acme_ledger_entries_get", declaredClass: "read", readOnlyMarked: true },
    ])).toBe(true);
    const records = (await loadDelegatedChatAdmissionSnapshot()).records.filter((r) => r.ownerPackage === PKG);
    expect(Object.fromEntries(records.map((r) => [r.primitiveName, r.admittedClass]))).toEqual({
      acme_ledger_entry_book: "dispatch",
      acme_ledger_entry_reconcile: "dispatch",
      acme_ledger_entries_get: "read",
    });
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

describe("the delegated-chat perimeter and side-by-side versions (cinatra#5365)", () => {
  let stored: string | null;
  let auditSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    _resetExtensionMcpForTests();
    clearVersionKeyedServingForPackage(PKG);
    stored = null;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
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
    auditSpy.mockRestore();
    clearVersionKeyedServingForPackage(PKG);
    _resetExtensionMcpForTests();
  });

  const target = (version: string, kind = "extension-default", packageName = PKG) => ({ kind, packageName, version });

  /** One call through the live boundary, as the transport makes it; with its audit row. */
  async function call(
    name: string,
    opts: { delegated: boolean; target?: ReturnType<typeof target> | null; snapshot?: boolean },
  ) {
    auditSpy.mockClear();
    const decision = await enforceMcpBoundary({
      primitiveName: name,
      ctx: { ...memberCtx(), delegatedRestricted: opts.delegated },
      delegatedRestricted: opts.delegated,
      dispatchTarget: opts.target,
      ...(opts.snapshot === false ? {} : { delegatedChatAdmissionSnapshot: await loadDelegatedChatAdmissionSnapshot() }),
    });
    const row = auditSpy.mock.calls
      .map((c: unknown[]) => c[0] as { operation?: string; metadata?: Record<string, unknown> })
      .find((r: { operation?: string }) => r?.operation === name);
    return { decision, metadata: row?.metadata ?? {} };
  }

  /** Install the made-up package through the install pipeline at `version` as the default version. */
  async function install(tools: HostMcpToolRegistration[], version = VERSION) {
    return installExtensionFromRegistry(
      { packageName: PKG, version, orgId: null },
      makeTestInstallPipelineDeps({
        resolveIntegrity: async () => ({ integrity: "sha512-acme", registryUrl: "https://registry.example.test" }),
        activateInProcess: async () => {
          registerPack(tools, PKG, version);
          return { activated: true };
        },
        admitInstalledChatTools: admitInstalledExtensionChatTools,
      }),
    );
  }

  /** Install `version` side by side: its activation retains its tools by version, the default stays. */
  async function installSideBySide(tools: HostMcpToolRegistration[], version: string) {
    return installExtensionFromRegistry(
      { packageName: PKG, version, orgId: null },
      makeTestInstallPipelineDeps({
        resolveIntegrity: async () => ({ integrity: "sha512-acme", registryUrl: "https://registry.example.test" }),
        activateInProcess: async () => {
          const sink = beginVersionKeyedRegistration(PKG, version);
          for (const t of tools) sink.retainMcpTool({ ...t, packageName: PKG });
          sink.commit();
          return { activated: true };
        },
        admitInstalledChatTools: admitInstalledExtensionChatTools,
      }),
    );
  }

  it("a tool admitted to chat at install is served on the delegated perimeter, classified off its markings", async () => {
    await install([
      tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" }),
      tool("acme_ledger_report_prepare", { delegatedChat: "dispatch" }),
    ]);
    const read = await call("acme_ledger_entries_get", { delegated: true, target: target(VERSION) });
    expect(read.decision).toEqual({ allowed: true });
    expect(read.metadata).toMatchObject({ mode: "enforced", boundary: "delegated_chat_token", requiredPermission: "settings.read" });
    expect(read.metadata).not.toHaveProperty("effect");

    const execute = await call("acme_ledger_report_prepare", { delegated: true, target: target(VERSION) });
    expect(execute.decision).toEqual({ allowed: true });
    expect(execute.metadata).toMatchObject({
      boundary: "delegated_chat_token", effect: "execute", classificationSource: "extension_mcp_registry", packageName: PKG,
    });
  });

  it("a tool with no admission for the version the call runs stays refused on the delegated perimeter", async () => {
    // Registered and declaring a chat class, but never installed: no admission.
    registerPack([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })]);
    expect((await call("acme_ledger_entries_get", { delegated: true, target: target(VERSION) })).decision)
      .toEqual({ allowed: false, reason: "unclassified_primitive", shouldBlock: true });

    // Installed (admitted at 1.4.0), but the call names another version, another
    // owner, no target or no snapshot: none is admitted.
    _resetExtensionMcpForTests();
    await install([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })]);
    for (const opts of [
      { target: target("9.9.9", "extension-versioned") },
      { target: target(VERSION, "extension-default", "@acme-test/other-pack") },
      { target: null },
      { target: target(VERSION), snapshot: false },
    ]) {
      expect((await call("acme_ledger_entries_get", { delegated: true, ...opts })).decision)
        .toMatchObject({ allowed: false, reason: "unclassified_primitive" });
    }
    // Off the perimeter the same call is classified as before.
    expect((await call("acme_ledger_entries_get", { delegated: false, target: target(VERSION) })).decision)
      .toEqual({ allowed: true });
  });

  it("an extension cannot claim a name the server build did not make effective, even when admitted", async () => {
    // As a replay that skipped a name a host tool claims: registered and admitted, never effective.
    registerExtensionMcpTool(PKG, tool("acme_ledger_shadow_get", { annotations: READ_ONLY, delegatedChat: "read" }),
      { resolvedVersion: VERSION });
    await admitInstalledExtensionChatTools({ packageName: PKG, version: VERSION });
    expect((await loadDelegatedChatAdmissionSnapshot()).records.map((r) => r.primitiveName)).toContain("acme_ledger_shadow_get");
    expect((await call("acme_ledger_shadow_get", { delegated: true, target: target(VERSION) })).decision)
      .toMatchObject({ allowed: false, reason: "unclassified_primitive" });
  });

  it("a side-by-side version is admitted and classified off its own registration, not the default's", async () => {
    // Default 1.4.0 writes, so its declared chat class `read` is admitted as
    // `dispatch`; the side-by-side 2.0.0 of the same tool is read-only and keeps `read`.
    await install([tool("acme_ledger_entries_get", { annotations: WRITES, delegatedChat: "read" })]);
    const r = await installSideBySide([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })], "2.0.0");
    expect(r.activated).toBe(true);

    const active = () => (JSON.parse(stored!) as { records: { resolvedVersion: string; admittedClass: string; revoked: boolean }[] })
      .records.filter((rec) => !rec.revoked).map((rec) => `${rec.resolvedVersion}:${rec.admittedClass}`).sort();
    expect(active()).toEqual(["1.4.0:dispatch", "2.0.0:read"]);

    // A reinstall of the side-by-side version keeps its admission.
    await installSideBySide([tool("acme_ledger_entries_get", { annotations: READ_ONLY, delegatedChat: "read" })], "2.0.0");
    expect(active()).toEqual(["1.4.0:dispatch", "2.0.0:read"]);

    // Off the perimeter: each version's call takes its own markings.
    const v2 = await call("acme_ledger_entries_get", { delegated: false, target: target("2.0.0", "extension-versioned") });
    expect(v2.metadata).toMatchObject({ requiredPermission: "settings.read" });
    expect(v2.metadata).not.toHaveProperty("effect");
    const v1 = await call("acme_ledger_entries_get", { delegated: false, target: target(VERSION) });
    expect(v1.metadata).toMatchObject({ effect: "execute", packageName: PKG });

    // On the delegated perimeter: the side-by-side version is served as read.
    const chat = await call("acme_ledger_entries_get", { delegated: true, target: target("2.0.0", "extension-versioned") });
    expect(chat.decision).toEqual({ allowed: true });
    expect(chat.metadata).toMatchObject({ boundary: "delegated_chat_token", requiredPermission: "settings.read" });

    // The default version, marked as writing, is served in chat as an execute tool, never as read.
    const chatDefault = await call("acme_ledger_entries_get", { delegated: true, target: target(VERSION) });
    expect(chatDefault.decision).toEqual({ allowed: true });
    expect(chatDefault.metadata).toMatchObject({ boundary: "delegated_chat_token", effect: "execute", packageName: PKG });
  });
});
