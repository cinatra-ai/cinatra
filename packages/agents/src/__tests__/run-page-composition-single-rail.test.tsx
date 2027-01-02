// @vitest-environment jsdom
/**
 * ONE STEP RAIL ON THE RUN PAGE — THE PAGE'S OWN COMPOSITION (cinatra#3478).
 *
 * WHAT WAS MEASURED, AND WHY TWO GREEN SUITES MISSED IT. Three run pages were
 * photographed on 2026-09-13 drawing a THREE-column surface: a rail column, a
 * second rail column beside it, then the run detail — the first carrying the
 * run's gate rows, the second the run's work steps, each numbered from 1. The
 * ratified drawing gives one: "The surface is a two-column frame: a step rail
 * down the left names the run's ordered steps, and the run detail on the right
 * shows the selected step", and "the rail lists the run's steps in order,
 * merged so that a gate is not a page outside the run but a step in the run …
 * inline at the point the run reached it".
 *
 * Two suites already pin "exactly ONE column" (the 2026-08-14 answer,
 * cinatra#2739) and both stayed green while the page drew two:
 *
 *   • `orchestrator-stepper-single-rail.test.tsx` mounts the run panel ALONE,
 *     so it never sees the column the run surface's frame draws beside it;
 *   • `instance-screens-single-step-rail.test.ts` reads the screen's ownership
 *     predicate as TEXT (`fs.readFileSync`), so it never renders anything.
 *
 * The defect lives in neither component — it lives in the COMPOSITION, and only
 * a rendered page can see it. So this suite renders the real run page module,
 * `SetupScreen` from `instance-screens.tsx`, with a real-shaped run row, a real
 * gate and a real approval policy, and counts what the page actually draws. The
 * data layer is stubbed at the modules the screen reads, and nothing of the
 * rail's own composition is: the frame, the run panel, the page-level rail and
 * every row component are the real ones.
 *
 * Run:
 *   cd packages/agents && npx vitest run \
 *     src/__tests__/run-page-composition-single-rail.test.tsx
 */
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("notFound");
  },
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/agents",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("lucide-react", () => {
  const StubIcon: React.FC = () => null;
  return new Proxy({} as Record<string, React.FC>, {
    get: (_t, prop) => {
      if (prop === "__esModule") return true;
      if (prop === "then") return undefined;
      if (typeof prop === "symbol") return undefined;
      return StubIcon;
    },
    has: () => true,
    ownKeys: () => ["default"],
    getOwnPropertyDescriptor: () => ({
      enumerable: true,
      configurable: true,
      value: StubIcon,
    }),
  });
});

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

// This page fixture supplies its store and card answers; extension discovery
// never contributes to its rail. Keep unused package registration at the data
// boundary, while the actual page, panels, frame and rail rows stay real.
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {}, STATIC_EXTENSION_RECORDS: [],
  GENERATED_EXTENSION_SERVER_ENTRIES: {}, GENERATED_CONNECTOR_ENTRY_MODULES: {},
  GENERATED_CONNECTOR_MCP_MODULES: {}, GENERATED_CONNECTOR_PRIMITIVE_HANDLERS: {},
  GENERATED_EXTERNAL_MCP_TOOLBOXES: {}, GENERATED_WIDGET_STREAM_AGENTS: {},
  GENERATED_CHAT_WIDGET_MODULES: {}, GENERATED_CHAT_WIDGET_MANIFEST_MODULES: {},
  GENERATED_DEV_SETUP_MODULES: {},
}));
vi.mock("@/lib/generated/field-renderer-components", () => ({
  GENERATED_FIELD_RENDERER_COMPONENTS: {},
}));

const RUN_ID = "run-3478";
const startedRuns = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; agentDisplayName: string; status: string; href: string }>,
  read: vi.fn(),
}));
vi.mock("../visible-started-runs", () => ({
  readVisibleStartedRuns: async (...args: unknown[]) => { startedRuns.read(...args); return startedRuns.rows; },
}));

const capturedSubmissions = vi.hoisted(() => ({
  rows: [] as Array<[number, {
    submittedValues: Record<string, unknown> | null;
    schemaSnapshot: Record<string, unknown> | null;
    stepKey: string;
  }]>,
}));


const artifactReads = vi.hoisted(() => ({ live: vi.fn(), historical: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  readArtifactForDetail: artifactReads.live,
  readArtifactForSettledReview: artifactReads.historical,
}));

/**
 * THE RUN, AS THE STORE HOLDS IT — one row, mutated per reading, because the
 * two readings below are the SAME run at two moments of its life.
 */
const row = vi.hoisted(() => ({
  templateType: "orchestrator" as "orchestrator" | "agent",
  status: "pending_approval" as string,
  lifecycleMoment: "hitl" as string | null,
  lifecycleCardKind: "agent_hitl_screen" as string | null,
  lifecycleCardRef: "wayflow-task-1" as string | null,
  hitlContext: null as unknown,
  /** The input forms the agent declares — none for the finished-run reading. */
  required: ["idea", "audience"] as string[],
  /**
   * THE FIELDS THE AGENT DECLARES, WITH THE TITLES IT MAPS TO THEM
   * (cinatra#3243). A field whose title only restates its own key declares no
   * name of its own, and `run-input-steps.ts` merges every such form into the
   * run's one setup entry — which is the reading every case above takes. A
   * field that declares a real name is its own step, which is what a run with
   * a form it is standing at and a form it has not been asked needs.
   */
  properties: {
    idea: { type: "string", title: "idea" },
    audience: { type: "string", title: "audience" },
  } as Record<string, unknown>,
  /** The values the run carries for those fields — none before it is asked. */
  inputParams: { idea: "a post about rails", audience: "developers" } as Record<
    string,
    unknown
  >,
  producedReviewPark: null as string | null,
  /** Stored execution evidence, independent of the answered setup fields. */
  streamedText: null as string | null,
  policyLabels: null as string[] | null,
}));

/**
 * THE RUN'S RECOMMENDATION PARK, AS THE STORE HOLDS IT (cinatra#3243) — the
 * whole reading of the Skills entry: a `parked` row is the question still held,
 * which is the moment the issue reports, and `null` is a run that never held.
 */
const recommendationPark = vi.hoisted(() => ({
  row: null as { status: string } | null,
  /** What the card's own resolve answers for that park. */
  holdState: { state: "none" } as unknown,
}));

/**
 * THE RUN'S REVIEW SLOT, AS THE READER ANSWERS IT — mutated per reading for the
 * same reason the row above is: a run WAITING at its review gate and a run whose
 * gate is settled are the same run at two moments, and the rail draws the run's
 * own record differently at each (cinatra#3478, third leg).
 */
const reviewSlot = vi.hoisted(() => ({
  awaiting: false,
  reviewTaskId: null as string | null,
}));

/**
 * THE RUN'S REVIEW GATES, AS THE RAIL'S OWN READER LISTS THEM — the gate ROW,
 * which is the thing that outlives the outbox window: `readRunReviewSlot`
 * answers `awaiting: false` the moment this row exists, decided or not, so a
 * run standing in front of an UNDECIDED gate is only visible here.
 */
const reviewGates = vi.hoisted(() => ({
  rows: [] as Array<{
    id: string;
    orgId: string;
    pinnedTargets: Array<{ artifactId: string; representationRevisionId: string }>;
    reviewTaskId: string;
    status: "pending" | "resolved";
    disposition: string | null;
    createdAt: Date;
  }>,
}));

/**
 * THE RUN'S TRIGGER ROW, AS THE STORE HOLDS IT (cinatra#3478, the re-cut's
 * first leg) — the one fact that says whether the run CARRIES A SCHEDULE, and
 * of which kind. `null` is a run that carries none; `releasedAt` is the fired
 * stamp the schedule's own record keeps, for an immediate fire as much as for a
 * scheduled one.
 */
const triggerRow = vi.hoisted(() => ({
  row: null as { triggerType: string; releasedAt: Date | null } | null,
}));

/** The trigger row of a run dispatched with "Run right after setup", fired. */
function firedImmediateTrigger() {
  return { triggerType: "immediate", releasedAt: new Date("2026-09-14T08:10:00Z") };
}

/** One gate row of the shape `listReviewGatesForRun` returns. */
function gateRow(status: "pending" | "resolved") {
  return {
    id: "gate-1",
    orgId: "org-1",
    pinnedTargets: [] as Array<{ artifactId: string; representationRevisionId: string }>,
    reviewTaskId: "task-review-1",
    status,
    // The stored decision is the wire verb; the real rail derives Continued.
    disposition: status === "resolved" ? "approve" : null,
    createdAt: new Date("2026-09-13T12:00:00Z"),
  };
}

