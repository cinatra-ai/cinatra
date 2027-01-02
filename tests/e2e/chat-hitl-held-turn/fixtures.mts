// THE WORLD THE RUNTIME NEEDS, AND NOTHING THE FLOW IS ABOUT (chat-hitl S9k,
// cinatra#2824).
//
// A fresh instance has no provider connection, no MCP public URL and no assigned
// skills. None of those is the thing under proof, and none of them is a hold: the
// hold, the card, Confirm and Skip are created by the runtime while the browser
// drives it. What this script does is put the instance in the state a real one is
// already in, so the dispatch can reach the recommendation checkpoint at all.
//
// EVERY WRITE GOES THROUGH A SHIPPED WRITER. Not one row is INSERTed by hand.
// `agent_assigned_skills` is written through `insertAssignedSkill`, which owns
// the advisory lock, the cap and the position ordering.
//
// AND EVERY WRITE IS SNAPSHOTTED AND PUT BACK. This suite is meant to run on a
// developer's own dev instance, so a fixture that replaced the MCP origin and
// walked away would leave that instance quietly different from the one the
// developer set up. So `apply` reads the CURRENT state first, records exactly
// what it is about to change, and `restore` puts each one back and then RE-READS
// to prove it. The Playwright `restore` teardown project runs `restore` after
// the suite, passing or failing.
//
// AND IT NEVER REMOVES OR CLEARS WHAT IT DID NOT WRITE. The restore does not
// replay a snapshot: it compares the LIVE state against what this fixture itself
// wrote and reverts only that. An MCP origin changed during the run is left where
// it is. See `state-rules.ts` for the rules, which are unit-covered.
//
// PUT BACK EXACTLY WHAT WAS CHANGED, AND CLAIM EXACTLY THAT. The promise is
// "everything I changed, I put back" — NOT "nothing on this instance moved while
// the suite ran".
//
// THE ACCOUNT'S PRIVILEGES ARE THE OTHER HALF, and they live next door in
// `account-state.ts` — the platform-admin role string and the `owner` membership
// `auth.setup.ts` grants, snapshotted and restored under the same contract.
//
// WHY IT IS A SUBPROCESS rather than part of the Playwright setup project: these
// writers are `server-only`, so they resolve only under `--conditions=react-server`.
// The setup project shells out to this file, which is the same shape the S9b
// evidence round used (`https://github.com/cinatra-ai/cinatra/blob/ec30b7513c6541ec01af7dbef1d0a1979dc074f0/evidence/2786-s9b-chat-thread-held/drivers/00-fixtures.mts`).
//
// NO PROVIDER CONNECTION IS READ OR WRITTEN. Generation is served by
// `CINATRA_TEST_LLM_PROVIDER=scripted`: under that flag
// `describeLlmRuntimeUnavailability()` returns null outright
// (`packages/llm/src/registry.ts`) and the assistant's start runs before any
// adapter is resolved. The provider's key belongs to its connector.
//
// Usage (from the repo root, with .env.local pointing at the lane stack):
//   node --conditions=react-server --env-file-if-exists=.env.local --import tsx \
//     tests/e2e/chat-hitl-held-turn/fixtures.mts [apply|restore]
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  getMcpPublicBaseUrl,
  setMcpPublicBaseUrl,
  type McpPublicBaseUrlSource,
} from "../../../packages/mcp-server/src/llm-credentials";
import {
  MCP_PUBLIC_BASE_URL_METADATA_KEY,
  buildMcpPublicBaseUrlRow,
} from "../../../packages/mcp-server/src/mcp-public-base-url-shape.mjs";
import {
  readConnectorConfigFromDatabase,
  writeConnectorConfigToDatabase,
} from "../../../src/lib/database";
import {
  deleteAssignedSkill,
  insertAssignedSkill,
  readAssignedSkillsForAgentPackage,
} from "../../../src/lib/agent-assigned-skills-store";
import {
  HELD_TURN_AGENT_PACKAGE,
  HELD_TURN_SKILL_ID,
  HELD_TURN_FIXTURE_ACTOR,
} from "./constants";
import {
  SNAPSHOT_SKIPPED_VERDICT,
  currentRunToken,
  mcpRevertPlan,
  mintRunToken,
  snapshotClaim,
} from "./state-rules";

