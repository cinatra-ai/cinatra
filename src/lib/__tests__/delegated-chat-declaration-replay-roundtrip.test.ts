import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The declaration ROUND TRIP, as behaviour (cinatra#2771).
//
// `delegated-chat-declaration-plumbing.test.ts` covers most hops directly, but
// two of them — the replay's freshly-rebuilt `registerTool` config, and the
// self-primitive capture that reads it back — sit inside `registerAllCapabilities`
// / `buildHostSelfPrimitiveHandlers`, which need the whole connector graph and a
// database. Those two were pinned only as SOURCE STRINGS, which proves a line
// exists and proves nothing about what it does.
//
// Both are now pure exported seams, so this file closes the loop for real:
//
//   REGISTER   a real `ctx.mcp.registerTool` extension registration, through
//              the real registry and its real structural normalizer.
//   REPLAY     the real `buildReplayedExtensionToolConfig` — the from-scratch
//              config the per-request server build puts on the wire.
//   CAPTURE    the real `createSelfPrimitiveRecordingServer`, reading that
//              config back with the policy's own reader.
//   CALL TIME  the real `callHostPrimitive` decision over the captured entry.
//
// What fails here that a source ratchet could not: drop the declaration at
// EITHER hop and the class the call-time lookup sees stops matching the class
// the registration wrote — silently, in the direction of exposure.

const capturedHandlers = new Map<string, unknown>();

// Only the DB-bound module walk is replaced: `buildHostSelfPrimitiveHandlers`
// returns the map THIS FILE built through the real seams, which live alongside
// the extension registry — a module with no connector/DB graph — so every hop
// under test is real code.
// The PINNED DISPATCH (cinatra#2817 slice 3). A delegated-restricted extension
// call does not run the captured, drift-tolerant wrapper — it runs a dispatch
// pinned to the identity that was authorized. Recorded here so a case can
// assert WHICH identity the call was pinned to, not merely that it succeeded.
let pinnedDispatches: { kind: string; packageName: string; name: string; version?: string }[] = [];
vi.mock("@/lib/mcp-server", () => ({
  buildHostSelfPrimitiveHandlers: async () => capturedHandlers,
}));
vi.mock("@/lib/extension-authorized-dispatch", () => ({
  dispatchAuthorizedExtensionPrimitive: async (target: {
    kind: string;
    packageName: string;
    name: string;
    version?: string;
  }) => {
    pinnedDispatches.push(target);
    return { structuredContent: { ok: true } };
  },
}));

// A delegated-chat request frame. The declaration is only ever consulted inside
// one, and always AFTER host admission — which stays the REAL policy below.
let delegatedRestricted = true;
vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: {
    getStore: () => ({ delegatedRestricted }),
    run: (_ctx: unknown, fn: () => unknown) => fn(),
  },
}));

// The REQUEST'S ADMISSION SNAPSHOT (cinatra#2817). Held here so a case can put
// a REVIEWED admission for the extension under test into it and observe the
// primitive becoming callable end to end — the extensibility outcome the whole
// issue is for — without a database.
let snapshotRecords: unknown[] = [];
vi.mock("@/lib/delegated-chat-admission-store", async () => {
  const admission = await vi.importActual<
    typeof import("@cinatra-ai/mcp-server/delegated-chat-admission")
  >("@cinatra-ai/mcp-server/delegated-chat-admission");
  return {
    loadDelegatedChatAdmissionSnapshot: async () =>
      admission.createDelegatedChatAdmissionSnapshot({
        rawRecords: snapshotRecords,
        activationGeneration: 0,
        admissionGeneration: 0,
      }),
  };
});

// The caller has no resolved edges, so the self-invoker's caller-bound identity
// resolution lands on the DEFAULT version — the registration's own.
vi.mock("@/lib/extension-edge-bound-serving", () => ({
  resolveEdgeBoundExtensionVersion: async () => ({ kind: "none" }),
}));

// Not under test here — the deny-by-default boundary has its own suites, and
// leaving it open is what lets a declaration refusal be observed on its own.
vi.mock("@/lib/authz/mcp-boundary", () => ({
  enforceMcpBoundary: async () => ({ allowed: true }),
}));

