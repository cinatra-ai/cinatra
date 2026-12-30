// cinatra#1874 W1 — the assistant PRE-FINALIZE install gate threaded through
// the install pipeline (install choreography, seam 1): the fail-closed EARLY
// read (a malformed assistant block aborts fully inert, before any durable
// mutation), the XOR refusal (declaration ⊕ connector-executor content, AC#2),
// and the PLATFORM-SCOPE refusal (org/team/project target, AC#1). All refusals
// are pre-journal (beginInstallOp never runs) and GC the just-materialized dir.
// Pure DI tests — no registry, no DB, no filesystem.

import { sampleDeclaration, samplePackage } from "./sample-assistant-fixture";
import { describe, it, expect, vi } from "vitest";

import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import {
  parseAssistantDeclaration,
  AssistantDeclarationError,
} from "@cinatra-ai/sdk-extensions/assistant-declaration";

const REGISTRY = "https://registry.cinatra.ai";
const PKG = "@cinatra-ai/example-assistant";
const VER = "1.0.0";
const INTEGRITY = sriForBytes(Buffer.from("the-assistant-tarball"));

// A real, valid resolved assistant declaration (built through the shared parser
// so the fixture can never drift from the schema).
const VALID_DECLARATION = parseAssistantDeclaration(
  {
    formatVersion: 1,
    assistant: {
      abiVersion: 1,
      displayName: "Example",
      preferredTag: "example",
      persona: "An example assistant.",
      skillBundle: ["chat-assistant-core"],
      launch: { kind: "local" },
      delivery: { kind: "host-runtime" },
    },
  },
  { packageName: PKG },
)!;

function harness(overrides: Partial<InstallPipelineDeps> = {}) {
  const calls = {
    begun: [] as unknown[],
    gced: [] as string[],
  };
  const deps: InstallPipelineDeps = {
    ...makeTestInstallPipelineDeps(),
    resolveIntegrity: async () => ({ integrity: INTEGRITY, registryUrl: REGISTRY }),
    materialize: async () => ({
      storeDir: "/store/dir",
      digest: "dgst",
      integrity: INTEGRITY,
      contentHash: "ch",
    }),
    readRequestedPorts: async () => [],
    beginInstallOp: async (i) => {
      calls.begun.push(i);
    },
    gcStoreDir: async (dir) => {
      calls.gced.push(dir);
    },
    ...overrides,
  };
  return { deps, calls };
}

describe("install pipeline × assistant pre-finalize gate (cinatra#1874 W1)", () => {
  it("PLATFORM install: a valid assistant declaration at platform scope (orgId null) passes the gate", async () => {
    const { deps, calls } = harness({
      readAssistantInstallSignals: async () => ({
        declaration: VALID_DECLARATION,
        hasConnectorExecutor: false,
      }),
    });
    await installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: null }, deps);
    expect(calls.begun).toHaveLength(1); // reached the journal — the gate allowed it
    expect(calls.gced).toHaveLength(0);
  });

  it("AC#1 PLATFORM-SCOPE: an org-target install is refused pre-journal with a directing error and GCs the dir", async () => {
    const { deps, calls } = harness({
      readAssistantInstallSignals: async () => ({
        declaration: VALID_DECLARATION,
        hasConnectorExecutor: false,
      }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: "org-123" }, deps),
    ).rejects.toThrow(/only be installed at PLATFORM scope/);
    expect(calls.begun).toHaveLength(0); // refused before beginInstallOp — fully inert
    expect(calls.gced).toEqual(["/store/dir"]);
  });

  it("AC#2 XOR: a package declaring BOTH an assistant block and connector-executor content is refused pre-journal", async () => {
    const { deps, calls } = harness({
      readAssistantInstallSignals: async () => ({
        declaration: VALID_DECLARATION,
        hasConnectorExecutor: true,
      }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: null }, deps),
    ).rejects.toThrow(/mutually exclusive/);
    expect(calls.begun).toHaveLength(0);
    expect(calls.gced).toEqual(["/store/dir"]);
  });

  it("XOR is checked BEFORE scope: a both-declaring org-target install surfaces the XOR error", async () => {
    const { deps } = harness({
      readAssistantInstallSignals: async () => ({
        declaration: VALID_DECLARATION,
        hasConnectorExecutor: true,
      }),
    });
    await expect(
      installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: "org-123" }, deps),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it("FAIL-CLOSED: a malformed assistant block (reader throws) aborts BEFORE any durable mutation and GCs the dir", async () => {
    const { deps, calls } = harness({
      readAssistantInstallSignals: async () => {
        throw new AssistantDeclarationError(
          `assistant block does not project to a valid assistant_config: persona: required`,
        );
      },
    });
    await expect(
      installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: null }, deps),
    ).rejects.toThrow(/assistant-declaration/);
    expect(calls.begun).toHaveLength(0);
    expect(calls.gced).toEqual(["/store/dir"]);
  });

  it("a non-assistant package (declaration null) never triggers the gate — install proceeds", async () => {
    const { deps, calls } = harness({
      readAssistantInstallSignals: async () => ({ declaration: null, hasConnectorExecutor: false }),
    });
    await installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: "org-123" }, deps);
    expect(calls.begun).toHaveLength(1); // no assistant → org scope is fine
    expect(calls.gced).toHaveLength(0);
  });

  it("no reader wired (older unit tests): the gate is a no-op", async () => {
    const { deps, calls } = harness();
    await installExtensionFromRegistry({ packageName: PKG, version: VER, orgId: "org-9" }, deps);
    expect(calls.begun).toHaveLength(1);
  });
});

