/**
 * THE SURFACE-MATRIX CONFORMANCE TEST (cinatra#2573, epic #2564 S7).
 *
 * S7's acceptance criterion, verbatim:
 *
 *   "Carrier-run exclusion proven: a widget content-editor carrier run emits no
 *    recommendation hold and no trigger interaction; the surface-matrix
 *    conformance test FAILS if any lifecycle interaction kind appears on a
 *    BROKER surface outside the matrix."
 *
 * WHAT THE MATRIX IS, AFTER THE 2026-08-11 CORRECTION. The epic's per-(kind,
 * host) presence table is gone — every lifecycle card appears on every declared
 * host, because a widget reader is the signed-in person with the rights they
 * have inside Cinatra (`LIFECYCLE_CARD_HOSTS` + `lifecycleViewTypesForHost`).
 * So the matrix that survives has exactly two rows:
 *
 *   HUMAN surfaces   — the four declared `LifecycleCardHost`s. All four
 *                      interaction kinds, all of them, identically.
 *   BROKER surfaces  — the CMS content-editor carrier run. NO interaction kind,
 *                      ever. A carrier run is headless machinery a CMS tool
 *                      dispatched; there is no human in it to answer a card, so
 *                      a card there is not a reduced experience, it is a
 *                      question asked of nobody.
 *
 * WHY A CONFORMANCE TEST AND NOT A REVIEW CONVENTION. "All cells true" is not a
 * rule — it is a place for a future reduction to hide, which is why the removed
 * table was deleted rather than re-valued. What replaces it is this file: the
 * HUMAN row is pinned as a TOTAL equality (a kind quietly withheld from one host
 * fails here), and the BROKER row is pinned at the two independent places a
 * carrier run could grow a card — the run's own `humanPresent` lattice and the
 * widget delegation's MCP allowlist.
 *
 * THE THREE LEGS OF THE BROKER EXCLUSION, and why each is needed on its own:
 *
 *   1. THE RUN. `maybeHoldRunForRecommendation` refuses a run that is not
 *      `humanPresent === true` with `reason: "headless"`, BEFORE any candidate
 *      resolve or park write. The refusal's behaviour is MAPPED (it is owned by
 *      `recommendation-hold.test.ts`); what is asserted HERE is that nothing
 *      that mints a park precedes it.
 *   2. THE TRIGGER. A carrier run has no scheduling path at all: the widget
 *      delegation's tool allowlist holds no content-editor primitive, and
 *      every trigger MUTATION primitive is denied by name AND by the verb backstop. The schedule PROPOSAL primitive
 *      is reachable (it creates nothing — parity with first-party chat), which
 *      is why leg 3 exists.
 *   3. THE POLICY, TOTALLY. The widget allowlist is asserted as an EXACT set,
 *      so a fifth primitive appearing on the broker surface fails here even if
 *      it carries no denied verb token and even if nobody thought to name it.
 *
 * NEGATIVE CONTROLS. Every exclusion below is paired with a case in which the
 * outcome INVERTS — the four read-only pulls DO clear the verb backstop that
 * denies every mutation, and the `humanPresent` guard IS a live discriminator standing in front of the
 * park seam. Without those, a green refusal proves only that nothing tried.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

import {
  LIFECYCLE_CARD_HOSTS,
  LIFECYCLE_CARD_KINDS,
  LIFECYCLE_CARD_CARRIAGE,
  LIFECYCLE_DATA_PART_VIEW_TYPES,
  LIFECYCLE_INTERRUPT_KINDS,
  lifecycleViewTypesForHost,
  type LifecycleCardHost,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";
import {
  DELEGATED_WIDGET_BOUND_CARD_ACTION,
  DELEGATED_WIDGET_NAMED_AGENT_START,
  DELEGATED_WIDGET_BOUND_SCREEN_FILL,
  DELEGATED_WIDGET_LIFECYCLE_READ_TOOLS,
  carriesDelegatedWidgetDeniedVerb,
  delegatedWidgetAllowedToolNames,
  isDelegatedWidgetMcpToolAllowed,
} from "@cinatra-ai/mcp-server/delegated-widget-tool-policy";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const read = (rel: string) => readFileSync(path.join(REPO_ROOT, rel), "utf8");

/**
 * The BROKER surfaces this matrix knows about — the surfaces on which a
 * lifecycle interaction may never appear. Enumerated (not discovered) on
 * purpose: adding a broker surface is a design decision that belongs in front of
 * a reviewer, and an unenumerated one is caught by the total-allowlist leg.
 */