/** The gate the run is stopped at, as the screen derives it from the row. */
const STORED_IDEAS_GATE = {
  xRenderer: "cinatra/hitl-approval",
  currentValues: { storedIdeas: ["one", "two"] },
  fieldName: "storedIdeas",
  schema: { type: "object", properties: {} },
  reviewTaskId: "task-1",
};

const TEMPLATE = {
  id: "tmpl-3478",
  orgId: "org-1",
  creatorId: "user-1",
  name: "Blog Idea Generator",
  description: "",
  type: "orchestrator",
  sourceNl: "",
  compiledPlan: [],
  inputSchema: {
    properties: {
      idea: { type: "string", title: "idea" },
      audience: { type: "string", title: "audience" },
    },
    required: [] as string[],
  },
  outputSchema: null,
  taskSpec: null,
  status: "published",
  packageName: "@cinatra-ai/blog-idea-generator",
  packageVersion: "1.0.0",
  gatedSteps: [],
  triggerMode: "none",
  approvalPolicy: {
    steps: [
      { stepNumber: 1, xRenderer: "cinatra/review", name: "Draft the post" },
      { stepNumber: 2, xRenderer: "cinatra/review", name: "Pick the image" },
    ],
  },
  agentDependencies: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

/** The template, with the input forms this reading's agent declares. */
function makeTemplate() {
  return {
    ...TEMPLATE,
    type: row.templateType,
    approvalPolicy: row.templateType === "agent" ? null : row.policyLabels
      ? { steps: row.policyLabels.map((name, index) => ({ stepNumber: index + 1, xRenderer: "cinatra/review", name })) }
      : TEMPLATE.approvalPolicy,
    inputSchema: {
      ...TEMPLATE.inputSchema,
      properties: row.properties,
      required: row.required,
    },
  };
}

function makeRun() {
  return {
    id: RUN_ID,
    templateId: TEMPLATE.id,
    versionId: null,
    runBy: "user-1",
    status: row.status,
    inputParams: row.inputParams,
    stepResults: null,
    startedAt: new Date("2026-01-01"),
    completedAt: null,
    error: null,
    title: "A run",
    createdAt: new Date("2026-01-01"),
    sourceType: "agent_builder",
    sourceId: null,
    packageVersion: "1.0.0",
    a2aTaskId: null,
    a2aContextId: null,
    parentRunId: null,
    agUiEnabled: true,
    lgThreadId: null,
    traceId: null,
    timeoutSeconds: null,
    streamedText: row.streamedText,
    authPolicy: null,
    orgId: "org-1",
    projectId: null,
    idempotencyKey: null,
    oboCeiling: null,
    dependentInstallId: null,
    humanPresent: true,
    lifecycleMoment: row.lifecycleMoment,
    lifecycleCardKind: row.lifecycleCardKind,
    lifecycleCardRef: row.lifecycleCardRef,
    producedReviewPark: row.producedReviewPark,
    executionAttemptId: null,
    launchScopeAnchor: null,
  };
}

// ── The data layer the screen reads. Nothing of the rail's composition. ──────
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({
    user: { id: "user-1", name: "A", email: "a@b.c" },
    session: { activeOrganizationId: "org-1" },
  })),
  isPlatformAdmin: () => false,
  resolveOrgRoleForSession: vi.fn(async () => "member"),
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: "member" as const }),
}));

vi.mock("@/lib/better-auth-db", () => ({
  betterAuthDb: { select: () => ({ from: () => ({ where: async () => [] }) }) },
  betterAuthUsers: {},
  readOrgsWithTeamsForUserActiveOnly: vi.fn(async () => []),
  readProjectsForUser: vi.fn(async () => []),
}));

vi.mock("../store", () => ({
  readAgentTemplateBySlug: vi.fn(async () => makeTemplate()),
  readAgentRunById: vi.fn(async () => makeRun()),
  readAgentRunMessages: vi.fn(async () => []),
  readAgentTemplates: vi.fn(async () => ({ items: [] })),
  ensureRunTitle: vi.fn(async () => "A run"),
  readRunCoOwners: vi.fn(async () => []),
}));

vi.mock("../auth-policy", async () => ({
  buildActorContextFromPrimitive: (await vi.importActual<typeof import("@/lib/authz/build-actor-context")>(
    "@/lib/authz/build-actor-context",
  )).buildActorContextFromPrimitive,
  resolveEffectivePolicy: vi.fn(() => ({ runDataVisibility: "owner" })),
  buildScopeReason: vi.fn(() => null),
  resolveTemplateVisibilityActor: vi.fn(async () => ({})),
}));

vi.mock("../artifact-review-gate-store", async () => {
  // cinatra#3046 — this screen also asks the store whether the run is parked on
  // the review its own output opened. That predicate is PURE: it answers from the
  // run row it is handed, so this factory hands the suite the REAL one (re-exported
  // by the store from its writer) instead of a stub that could answer differently
  // from the page under test.
  const hold = await vi.importActual<typeof import("../run-produced-review-hold")>(
    "../run-produced-review-hold",
  );
  return {
    listReviewGatesForRun: vi.fn(async () => reviewGates.rows),
    readReviewGate: vi.fn(async () => null),
    readRunReviewSlot: vi.fn(async () => ({
      reviewTaskId: reviewSlot.reviewTaskId,
      awaiting: reviewSlot.awaiting,
    })),
    readVerificationRecordsForGates: vi.fn(async () => []),
    isParkedOnProducedReview: hold.isParkedOnProducedReview,
  };
});

vi.mock("../lifecycle-policy-store", () => ({
  readLifecycleDecisionsForRun: vi.fn(async () => []),
}));

vi.mock("../recommendation-hold", () => ({
  readRecommendationParkForRun: vi.fn(async () => recommendationPark.row),
}));

// The Skills card resolves its own offer through this module after it mounts,
// and until that answer lands a LIVE hold draws no DOM at all — the card says
// so itself. That read is data layer, so it is stubbed here exactly as every
// other read the page makes; the card, the frame and the rail are the real
// ones.
vi.mock("../run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: vi.fn(async () => recommendationPark.holdState),
  confirmRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
  skipRunRecommendationAction: vi.fn(async () => ({ ok: true, dispatched: true })),
}));

vi.mock("../hitl-context", () => ({
  deriveRunHitlContext: vi.fn(async () => row.hitlContext),
}));

vi.mock("../run-actions", () => ({
  createAndTriggerRunWithContext: vi.fn(async () => ({ ok: false })),
  buildSubmissionMapByStepIndex: vi.fn(async () => capturedSubmissions.rows),
  createAndTriggerRun: vi.fn(async () => ({ ok: false })),
  readRunOutputEvidence: vi.fn(async () => ({ hasOutput: false, hasArtifacts: false })),
}));

vi.mock("../trigger-store", () => ({
  readRunTriggerByRunId: vi.fn(async () => triggerRow.row),
}));

vi.mock("../trigger-schedule-proposal-store", () => ({
  readProposalConsumeByRunId: vi.fn(async () => null),
}));

vi.mock("../input-schema-resolver", () => ({
  resolveTemplateInputSchema: vi.fn(async () => makeTemplate().inputSchema),
}));

// The run's own record reads what the run filed; a finished run asks for it.
vi.mock("@/lib/artifacts/run-made-artifacts", () => ({
  listRunMadeArtifacts: vi.fn(async () => []),
}));

vi.mock("../trigger-duration-estimate", () => ({
  estimateRunDuration: vi.fn(async () => ({ seconds: 60 })),
}));

vi.mock("@/lib/lifecycle/run-window-turn", () => ({
  canRespondInRunWindow: vi.fn(async () => true),
}));

vi.mock("../run-sharing-actions", () => ({ removeRunOwner: vi.fn() }));

vi.mock("../run-recommendation-core", () => ({
  recommendationDecidedForRun: vi.fn(() => false),
  resolveRecommendationHoldStateForActor: vi.fn(async () => null),
}));

import { SetupScreen, readRunReviewRailGates } from "../instance-screens";

/**
 * The run panel opens the run's event stream on mount. jsdom carries no
 * `EventSource`; the page is what is under test, not the transport, so it is
 * stubbed through vitest's own global stubbing and taken away again in
 * `afterAll` — this file leaves no global behind for the package's other suites
 * (the rail's own rule for a new test file).
 */
class StubEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  onmessage: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onopen: ((e: unknown) => void) | null = null;
  readyState = 0;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