describe("assistant declaration at finalize", () => {
  const prior = parseAssistantDeclaration({
    formatVersion: 1,
    assistant: { ...sampleDeclaration.block, persona: "Prior persona" },
  }, { packageName: samplePackage })!;

  // `held` is what the record holds before the install: a fresh record holds nothing.
  function setup(
    update: boolean,
    declaration: typeof sampleDeclaration | null = sampleDeclaration,
    held: typeof sampleDeclaration | null = prior,
  ) {
    const record = { declaration: held };
    const persist = vi.fn<NonNullable<InstallPipelineDeps["persistAssistantDeclaration"]>>(async (input) => {
      record.declaration = input.declaration;
    });
    const report = vi.fn();
    const read = vi.fn(async () => ({ declaration, hasConnectorExecutor: false }));
    const { deps } = harness({
      readAssistantInstallSignals: read,
      readInstallOp: async () => update ? { installOpId: "old", phase: "finalized", digest: "old" } : null,
      readCurrentAssistantDeclaration: async () => ({ rowId: "row", declaration: record.declaration }),
      persistAssistantDeclaration: persist,
      emitOperationalEvent: report,
    });
    const run = () => installExtensionFromRegistry({ packageName: samplePackage, version: VER, orgId: null }, deps);
    return { deps, run, persist, report, read, record };
  }

  // Neither has a finalized journal: a retry after a crash, and a built-in package's first update.
  it.each([null, { installOpId: "old", phase: "granted", digest: "old" }])(
    "clears and restores a row that already holds a declaration (journal %#)", async (op) => {
      const { deps, run, persist, record } = setup(false, null);
      deps.readInstallOp = async () => op as never;
      await run();
      expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([null]);
      record.declaration = prior;
      persist.mockClear();
      deps.finalizeInstallOp = async () => { throw new Error("finalize failed"); };
      await expect(run()).rejects.toThrow("finalize failed");
      expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([null, prior]);
    });

  it("stores the gate result once on a fresh record that holds no declaration", async () => {
    const { run, read, persist, record } = setup(false, sampleDeclaration, null);
    await run();
    expect(record.declaration).toEqual(sampleDeclaration);
    expect(read).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith({ rowId: "row", declaration: sampleDeclaration });
  });

  it("leaves a fresh record without a declaration when the install fails", async () => {
    const { deps, run, persist, record } = setup(false, sampleDeclaration, null);
    deps.finalizeInstallOp = async () => { throw new Error("finalize failed"); };
    await expect(run()).rejects.toThrow("finalize failed");
    expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([sampleDeclaration, null]);
    expect(record.declaration).toBeNull();
  });

  it.each([false, true])("skips a plain agent (update %s)", async (update) => {
    const { run, persist } = setup(update, null, null);
    await run();
    expect(persist).not.toHaveBeenCalled();
  });

  it.each([sampleDeclaration, null])("replaces or clears on update (%#)", async (next) => {
    const { run, persist } = setup(true, next);
    await run();
    expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([next]);
  });

  it("restores after a finalize failure", async () => {
    const { deps, run, persist } = setup(true, null);
    deps.finalizeInstallOp = async () => { throw new Error("finalize failed"); };
    await expect(run()).rejects.toThrow("finalize failed");
    expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([null, prior]);
  });

  it.each([false, true])("restores after activation fails (restore failure %s)", async (fail) => {
    const { deps, run, persist, report } = setup(true);
    if (fail) persist.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("restore failed"));
    deps.activateUpdateWithRollback = async ({ restoreDurableAnchor }) => ({
      activated: false,
      rolledBack: true,
      rollbackComplete: (await restoreDurableAnchor()).complete,
    });
    expect(await run()).toMatchObject({ rolledBack: true, rollbackComplete: !fail });
    expect(persist.mock.calls.map(([p]) => p.declaration)).toEqual([sampleDeclaration, prior]);
    if (fail) expect(report).toHaveBeenCalledWith(expect.objectContaining({
      step: "assistant-declaration", scope: "post-commit-rollback", reason: "restore failed",
    }));
  });
});
