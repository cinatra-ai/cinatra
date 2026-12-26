// Behind a transaction pooler the server starts. Only what needs the extension
// lock is refused, and a start step that writes installation records is left out.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBootPhase, type BootPhase } from "@/lib/boot/boot-phase";
import { agentMountProjectionPhases } from "@/lib/boot/phases/agent-mount-projection";
import { extensionActivationPhases } from "@/lib/boot/phases/extension-activation";

vi.unmock("../../../../../packages/agents/src/extension-lifecycle-database-lock");
const SENTENCE = "Extensions need a direct database connection or a session pooler.";

// A transaction pooler answers every statement from another backend.
const db = vi.hoisted(() => ({ backend: 0 }));
vi.mock("pg", async (original) => ({
  ...(await original<typeof import("pg")>()),
  Client: class {
    on() {}
    async connect() {}
    async query() {
      return { rows: [{ pid: ++db.backend }] };
    }
    async end() {}
  },
}));

const spies = vi.hoisted(() => ({
  rows: [] as unknown[],
  dir: "",
  activate: vi.fn(async () => []),
  transition: vi.fn(),
  compensate: vi.fn(),
  materialize: vi.fn(async () => ({ materialized: true })),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async () => spies.rows,
  readInstalledExtensionsByPackageName: async () => spies.rows,
}));
vi.mock("@cinatra-ai/extensions/lifecycle-primitive", () => ({ transitionExtensionLifecycle: spies.transition }));
vi.mock("@/lib/extension-runtime-activate", () => ({ activateInstalledPackageInProcess: spies.activate }));
vi.mock("@/lib/static-bundle-loader", () => ({ reactivateBundledFallbackInProcess: vi.fn() }));
vi.mock("@/lib/extension-install-ops", () => ({
  listUnfinalizedInstallOps: async () => [
    { installOpId: "op", packageName: "@acme/half", orgId: null, phase: "planned" },
  ],
  compensateOrphanInstallOp: spies.compensate,
}));
vi.mock("@/lib/extension-install-batch", () => ({
  collectActiveBatchMemberKeys: async () => new Set(),
  sweepStaleInstallBatches: async () => ({ swept: 0 }),
  gcOrphanedSideBySideCapsules: async () => ({ cleared: 0 }),
}));
vi.mock("@/lib/extension-store-payload", () => ({
  resolveFinalizedStorePayload: async () => ({ storeDir: path.join(spies.dir, "store") }),
}));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => path.join(spies.dir, "mount"),
}));
vi.mock("@cinatra-ai/agents", async () => ({
  ...(await vi.importActual<object>("@cinatra-ai/agents/materialize-agent-package")),
  materializeAgentPackageToDisk: spies.materialize,
  commitMaterialize: vi.fn(),
}));

const row = (kind: string) => ({
  id: "row", packageName: "@acme/one", kind, status: "active", isDefault: true, organizationId: null,
  ownerLevel: "workspace", source: { type: "verdaccio" },
});
let log: string[];
const run = (phases: BootPhase[], name: string) =>
  runBootPhase(phases.find((phase) => phase.name === name)!, {
    record: () => {},
    logError: (message, err) => { log.push(`${message} ${err}`); },
  }).catch((err) => err);

beforeEach(async () => {
  vi.clearAllMocks();
  log = [];
  for (const level of ["warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts) => { log.push(parts.map(String).join(" ")); });
  }
  spies.dir = await mkdtemp(path.join(tmpdir(), "pooler-"));
  await mkdir(path.join(spies.dir, "store"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(spies.dir, { recursive: true, force: true });
});

it("adds no step that can stop the start", () => {
  const fatal = extensionActivationPhases([]).filter((phase) => phase.policy === "fatal");
  expect(fatal.map((phase) => phase.name)).toEqual(["required-activation-assert", "extension-closure-gate"]);
});

it("leaves out putting a stranded installation in order, with the sentence in the log", async () => {
  spies.rows = [row("connector")];
  expect(await run(extensionActivationPhases([]), "stranded-install-reconcile")).toMatchObject({ policy: "retryable" });
  expect(log.join("\n")).toContain(SENTENCE);
  expect(spies.activate).not.toHaveBeenCalled();
  expect(spies.transition).not.toHaveBeenCalled();
});

it("leaves out the clean-up of unfinished installations, with the sentence in the log", async () => {
  expect(await run(extensionActivationPhases([]), "install-op-boot-cleanup")).toMatchObject({ policy: "retryable" });
  expect(log.join("\n")).toContain(SENTENCE);
  expect(spies.compensate).not.toHaveBeenCalled();
});

it("still puts missing agent folders in place", async () => {
  spies.rows = [row("agent")];
  expect(await run(agentMountProjectionPhases(), "agent-mount-projection")).toMatchObject({ status: "ok" });
  expect(log).toEqual([]);
  expect(spies.materialize).toHaveBeenCalledOnce();
});

it("refuses an extension change with the sentence, before it starts", async () => {
  const { withInstallLock, withGlobalExtensionLifecycleLock } = await import(
    "@cinatra-ai/agents/materialize-agent-package"
  );
  const change = vi.fn(async () => {});
  for (const attempt of [() => withInstallLock("@acme/one", change), () => withGlobalExtensionLifecycleLock(change)]) {
    expect(await attempt().then(() => null, (err) => err)).toMatchObject({ message: SENTENCE });
  }
  expect(change).not.toHaveBeenCalled();
});