beforeEach(() => {
  startedRuns.rows = [];
  startedRuns.read.mockClear();
  vi.stubGlobal("EventSource", StubEventSource);
  row.templateType = "orchestrator";
  row.status = "pending_approval";
  row.lifecycleMoment = "hitl";
  row.lifecycleCardKind = "agent_hitl_screen";
  row.lifecycleCardRef = "wayflow-task-1";
  row.hitlContext = STORED_IDEAS_GATE;
  row.required = ["idea", "audience"];
  row.properties = {
    idea: { type: "string", title: "idea" },
    audience: { type: "string", title: "audience" },
  };
  row.inputParams = { idea: "a post about rails", audience: "developers" };
  row.producedReviewPark = null;
  row.streamedText = null;
  row.policyLabels = null;
  capturedSubmissions.rows = [];
  recommendationPark.row = null;
  recommendationPark.holdState = { state: "none" };
  reviewSlot.awaiting = false;
  reviewSlot.reviewTaskId = null;
  reviewGates.rows = [];
  triggerRow.row = null;
  artifactReads.live.mockReset().mockReturnValue({ kind: "not-found" });
  artifactReads.historical.mockReset().mockReturnValue({ kind: "not-found" });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Render the REAL run page for the row as it currently stands. */
async function renderRunPage() {
  const tree = await SetupScreen({ agentId: "blog-idea-generator", instanceId: RUN_ID });
  return render(tree as React.ReactElement);
}

/**
 * THE RAIL COLUMNS THE PAGE DRAWS.
 *
 * Every rail carries one of the two markers — `data-run-step-rail-column` (the
 * frame's own column) or `data-run-step-rail` (a rail panel). A rail panel
 * mounted INSIDE the frame's column is one rail drawn in two boxes, not two
 * rails, so a marked element that stands inside another marked element is not
 * counted: what a reader sees as "a column of steps" is a marked element with
 * no marked element above it.
 */
const RAIL_MARKERS = "[data-run-step-rail],[data-run-step-rail-column]";

function railColumns(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(RAIL_MARKERS)).filter(
    (el) => el.parentElement?.closest(RAIL_MARKERS) == null,
  );
}

/** Every entry of a rail column, in the order it is drawn. */
function railEntries(column: HTMLElement): string[] {
  return Array.from(
    column.querySelectorAll<HTMLElement>(
      // AND THE GATE ROWS THAT DRAW THEIR OWN ROW COMPONENT (cinatra#3478, the
      // re-cut's first leg). The schedule's row and the Skills row carry their
      // own anchors rather than the shared rail row's, so a rail read through
      // the shared anchor alone reported a rail those entries were missing
      // from — which is exactly the omission this leg fixes.
      "[data-run-surface-rail-step],[data-rail-kind],[data-rail-status]," +
        "[data-schedule-rail-step],[data-recommendation-rail-step]",
    ),
  )
    .filter((el) => el.parentElement?.closest("[data-rail-kind]") == null)
    .map((el) => (el.textContent ?? "").trim())
    .filter((text) => text.length > 0);
}

/** The same entries, read as the words a person sees — the rail's numerals
 *  belong to the series, not to the order this suite grades. */
function railEntryLabels(column: HTMLElement): string[] {
  return railEntries(column).map((text) => text.replace(/^\d+/, ""));
}

describe("the rail title read uses the gate's frozen target and existing artifact authority", () => {
  const ctx = { orgId: "org-1", actor: { actorType: "human" as const, source: "ui" as const, userId: "user-1" } };
  const target = { artifactId: "artifact-post", representationRevisionId: "revision-reviewed" };
  const namedGate = (status: "pending" | "resolved" = "resolved") => ({
    ...gateRow(status), disposition: status === "resolved" ? "approve" : null,
    pinnedTargets: [{ ...target }],
  });

  it.each(["pending", "resolved"] as const)("uses the %s gate's own target without changing its frozen revision", async (status) => {
    const source = namedGate(status);
    const before = structuredClone(source);
    const read = status === "resolved" ? artifactReads.historical : artifactReads.live;
    read.mockReturnValue({ kind: "ok", artifact: { title: "The authored post title" } });
    const gates = await readRunReviewRailGates([source], ctx);
    expect(gates[0].artifactName).toBe("The authored post title");
    expect(read).toHaveBeenCalledExactlyOnceWith({
      artifactId: target.artifactId, orgId: "org-1",
      actor: expect.objectContaining({ principalId: "user-1", authSource: "ui" }),
    });
    expect(source).toEqual(before);
    expect(gates[0].gateId).toBe(source.id);
    expect(gates[0].reviewTaskId).toBe(source.reviewTaskId);
    expect(status === "resolved" ? artifactReads.live : artifactReads.historical).not.toHaveBeenCalled();
  });

  it.each(["denied", "not-found"] as const)("keeps the generic historical row when the title read is %s", async (kind) => {
    artifactReads.historical.mockReturnValue({ kind });
    const gates = await readRunReviewRailGates([namedGate()], ctx);
    expect(gates[0].artifactName).toBeUndefined();
    expect(gates[0].status).toBe("resolved");
    expect(gates[0].disposition).toBe("approve");
  });

  it.each([null, "", "   "])("does not invent a name from target ID or type when title is %s", async (title) => {
    artifactReads.historical.mockReturnValue({ kind: "ok", artifact: { title, artifactId: target.artifactId, objectType: "@example/field-note-artifact:post" } });
    expect((await readRunReviewRailGates([namedGate()], ctx))[0].artifactName).toBeUndefined();
  });

  it("keeps a lost metadata read from losing the review row", async () => {
    artifactReads.historical.mockImplementation(() => { throw new Error("metadata unavailable"); });
    const gates = await readRunReviewRailGates([namedGate()], ctx);
    expect(gates).toHaveLength(1);
    expect(gates[0].artifactName).toBeUndefined();
  });

  it.each([null, "future-outcome"])("withholds the target name when the settled header cannot read outcome %s", async (disposition) => {
    expect((await readRunReviewRailGates([{ ...namedGate(), disposition }], ctx))[0].artifactName).toBeUndefined();
    expect(artifactReads.historical).not.toHaveBeenCalled();
    expect(artifactReads.live).not.toHaveBeenCalled();
  });

  it("does not read a gate target from another organization", async () => {
    expect((await readRunReviewRailGates([{ ...namedGate(), orgId: "other-org" }], ctx))[0].artifactName).toBeUndefined();
    expect(artifactReads.historical).not.toHaveBeenCalled();
  });

  it.each([
    { pinnedTargets: [] },
    { pinnedTargets: [target, { artifactId: "other-artifact", representationRevisionId: "other-revision" }] },
  ])(
    "preserves the generic label for a gate without exactly one drawn target", async ({ pinnedTargets }) => {
      expect((await readRunReviewRailGates([{ ...namedGate(), pinnedTargets }], ctx))[0].artifactName).toBeUndefined();
      expect(artifactReads.historical).not.toHaveBeenCalled();
      expect(artifactReads.live).not.toHaveBeenCalled();
    },
  );
});

describe("the run page draws exactly one step rail (cinatra#3478)", () => {
  it.each([
    ["orchestrator", "pending"], ["orchestrator", "resolved"],
    ["agent", "pending"], ["agent", "resolved"],
  ] as const)("propagates the pinned artifact's authorized title into the real %s %s run rail", async (templateType, status) => {
    row.templateType = templateType;
    row.status = status === "resolved" ? "completed" : "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    reviewGates.rows = [{
      ...gateRow(status), disposition: status === "resolved" ? "approve" : null,
      pinnedTargets: [{ artifactId: "artifact-post", representationRevisionId: "revision-reviewed" }],
    }];
    const read = status === "resolved" ? artifactReads.historical : artifactReads.live;
    read.mockReturnValue({ kind: "ok", artifact: { title: "Why migrations are the hardest part" } });
    const { container } = await renderRunPage();
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    expect(railEntries(columns[0]).some((label) => label.includes("Review · Why migrations are the hardest part"))).toBe(true);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      artifactId: "artifact-post", orgId: "org-1",
      actor: expect.objectContaining({ principalId: "user-1", authSource: "ui" }),
    });
    expect(status === "resolved" ? artifactReads.live : artifactReads.historical).not.toHaveBeenCalled();
    if (status === "resolved") expect(container.querySelector('[data-rail-gate-settlement="Continued"]')).not.toBeNull();
    else expect(container.querySelector('[data-rail-gate-settlement]')).toBeNull();
  });

  it("draws ONE rail column for a run parked at a gate on the stepper branch", async () => {
    const { container } = await renderRunPage();

    const columns = railColumns(container);
    // The live reading before this fix: 2 — the frame's column at the left and
    // the run panel's own column beside it, then the detail.
    expect(columns.length).toBe(1);
  });

  it("lists the run's steps in ONE numbered series with the pause inline", async () => {
    // This later context gate follows actual execution, while its Setup answer stays.
    row.streamedText = "The draft is ready for context.";
    const { container } = await renderRunPage();

    const [column] = railColumns(container);
    expect(column).toBeDefined();
    const entries = railEntries(column);

    // The gate the run is stopped at, then the steps still to come — one list,
    // one series of numerals, in the run's own order. Before the fix these were
    // two lists in two columns, each numbered from 1.
    // Settled Setup retains ordinal 1 accessibly and draws its completed check.
    expect(entries).toEqual(["Setup", "2Stored Ideas", "3Draft the post", "4Pick the image"]);
    const setup = within(column).getByRole("button", { name: "1 Setup" });
    expect(setup.getAttribute("data-run-surface-rail-settled")).toBe("true");
    expect(new Set(entries).size).toBe(entries.length);
  });

  it("keeps the run's own steps on the rail beside its answered setup forms", async () => {
    // The same run, past its setup forms and working: the frame carries the
    // answered forms, the run's work steps follow them in the same column.
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    // The live reading before the first leg: 2 — "Setup Setup" in one column
    // and "1 Draft the post 2 Pick the image" in the other.
    expect(columns.length).toBe(1);
    const entries = railEntries(columns[0]);
    // AND EACH STEP ONCE (cinatra#3478, second leg). The first leg merged the
    // two columns and kept the reading the merged column then had, which still
    // carried "Setup" TWICE — the agent asks two inputs, neither declares a
    // name of its own, and both entries took the setup's own name. The drawing
    // lists "the run's steps in order", so the run's setup is one entry and the
    // work steps follow it.
    expect(entries).toEqual(["Setup", "2Draft the post", "3Pick the image"]);
    expect(new Set(entries).size).toBe(entries.length);
  });

  it("keeps the run's steps above the run's own record on a finished run", async () => {
    // The rail's LAST entry is the run's own record, and it is the only row the
    // frame carries here — the run declares no input form and holds no gate. It
    // is composed after the page's rows, so it is the one frame row that can be
    // missed when the screen decides where those rows are drawn.
    row.status = "completed";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    // The live reading before this fix: 2 — "What this run made" alone in one
    // column and the run's work steps in the other.
    expect(columns.length).toBe(1);
    const entries = railEntries(columns[0]);
    expect(entries).toEqual(["1Draft the post", "2Pick the image", "What this run made"]);
  });

  it("draws the run's own record as a step still to come while its review gate waits", async () => {
    // THE THIRD PROOF ROUND'S FIRST FINDING (cinatra#3478). The run had made its
    // artifact and parked at the review gate, and the rail drew "What this run
    // made" as a step already passed — the completed circle, reached and settled
    // — for a record the run has not reached: the reader was told the run's work
    // was filed while the run was still waiting to be told whether to file it.
    //
    // The ratified drawing, the step rail: "The step the run is paused on is
    // highlighted; steps already passed sit above it, steps still to come
    // below." So the record stands on the rail, LAST, and is drawn as a step
    // still to come for as long as a gate is holding the run in front of it.
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = ["idea"];
    reviewSlot.awaiting = true;
    reviewSlot.reviewTaskId = "task-review-1";

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const [column] = columns;
    const rows = Array.from(
      column.querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    );
    const made = rows.find(
      (el) => el.getAttribute("data-run-surface-rail-step-key") === "made",
    );
    // It is on the rail, and it is BELOW the step the run is paused on: the last
    // row of the one column. The live reading before this fix: no such row at
    // all on this branch of the composition, and the completed circle on the
    // branch that did draw it.
    expect(made).toBeDefined();
    expect(rows[rows.length - 1]).toBe(made);
    // And it is not drawn as passed.
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("false");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("false");
  });

  it("draws the run's own record as a step still to come while its gate is undecided", async () => {
    // THE SAME FINDING AT THE STATE THAT WAS ACTUALLY MEASURED (cinatra#3478,
    // third leg, convergence round). The gate ROW already exists and nobody has
    // answered it yet — so the outbox row the sweeper consumed is gone and the
    // run's review slot reads `awaiting: false`. This is the run whose page was
    // photographed with the record drawn as a step already passed, and the only
    // reading that discriminates it is the gate's own `pending` status.
    row.status = "completed";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("pending")];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const rows = Array.from(
      columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    );
    const made = rows.find(
      (el) => el.getAttribute("data-run-surface-rail-step-key") === "made",
    );
    expect(made).toBeDefined();
    expect(rows[rows.length - 1]).toBe(made);
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("false");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("false");
  });

  it("draws the run's own record as reached once that gate is decided", async () => {
    // THE OTHER HALF OF THE GATE READING: the decision is committed, the gate
    // row stays on the rail as read-only history, and the run HAS reached its
    // record — the completed circle belongs there.
    row.status = "completed";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("resolved")];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const made = Array.from(
      columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find((el) => el.getAttribute("data-run-surface-rail-step-key") === "made");
    expect(made).toBeDefined();
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("true");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("true");
  });

  it("keeps the run's own record, reached, while a decided produced-review park awaits its release (cinatra#3046)", async () => {
    // THE WINDOW THE PARK OPENS (cinatra#3046). A run whose own output opened a
    // review stays `pending_approval` under its produced-review park until the
    // release writes the withheld terminal status. The person's decision turns
    // the gate row `resolved` BEFORE that release, so the page renders a run
    // that is not terminal, held by no pending gate and no awaiting slot — and
    // the rail still has to end on the run's own record, now reached.
    const { encodeProducedReviewPark } = await vi.importActual<
      typeof import("../run-produced-review-hold")
    >("../run-produced-review-hold");
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    row.producedReviewPark = encodeProducedReviewPark({ status: "completed" });
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("resolved")];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const rows = Array.from(
      columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    );
    const made = rows.find(
      (el) => el.getAttribute("data-run-surface-rail-step-key") === "made",
    );
    expect(made).toBeDefined();
    expect(rows[rows.length - 1]).toBe(made);
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("true");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("true");
  });

  it("keeps the run's own record still to come while a produced-review park waits at an undecided gate (cinatra#3046)", async () => {
    // THE SAME PARK BEFORE THE DECISION: the gate is still `pending`, so the run
    // has not reached its record and the rail draws it as a step still to come.
    const { encodeProducedReviewPark } = await vi.importActual<
      typeof import("../run-produced-review-hold")
    >("../run-produced-review-hold");
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    row.producedReviewPark = encodeProducedReviewPark({ status: "completed" });
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("pending")];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const rows = Array.from(
      columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    );
    const made = rows.find(
      (el) => el.getAttribute("data-run-surface-rail-step-key") === "made",
    );
    expect(made).toBeDefined();
    expect(rows[rows.length - 1]).toBe(made);
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("false");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("false");
  });

  it("reads what the run made while a decided produced-review park awaits its release (cinatra#3046)", async () => {
    // THE RECORD THE RAIL NOW DRAWS REACHED HAS TO HOLD THE RUN'S ROWS. In the
    // window before the release the run is still `pending_approval`, so a read
    // kept to terminal runs alone would open the reached record on an empty list.
    const { encodeProducedReviewPark } = await vi.importActual<
      typeof import("../run-produced-review-hold")
    >("../run-produced-review-hold");
    const { listRunMadeArtifacts } = await import("@/lib/artifacts/run-made-artifacts");
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    row.producedReviewPark = encodeProducedReviewPark({ status: "completed" });
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("resolved")];

    await renderRunPage();

    expect(vi.mocked(listRunMadeArtifacts)).toHaveBeenCalledWith({
      orgId: "org-1",
      runId: RUN_ID,
    });
  });

  it("draws the run's own record as reached once the run is over and no gate waits", async () => {
    // THE OTHER HALF OF THE SAME RULE. The row's reading follows the run's own
    // status: a run that is over, with nothing holding it, HAS reached its
    // record, and the rail keeps the completed circle there.
    row.status = "completed";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const [column] = columns;
    const made = Array.from(
      column.querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find((el) => el.getAttribute("data-run-surface-rail-step-key") === "made");
    expect(made).toBeDefined();
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("true");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("true");
  });
});