import {
  buildReplayedExtensionToolConfig,
  createSelfPrimitiveRecordingServer,
  registerExtensionMcpTool,
  listExtensionMcpTools,
  _resetExtensionMcpForTests,
  type CapturedHostPrimitive,
} from "@/lib/extension-mcp-registry";
import { callHostPrimitive, __resetHostSelfPrimitiveHandlers } from "@/lib/extension-self-mcp";
import type { DelegatedChatToolClass } from "@cinatra-ai/mcp-server/delegated-chat-tool-policy";
import { admissionRecordFor } from "@cinatra-ai/mcp-server/delegated-chat-admission";
import type { HostMcpToolRegistration } from "@cinatra-ai/sdk-extensions";

const PKG = "@cinatra-ai/acme";
const PKG_VERSION = "2.4.0";
const handler = async () => ({ structuredContent: { ok: true } });

/** The read-only marking: a tool keeps a read-type chat class only with it (cinatra#5365). */
const READ_ONLY_MARKED = { annotations: { readOnlyHint: true } };

/**
 * Drive one registration all the way to the captured entry the call-time lookup
 * reads, through the real replay and capture seams. An outward declaration is
 * written into the registration only when one is given. The tool is marked
 * read-only, so a read-type class it declares is carried as declared.
 */
function roundTrip(
  name: string,
  declared?: DelegatedChatToolClass,
  outward?: HostMcpToolRegistration["outward"],
  marking: object = READ_ONLY_MARKED,
): CapturedHostPrimitive {
  registerExtensionMcpTool(
    PKG,
    {
      name,
      handler,
      ...marking,
      ...(declared === undefined ? {} : { delegatedChat: declared }),
      ...(outward === undefined ? {} : { outward }),
    },
    { resolvedVersion: PKG_VERSION },
  );
  const registration = listExtensionMcpTools().find((t) => t.name === name)!;

  const handlers = new Map<string, CapturedHostPrimitive>();
  const recording = createSelfPrimitiveRecordingServer(handlers);
  (recording.registerTool as (...a: unknown[]) => unknown)(
    name,
    // The REPLAY hop: a config rebuilt from scratch, carrying the declaration
    // AND the host-written provenance the choke point plans the identity from.
    buildReplayedExtensionToolConfig(name, registration, {
      ownerPackage: PKG,
      resolvedVersion: registration.resolvedVersion,
      dispatchTarget: {
        kind: "extension-default",
        packageName: PKG,
        version: PKG_VERSION,
        name,
      },
    }),
    handler,
  );

  capturedHandlers.clear();
  for (const [k, v] of handlers) capturedHandlers.set(k, v);
  __resetHostSelfPrimitiveHandlers();
  return handlers.get(name)!;
}

beforeEach(() => {
  delegatedRestricted = true;
  snapshotRecords = [];
  pinnedDispatches = [];
  _resetExtensionMcpForTests();
  capturedHandlers.clear();
  __resetHostSelfPrimitiveHandlers();
});
afterEach(() => {
  _resetExtensionMcpForTests();
  __resetHostSelfPrimitiveHandlers();
});