const BROKER_SURFACES = ["widget_content_editor_carrier_run"] as const;

// ---------------------------------------------------------------------------
// The HUMAN row — total, and total is the point
// ---------------------------------------------------------------------------

describe("the surface matrix — HUMAN surfaces carry every interaction kind", () => {
  it("declares exactly the four hosts and the six interaction kinds", () => {
    expect([...LIFECYCLE_CARD_HOSTS]).toEqual([
      "chat_thread",
      "site_widget",
      "run_card",
      "page_gate_region",
    ]);
    expect([...LIFECYCLE_CARD_KINDS]).toEqual([
      "artifact_review_gate",
      "verification_summary",
      "recommendation_hold",
      "trigger_schedule_proposal",
      // cinatra#2928 (lifecycle-b W2a) — the agent pausing to ask for input.
      // Registered so a run can STATE the moment; drawn by W3 (cinatra#2930).
      "agent_hitl_screen",
      // cinatra#4150 -- the publish card, registered with its card mounted on all four hosts.
      "publish_decision",
    ]);
  });

  it("gives every host the SAME data-part view set — no host is quietly reduced", () => {
    const expected = [...LIFECYCLE_DATA_PART_VIEW_TYPES].sort();
    expect(expected.length).toBeGreaterThan(0);
    for (const host of LIFECYCLE_CARD_HOSTS) {
      expect([...lifecycleViewTypesForHost(host)].sort(), host).toEqual(expected);
    }
  });

  it("covers every kind exactly once across the three carriages — no kind is unreachable", () => {
    // cinatra#4150: the publish card rides no wire part; its hosts find it by reading the run's decision record.
    const readCarried = LIFECYCLE_CARD_KINDS.filter((kind) => LIFECYCLE_CARD_CARRIAGE[kind].represent === "read");
    expect(readCarried).toEqual(["publish_decision"]);
    const carried = [...LIFECYCLE_DATA_PART_VIEW_TYPES, ...LIFECYCLE_INTERRUPT_KINDS, ...readCarried].sort();
    expect(carried).toEqual([...LIFECYCLE_CARD_KINDS].sort());
    for (const kind of LIFECYCLE_CARD_KINDS) {
      // AMENDED BY cinatra#2930 (lifecycle-b W3): the carriage record is two
      // axes. `represent` is the wire one this matrix is about; `canonical`
      // says which fact decides the card is live, and both are closed sets.
      expect(LIFECYCLE_CARD_CARRIAGE[kind].represent, kind).toMatch(
        /^(data_part|interrupt|read)$/,
      );
      expect(LIFECYCLE_CARD_CARRIAGE[kind].canonical, kind).toMatch(
        /^(run_state|data_part)$/,
      );
    }
  });

  it("NEGATIVE CONTROL: an undeclared host is not a host — the matrix is closed", () => {
    const undeclared = "cms_page_body" as unknown as LifecycleCardHost;
    expect((LIFECYCLE_CARD_HOSTS as readonly string[]).includes(undeclared as string)).toBe(
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// The BROKER row, leg 1 — the carrier RUN is headless by construction
// ---------------------------------------------------------------------------

describe("BROKER exclusion, leg 1: a carrier run emits no recommendation hold", () => {
  // The BEHAVIOURAL half of this leg is already proven, and is MAPPED rather
  // than re-derived (S7 never duplicates a proof a slice already owns):
  //   packages/agents/src/__tests__/recommendation-hold.test.ts
  //     · "a HEADLESS run never parks (never evaluates)"
  //     · "a null-presence run (pre-backfill / worker origin) never parks"
  //     · "a HEADLESS run never resolves candidates at all (S3 path byte-unchanged)"

  // What can MINT a park. Both are imported or declared in the evaluator's module.
  const PARK_SEAMS = ["maybeParkCheckpoint", "resolveRecommendationCandidateSkillIds"];

  /** The park seams that `maybeHoldRunForRecommendation` reaches before and after its headless refusal,
   *  read from the parsed code (a comment is no reference); null when the evaluator has no refusal of EVERY
   *  run without a person. A function or constant of the module that reaches a seam counts as that seam. */
  function seamsAroundTheRefusal(text: string): { before: string[]; after: string[] } | null {
    const source = ts.createSourceFile("recommendation-hold.ts", text, ts.ScriptTarget.Latest, true);
    // Each name of the module that stands for seams, and which.
    const seamsOf = new Map(PARK_SEAMS.map((seam) => [seam, new Set([seam])]));
    const reached = (node: ts.Node, found = new Set<string>()): Set<string> => {
      if (ts.isIdentifier(node)) for (const seam of seamsOf.get(node.text) ?? []) found.add(seam);
      ts.forEachChild(node, (child) => void reached(child, found));
      return found;
    };
    let body: ts.Block | undefined;
    const own: { name: string; node: ts.Node }[] = [];
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const named = statement.importClause?.namedBindings;
        for (const { name, propertyName } of named && ts.isNamedImports(named) ? named.elements : []) {
          const seams = propertyName && seamsOf.get(propertyName.text);
          if (seams) seamsOf.set(name.text, seams);
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
        if (statement.name.text === "maybeHoldRunForRecommendation") body = statement.body;
        else own.push({ name: statement.name.text, node: statement.body });
      } else if (ts.isVariableStatement(statement)) {
        for (const { name, initializer } of statement.declarationList.declarations) {
          if (ts.isIdentifier(name) && initializer) own.push({ name: name.text, node: initializer });
        }
      }
    }
    for (let known = -1, now = 0; known !== now; ) {
      known = now;
      for (const { name, node } of own) seamsOf.set(name, new Set([...(seamsOf.get(name) ?? []), ...reached(node)]));
      now = [...seamsOf.values()].reduce((sum, seams) => sum + seams.size, 0);
    }
    const refusal = body?.statements.findIndex((statement) => {
      if (!ts.isIfStatement(statement) || !/^(\w+\.)?humanPresent !== true$/.test(statement.expression.getText())) return false;
      const then = statement.thenStatement;
      const last = ts.isBlock(then) ? then.statements.at(-1) : then;
      return Boolean(last && ts.isReturnStatement(last) && /reason: "headless"/.test(last.getText()));
    });
    if (!body || refusal === undefined || refusal < 0) return null;
    const seams = (statements: readonly ts.Statement[]) => [...new Set(statements.flatMap((statement) => [...reached(statement)]))].sort();
    return { before: seams(body.statements.slice(0, refusal + 1)), after: seams(body.statements.slice(refusal + 1)) };
  }

  it("the refusal is the FIRST run-shaped gate in the evaluator — nothing can precede it into a park", () => {
    const seams = seamsAroundTheRefusal(read("packages/agents/src/recommendation-hold.ts"));
    expect(seams?.before).toEqual([]);
    // The reading is live: the human-present branch is the one that reaches the seams.
    expect(seams?.after).toEqual([...PARK_SEAMS].sort());
  });

  const REFUSAL = 'if (run.humanPresent !== true) return { held: false, reason: "headless" };';
  const evaluator = (statements: string, imported = "maybeParkCheckpoint") =>
    `import { ${imported} } from "./park";\nexport async function maybeHoldRunForRecommendation({ run }) {\n${statements}\n}`;

  it.each([
    ["a park before the refusal", evaluator(`await maybeParkCheckpoint(a);\n${REFUSAL}\nawait maybeParkCheckpoint(b);`)],
    ["a park in a branch before it", evaluator(`if (x) { return maybeParkCheckpoint(a); }\n${REFUSAL}`)],
    ["a park imported under another name", evaluator(`await park(a);\n${REFUSAL}`, "maybeParkCheckpoint as park")],
    ["a park given another name before it", evaluator(`const park = maybeParkCheckpoint;\n${REFUSAL}\nawait park(a);`)],
    ["a park in the refusal's own branch", evaluator(`if (run.humanPresent !== true) {\n  await maybeParkCheckpoint(a);\n  return { held: false, reason: "headless" };\n}`)],
    ["a park behind a helper of the module", `${evaluator(`await early(a);\n${REFUSAL}`)}\nasync function early(a) { return inner(a); }\nconst inner = (a) => maybeParkCheckpoint(a);`],
  ])("NEGATIVE CONTROL: %s is seen", (_what, text) => {
    expect(seamsAroundTheRefusal(text)?.before).toEqual(["maybeParkCheckpoint"]);
  });

  it.each([
    ["that is gone", ""],
    ["that is only a comment", `// ${REFUSAL}`],
    ["with an exception in its condition", REFUSAL.replace("!== true", '!== true && run.sourceType !== "public_site_widget"')],
    ["with an exception in its branch", 'if (run.humanPresent !== true) { if (!config) return { held: false, reason: "headless" }; }'],
  ])("NEGATIVE CONTROL: a refusal %s is no refusal", (_what, refusal) => {
    expect(seamsAroundTheRefusal(evaluator(`${refusal}\nawait maybeParkCheckpoint(a);`))).toBeNull();
  });

  it("parking through a helper after the refusal passes", () => {
    const text = `${evaluator(`${REFUSAL}\nreturn park(a);`)}\nasync function park(a) { return maybeParkCheckpoint(a); }`;
    expect(seamsAroundTheRefusal(text)).toEqual({ before: [], after: ["maybeParkCheckpoint"] });
  });

  it("other work before the refusal passes, a comment that names a seam too", () => {
    const text = evaluator(`// maybeParkCheckpoint comes later\nif (!isActive()) return none;\nlog("start");\n${REFUSAL}\nawait maybeParkCheckpoint(a);`);
    expect(seamsAroundTheRefusal(text)).toEqual({ before: [], after: ["maybeParkCheckpoint"] });
  });
});

// ---------------------------------------------------------------------------
// The BROKER row, legs 2 + 3 — no trigger interaction, and the set is TOTAL
// ---------------------------------------------------------------------------

describe("BROKER exclusion, leg 2: a carrier run has no trigger interaction", () => {
  const kinds = ["wordpress", "drupal"] as const;

  it("no trigger MUTATION primitive is reachable on either widget kind", () => {
    const mutations = [
      "agent_run_trigger_set",
      "agent_run_trigger_clear",
      "trigger_schedule_create",
      "trigger_schedule_delete",
      "agent_run_schedule_arm",
    ];
    for (const kind of kinds) {
      for (const tool of mutations) {
        expect(isDelegatedWidgetMcpToolAllowed(kind, tool), `${kind}/${tool}`).toBe(false);
      }
    }
  });

  it("the verb backstop denies a mutation primitive even if someone allowlists it", () => {
    for (const tool of ["agent_run_trigger_set", "trigger_schedule_create"]) {
      expect(carriesDelegatedWidgetDeniedVerb(tool), tool).toBe(true);
    }
    // NEGATIVE CONTROL: the PROPOSAL primitive carries no denied verb — it
    // creates nothing, which is exactly why parity lets it through.
    for (const tool of DELEGATED_WIDGET_LIFECYCLE_READ_TOOLS) {
      expect(carriesDelegatedWidgetDeniedVerb(tool), tool).toBe(false);
    }
  });
});

describe("BROKER exclusion, leg 3: the broker allowlist is TOTAL", () => {
  it("a widget delegation reaches the read-only pulls, the ONE lent action, the ONE named agent start and the fill, and nothing else", () => {
    // AMENDED for cinatra#2932 (lifecycle-b W5a). The set gains exactly one
    // entry — the lent action — and the assertion stays TOTAL, which is the
    // property this case exists for: it is still an exhaustive equality, so a
    // second addition fails here as loudly as the first would have.
    //
    // WHY THE WIDGET HAS IT. The epic's parity rule: a person does the same
    // things inside a third-party application as in the app. Withholding it
    // would not be a safety property — it would be the widget refusing a button
    // the person can see on the card in front of them. Nothing is offered that
    // the widget's own credential cannot do: the deciding authority is built
    // fresh from that credential at the call, and the primitive does NOTHING at
    // all without the message's single-use grant.
    for (const kind of ["wordpress", "drupal"] as const) {
      const allowed = [...delegatedWidgetAllowedToolNames(kind)].sort();
      // AMENDED AGAIN for cinatra#2935 (lifecycle-b W5d): exactly one MORE
      // entry — the one narrowly scoped start that replaces the removed
      // sentence-matcher, which was the widget's ONLY way to start an agent.
      // The assertion stays TOTAL. Nothing is offered that the widget's own
      // credential cannot do: the start resolves the person's LIVE standing at
      // the call and runs `agent_run`'s own execute gate under it, so an agent
      // they may not start is refused in the platform's own words.
      const expected = [
        ...DELEGATED_WIDGET_LIFECYCLE_READ_TOOLS,
        DELEGATED_WIDGET_BOUND_CARD_ACTION,
        DELEGATED_WIDGET_NAMED_AGENT_START,
        // AMENDED for cinatra#2934 (lifecycle-b W5c): one more entry, the FILL,
        // for the same parity reason and with less authority than any of them —
        // it resolves nothing at all, it places values in the fields of the one
        // screen the person's own message was bound to. The assertion stays
        // TOTAL, which is the property this case exists for.
        DELEGATED_WIDGET_BOUND_SCREEN_FILL,
      ].sort();
      expect(allowed, kind).toEqual(expected);
    }
  });

  it("the widget still cannot reach `agent_run` itself — the start is a door, not a second one", () => {
    // cinatra#2790's invariant, unchanged by the one widening above.
    for (const kind of ["wordpress", "drupal"] as const) {
      expect(isDelegatedWidgetMcpToolAllowed(kind, "agent_run"), kind).toBe(false);
      expect(isDelegatedWidgetMcpToolAllowed(kind, "agent_run_get"), kind).toBe(false);
      expect(isDelegatedWidgetMcpToolAllowed(kind, "agent_run_resume"), kind).toBe(false);
    }
  });

  it("G9: a kind never reaches a connector's content-editor primitive, the other kind's or its own", () => {
    expect(isDelegatedWidgetMcpToolAllowed("wordpress", "drupal_content_editor_run")).toBe(false);
    expect(isDelegatedWidgetMcpToolAllowed("drupal", "wordpress_content_editor_run")).toBe(false);
    // No connector registers its relay as an MCP tool, so the policy names none (cinatra#4515).
    expect(isDelegatedWidgetMcpToolAllowed("wordpress", "wordpress_content_editor_run")).toBe(false);
    expect(isDelegatedWidgetMcpToolAllowed("drupal", "drupal_content_editor_run")).toBe(false);
  });

  it("THE CONFORMANCE CLAUSE: no lifecycle interaction kind appears on a broker surface", () => {
    // The literal criterion. A "lifecycle interaction kind appearing" on the
    // broker surface would mean one of two observable things, and both are
    // checked: a primitive that MINTS that kind's card being reachable, or the
    // kind's own decide/mutate entry being reachable. The read-only pull
    // primitives are neither — they answer refs for rows the caller already
    // may read, and they are the SAME handlers first-party chat calls.
    const mintingOrDecidingPrimitives = [
      "recommendation_hold_confirm",
      "recommendation_hold_skip",
      "artifact_review_gate_decide",
      "lifecycle_gate_decide",
      "schedule_proposal_confirm",
      "verification_summary_decide",
    ];
    for (const surface of BROKER_SURFACES) {
      for (const kind of ["wordpress", "drupal"] as const) {
        for (const tool of mintingOrDecidingPrimitives) {
          expect(
            isDelegatedWidgetMcpToolAllowed(kind, tool),
            `${surface}/${kind}/${tool}`,
          ).toBe(false);
        }
      }
    }
  });
});