describe("a finished step never makes the frame on its own (cinatra#7474)", () => {
  function answeredFirstStep(status: string) {
    row.status = status;
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    row.inputParams = {};
    capturedSubmissions.rows = [[1, { stepKey: "step-1", submittedValues: { note: "Proceed" }, schemaSnapshot: null }]];
  }

  it("leaves a working run with no other row on the step panel's own list", async () => {
    answeredFirstStep("running");
    const { container } = await renderRunPage();
    expect(container.querySelector("[data-run-step-rail-column]")).toBeNull();
    expect(container.querySelector("[data-run-frame]")).not.toBeNull();
  });

  it("opens the step in the frame a finished run draws for its record", async () => {
    answeredFirstStep("completed");
    const { container } = await renderRunPage();
    const [column] = railColumns(container);
    const step = within(column).getByRole("tab", { name: "1 Draft the post" });
    expect(step.tabIndex).toBe(0);
    fireEvent.click(step);
    expect(step.getAttribute("data-run-surface-rail-selected")).toBe("true");
  });
});

describe("a drawn control of a parked step takes a real click (cinatra#3478)", () => {
  it("stands under no second rail column, and its click draws its effect", async () => {
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const detail = container.querySelector<HTMLElement>("[data-run-detail-column]");
    expect(detail).not.toBeNull();
    const openAtFirstPaint = detail!.getAttribute("data-run-surface-selected-step");

    // A drawn control of a step the run has reached — the row the reader
    // presses, not a box around it.
    const control = Array.from(
      container.querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find(
      (el) =>
        el.getAttribute("data-run-surface-rail-step-key") !== openAtFirstPaint &&
        el.getAttribute("data-run-surface-rail-selectable") !== "false",
    );
    expect(control).toBeDefined();
    const key = control!.getAttribute("data-run-surface-rail-step-key");

    // THE HIT TEST, AS THIS ENVIRONMENT CAN MAKE IT. jsdom lays nothing out —
    // every `getBoundingClientRect()` is 0×0 and there is no point to resolve —
    // so the geometric half is measured on the live boot. What decides the
    // measured inertness is composition, and that is read here: the control's
    // own column is the ONLY rail column on the page, so no second column can
    // stand over the point a reader presses. Before this fix the page drew a
    // second one beside it.
    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    expect(columns[0].contains(control!)).toBe(true);

    // And the press itself reaches the control and draws its effect: the step
    // it names opens in the run detail.
    fireEvent.pointerDown(control!);
    fireEvent.pointerUp(control!);
    fireEvent.click(control!);

    expect(detail!.getAttribute("data-run-surface-selected-step")).toBe(key);
  });
});

describe("the run's schedule heads the one rail (cinatra#3478)", () => {
  /**
   * WHAT THE THIRD PROOF ROUND OF THIS PULL REQUEST COUNTED. The run was
   * dispatched with "Run right after setup" and its page drew a merged rail
   * with NO Schedule entry on it at all: the page-level rail carried one, the
   * stepper's rail did not, and the first leg's merge of the two dropped it.
   *
   * The ratified drawing, `specs/app-artifact-review.html` section I: "Where the
   * run carries a schedule, the rail's first entry is Schedule, above the run's
   * work steps and above Review", and "A run set to Run right after setup or
   * Schedule for later is spent when it fires: its Schedule entry settles on
   * the rail".
   */
  it("lists Schedule FIRST, settled, for a run that fired Run right after setup", async () => {
    triggerRow.row = firedImmediateTrigger();
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    // Still ONE column: the first leg's answer is not spent by this one.
    expect(columns.length).toBe(1);
    const labels = railEntryLabels(columns[0]);
    // The live reading at db8fb255: ["Setup", "Draft the post", "Pick the
    // image"] — the run's own schedule nowhere on the rail.
    expect(labels).toEqual(["Schedule", "Setup", "Draft the post", "Pick the image"]);
    // Each work step once, the schedule included.
    expect(new Set(labels).size).toBe(labels.length);

    // And it is drawn as the spent step it is: the completed circle, not a
    // numeral the reader would read as the step the run is standing on.
    const schedule = columns[0].querySelector<HTMLElement>("[data-schedule-rail-step]");
    expect(schedule).not.toBeNull();
    expect(schedule!.getAttribute("data-schedule-step-settled")).toBe("true");
  });

  it("stands the schedule above the pause and the run's own record", async () => {
    // The reading the proof cell photographs: the run fired its schedule, ran,
    // and is parked at its review gate. Schedule settled at the head, the run's
    // work beneath it, the record last and still to come.
    triggerRow.row = firedImmediateTrigger();
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    // THE RUN THE CELL PHOTOGRAPHS ASKS ITS SETUP AND IS HELD AT ITS REVIEW
    // (convergence round 1): with no declared field and no gate row this
    // composition drew neither a Setup entry nor the pause, so a case that read
    // only the first and last entries graded a rail the cell never shows.
    row.required = ["idea"];
    reviewSlot.awaiting = true;
    reviewSlot.reviewTaskId = "task-review-1";

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    const labels = railEntryLabels(columns[0]);
    // THE WHOLE RAIL, IN ORDER — the reading CELL1 photographs: the run's
    // schedule at the head, its setup once, the pause merged inline at the
    // point the run reached it, and the run's own record last.
    expect(labels).toEqual([
      "Schedule",
      "Setup",
      "Draft the post",
      "Pick the image",
      "Review",
      "What this run made",
    ]);
    expect(new Set(labels).size).toBe(labels.length);
    expect(labels[0]).toBe("Schedule");
    expect(labels[labels.length - 1]).toBe("What this run made");
    // The record is still to come while the gate holds the run — the third
    // leg's answer, unchanged by this one.
    const made = Array.from(
      columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find((el) => el.getAttribute("data-run-surface-rail-step-key") === "made");
    expect(made).toBeDefined();
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("false");
  });

  it("draws NO Schedule entry for a run that carries no schedule", async () => {
    // "Where the run carries a schedule" is the whole condition: a run with no
    // trigger row has no schedule, and the rail invents none for it.
    triggerRow.row = null;
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    expect(columns[0].querySelector("[data-schedule-rail-step]")).toBeNull();
    expect(railEntryLabels(columns[0])).toEqual([
      "Setup",
      "Draft the post",
      "Pick the image",
    ]);
  });

  it("leaves the schedule unsettled while it has not fired yet", async () => {
    // "settled once it fired" — and not before. A schedule still waiting is the
    // step the reader can still change, so it carries no completed circle.
    triggerRow.row = { triggerType: "scheduled", releasedAt: null };
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    expect(railEntryLabels(columns[0])[0]).toBe("Schedule");
    const schedule = columns[0].querySelector<HTMLElement>("[data-schedule-rail-step]");
    expect(schedule).not.toBeNull();
    expect(schedule!.getAttribute("data-schedule-step-settled")).toBe("false");
  });

  it("keeps a fired RECURRING schedule an ordinary reachable row", async () => {
    // "A run set to Recurring is not spent — it has runs still to come — so its
    // Schedule entry stays an ordinary reachable row on the rail."
    triggerRow.row = { triggerType: "recurring", releasedAt: new Date("2026-09-14T08:10:00Z") };
    row.status = "running";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    expect(railEntryLabels(columns[0])[0]).toBe("Schedule");
    const schedule = columns[0].querySelector<HTMLElement>("[data-schedule-rail-step]");
    expect(schedule).not.toBeNull();
    expect(schedule!.getAttribute("data-schedule-step-settled")).toBe("false");
  });

  it("draws ONE Schedule entry for a run parked at its schedule that holds a trigger row", async () => {
    // CONVERGENCE ROUND 1 (cinatra#3478, the re-cut's first leg). The block
    // that draws the schedule step of a run PARKED at its schedule was guarded
    // on "this run has no schedule CARD" — and a run dispatched with "Run right
    // after setup" holds a trigger row while resolving to no card, so once the
    // entry above is composed from the trigger row the two blocks pushed the
    // key "schedule" twice for one run.
    //
    // The live reading with the guard removed, measured on this composition:
    // ["1Schedule", "Setup", "3Schedule", "4Review", "5Draft the post",
    // "6Pick the image"] — two Schedule rows on one rail, both answering the
    // same selection, and a duplicate rail key with them.
    triggerRow.row = { triggerType: "immediate", releasedAt: null };
    row.status = "armed";
    row.lifecycleMoment = "schedule";
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;

    const { container } = await renderRunPage();

    const columns = railColumns(container);
    expect(columns.length).toBe(1);
    const labels = railEntryLabels(columns[0]);
    expect(labels.filter((label) => label === "Schedule")).toHaveLength(1);
    // #3679 corrects the prior Review-before-work expectation to §I.
    expect(labels).toEqual(["Schedule", "Setup", "Draft the post", "Pick the image", "Review"]);
    // AND ONE NUMBERED SERIES WITH IT: no numeral drawn twice, and none out of
    // order. This is the reading that dies if the offset handed to the input
    // steps is dropped — the schedule and the first numbered work step would
    // both draw a 1.
    const numerals = railEntries(columns[0])
      .map((text) => /^(\d+)/.exec(text)?.[1])
      .filter((numeral): numeral is string => numeral != null)
      .map(Number);
    expect(numerals).toEqual([...new Set(numerals)]);
    expect(numerals).toEqual([...numerals].sort((a, b) => a - b));
    expect(numerals[0]).toBe(1);
  });
});

/**
 * NO ENTRY OPENS ONTO NOTHING (cinatra#3243).
 *
 * WHAT WAS MEASURED. A reader opens the page of a run that has NOT been
 * dispatched — the run is `pending_input`, it holds no interrupt, and its Skills
 * question is still held — presses the rail entry of one of the run's own
 * question forms, and the right-hand column shows nothing at all.
 *
 * WHY. The run detail is composed as ONE fragment whose every child is gated on
 * a condition that is false for such a run, so the fragment draws nothing; and a
 * fragment is an ELEMENT however its children resolve, so the frame's own
 * predicate read it as something to draw and drew that row selectable. The frame
 * states that limit itself (`run-surface-rail-step.ts`): "a step whose surface
 * renders nothing on the client can still open an empty column … the frame
 * refuses what it can see, and the page answers what only the page can."
 *
 * The ratified drawing, `specs/app-artifact-review.html` section I: "Selecting a
 * step opens that step's page in the run detail, and the page carries the one
 * card of the step it belongs to", and "The step the run is paused on is
 * highlighted; steps already passed sit above it, steps still to come below."
 * One rule in two halves: an entry either opens onto its own card or does not
 * open, and no entry ever opens onto nothing.
 *
 * So these cases render the REAL screen and read its own DOM anchors — the run
 * detail column, the rail's rows, the Skills card the column draws — and press a
 * real row with `fireEvent`. Nothing here is asserted against a node this file
 * composed.
 */
describe("a step the reader selects opens its own card, never a blank run detail (cinatra#3243)", () => {
  /**
   * THE RUN THE ISSUE REPORTS. Undispatched, so `pending_input`, with no
   * lifecycle moment and no gate context; two visible required fields it carries
   * no value for, each declaring a name of its own so the rail lists them as two
   * steps — the one the loop would ask first, and one further down it has not
   * been asked; and its Skills question still held, which is the moment the
   * issue names.
   */
  function undispatchedRunHoldingItsSkillsQuestion() {
    row.status = "pending_input";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = ["idea", "audience"];
    row.properties = {
      idea: { type: "string", title: "The idea" },
      audience: { type: "string", title: "The audience" },
    };
    row.inputParams = {};
    recommendationPark.row = { status: "parked" };
    recommendationPark.holdState = {
      state: "held",
      agentPackageName: "@cinatra-ai/blog-idea-generator",
      promptText: "a post about rails",
      recommendations: [
        {
          skillId: "@cinatra-ai/seo/seo-audit",
          skillRevisionId: "rev-1",
          name: "SEO Audit",
          vendor: null,
          recommended: true,
        },
      ],
      holdRef: "hold-1",
      canDecide: true,
    };
  }

  /** One rail row, by the key the rail gives it. */
  function railRow(container: HTMLElement, key: string): HTMLElement | undefined {
    return Array.from(
      container.querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find((el) => el.getAttribute("data-run-surface-rail-step-key") === key);
  }

  /**
   * Render the page and wait for the Skills card's own resolve to land. A LIVE
   * hold draws no DOM until it does — the card says so itself — so this is the
   * page as a reader actually meets it, not a first frame nobody sees.
   */
  async function renderTheRunPage() {
    const { container } = await renderRunPage();
    const detail = container.querySelector<HTMLElement>("[data-run-detail-column]");
    expect(detail).not.toBeNull();
    await waitFor(() => {
      expect(
        detail!.querySelector('[data-lifecycle-card="recommendation_hold"]'),
      ).not.toBeNull();
    });
    return { container, detail: detail! };
  }

  /**
   * THE DRAWING'S "OPENED BEFORE THE RUN STARTS" READING, by the card's own
   * anchors: "the step's page carries the row with the boxes still able to take
   * a change and Continue beneath them".
   */
  function expectTheSkillsCard(detail: HTMLElement) {
    const card = detail.querySelector<HTMLElement>(
      '[data-lifecycle-card="recommendation_hold"]',
    );
    expect(card).not.toBeNull();
    expect(card!.getAttribute("data-lifecycle-card-state")).toBe("held");
    expect(card!.querySelectorAll("[data-skills-step-checkbox]").length).toBeGreaterThan(0);
    expect(card!.querySelector("[data-skills-step-floor]")).not.toBeNull();
    expect((detail.textContent ?? "").trim().length).toBeGreaterThan(0);
  }

  it("keeps the Skills step's own card in the run detail when the reader presses the form the run has not been dispatched to ask", async () => {
    undispatchedRunHoldingItsSkillsQuestion();

    const { container, detail } = await renderTheRunPage();

    // The page opens on the Skills step, whose card it draws — the entry the
    // reader is standing on before the press.
    expect(detail.getAttribute("data-run-surface-selected-step")).toBe("recommendation");
    expectTheSkillsCard(detail);

    // AND THE PRESS THE ISSUE REPORTS. The row of the run's own question form is
    // on the rail, and the reader presses it.
    const openForm = railRow(container, "input:0");
    expect(openForm).toBeDefined();
    fireEvent.pointerDown(openForm!);
    fireEvent.pointerUp(openForm!);
    fireEvent.click(openForm!);

    // The live reading before this fix: the row was selectable, the press moved
    // the selection to `input:0`, and the column rendered the fragment whose
    // every child is withheld — nothing at all. The page now keeps the card the
    // reader was reading, because the entry does not open.
    expect(detail.getAttribute("data-run-surface-selected-step")).toBe("recommendation");
    expectTheSkillsCard(detail);
  });

  it("draws every form the run has not been asked in the muted upcoming reading, so no entry opens onto nothing", async () => {
    undispatchedRunHoldingItsSkillsQuestion();

    const { container, detail } = await renderTheRunPage();

    // BOTH HALVES OF THE ONE RULE, on the two rows the rail draws for this run:
    // the form the loop would ask first, which the run has not been dispatched
    // to ask, and the form further down — "steps still to come below". Neither
    // opens, and the action word says so rather than promising a step.
    for (const key of ["input:0", "input:1"]) {
      const step = railRow(container, key);
      expect(step).toBeDefined();
      expect(step!.getAttribute("data-action")).toBe("input-step-unavailable");
      expect(step!.getAttribute("aria-disabled")).toBe("true");
      expect(step!.getAttribute("data-run-surface-rail-selected")).toBe("false");
    }

    // AND THE RAIL STILL LISTS THEM, in the run's own order and numbered with
    // the rest: the drawing keeps the steps still to come on the rail, it only
    // refuses to open them.
    expect(railRow(container, "input:0")!.getAttribute("data-run-surface-rail-reached")).toBe(
      "true",
    );
    expect(railRow(container, "input:1")!.getAttribute("data-run-surface-rail-reached")).toBe(
      "false",
    );

    // Pressing the one further down leaves the page on the card it was showing.
    const upcoming = railRow(container, "input:1")!;
    fireEvent.pointerDown(upcoming);
    fireEvent.pointerUp(upcoming);
    fireEvent.click(upcoming);

    expect(detail.getAttribute("data-run-surface-selected-step")).toBe("recommendation");
    expectTheSkillsCard(detail);
  });
});


describe("the actual run page's independent started-runs list (#3749)", () => {
  it.each(["light", "dark"] as const)("binds each real started-run link to the drawing's indigo in the %s palette", async palette => {
    startedRuns.rows = [
      { id: "color-child", agentDisplayName: "Started agent", status: "failed", href: "/projects/child-project/agents/example/child/color-child" },
    ];
    const { container } = await renderRunPage();
    const link = container.querySelector<HTMLAnchorElement>('[data-conformance-id="run-started-runs"] [data-field="agent-name"]');
    expect(link).not.toBeNull();
    expect(link!.textContent).toBe("Started agent");
    expect(link!.getAttribute("href")).toBe(startedRuns.rows[0].href);
    expect(link!.closest('li')!.querySelector('[data-field="state"]')!.textContent).toBe("Failed");

    // Resolve the rendered color utility through the actual host's token road.
    // This is a token-backed native regression, not computed browser paint.
    // The one token source (the design package, cinatra#4726), then the host's own rules.
    const css = ["packages/design/src/tokens.css", "packages/design/src/theme.css", "src/app/globals.css"]
      .map((rel) => readFileSync(path.resolve(__dirname, "../../../..", rel), "utf8"))
      .join("\n")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    const declarations = (selector: string) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const body = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
      return new Map(Array.from(body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g), m => [m[1], m[2].trim()]));
    };
    const tokens = new Map([...declarations(":root"), ...declarations(".cinatra"), ...(palette === "dark" ? declarations(".dark") : [])]);
    const theme = declarations("@theme inline");
    expect(theme.get("--color-indigo-ink")).toBe("var(--indigo-ink)");
    expect(tokens.get("--indigo-ink")).toBe("#364e81");
    const colorUtility = Array.from(link!.classList).find(name => name.startsWith("text-"));
    let color = theme.get(`--color-${colorUtility?.slice(5)}`);
    for (let depth = 0; depth < 8 && color?.startsWith("var("); depth++) {
      color = tokens.get(color.slice(4, -1));
    }
    expect(color?.toLowerCase()).toBe("#364e81");
    expect(link!.classList.contains("underline")).toBe(true);
    expect(link!.classList.contains("underline-offset-[3px]")).toBe(true);
    expect(link!.getAttribute("data-action")).toBe("open-started-run");
  });
  it("draws exactly the authorized recorded children beneath the unchanged frame", async () => {
    startedRuns.rows = [
      { id: "scraper-run", agentDisplayName: "First started agent", status: "running", href: "/teams/child-team/agents/example/first-agent/scraper-run" },
      { id: "finder-run", agentDisplayName: "Second started agent", status: "failed", href: "/projects/child-project/agents/example/second-agent/finder-run" },
    ];
    const { container } = await renderRunPage();
    const list = container.querySelector('[data-conformance-id="run-started-runs"]');
    expect(list).not.toBeNull();
    expect(list!.querySelectorAll("li")).toHaveLength(2);
    expect(Array.from(list!.querySelectorAll("a")).map(a => [a.textContent, a.getAttribute("href")])).toEqual(startedRuns.rows.map(r => [r.agentDisplayName, r.href]));
    expect(Array.from(list!.querySelectorAll('[data-field="state"]')).map(n => n.getAttribute("data-run-status"))).toEqual(["running", "failed"]);
    const frame = container.querySelector('[data-conformance-id="run-surface"]');
    expect(frame).not.toBeNull();
    expect(frame!.contains(list)).toBe(false);
    expect(frame!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(startedRuns.read).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: RUN_ID, orgId: "org-1" }), expect.objectContaining({ userId: "user-1" }), expect.objectContaining({ actorOrganizationId: "org-1" }));
  });
  it.each(["pending", "resolved"] as const)("keeps the produced-review park's record state when the child list is present (%s)", async gateStatus => {
    const { encodeProducedReviewPark } = await vi.importActual<
      typeof import("../run-produced-review-hold")
    >("../run-produced-review-hold");
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    row.producedReviewPark = encodeProducedReviewPark({ status: "completed" });
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow(gateStatus)];
    startedRuns.rows = [
      { id: "child-run", agentDisplayName: "Started agent", status: "failed", href: "/projects/child-project/agents/example/child/child-run" },
    ];

    const { container } = await renderRunPage();
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const steps = Array.from(columns[0].querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"));
    const made = steps.find(el => el.getAttribute("data-run-surface-rail-step-key") === "made");
    expect(made).toBeDefined();
    expect(steps[steps.length - 1]).toBe(made);
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe(String(gateStatus === "resolved"));
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe(String(gateStatus === "resolved"));
    const list = container.querySelector('[data-conformance-id="run-started-runs"]');
    expect(list).not.toBeNull();
    expect(list!.querySelector("a")!.getAttribute("href")).toBe(startedRuns.rows[0].href);
    const frame = container.querySelector('[data-conformance-id="run-surface"]');
    expect(frame!.contains(list)).toBe(false);
    expect(frame!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("draws no heading, list or empty-state copy when nothing was started", async () => {
    const { container } = await renderRunPage();
    expect(container.querySelector('[data-conformance-id="run-started-runs"]')).toBeNull();
    expect(container.textContent).not.toContain("Runs this run started");
  });
});


// #3679: exercise the real page/frame/input mapper and persisted gate rail,
// with only existing external store/auth/route ports supplied by this suite.
// DOM order is Source behavior; actual page grading remains App-owned.
describe("input and resolved gates keep their place in the one rail (#3679)", () => {
  function atReviewAfterSetup() {
    row.templateType = "agent";
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = ["idea"];
    row.properties = { idea: { type: "string", title: "Scrape setup" } };
    row.inputParams = { idea: "an answered setup form" };
    triggerRow.row = firedImmediateTrigger();
    const titleRead = ({ artifactId }: { artifactId: string }) => ({
      kind: "ok", artifact: { title: artifactId === "schema" ? "the scrape schema" : "the list" },
    });
    artifactReads.live.mockImplementation(titleRead);
    artifactReads.historical.mockImplementation(titleRead);
  }
  function schemaGate(status: "pending" | "resolved") {
    return {
      ...gateRow(status),
      disposition: status === "resolved" ? "approve" : null,
      pinnedTargets: [{ artifactId: "schema", representationRevisionId: "schema-revision" }],
    };
  }
  it.each(["pending", "resolved"] as const)("never puts an upcoming generic Review before the real %s schema gate", async (status) => {
    atReviewAfterSetup();
    reviewGates.rows = [schemaGate(status)];
    const { container } = await renderRunPage();
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const labels = railEntryLabels(columns[0]);
    expect(labels.filter((label) => label === "Review")).toHaveLength(0);
    expect(labels[0]).toBe("Schedule");
    expect(labels[1]).toBe("Scrape setup");
    expect(labels[2]).toContain("Review · the scrape schema");
    const gate = columns[0].querySelector('[data-rail-kind="gate"]');
    expect(gate).not.toBeNull();
    expect(gate!.getAttribute("data-rail-status")).toBe(status);
    expect(gate!.hasAttribute('data-rail-gate-settlement')).toBe(status === "resolved");
  });
  it("keeps the schema gate third when it resolves and a later list gate opens", async () => {
    atReviewAfterSetup();
    reviewGates.rows = [schemaGate("pending")];
    const view = await renderRunPage();
    const before = railEntryLabels(railColumns(view.container)[0]);
    expect(before.findIndex((label) => label.includes("Review · the scrape schema"))).toBe(2);
    const settled = schemaGate("resolved");
    const next = { ...gateRow("pending"), id: "gate-list", reviewTaskId: "task-list",
      createdAt: new Date("2026-09-13T13:00:00Z"),
      pinnedTargets: [{ artifactId: "list", representationRevisionId: "list-revision" }],
    };
    const frozen = structuredClone([settled, next]);
    // Reverse storage input order to exercise the actual chronological merger.
    reviewGates.rows = [next, settled];
    const tree = await SetupScreen({ agentId: "blog-idea-generator", instanceId: RUN_ID });
    view.rerender(tree as React.ReactElement);
    const column = railColumns(view.container)[0];
    const after = railEntryLabels(column);
    expect(after.findIndex((label) => label.includes("Review · the scrape schema"))).toBe(2);
    expect(after.findIndex((label) => label.includes("Review · the list"))).toBe(3);
    expect(after.filter((label) => label === "Review")).toHaveLength(0);
    expect(column.querySelectorAll('[data-rail-gate-settlement="Continued"]')).toHaveLength(1);
    expect(reviewGates.rows).toEqual([frozen[1], frozen[0]]);
  });
  it("keeps a forecast Review below the actual work rows while the input rail is present", async () => {
    triggerRow.row = { triggerType: "immediate", releasedAt: null };
    row.status = "armed";
    row.lifecycleMoment = "schedule";
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    const { container } = await renderRunPage();
    const column = railColumns(container)[0];
    expect(railEntryLabels(column)).toEqual(["Schedule", "Setup", "Draft the post", "Pick the image", "Review"]);
    const numerals = railEntries(column).flatMap((text) => {
      const numeral = /^(\d+)/.exec(text)?.[1];
      return numeral == null ? [] : [Number(numeral)];
    });
    expect(numerals).toEqual([1, 3, 4, 5]);
    expect(new Set(numerals).size).toBe(numerals.length);
  });
});


describe("forecast Schedule keeps its fixed place ahead of input work (#3679)", () => {
  it.each([false, true])("keeps Skills, Schedule, input, Review order with input answered=%s", async (answered) => {
    row.templateType = "agent";
    row.status = answered ? "queued" : "pending_input";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = ["idea"];
    row.properties = { idea: { type: "string", title: "Scrape setup" } };
    row.inputParams = answered ? { idea: "the recorded answer" } : {};
    const { container } = await renderRunPage();
    const column = railColumns(container)[0];
    expect(railEntryLabels(column)).toEqual(["Skills", "Schedule", "Scrape setup", "Review"]);
    const schedule = column.querySelector('[data-run-surface-rail-step-key="schedule"]');
    expect(schedule).not.toBeNull();
    expect(schedule!.getAttribute("data-run-surface-rail-reached")).toBe("false");
    const words = railEntries(column);
    expect(words.some((text) => text === "1Schedule")).toBe(true);
    expect(words.some((text) => text === "3Review")).toBe(true);
    if (!answered) expect(words.some((text) => text === "2Scrape setup")).toBe(true);
  });
});


it("keeps the round's schema policy row third when its answer is captured and the list step follows (#3679)", async () => {
  // Exact label/state progression read in App round16: schema gate, then list.
  // This uses the real policy projection and submission merge. A captured HITL
  // answer can exist before stepResults or messages; no output is invented.
  row.policyLabels = ["Review the scrape schema", "Approve the list"];
  row.status = "pending_approval";
  row.lifecycleMoment = null;
  row.lifecycleCardKind = null;
  row.lifecycleCardRef = null;
  row.hitlContext = null;
  row.required = ["idea"];
  row.inputParams = { idea: "the supplied scrape setup" };
  triggerRow.row = firedImmediateTrigger();
  const view = await renderRunPage();
  const beforeColumn = railColumns(view.container)[0];
  const before = railEntryLabels(beforeColumn);
  expect(before).toEqual(["Schedule", "Setup", "Review the scrape schema", "Approve the list", "Review"]);
  const schemaBefore = Array.from(beforeColumn.querySelectorAll<HTMLElement>('[data-rail-status]'))
    .find((entry) => entry.textContent?.includes("Review the scrape schema"));
  expect(schemaBefore!.getAttribute("data-rail-status")).toBe("upcoming");
  capturedSubmissions.rows = [[1, {
    submittedValues: { approved: true }, schemaSnapshot: null, stepKey: "schema-step",
  }]];
  const snapshot = structuredClone(capturedSubmissions.rows);
  const tree = await SetupScreen({ agentId: "blog-idea-generator", instanceId: RUN_ID });
  view.rerender(tree as React.ReactElement);
  const afterColumn = railColumns(view.container)[0];
  const after = railEntryLabels(afterColumn);
  expect(after).toEqual(before);
  const schemaAfter = Array.from(afterColumn.querySelectorAll<HTMLElement>('[data-rail-status]'))
    .find((entry) => entry.textContent?.includes("Review the scrape schema"));
  expect(schemaAfter!.getAttribute("data-rail-status")).toBe("completed");
  expect(railEntries(afterColumn)).toContain("4Approve the list");
  expect(capturedSubmissions.rows).toEqual(snapshot);
});

/**
 * THE RAIL HALF OF cinatra#3449, PINNED — NOT REBUILT.
 *
 * The issue measured two readings at once on 2026-09-13 (head 8cae6989b2ca):
 * the finished run's page never drew the run's output, AND "the rail loses its
 * resolved steps at the same time". The second reading is ALREADY CLOSED on
 * main: the one-rail composition landed as 95b85a4b0 (cinatra#3478 via pull
 * request #3489), and the suite above pins a finished run's single column.
 *
 * What those pins do NOT cover is the case the issue actually measured — a
 * finished run that SETTLED A REVIEW GATE before it ended. The drawing
 * (specs/app-artifact-review.html §I, the step rail): "A resolved gate stays on
 * the rail as read-only history — its entry keeps its place and records how it
 * was settled (continued, superseded by a regeneration, changes requested), so
 * the rail is the run's whole lifecycle at a glance, not just its live tip."
 *
 * So this case is a REGRESSION PIN, not a repair: it is expected green before
 * the output change of this lane and green after it, which is what proves the
 * completion card's evidence road left the rail alone.
 */
describe("a finished run keeps its resolved gate on the one rail (cinatra#3449)", () => {
  it("keeps the resolved review entry in its own place, as read-only history, above the record", async () => {
    row.status = "completed";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    reviewSlot.awaiting = false;
    reviewSlot.reviewTaskId = "task-review-1";
    reviewGates.rows = [gateRow("resolved")];

    const { container } = await renderRunPage();

    // ONE rail, not the second column the issue's frame carried.
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    const [column] = columns;

    // The run's whole lifecycle at a glance: the work steps, the settled gate
    // in the place it was settled at, and the run's own record last.
    expect(railEntryLabels(column)).toEqual([
      "Draft the post",
      "Pick the image",
      "Review · continued",
      "What this run made",
    ]);

    // …and the settled gate is drawn AS history — it records how it was
    // settled and is no longer the run's live tip.
    const history = column.querySelector<HTMLElement>('[data-rail-gate-history="true"]');
    expect(history).not.toBeNull();
    expect(history!.getAttribute("data-rail-kind")).toBe("gate");
    expect(history!.getAttribute("data-rail-status")).toBe("resolved");

    // The record still closes the rail, reached and settled, for a run that is
    // over with nothing holding it.
    const made = Array.from(
      column.querySelectorAll<HTMLElement>("[data-run-surface-rail-step]"),
    ).find((el) => el.getAttribute("data-run-surface-rail-step-key") === "made");
    expect(made).toBeDefined();
    expect(made!.getAttribute("data-run-surface-rail-reached")).toBe("true");
    expect(made!.getAttribute("data-run-surface-rail-settled")).toBe("true");
  });
});

/**
 * A RUN THAT CONTINUES ACROSS MIXED ARTIFACT KINDS (cinatra#4117).
 *
 * Review I.3 draws a run that made a post and an image: one review per
 * artifact, each its own entry on the rail, named by its own artifact; the
 * post's review settled ("continued"), the image's review the one the run
 * waits at. cinatra#3952 opens one gate per artifact and cinatra#3951 names
 * the one artifact of each gate; this reads the two together on the real run
 * page, for two artifacts of different kinds on one run.
 *
 * A review opened before one review per artifact pins several targets. It is
 * GRANDFATHERED, never migrated: it keeps its generic entry and its
 * settlement, and no title of any of its targets is read to name it (the
 * approved rail draws one reviewed target and defines no aggregate name).
 */
describe("a run that continues across mixed artifact kinds names each review by its own artifact (cinatra#4117)", () => {
  const POST = { artifactId: "artifact-post-4117", representationRevisionId: "revision-post-1" };
  const IMAGE = { artifactId: "artifact-image-4117", representationRevisionId: "revision-image-1" };
  const TITLES: Record<string, string> = {
    [POST.artifactId]: "Why migrations are the hardest part",
    [IMAGE.artifactId]: "A lighthouse at dusk",
  };
  const readTitle = ({ artifactId }: { artifactId: string }) =>
    TITLES[artifactId] ? { kind: "ok", artifact: { title: TITLES[artifactId] } } : { kind: "not-found" };
  const postReview = () => ({
    ...gateRow("resolved"), id: "gate-post", reviewTaskId: "task-review-post",
    pinnedTargets: [{ ...POST }], createdAt: new Date("2026-09-13T12:00:00Z"),
  });
  const imageReview = () => ({
    ...gateRow("pending"), id: "gate-image", reviewTaskId: "task-review-image",
    pinnedTargets: [{ ...IMAGE }], createdAt: new Date("2026-09-13T12:05:00Z"),
  });
  const reviewEntries = (column: HTMLElement) => railEntryLabels(column).filter((label) => label.startsWith("Review"));

  beforeEach(() => {
    row.status = "pending_approval";
    row.lifecycleMoment = null;
    row.lifecycleCardKind = null;
    row.lifecycleCardRef = null;
    row.hitlContext = null;
    row.required = [];
    artifactReads.historical.mockImplementation(readTitle);
    artifactReads.live.mockImplementation(readTitle);
  });

  it("draws the continued post's review and the image's waiting review as two entries, each named by its own artifact (§I.3)", async () => {
    reviewGates.rows = [postReview(), imageReview()];
    const { container } = await renderRunPage();
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    expect(reviewEntries(columns[0])).toEqual([
      "Review · Why migrations are the hardest part · continued",
      "Review · A lighthouse at dusk",
    ]);
    // Each name is read from that gate's own frozen target, by the reader its state takes.
    expect(artifactReads.historical).toHaveBeenCalledExactlyOnceWith({
      artifactId: POST.artifactId, orgId: "org-1",
      actor: expect.objectContaining({ principalId: "user-1", authSource: "ui" }),
    });
    expect(artifactReads.live).toHaveBeenCalledExactlyOnceWith({
      artifactId: IMAGE.artifactId, orgId: "org-1",
      actor: expect.objectContaining({ principalId: "user-1", authSource: "ui" }),
    });
  });

  it("keeps a review opened before one review per artifact as its own generic entry beside them, reading no title for it", async () => {
    const combined = {
      ...gateRow("resolved"), id: "gate-combined", reviewTaskId: "task-review-combined",
      pinnedTargets: [
        { ...POST, representationRevisionId: "revision-post-0" },
        { ...IMAGE, representationRevisionId: "revision-image-0" },
      ],
      createdAt: new Date("2026-09-13T11:00:00Z"),
    };
    const frozen = structuredClone(combined.pinnedTargets);
    reviewGates.rows = [combined, postReview(), imageReview()];
    const { container } = await renderRunPage();
    const columns = railColumns(container);
    expect(columns).toHaveLength(1);
    expect(reviewEntries(columns[0])).toEqual([
      "Review · continued",
      "Review · Why migrations are the hardest part · continued",
      "Review · A lighthouse at dusk",
    ]);
    // Only the two single-artifact reviews are named; the combined one is read for nothing.
    expect(artifactReads.historical).toHaveBeenCalledTimes(1);
    expect(artifactReads.live).toHaveBeenCalledTimes(1);
    expect(combined.pinnedTargets).toEqual(frozen);
  });
});
