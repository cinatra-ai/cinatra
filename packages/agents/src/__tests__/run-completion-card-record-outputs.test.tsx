// @vitest-environment jsdom
/**
 * A FINISHED RUN'S PAGE DRAWS THE OUTPUT ITS OWN RECORD CARRIES (cinatra#3449).
 *
 * WHAT WAS MEASURED. On the proof round of 2026-09-13 a finished List Curator
 * run's page said "This run finished. Its output is still loading." and then
 * "This run finished. Its output was recorded during the run, but it is not
 * part of this run's transcript." — and never drew the output, which existed.
 *
 * WHY. The run page asks TWO roads what the run produced and draws the answer
 * of the one that cannot see it. The page's own record step lists the run's
 * work from the materialization ledger — the finalized
 * `artifact_materializations` rows. The completion card asks a different road:
 * the provenance rows off `objects.run_id`. A run whose writes are recorded in
 * the ledger but carry no `objects.run_id` provenance comes back from the card's
 * road empty, the resolver falls to `step-results`, and the card draws the
 * transcript-denial sentence over an output that is sitting in the run's record.
 *
 * So this suite drives the REAL evidence read (`readRunOutputEvidence`) over a
 * run of exactly that shape and renders the REAL card from what it returns.
 * Only the data layer is stubbed — the session, the run row, the provenance
 * read, the artifact gate and the ledger's own tables; the read's SQL, the
 * selection logic, the resolver and the card's own drawing are the product's
 * own.
 *
 * WHAT EACH CASE PINS, to the sentence of the issue's Expected it is built to
 * ("A finished run's page draws the run's output as the drawing gives it …; no
 * loading sentence and no 'not part of this run' sentence for an output the run
 * recorded"):
 *
 *   1. the recorded row is DRAWN, as a link to the artifact's own page;
 *   2. the transcript-denial sentence is gone — and the rows are there, so it
 *      cannot have been removed by drawing nothing;
 *   3. the settled reading is the run's output, read off the DOM's own
 *      `data-run-completion-evidence` rather than matched as prose;
 *   4. the caller's read is never widened: a row the artifact gate refuses is
 *      dropped exactly as a provenance row is;
 *   5. only what the run WROTE is linked — the rows it merely read stay the
 *      record step's own, marked used there;
 *   6. an artifact both roads can see is ONE row, not two.
 *
 * Run:
 *   cd packages/agents && pnpm exec vitest run \
 *     src/__tests__/run-completion-card-record-outputs.test.tsx
 */
import React from "react";
import { isRunOutputMessage } from "../run-status";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

const RUN_ID = "run-3449";
const ORG_ID = "org-3449";
const USER_ID = "user-3449";
const TEAM_ID = "team-6965";
const PROJECT_ID = "project-6965";

/** The transcript-denial sentence the issue measured, quoted. */
const TRANSCRIPT_DENIAL =
  "This run finished. Its output was recorded during the run, but it is not part of this run's transcript.";
/** The pending sentence the issue measured, quoted. */
const STILL_LOADING = "This run finished. Its output is still loading.";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