const MODE = process.argv[2] ?? "apply";
if (MODE !== "apply" && MODE !== "restore") {
  throw new Error(`fixtures: unknown mode "${MODE}" (expected "apply" or "restore")`);
}

/**
 * The snapshot lives beside the storage state, under the suite's own `.auth/`,
 * which `.gitignore` covers wholesale. It holds NO secret: the MCP origin and
 * which of its two writes this fixture actually made.
 */
const SNAPSHOT_PATH = fileURLToPath(new URL("./.auth/instance-state.snapshot.json", import.meta.url));

interface InstanceSnapshot {
  /**
   * WHICH RUN WROTE THIS FILE — see `state-rules.ts`. A teardown consumes only a
   * snapshot carrying its own token, so a run refused by the account claim cannot
   * restore from, or delete, the snapshot of the run that holds it.
   */
  runToken: string | null;
  mcpPublicBaseUrl: string | null;
  mcpPublicBaseUrlSource: McpPublicBaseUrlSource;
  mcpWritten: boolean;
  /** The origin pair read back immediately AFTER this fixture wrote it. */
  mcpAfterWrite: { publicBaseUrl: string | null; publicBaseUrlSource: McpPublicBaseUrlSource } | null;
  /**
   * Whether the assignment row was ALREADY there before this fixture ran — read
   * before the insert, not derived from it. Recording the insert's own outcome
   * afterwards would leave a window: a crash between the insert and the second
   * snapshot write would leave a row behind that the teardown believes it never
   * created.
   */
  assignedSkillExistedBefore: boolean;
  /**
   * HOW FAR THE INSERT GOT — the other half of the ownership question, recorded as
   * an explicit state rather than inferred from a missing field.
   *
   * The pre-read above is taken outside the insert's advisory lock, so a concurrent
   * writer can create the row in between; removing a row somebody else made is the
   * mirror of leaving behind one this fixture made. Each state answers "may this
   * teardown delete the row?" on its own:
   *
   *   not_attempted    — the insert was never reached. Any row present now is
   *                      somebody else's. Never delete.
   *   pending          — written immediately BEFORE the call, so it is the state a
   *                      crash inside the insert leaves. The row may exist because
   *                      of this fixture, so delete it.
   *   assigned         — this fixture created the row. Delete.
   *   already_assigned — it was already there when the insert took the lock.
   *                      Never delete.
   *   cap_exceeded     — nothing was inserted. Never delete.
   */
  assignedSkillInsert:
    | "not_attempted"
    | "pending"
    | "assigned"
    | "already_assigned"
    | "cap_exceeded";
}

/**
 * The connector-config id behind the MCP settings row, derived from the shipped
 * metadata-key constant rather than spelled again here.
 */
const MCP_CONNECTOR_ID = MCP_PUBLIC_BASE_URL_METADATA_KEY.replace(/^connector_config:/, "");

// ---------------------------------------------------------------------------
// APPLY
// ---------------------------------------------------------------------------