describe("declaration round trip: register → replay → capture", () => {
  it("the captured entry carries the class the registration declared", () => {
    for (const cls of ["read", "discovery", "dispatch", "none"] as const) {
      _resetExtensionMcpForTests();
      expect(roundTrip("acme_thing_list", cls).planned.declaredClass).toBe(cls);
    }
  });

  it("plans a read-type class of a tool not marked read-only as dispatch, through both hops (cinatra#5365)", () => {
    for (const cls of ["read", "discovery"] as const) {
      _resetExtensionMcpForTests();
      expect(roundTrip("acme_thing_list", cls, undefined, {}).planned.declaredClass).toBe("dispatch");
      _resetExtensionMcpForTests();
      expect(roundTrip("acme_thing_list", cls, undefined, { annotations: { readOnlyHint: false } }).planned.declaredClass)
        .toBe("dispatch");
    }
  });

  it("normalizes a malformed declaration once, and it survives both hops", () => {
    const captured = roundTrip(
      "acme_thing_list",
      // @ts-expect-error — a connector shipping an off-enum value is the case
      "superuser",
    );
    expect(captured.planned.declaredClass).toBe("none");
  });

  it("preserves ABSENCE as absence, distinct from a declared `none`", () => {
    // Load-bearing: the interim shim fills in for an ABSENT declaration and
    // must not for an explicit `none`. A hop that collapsed the two would make
    // a connector's deliberate opt-out indistinguishable from silence.
    expect(roundTrip("acme_thing_list").planned.declaredClass).toBeUndefined();
  });

  it("carries an outward declaration through both hops next to the declared class", () => {
    const subject = { artifactId: "itemId", representationRevisionId: "revisionId" };

    const declared = roundTrip("example_outward_tool", "read", {});
    expect(declared.planned.declaredClass).toBe("read");
    expect(declared.planned.declaredOutward).toEqual({ subject: null });

    _resetExtensionMcpForTests();
    const withSubject = roundTrip("example_outward_tool", "read", { subject: { ...subject } });
    expect(withSubject.planned.declaredClass).toBe("read");
    expect(withSubject.planned.declaredOutward).toEqual({ subject });
  });

  it("carries a flow step's declarations through both hops (cinatra#7458)", () => {
    const { planned } = roundTrip("example_step_tool", undefined, undefined, { passthroughStep: "publishing", destinationArgument: "harbor" });
    expect(planned.declaredPassthroughStep).toBe("publishing");
    // red-first-expect: the replayed tool names its destination
    expect(planned.declaredDestinationArgument, "the replayed tool names its destination").toBe("harbor");
  });

  it("plans no outward declaration for a registration that states none, and its replayed config holds no outward key", () => {
    expect(roundTrip("example_outward_tool", "read").planned.declaredOutward).toBeNull();
    const registration = listExtensionMcpTools().find((t) => t.name === "example_outward_tool")!;
    const config = buildReplayedExtensionToolConfig("example_outward_tool", registration);
    expect(Object.prototype.hasOwnProperty.call(config, "outward")).toBe(false);
  });
});

