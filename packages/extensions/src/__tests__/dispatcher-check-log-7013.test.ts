// cinatra#7013: the pipeline has finished and the dispatcher can still refuse. What the check
// says of a package is written when the dispatcher has installed it, and not when it refuses.
import { beforeEach, describe, expect, it, vi } from "vitest";

const steps: string[] = [];
const rows: Array<{ id: string; packageName: string }> = [];
vi.mock("@cinatra-ai/agents", () => ({ withInstallLock: async (_name: string, fn: () => Promise<unknown>) => fn() }));
vi.mock("../canonical-store", () => ({
  readInstalledExtensionsByPackageName: async (name: string) => rows.filter((row) => row.packageName === name),
  readInstalledExtensionById: async (id: string) => rows.find((row) => row.id === id) ?? null,
  listInstalledExtensions: async () => [],
  readEffectiveStatusByPackageNames: async () => new Map(),
}));
const { supersede, record } = vi.hoisted(() => ({ supersede: vi.fn(async () => {}), record: vi.fn(async () => {}) }));
vi.mock("../lifecycle-primitive", () => ({
  installExtensionManifest: async (row: { id: string; packageName: string }) => (rows.push(row), row),
  transitionExtensionLifecycle: async () => null,
  deleteNonFinalizedCanonicalRow: async () => undefined,
  supersedeOrganizationRowsForWorkspaceInstall: supersede,
  recordExtensionAssistantDeclaration: record,
}));
vi.mock("../required-in-prod", () => ({ isPackageRequiredInProd: () => false, checkRequiredExtensionVersionPin: () => ({ ok: true }) }));
const pipeline = vi.hoisted(() => vi.fn());
vi.mock("../activate-hook", () => ({ fireExtensionActivate: pipeline }));

import { extensionRegistry, type Actor } from "../index";
import { makeHandler, makeRef } from "./__mocks__/extension-handler";

// The startup sets the hook, so the pipeline can log through another copy of the module than the
// dispatcher. The second reset makes the dispatcher load a copy of its own.
const load = () => import("../install-log-scope").catch(() => ({ logWhenInstalled: (log: () => void) => log() }));
vi.resetModules();
const { logWhenInstalled } = await load();
vi.resetModules();

const actor: Actor = { actorType: "system", userId: "u1", source: "worker", orgId: "org-1", orgRole: "org_admin" };
const installed = { finalized: true, activated: true };

beforeEach(() => {
  extensionRegistry._resetForTesting();
  steps.length = 0;
  rows.length = 0;
});

type Kind = "agent" | "artifact" | "connector" | "skill";
const refuse = async () => {
  throw new Error("made-up refusal");
};

function prepare(kind: Kind, result: object = installed, handler: () => Promise<void> = async () => {}): void {
  const made = makeHandler(kind);
  vi.mocked(made.install).mockImplementation(async () => {
    steps.push("handler");
    await handler();
  });
  extensionRegistry.register(made);
  pipeline.mockImplementation(async () => {
    steps.push("pipeline");
    logWhenInstalled(() => steps.push("line"));
    return result;
  });
  supersede.mockImplementation(async () => void steps.push("supersession"));
  record.mockImplementation(async () => void steps.push("assistant"));
}
const workspace = { rowOwnership: { ownerLevel: "workspace", ownerId: null, organizationId: null } } as never;
const install = (kind: Kind, options?: never) => extensionRegistry.install(kind, makeRef(`@example-org/made-up-${kind}`), actor, options).then(() => "installed", (error: Error) => error.message);
const withAssistant = { ...installed, assistant: { activeDigest: "made-up", declaration: null } };
const rolledBack = { ...installed, activated: false, rolledBack: true, rollbackComplete: true };

describe("what the check says of a package that the dispatcher installs (cinatra#7013)", () => {
  // red-first-expect: to deeply equal
  it.each<[Kind, string, object, (() => Promise<void>) | undefined, RegExp, string[]]>([
    ["agent", "its handler refuses it", installed, refuse, /made-up refusal/, ["pipeline", "handler"]],
    ["artifact", "its handler refuses it", installed, refuse, /made-up refusal/, ["pipeline", "handler"]],
    ["skill", "its handler refuses it", installed, refuse, /made-up refusal/, ["pipeline", "handler"]],
    ["agent", "it is rolled back", rolledBack, undefined, /did NOT take/, ["pipeline"]],
    ["agent", "the pipeline does not finish", { finalized: false, activated: false }, undefined, /did not finalize/, ["pipeline"]],
    ["connector", "it does not start", { finalized: true, activated: false }, undefined, /could not activate/, ["handler", "pipeline"]],
    ["connector", "it is rolled back", rolledBack, undefined, /did NOT take/, ["handler", "pipeline"]],
    ["connector", "the pipeline does not finish", { finalized: false, activated: false }, undefined, /did not finalize/, ["handler", "pipeline"]],
  ])("is not written for an installation of kind %s when %s", async (kind, _why, result, handler, reason, expected) => {
    prepare(kind, result, handler);
    expect(await install(kind)).toMatch(reason);
    expect(steps).toEqual(expected);
  });

  // red-first-expect: to deeply equal
  it("is not written when the rows of the organizations cannot be replaced", async () => {
    prepare("agent");
    supersede.mockImplementation(refuse);
    expect(await install("agent", workspace)).toMatch(/made-up refusal/);
    expect(steps).toEqual(["pipeline", "handler"]);
  });

  // red-first-expect: to deeply equal
  it("is not written when the assistant of the package cannot be recorded", async () => {
    prepare("agent", withAssistant);
    record.mockImplementation(refuse);
    expect(await install("agent")).toMatch(/could not be recorded/);
    expect(steps).toEqual(["pipeline", "handler"]);
  });

  // red-first-expect: to deeply equal
  it("is written for an agent after the last step", async () => {
    prepare("agent", withAssistant);
    expect(await install("agent", workspace)).toBe("installed");
    expect(steps).toEqual(["pipeline", "handler", "supersession", "assistant", "line"]);
  });

  // red-first-pin: is written for a connector after the pipeline
  it("is written for a connector after the pipeline", async () => {
    prepare("connector");
    expect(await install("connector")).toBe("installed");
    expect(steps).toEqual(["handler", "pipeline", "line"]);
  });
});