vi.mock("@/lib/cinatra-toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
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

/**
 * THE CALLER'S OWN VIEWER, one object so the gate's `actor` can be asserted by
 * IDENTITY rather than by shape: the security constraint of cinatra#3449 is
 * that every row the record road contributes is put through
 * `readArtifactForDetail` with THE CALLER'S viewer, and an assertion on a
 * freshly-built look-alike would still pass if the read handed the gate some
 * other context — or none, which the artifact service treats as a trusted
 * internal path.
 */
const VIEWER = vi.hoisted(() => ({ principalId: "user-3449" }));

const authSession = vi.hoisted(() => ({
  requireAuthSession: vi.fn(async () => ({
    user: { id: USER_ID },
    session: { activeOrganizationId: ORG_ID },
  })),
  requireActorContext: vi.fn(async () => VIEWER),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForSession: vi.fn(async () => "owner"),
  resolveActorGrantsForUserInOrg: vi.fn(),
}));

/** The reader's teams and projects, as the session module resolves them (cinatra#6965). */
function readerBelongsTo(teamIds: string[], projectIds: string[]) {
  authSession.resolveActorGrantsForUserInOrg.mockResolvedValue({
    orgRole: "member",
    teamIds,
    projectGrants: projectIds.map((projectId) => ({ projectId, effectiveRole: "read", accessSource: "user" })),
  });
}

type StoredMessage = Pick<import("../store").AgentRunMessageRecord, "id" | "messageType" | "body">;

const store = vi.hoisted(() => ({
  readAgentRunById: vi.fn(),
  readAgentRunMessages: vi.fn(async (): Promise<StoredMessage[]> => []),
}));

const objectsStore = vi.hoisted(() => ({
  listObjectsByFilter: vi.fn((): Array<{ id: string; type: string; data: unknown }> => []),
}));

const artifactService = vi.hoisted(() => ({ readArtifactForDetail: vi.fn() }));

/**
 * THE LEDGER, as a two-table fake the REAL query is run against.
 *
 * `wrote` holds the finalized `artifact_materializations` rows of this run and
 * `used` the `run_context_selections` rows — the two halves the run page's
 * record step lists. The fake answers whichever table the SQL names, so a case
 * that seeds the used half and sees no link has proven the card's read never
 * asks for it, rather than asserting on the query's text.
 */
const ledger = vi.hoisted(() => {
  const state = {
    wrote: [] as string[],
    used: [] as string[],
    queries: [] as Array<{ sql: string; params: unknown[] }>,
  };
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    state.queries.push({ sql, params });
    if (sql.includes("run_context_selections")) {
      return { rows: state.used.map((artifact_id) => ({ artifact_id })) };
    }
    if (sql.includes("artifact_materializations")) {
      return { rows: state.wrote.map((artifact_id) => ({ artifact_id })) };
    }
    throw new Error(`the card read a table this fake does not carry: ${sql}`);
  });
  return { state, query };
});