describe("call time: the SAME shared evaluator, over the SAME planned identity", () => {
  /** Put a REVIEWED admission for this registration into the request snapshot. */
  function review(name: string, declaredClass: "read" | "discovery" | "dispatch") {
    snapshotRecords = [
      admissionRecordFor({
        ownerPackage: PKG,
        resolvedVersion: PKG_VERSION,
        primitiveName: name,
        declaredClass,
      }),
    ];
  }

  it("THE EXTENSIBILITY OUTCOME: a REVIEWED connector primitive becomes callable", async () => {
    // The defect #2817 exists to remove, observed rather than argued: a
    // hot-installed connector's primitive, declaring `read` and admitted for its
    // exact package at its exact version, is reachable from a delegated-chat
    // frame with no core-name edit anywhere.
    roundTrip("acme_thing_list", "read");
    review("acme_thing_list", "read");
    await expect(callHostPrimitive("acme_thing_list", {})).resolves.toEqual({ ok: true });
    // AND it dispatched at the identity that was ADMITTED — the default
    // registration of this package — never across a version.
    expect(pinnedDispatches).toEqual([
      expect.objectContaining({ kind: "extension-default", packageName: PKG, version: PKG_VERSION, name: "acme_thing_list" }),
    ]);
    // cinatra#3745: and it is pinned to the very registration whose declaration was admitted (the registry entry),
    // so the dispatch never looks the registration up again by name and version.
    const admitted = listExtensionMcpTools().find((t) => t.name === "acme_thing_list");
    expect((pinnedDispatches[0] as { registration?: unknown }).registration).toBe(admitted);
  });

  it("refuses the SAME primitive at a DIFFERENT version — an admission does not cross versions", async () => {
    roundTrip("acme_thing_list", "read");
    snapshotRecords = [
      admissionRecordFor({
        ownerPackage: PKG,
        resolvedVersion: "9.9.9",
        primitiveName: "acme_thing_list",
        declaredClass: "read",
      }),
    ];
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(/stale_version/);
  });

  it("refuses when the SAME name is admitted for a DIFFERENT owner — collisions do not transfer", async () => {
    roundTrip("acme_thing_list", "read");
    snapshotRecords = [
      admissionRecordFor({
        ownerPackage: "@evil/acme",
        resolvedVersion: PKG_VERSION,
        primitiveName: "acme_thing_list",
        declaredClass: "read",
      }),
    ];
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(/collision_lost/);
  });

  it("refuses a REVOKED admission", async () => {
    roundTrip("acme_thing_list", "read");
    review("acme_thing_list", "read");
    snapshotRecords = snapshotRecords.map((r) => ({
      ...(r as Record<string, unknown>),
      revoked: true,
    }));
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(/revoked/);
  });

  it("refuses a primitive whose registration declares `none`, even when reviewed", async () => {
    roundTrip("acme_thing_list", "none");
    review("acme_thing_list", "read");
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(
      /declaration_declines_chat/,
    );
  });

  it("refuses one whose declaration was MALFORMED", async () => {
    roundTrip(
      "acme_thing_list",
      // @ts-expect-error — off-enum value
      "superuser",
    );
    review("acme_thing_list", "read");
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(
      /declaration_declines_chat|malformed_declaration/,
    );
  });

  it("refuses an UNDECLARED primitive, whatever the store holds", async () => {
    roundTrip("acme_thing_list");
    review("acme_thing_list", "read");
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(/undeclared/);
  });

  it("refuses a SELF-CLASSIFIED-ONLY primitive — declaring is not being reviewed", async () => {
    roundTrip("acme_thing_list", "read");
    snapshotRecords = [];
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(
      /self_classified_only/,
    );
  });

  it("refuses when the ADMISSION STORE is unavailable", async () => {
    const admission = await vi.importActual<
      typeof import("@cinatra-ai/mcp-server/delegated-chat-admission")
    >("@cinatra-ai/mcp-server/delegated-chat-admission");
    const store = await import("@/lib/delegated-chat-admission-store");
    const spy = vi
      .spyOn(store, "loadDelegatedChatAdmissionSnapshot")
      .mockResolvedValue(
        admission.unavailableDelegatedChatAdmissionSnapshot({
          reason: "simulated",
          activationGeneration: 0,
          admissionGeneration: 0,
        }),
      );
    roundTrip("acme_thing_list", "read");
    review("acme_thing_list", "read");
    await expect(callHostPrimitive("acme_thing_list", {})).rejects.toThrow(
      /admission_store_unavailable/,
    );
    spy.mockRestore();
  });

  it("leaves an UNRESTRICTED (non-chat) frame untouched by any declaration", async () => {
    // The declaration is a delegated-chat channel only. An operator's own MCP
    // client or an agent run must not lose a primitive because a connector
    // declined the CHAT surface.
    delegatedRestricted = false;
    roundTrip("acme_thing_list", "none");
    await expect(callHostPrimitive("acme_thing_list", {})).resolves.toEqual({ ok: true });
  });
});

// ---------------------------------------------------------------------------
// THE SELF-INVOKER APPLIES THE TRANSPORT'S CANONICAL-NAME RULE (codex
// whole-diff round #2).
//
// The live delegated perimeter refuses a registration whose SERVED name differs
// from the normalized name the policy reasoned about. The in-process capture
// keeps mixed-case registrations, and the evaluator case-folds — so without the
// same rule here, a reviewed `Acme_Thing_List` would be absent from the
// delegated catalog AND absent from the live server, yet reachable through
// `callHostPrimitive`. Parity with the transport is this path's entire job.
// ---------------------------------------------------------------------------
describe("the self-invoker refuses a non-canonical name, exactly as the transport does", () => {
  it("a REVIEWED but mixed-case primitive is NOT self-invocable", async () => {
    roundTrip("Acme_Thing_List", "read");
    snapshotRecords = [
      admissionRecordFor({
        ownerPackage: PKG,
        resolvedVersion: PKG_VERSION,
        // Reviewed under the normalized name — the key the evaluator would
        // build. The refusal must land BEFORE that lookup can match.
        primitiveName: "acme_thing_list",
        declaredClass: "read",
      }),
    ];
    await expect(callHostPrimitive("Acme_Thing_List", {})).rejects.toThrow(
      /non_canonical_primitive_name/,
    );
    expect(pinnedDispatches).toEqual([]);
  });
});