if (MODE === "apply") {
  const BASE = process.env.CINATRA_HELD_TURN_BASE_URL || process.env.BETTER_AUTH_URL || "";
  if (!BASE) throw new Error("fixtures: CINATRA_HELD_TURN_BASE_URL / BETTER_AUTH_URL is required");

  // (0) READ FIRST, WRITE SECOND. The snapshot is persisted BEFORE the first
  //     mutation, so a crash halfway through `apply` still leaves the teardown
  //     something to put back.
  const beforeMcp = getMcpPublicBaseUrl();
  const mcpWritten = beforeMcp.publicBaseUrl !== BASE;
  const assignedBefore = await readAssignedSkillsForAgentPackage(HELD_TURN_AGENT_PACKAGE);
  const snapshot: InstanceSnapshot = {
    runToken: currentRunToken() ?? mintRunToken(),
    mcpPublicBaseUrl: beforeMcp.publicBaseUrl,
    mcpPublicBaseUrlSource: beforeMcp.publicBaseUrlSource,
    mcpWritten,
    mcpAfterWrite: null,
    assignedSkillExistedBefore: assignedBefore.some((row) => row.skillId === HELD_TURN_SKILL_ID),
    assignedSkillInsert: "not_attempted",
  };
  mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);

  // (1) The MCP public base URL — an origin-only value on the connector-config row.
  if (mcpWritten) {
    setMcpPublicBaseUrl(BASE);
    // Same discipline: the pair as it reads immediately after this write is what
    // the restore compares against, so an origin somebody changed mid-run is
    // recognizable and left alone.
    const afterMcpWrite = getMcpPublicBaseUrl();
    snapshot.mcpAfterWrite = {
      publicBaseUrl: afterMcpWrite.publicBaseUrl,
      publicBaseUrlSource: afterMcpWrite.publicBaseUrlSource,
    };
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(
      `[fixture] mcp public base url = ${BASE} (was ${beforeMcp.publicBaseUrl ?? "unset"})`,
    );
  } else {
    console.log(`[fixture] mcp public base url already ${BASE} — left untouched`);
  }

  // (2) THE ONE ROW THAT MAKES THE CHECKPOINT REACHABLE. The recommendation scorer
  //     offers an agent's ASSIGNED skills and nothing else, so with no assignment
  //     `maybeHoldRunForRecommendation` answers "no recommendation candidates",
  //     returns `held:false`, and the run dispatches unheld — a green flow proving
  //     the opposite of what it claims. Exactly one skill is assigned, deliberately:
  //     the §V row releases only once EVERY chip is decided, so one chip makes
  //     "Confirm" and "Skip" single, unambiguous presses.
  // The crash window is CLAIMED before it is entered, not reconstructed afterwards.
  snapshot.assignedSkillInsert = "pending";
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
  const assigned = await insertAssignedSkill({
    agentPackageName: HELD_TURN_AGENT_PACKAGE,
    skillId: HELD_TURN_SKILL_ID,
    createdBy: HELD_TURN_FIXTURE_ACTOR,
  });
  console.log(
    `[fixture] assigned skill ${HELD_TURN_SKILL_ID} -> ${HELD_TURN_AGENT_PACKAGE}: ${assigned.outcome}`,
  );
  // Recorded BEFORE the cap check, so even the throwing path leaves the teardown
  // an accurate ownership answer.
  snapshot.assignedSkillInsert = assigned.outcome;
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`);
  if (assigned.outcome === "cap_exceeded") {
    throw new Error("fixtures: assigned-skill cap exceeded — the lane database is not clean");
  }

  console.log("fixtures done");
}

// ---------------------------------------------------------------------------
// RESTORE — and PROVE it, by reading the state back.
// ---------------------------------------------------------------------------

if (MODE === "restore") {
  let snapshot: InstanceSnapshot | null = null;
  try {
    snapshot = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf-8")) as InstanceSnapshot;
  } catch (err) {
    // ONLY "the file is not there" is benign, and only because `apply` writes the
    // snapshot BEFORE its first mutation: no file means nothing was changed. Any
    // other read or parse failure means a snapshot exists and cannot be read, so
    // the instance may be mid-fixture with nothing to guide the restore — that
    // must fail loudly rather than print a verdict it did not earn.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw new Error(
        `fixtures: the restore snapshot at ${SNAPSHOT_PATH} exists but could not be read — ` +
          "the instance may still carry the fixture's changes and this teardown cannot " +
          `undo them: ${String(err)}`,
      );
    }
    console.log("[fixture] no snapshot — nothing was recorded, so this teardown changed nothing");
    console.log(`restore ${SNAPSHOT_SKIPPED_VERDICT}`);
  }

  // A SNAPSHOT THIS RUN DID NOT WRITE IS UNTOUCHABLE — no restore, and above all
  // no `rmSync`. It is the live record of another run's instance state.
  if (snapshot && snapshotClaim(snapshot.runToken, currentRunToken()) === "foreign") {
    console.log(
      `[fixture] the snapshot at ${SNAPSHOT_PATH} was written by another run (token ` +
        `${JSON.stringify(snapshot.runToken)}, this run ${JSON.stringify(currentRunToken())}) — ` +
        "it is left exactly as it is, and this teardown changed nothing",
    );
    console.log(`restore ${SNAPSHOT_SKIPPED_VERDICT}`);
    snapshot = null;
  }

  if (snapshot) {
    // (1) The MCP public base URL — VALUE AND PROVENANCE.
    //
    //     `setMcpPublicBaseUrl` can only ever write `manual`, so restoring through
    //     it would silently demote an auto-provisioned URL (a Tailscale funnel
    //     tagged `tailscale-auto` / `tailscale-funnel`) to an operator-pasted one.
    //     The row is therefore rebuilt with the SAME pure shape builder that writer
    //     uses — the one the published CLI writes clone databases with — over the
    //     row read live, so every sibling field stays where it is and the source is
    //     put back as it was. The snapshot holds no part of that row but the origin
    //     and its source, both non-secret.
    //
    //     AND ONLY WHILE THE ROW STILL HOLDS WHAT THIS FIXTURE WROTE. An origin
    //     changed during the run belongs to whoever changed it; putting the
    //     snapshot back over it would be this teardown undoing somebody else's
    //     write under a passing verdict.
    const liveMcpBeforeRestore = getMcpPublicBaseUrl();
    let mcpPlan = mcpRevertPlan({
      mcpWritten: snapshot.mcpWritten,
      fixtureWrote: snapshot.mcpAfterWrite,
      live: liveMcpBeforeRestore,
    });
    if (mcpPlan === "restore") {
      const restoredSource =
        snapshot.mcpPublicBaseUrlSource === "tailscale-auto" ||
        snapshot.mcpPublicBaseUrlSource === "tailscale-funnel"
          ? { source: snapshot.mcpPublicBaseUrlSource }
          : undefined;
      // RE-CHECK, THEN READ THE ROW, THEN WRITE — in that order, and nothing in
      // between. The sibling fields the restored row carries forward come from a
      // read taken AFTER the re-check, so a concurrent edit to any of them is
      // either seen and carried forward or lands after this write; an earlier
      // draft read the row before the re-check and would have replayed a stale
      // copy of those fields over it.
      //
      // HONEST LIMIT: `writeConnectorConfigToDatabase` is the shipped writer and
      // it is not a compare-and-swap. The store DOES export raw-read plus
      // conditional-swap primitives, but they bypass this writer's own sealing
      // and connector-config cache eviction, so reaching for them here would
      // trade a millisecond-wide window for a stale cache and a second sealing
      // implementation. An origin changed inside the remaining window is still
      // overwritten.
      if (
        mcpRevertPlan({
          mcpWritten: snapshot.mcpWritten,
          fixtureWrote: snapshot.mcpAfterWrite,
          live: getMcpPublicBaseUrl(),
        }) === "restore"
      ) {
        const currentRow = readConnectorConfigFromDatabase<Record<string, unknown>>(
          MCP_CONNECTOR_ID,
          {},
        );
        writeConnectorConfigToDatabase(
          MCP_CONNECTOR_ID,
          buildMcpPublicBaseUrlRow(currentRow, snapshot.mcpPublicBaseUrl, restoredSource),
        );
      } else {
        console.log(
          "[fixture] mcp public base url: the origin changed between the check and the write. " +
            "LEFT UNTOUCHED, and not asserted.",
        );
        mcpPlan = "leave";
      }
    } else if (snapshot.mcpWritten) {
      console.log(
        "[fixture] mcp public base url: the origin stored now is not the one this fixture " +
          `wrote (${JSON.stringify(liveMcpBeforeRestore.publicBaseUrl)}, source ` +
          `${liveMcpBeforeRestore.publicBaseUrlSource}) — somebody changed it during the run. ` +
          "LEFT UNTOUCHED, and not asserted.",
      );
    }

    // (2) The assignment, removed ONLY when this fixture is the reason it is there:
    //     it was absent before, AND the insert either created it or died inside the
    //     window where it may have. Every other state belongs to somebody else.
    const fixtureOwnsAssignment =
      !snapshot.assignedSkillExistedBefore &&
      (snapshot.assignedSkillInsert === "assigned" ||
        snapshot.assignedSkillInsert === "pending");
    //     AND ONLY WHILE THE ROW PRESENT NOW IS STILL THIS FIXTURE'S. The delete
    //     is keyed on (package, skill), so a row somebody removed and re-created
    //     during the run would answer to it too; `created_by` is what tells them
    //     apart, and it is this fixture's own actor constant.
    const liveAssignment = (
      await readAssignedSkillsForAgentPackage(HELD_TURN_AGENT_PACKAGE)
    ).find((row) => row.skillId === HELD_TURN_SKILL_ID);
    const removeAssignment =
      fixtureOwnsAssignment && liveAssignment?.createdBy === HELD_TURN_FIXTURE_ACTOR;
    if (removeAssignment) {
      const removed = await deleteAssignedSkill({
        agentPackageName: HELD_TURN_AGENT_PACKAGE,
        skillId: HELD_TURN_SKILL_ID,
      });
      console.log(`[fixture] assigned skill removed: ${removed.deleted}`);
    } else if (fixtureOwnsAssignment) {
      console.log(
        `[fixture] assigned skill ${HELD_TURN_SKILL_ID}: the row present now was created by ` +
          `${JSON.stringify(liveAssignment?.createdBy ?? null)}, not by this fixture. LEFT ` +
          "UNTOUCHED, and not asserted.",
      );
    }

    // (3) READ IT BACK. A teardown that only calls the writers proves the calls
    //     were made, not that the instance is back where it started — which is the
    //     whole claim. Every mismatch is named.
    //
    //     SCOPED TO WHAT THIS FIXTURE ACTUALLY CHANGED. The claim this teardown
    //     makes is "everything I changed, I put back" — not "nothing on this
    //     instance moved while the suite ran". Those are different sentences, and
    //     asserting the second reds the run on somebody else's write: the
    //     developer editing a row in another tab. So each field is compared ONLY
    //     when the snapshot recorded this fixture as having written it. An
    //     untouched field gets no claim at all, for the same reason the untouched
    //     assignment row below gets none.
    const afterMcp = getMcpPublicBaseUrl();
    const afterAssigned = await readAssignedSkillsForAgentPackage(HELD_TURN_AGENT_PACKAGE);
    const mismatches: string[] = [];
    // EVERY CLAIM IS SCOPED TO WHAT THE RESTORE ACTUALLY DID. Each half asserts
    // the outcome of the PLAN it took, and the `leave` arms assert nothing at all —
    // this teardown made no change there, so it has nothing to vouch for, and an
    // assertion would red on somebody else's write rather than on anything this
    // suite did.
    if (mcpPlan === "restore") {
      if (afterMcp.publicBaseUrl !== snapshot.mcpPublicBaseUrl) {
        mismatches.push(
          `mcp publicBaseUrl: expected ${snapshot.mcpPublicBaseUrl ?? "unset"}, ` +
            `read ${afterMcp.publicBaseUrl ?? "unset"}`,
        );
      }
      if (afterMcp.publicBaseUrlSource !== snapshot.mcpPublicBaseUrlSource) {
        mismatches.push(
          `mcp publicBaseUrlSource: expected ${snapshot.mcpPublicBaseUrlSource}, ` +
            `read ${afterMcp.publicBaseUrlSource}`,
        );
      }
    }
    // A row this fixture removed must be GONE. A row it left alone gets no claim at
    // all: this teardown neither created nor removed it, and asserting a value for
    // somebody else's row would red on their concurrent write rather than on
    // anything this suite did.
    const assignedNow = afterAssigned.some((row) => row.skillId === HELD_TURN_SKILL_ID);
    if (removeAssignment && assignedNow) {
      mismatches.push(
        `agent_assigned_skills for ${HELD_TURN_AGENT_PACKAGE}: ${HELD_TURN_SKILL_ID} is still ` +
          "assigned although this fixture created it",
      );
    }
    if (mismatches.length > 0) {
      throw new Error(
        `fixtures: the instance was NOT restored to the state the suite found it in — ` +
          mismatches.join("; "),
      );
    }

    console.log(
      `[fixture] restored: mcp=${
        snapshot.mcpWritten
          ? mcpPlan === "restore"
            ? "put back"
            : "changed during the run, left untouched"
          : "never changed"
      }, assignment=${
        removeAssignment
          ? "removed"
          : fixtureOwnsAssignment
            ? "not this fixture's any more, kept"
            : "not this fixture's, kept"
      }`,
    );
    rmSync(SNAPSHOT_PATH, { force: true });
    console.log("restore verified");
  }
}