vi.mock("@/lib/auth-session", () => authSession);
vi.mock("@/lib/authz", () => ({ AuthzError: class AuthzError extends Error {} }));
vi.mock("../store", () => store);
vi.mock("@/lib/objects-store", () => objectsStore);
vi.mock("@/lib/artifacts/artifact-service", () => artifactService);
vi.mock("@/lib/db/pooled", async () => ({
  initializePostgresAsyncRunner: (
    await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")
  ).initializePostgresAsyncRunner,
  getPooledDb: () => ({ query: ledger.query }),
}));
vi.mock("@/lib/postgres-config", () => ({
  postgresSchema: "cinatra",
  getPostgresConnectionString: () => "postgres://test",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

/** The artifacts this run WROTE, as its record carries them. */
function runWrote(...artifactIds: string[]) {
  ledger.state.wrote = artifactIds;
}

/** The artifacts this run READ to make them — the record step's "used" half. */
function runUsed(...artifactIds: string[]) {
  ledger.state.used = artifactIds;
}

beforeEach(() => {
  vi.clearAllMocks();
  readerBelongsTo([], []);
  // The run the issue measured: completed, no transcript, ONE step result —
  // the shape that resolved to the transcript-denial sentence.
  store.readAgentRunById.mockResolvedValue({
    id: RUN_ID,
    runBy: USER_ID,
    orgId: ORG_ID,
    status: "completed",
    stepResults: [{ step: 1 }],
    streamedText: null,
  });
  store.readAgentRunMessages.mockResolvedValue([]);
  objectsStore.listObjectsByFilter.mockImplementation(() => []);
  artifactService.readArtifactForDetail.mockImplementation(
    ({ artifactId }: { artifactId: string }) => ({
      kind: "ok",
      artifact: { title: `Artifact ${artifactId}`, artifactType: "blog_post" },
    }),
  );
  ledger.state.wrote = [];
  ledger.state.used = [];
  ledger.state.queries = [];
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

/** Mount the real card with no pre-resolved evidence, and let its read settle. */
async function drawSettledCard(outputHint: "steps" | "no-steps" | "transcript" = "transcript") {
  const { RunCompletionCard } = await import("../run-completion-affordances");
  const view = render(
    <RunCompletionCard
      runId={RUN_ID}
      agentId="cinatra-ai/list-curator-agent"
      outputHint={outputHint}
    />,
  );
  await waitFor(() => {
    expect(
      document
        .querySelector("[data-run-completion-evidence]")
        ?.getAttribute("data-run-completion-evidence"),
    ).not.toBe("pending");
  });
  return view;
}

/** Every artifact id the card linked, in the order it drew them. */
function drawnOutputIds(): string[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>("[data-run-output-link]"),
  ).map((el) => el.getAttribute("data-run-output-link") ?? "");
}

function finalMessage(text: string): StoredMessage {
  return { id: "answer", messageType: "final", body: { messageType: "final", role: "assistant", text } };
}

function textMessage(text: string, role: "user" | "assistant" | "system" = "assistant"): StoredMessage {
  return { id: "text", messageType: "text", body: { messageType: "text", role, text } };
}

describe("isRunOutputMessage", () => {
  it.each<[Parameters<typeof isRunOutputMessage>[0], boolean]>([
    [finalMessage("Done").body, true],
    [finalMessage(" \n").body, false],
    [textMessage("Done").body, true],
    [textMessage("\t").body, false],
    [textMessage("Request", "user").body, false],
    [textMessage("Instructions", "system").body, false],
    [{ messageType: "tool_call", role: "assistant" }, false],
    [{ messageType: "tool_result", role: "tool" }, false],
  ])("classifies %j", (body, expected) => {
    expect(isRunOutputMessage(body)).toBe(expected);
  });
});

const transcript = "This run finished. Its output is in the run transcript below.";
const empty = "This run reached the end of its steps but produced no output — nothing was returned and nothing was saved. Start a new run to try again.";
const saved = "This run finished and saved its output.";

describe.each(["steps", "no-steps"] as const)("%s completion card", (hint) => {
  it.each<[string, StoredMessage[], string | null, boolean, string, string | null]>([
    ["final", [finalMessage("Done")], null, false, transcript, "Done"],
    ["assistant text", [textMessage("Reply")], null, false, transcript, "Reply"],
    ["blank final", [finalMessage(" \n")], null, false, empty, null],
    ["blank assistant text", [textMessage("\t")], null, false, empty, null],
    ["stream", [], "Stream", false, transcript, "Stream"],
    ["blank stream", [], " \n", false, empty, null],
    ["artifact", [], null, true, saved, null],
    ["artifact and final", [finalMessage("Done")], null, true, transcript, "Done"],
    ["reader", [textMessage("Request", "user")], null, false, empty, null],
    ["nothing", [], null, false, empty, null],
  ])("%s", async (_, messages, streamedText, artifact, sentence, answer) => {
    store.readAgentRunById.mockResolvedValue({
      id: RUN_ID, orgId: ORG_ID, status: "completed", streamedText, stepResults: [],
    });
    store.readAgentRunMessages.mockResolvedValue(messages);
    if (artifact) runWrote("saved");

    const { container } = await drawSettledCard(hint);
    const card = container.querySelector("[data-run-completion]")!;
    expect(card.textContent).toContain(sentence);
    expect(Array.from(card.querySelectorAll("[data-run-output-link]"), (el) => el.getAttribute("href")))
      .toEqual(artifact ? ["/artifacts/saved"] : []);
    const rows = container.querySelectorAll("[data-run-transcript-row]");
    expect(rows).toHaveLength(answer ? 1 : 0);
    if (answer) {
      expect(card.nextElementSibling).toBe(rows[0]);
      expect(rows[0].querySelector("[data-run-transcript-label]")?.textContent).toBe("Final response");
      expect(rows[0].querySelector("[data-run-transcript-body]")?.textContent).toBe(answer);
    }
  });
});

describe("blank output evidence", () => {
  it.each([
    { hint: "transcript", streamedText: " \t\n ", messages: [] },
    { hint: "transcript", streamedText: null, messages: [finalMessage("  ")] },
    { hint: "steps", streamedText: null, messages: [finalMessage("  ")] },
  ] as const)("reports no output for %j", async ({ hint, streamedText, messages }) => {
    store.readAgentRunById.mockResolvedValue({
      id: RUN_ID, orgId: ORG_ID, status: "completed", streamedText,
    });
    store.readAgentRunMessages.mockResolvedValue([...messages]);
    const { container } = await drawSettledCard(hint);
    expect(container.textContent).toContain(
      "This run reached the end of its steps but produced no output — nothing was returned and nothing was saved. Start a new run to try again.",
    );
    expect(container.querySelector("[data-run-transcript-row]")).toBeNull();
  });
});

describe("final response on the step list", () => {
  it("shows the last stored answer on reload even when the run streamed text", async () => {
    store.readAgentRunById.mockResolvedValueOnce({
      id: RUN_ID, orgId: ORG_ID, status: "completed", streamedText: "Partial text",
    });
    store.readAgentRunMessages.mockResolvedValue([
      { ...finalMessage("Earlier answer"), id: "earlier" },
      finalMessage("  Work complete.  "),
      { ...finalMessage(" \n "), id: "blank" },
      textMessage("Later text"),
    ]);
    const { container } = await drawSettledCard("steps");
    expect(container.textContent).toContain("This run finished. Its output is in the run transcript below.");
    const rows = container.querySelectorAll('[data-run-transcript-row="final"]');
    expect(rows).toHaveLength(1);
    expect(rows[0].querySelector("[data-run-transcript-body]")?.textContent).toBe("  Work complete.  ");
  });

  it("uses the last non-blank assistant text before the stream", async () => {
    store.readAgentRunById.mockResolvedValue({
      id: RUN_ID, orgId: ORG_ID, status: "completed", streamedText: "Partial",
    });
    store.readAgentRunMessages.mockResolvedValue([
      textMessage("Earlier"), textMessage("Latest"), textMessage(" "), finalMessage(" "),
    ]);
    const { container } = await drawSettledCard("steps");
    expect(container.querySelector("[data-run-transcript-body]")?.textContent).toBe("Latest");
  });

  it.each([null, "  \n "])("keeps the step sentence for an absent or blank answer (%j)", async (text) => {
    if (text !== null) store.readAgentRunMessages.mockResolvedValue([finalMessage(text)]);
    const { container } = await drawSettledCard("steps");
    expect(container.querySelector("[data-run-transcript-row]")).toBeNull();
    expect(container.textContent).toContain("select a completed step to review it");
    expect(container.textContent).not.toContain("transcript below");
  });

  it("keeps artifact links when the run also has a final answer", async () => {
    runWrote("saved");
    store.readAgentRunMessages.mockResolvedValue([finalMessage("Report saved.")]);
    const { container } = await drawSettledCard("steps");
    expect(drawnOutputIds()).toEqual(["saved"]);
    expect(container.textContent).toContain("Its output is in the run transcript below.");
    expect(container.querySelector("[data-run-transcript-body]")?.textContent).toBe("Report saved.");
  });

  it("never reads messages when access to the run is refused", async () => {
    const { AuthzError } = await import("@/lib/authz");
    store.readAgentRunById.mockRejectedValueOnce(new (AuthzError as unknown as new () => Error)());
    store.readAgentRunMessages.mockResolvedValue([finalMessage("Private answer")]);
    const { container } = await drawSettledCard("steps");
    expect(store.readAgentRunMessages).not.toHaveBeenCalled();
    expect(container.textContent).toContain("could not be loaded here");
    expect(container.textContent).not.toContain("Private answer");
    expect(container.querySelector("[data-run-transcript-row]")).toBeNull();
  });
});

describe("the finished run's card draws the output its record carries (cinatra#3449)", () => {
  it("draws a finalized written ledger row as a link to the artifact's own page", async () => {
    runWrote("art-post-1");

    await drawSettledCard();

    expect(document.querySelector("[data-run-outputs]")).not.toBeNull();
    expect(drawnOutputIds()).toEqual(["art-post-1"]);
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-run-output-link="art-post-1"]',
    );
    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/artifacts/art-post-1");
    // And the record was read for THIS run in THIS org, bounded by the scan
    // window — never wider than the provenance read it joins.
    expect(ledger.state.queries[0]?.params).toEqual([ORG_ID, RUN_ID, 100]);
    // THE QUERY CONTRACT, asserted rather than assumed (convergence round): the
    // fake answers any SQL that names the ledger table, so without these the
    // suite would stay green if the read dropped its org/run predicates, its
    // finalized filter, its per-artifact grouping, its first-write order or its
    // bound. A live-database proof of the same clauses needs the hosted
    // integration database, which this leg has none of.
    const recordSql = ledger.state.queries[0]?.sql ?? "";
    expect(recordSql).toContain('"artifact_materializations"');
    expect(recordSql).toContain("m.org_id = $1");
    expect(recordSql).toContain("m.run_id = $2");
    expect(recordSql).toContain("m.phase = 'finalized'");
    expect(recordSql).toContain("GROUP BY m.artifact_id");
    expect(recordSql).toContain("ORDER BY first_written_at ASC");
    expect(recordSql).toContain("LIMIT $3");
    // THE CALLER'S OWN VIEWER reached the gate, for this run's org — the read
    // never widens what its caller may already read.
    const gateCalls = artifactService.readArtifactForDetail.mock.calls.map(
      (call: unknown[]) => call[0] as { artifactId: string; orgId: string; actor: unknown },
    );
    expect(gateCalls.map((call) => call.artifactId)).toContain("art-post-1");
    for (const call of gateCalls) {
      expect(call.orgId).toBe(ORG_ID);
      expect(call.actor).toBe(VIEWER);
    }
  });

  it("never denies an output the run recorded — and draws the rows instead", async () => {
    runWrote("art-post-1");

    const { container } = await drawSettledCard();

    // The sentence the issue measured is gone…
    expect(container.textContent).not.toContain(TRANSCRIPT_DENIAL);
    // …and it did not go by the card drawing nothing.
    expect(drawnOutputIds()).toEqual(["art-post-1"]);
  });

  it("settles on the run's output rather than on the loading sentence", async () => {
    runWrote("art-post-1");

    const { container } = await drawSettledCard();

    const card = document.querySelector<HTMLElement>("[data-run-completion]");
    expect(card).not.toBeNull();
    expect(card!.getAttribute("data-run-completion")).toBe("with-output");
    expect(card!.getAttribute("data-run-completion-evidence")).toBe("outputs");
    expect(container.textContent).not.toContain(STILL_LOADING);
  });

  it("drops a recorded row the caller may not read, and keeps the one it may", async () => {
    runWrote("art-denied", "art-readable");
    artifactService.readArtifactForDetail.mockImplementation(
      ({ artifactId }: { artifactId: string }) =>
        artifactId === "art-denied"
          ? { kind: "denied" }
          : { kind: "ok", artifact: { title: "The post", artifactType: "blog_post" } },
    );

    await drawSettledCard();

    expect(drawnOutputIds()).toEqual(["art-readable"]);
    // The REFUSED row went through the same gate with the same viewer: it was
    // dropped by the gate's answer, not by being read differently.
    const denied = artifactService.readArtifactForDetail.mock.calls
      .map((call: unknown[]) => call[0] as { artifactId: string; orgId: string; actor: unknown })
      .find((call) => call.artifactId === "art-denied");
    expect(denied).toBeDefined();
    expect(denied!.orgId).toBe(ORG_ID);
    expect(denied!.actor).toBe(VIEWER);
  });

  it("links what the run WROTE and leaves what it read to the record step", async () => {
    runWrote("art-post-1");
    runUsed("art-source-1");

    await drawSettledCard();

    expect(drawnOutputIds()).toEqual(["art-post-1"]);
    // The used half was never asked for: the card links what the run PRODUCED,
    // and what it started from stays the record step's own row, marked used
    // there.
    const asked = ledger.state.queries.map((q) => q.sql);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.some((sql) => sql.includes("run_context_selections"))).toBe(false);
    expect(asked.every((sql) => sql.includes("phase = 'finalized'"))).toBe(true);
  });

  it("draws one row per artifact when both roads can see the same one", async () => {
    objectsStore.listObjectsByFilter.mockImplementation(() => [
      { id: "art-both", type: "@cinatra-ai/blog-post-artifact:post", data: { title: "Both" } },
    ]);
    runWrote("art-both", "art-ledger-only");

    await drawSettledCard();

    expect(drawnOutputIds()).toEqual(["art-both", "art-ledger-only"]);
  });

  it("keeps the rows the first road linked when the record read fails", async () => {
    // CONVERGENCE-ROUND FINDING. The record read joins a road that already
    // works, so its failure must never take that road's rows down with it: the
    // block's shared catch would have emptied `outputs` and put the
    // transcript-denial sentence back over a run whose output was read
    // successfully one line earlier.
    objectsStore.listObjectsByFilter.mockImplementation(() => [
      {
        id: "art-provenance",
        type: "@cinatra-ai/blog-post-artifact:post",
        data: { title: "From provenance" },
      },
    ]);
    ledger.query.mockRejectedValueOnce(new Error("the ledger read failed"));

    const { container } = await drawSettledCard();

    expect(drawnOutputIds()).toEqual(["art-provenance"]);
    expect(container.textContent).not.toContain(TRANSCRIPT_DENIAL);
    expect(container.textContent).not.toContain(STILL_LOADING);
  });

  it("spends ONE scan window across both roads", async () => {
    // The provenance read considers up to MAX_OUTPUT_SCAN candidates; the
    // record read takes what is left of that one window, never a second one.
    objectsStore.listObjectsByFilter.mockImplementation(() =>
      Array.from({ length: 60 }, (_, i) => ({
        id: `art-prov-${i}`,
        type: "@cinatra-ai/blog-post-artifact:post",
        data: { title: `Provenance ${i}` },
      })),
    );
    artifactService.readArtifactForDetail.mockImplementation(
      ({ artifactId }: { artifactId: string }) =>
        artifactId.startsWith("art-prov-") ? { kind: "denied" } : { kind: "ok", artifact: { title: "The post", artifactType: "blog_post" } },
    );
    runWrote("art-post-1");

    await drawSettledCard();

    expect(ledger.state.queries[0]?.params).toEqual([ORG_ID, RUN_ID, 40]);
  });

  it.each<[string, string[], string[]]>([
    ["a team", [TEAM_ID], []],
    ["a project", [], [PROJECT_ID]],
  ])(
    "draws the outputs for a reader who has the run through %s, and none for a person with no access",
    async (_through, teamIds, projectIds) => {
      // Someone else's run, opened to one team or project. The store double
      // lets a reader through only on the memberships the read hands to it;
      // the access rule itself is proven in run-pages-memberships.test.ts.
      const { AuthzError } = await import("@/lib/authz");
      store.readAgentRunById.mockImplementation(
        async (
          _runId: string,
          _actor: unknown,
          roles?: { teamIds?: string[]; projectGrants?: Array<{ projectId: string }> },
        ) => {
          const opened =
            roles?.teamIds?.some((id) => teamIds.includes(id)) ||
            roles?.projectGrants?.some((grant) => projectIds.includes(grant.projectId));
          if (!opened) throw new (AuthzError as unknown as new () => Error)();
          return {
            id: RUN_ID,
            runBy: "user-who-started-the-run",
            orgId: ORG_ID,
            status: "completed",
            stepResults: [{ step: 1 }],
            streamedText: null,
          };
        },
      );
      runWrote("art-post-1");

      readerBelongsTo(teamIds, projectIds);
      await drawSettledCard();
      expect(drawnOutputIds()).toEqual(["art-post-1"]);
      expect(authSession.resolveActorGrantsForUserInOrg).toHaveBeenCalledWith(USER_ID, ORG_ID);

      cleanup();
      artifactService.readArtifactForDetail.mockClear();
      ledger.state.queries = [];
      readerBelongsTo([], []);
      await drawSettledCard();
      expect(drawnOutputIds()).toEqual([]);
      // Refused at the run: neither the run's record nor any artifact was read.
      expect(ledger.state.queries).toEqual([]);
      expect(artifactService.readArtifactForDetail).not.toHaveBeenCalled();
    },
  );
});
