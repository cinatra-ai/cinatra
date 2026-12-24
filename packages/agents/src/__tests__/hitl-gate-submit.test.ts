/**
 * Shared HITL gate-submit payload builders (cinatra#853).
 *
 * These pure helpers are the consolidated home of the resume-payload logic
 * previously duplicated between agentic-run-panel.tsx and
 * orchestrator-stepper-panel.tsx. Every branch is pinned here so a future
 * edit to one surface cannot silently diverge the other again.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/hitl-gate-submit.test.ts
 */
import { describe, it, expect, beforeEach } from "vitest";
import type { LlmAttachmentRef } from "@cinatra-ai/llm";

import * as gateSubmit from "../hitl-gate-submit";
import {
  applyAttachmentEnvelopeUserResponseOnly,
  buildChatGateSubmitPayload,
  createGateValidityStore,
  hasUsableListPick,
  hitlRendererFieldName,
  isAlreadyResolvedError,
  isGroupedSetupRenderer,
  isSetupGateTaskId,
  liftRendererApprovalNote,
  withContextSelectorEnvelope,
  wrapPrimitiveSetupPayload,
  setupFieldRendererValue,
} from "../hitl-gate-submit";
import { GROUPED_SETUP_FORM_RENDERER_ID } from "../agent-builder-ids";
import { noteFieldRendererBindingKinds } from "../field-renderer-registry";
import {
  GENERIC_FIELD_LABEL,
  HITL_PLACEHOLDER_FIELD_NAME,
  resolveFieldLabel,
} from "../humanize-field-name";

const NOW = "2026-01-02T03:04:05.000Z";

// A made-up agent whose binding declares the setup form kind on an id that does
// not end in `:setup-form`, noted on the road a runtime binding takes
// (cinatra#5445). An id that only ends in `:setup-form` declares nothing here.
const DECLARED_SETUP = "@example-org/intake-agent:intake";
const UNDECLARED_SUFFIX = "@example-org/intake-agent:setup-form";
const OTHER_KIND_SUFFIX = "@example-org/other-agent:setup-form";
beforeEach(() => {
  noteFieldRendererBindingKinds([
    { id: DECLARED_SETUP, kind: "wayflow-setup-form" },
    { id: OTHER_KIND_SUFFIX, kind: "cta" },
  ]);
});

const ATTACHMENT: LlmAttachmentRef = {
  artifactId: "art-1",
  representationRevisionId: "rev-1",
  digest: "sha256:abc",
  mime: "text/plain",
  originKind: "upload",
  filename: "notes.txt",
  size: 12,
};

describe("gate classification", () => {
  it("isSetupGateTaskId matches only the setup- prefix", () => {
    expect(isSetupGateTaskId("setup-run-123")).toBe(true);
    expect(isSetupGateTaskId("rt-456")).toBe(false);
    expect(isSetupGateTaskId("my-setup-run")).toBe(false);
  });

  it("isGroupedSetupRenderer matches the base id and its ':' variants", () => {
    expect(isGroupedSetupRenderer(GROUPED_SETUP_FORM_RENDERER_ID)).toBe(true);
    expect(isGroupedSetupRenderer(`${GROUPED_SETUP_FORM_RENDERER_ID}:output`)).toBe(true);
    expect(isGroupedSetupRenderer("@cinatra-ai/other:setup-form")).toBe(false);
  });

  it("isGroupedSetupRenderer includes a declared setup form binding only when opted in (orchestrator semantics)", () => {
    expect(isGroupedSetupRenderer(DECLARED_SETUP, { includeSetupFormSuffix: true })).toBe(true);
    expect(isGroupedSetupRenderer(DECLARED_SETUP)).toBe(false);
    // The end of the id decides nothing (cinatra#5445): undeclared, or declared
    // with another kind, a `:setup-form` id is no grouped setup form.
    expect(isGroupedSetupRenderer(UNDECLARED_SUFFIX, { includeSetupFormSuffix: true })).toBe(false);
    expect(isGroupedSetupRenderer(OTHER_KIND_SUFFIX, { includeSetupFormSuffix: true })).toBe(false);
    // The base grouped-setup id must NOT be treated as a `:setup-form`
    // suffix match (its own last segment merely CONTAINS "setup-form").
    expect(
      isGroupedSetupRenderer(GROUPED_SETUP_FORM_RENDERER_ID, {
        includeSetupFormSuffix: true,
      }),
    ).toBe(true);
  });

  it("isAlreadyResolvedError is case-insensitive substring match", () => {
    expect(isAlreadyResolvedError("Review task rt-1 already resolved")).toBe(true);
    expect(isAlreadyResolvedError("ALREADY RESOLVED")).toBe(true);
    expect(isAlreadyResolvedError("Could not continue this run.")).toBe(false);
  });
});

describe("wrapPrimitiveSetupPayload", () => {
  it("wraps primitives (incl. arrays and null) under fieldName", () => {
    expect(wrapPrimitiveSetupPayload("postTitle", "My title")).toEqual({
      payload: { postTitle: "My title" },
      payloadFieldName: "postTitle",
    });
    expect(wrapPrimitiveSetupPayload("count", 3)).toEqual({
      payload: { count: 3 },
      payloadFieldName: "count",
    });
    expect(wrapPrimitiveSetupPayload("flag", false)).toEqual({
      payload: { flag: false },
      payloadFieldName: "flag",
    });
    expect(wrapPrimitiveSetupPayload("urls", ["a", "b"])).toEqual({
      payload: { urls: ["a", "b"] },
      payloadFieldName: "urls",
    });
    expect(wrapPrimitiveSetupPayload("x", null)).toEqual({
      payload: { x: null },
      payloadFieldName: "x",
    });
  });

  // cinatra#3452 — THE EMPTY BOX HAS TO SURVIVE THE BOUNDARY.
  //
  // A renderer whose field is left empty emits `undefined`. Wrapped as
  // `{ [fieldName]: undefined }`, the key does not survive the Server Action
  // boundary at all, so the setup approval saw a submission that never named
  // the field and refused Continue with
  // `fieldName "ideaCount" is not present in the submitted values` — even for a
  // field the agent declared optional. Wrapping the empty box as an explicit
  // `null` keeps "the operator answered this field, with nothing" legible on
  // the far side, where the required/optional split is made.
  it("wraps an EMPTY field as an explicit null that survives the Server Action boundary", () => {
    const wrapped = wrapPrimitiveSetupPayload("ideaCount", undefined);
    expect(wrapped).toEqual({
      payload: { ideaCount: null },
      payloadFieldName: "ideaCount",
    });
    // The boundary itself: an undefined-valued key is dropped by serialization,
    // a null-valued one is not.
    expect(
      Object.prototype.hasOwnProperty.call(
        JSON.parse(JSON.stringify(wrapped.payload)),
        "ideaCount",
      ),
    ).toBe(true);
  });

  it("passes objects through unchanged (grouped forms key off inputSchema.properties)", () => {
    const obj = { a: 1 };
    expect(wrapPrimitiveSetupPayload("field", obj)).toEqual({
      payload: obj,
      payloadFieldName: undefined,
    });
  });

  it("passes everything through when no fieldName was carried on the interrupt", () => {
    expect(wrapPrimitiveSetupPayload(undefined, "bare")).toEqual({
      payload: "bare",
      payloadFieldName: undefined,
    });
  });

  // cinatra#2484 — an object-TYPED setup input emits a real object whose keys
  // are the object's OWN sub-properties (`{title, summary, outline}` for
  // `idea`). Without the opt-in that object would take the grouped branch and
  // its sub-keys would be checked against inputSchema.properties — where
  // `title`/`summary`/`outline` are not declared — and rejected as unknown keys.
  it("wraps an OBJECT under fieldName when the interrupt's field is object-typed", () => {
    const idea = { title: "Human purpose", outline: ["a", "b"] };
    expect(
      wrapPrimitiveSetupPayload("idea", idea, { objectTypedField: true }),
    ).toEqual({
      payload: { idea },
      payloadFieldName: "idea",
    });
  });

  // codex round 1: a value cannot be told apart from an envelope by shape, so
  // the wrap under the flag is UNCONDITIONAL. An object input whose declared
  // sub-properties happen to include one named after the input itself produces
  // exactly the `{idea: …}` shape a "looks already wrapped" shortcut would
  // mistake for an envelope — and would then store the SUB-value at
  // inputParams.idea, one level too shallow.
  it("wraps unconditionally — a sub-property named after the field is NOT an envelope", () => {
    const collides = { idea: "the sub-property happens to be called idea", title: "t" };
    expect(
      wrapPrimitiveSetupPayload("idea", collides, { objectTypedField: true }),
    ).toEqual({ payload: { idea: collides }, payloadFieldName: "idea" });

    const singleKeyCollision = { idea: { nested: true } };
    expect(
      wrapPrimitiveSetupPayload("idea", singleKeyCollision, { objectTypedField: true }),
    ).toEqual({ payload: { idea: singleKeyCollision }, payloadFieldName: "idea" });
  });

  it("leaves every other renderer's multi-key object on the grouped branch (opt-in only)", () => {
    const obj = { a: 1, b: 2 };
    // No flag → byte-identical to the pre-#2484 behaviour asserted above.
    expect(wrapPrimitiveSetupPayload("field", obj)).toEqual({
      payload: obj,
      payloadFieldName: undefined,
    });
    expect(wrapPrimitiveSetupPayload("field", obj, { objectTypedField: false })).toEqual({
      payload: obj,
      payloadFieldName: undefined,
    });
  });

  it("keeps ARRAY values on the primitive branch even when the flag is set", () => {
    expect(
      wrapPrimitiveSetupPayload("urls", ["a"], { objectTypedField: true }),
    ).toEqual({ payload: { urls: ["a"] }, payloadFieldName: "urls" });
  });
});

describe("withContextSelectorEnvelope (#817)", () => {
  const values = {
    slotMeta: { slotId: "slot-1", resolutionMode: "manual" },
    selectedRefs: [{ objectType: "doc", objectId: "d1" }],
  };

  it("synthesizes the envelope when the renderer emitted no userResponse", () => {
    const out = withContextSelectorEnvelope(
      "@cinatra-ai/x:context-selector",
      values,
      { approved: true },
    );
    expect(JSON.parse(out.userResponse as string)).toEqual({
      slotId: "slot-1",
      resolutionMode: "manual",
      selectedRefs: [{ objectType: "doc", objectId: "d1" }],
    });
    expect(out.approved).toBe(true);
  });

  it("PRESERVES a renderer-authored userResponse (real toggle)", () => {
    const payload = { userResponse: '{"slotId":"slot-1","selectedRefs":[]}' };
    const out = withContextSelectorEnvelope(
      "@cinatra-ai/x:context-selector",
      values,
      payload,
    );
    expect(out).toBe(payload); // unchanged, same reference
  });

  it("defaults selectedRefs to [] when the interrupt carried none", () => {
    const out = withContextSelectorEnvelope(
      "@cinatra-ai/x:context-selector",
      { slotMeta: { slotId: "slot-2" } },
      {},
    );
    expect(JSON.parse(out.userResponse as string).selectedRefs).toEqual([]);
  });

  it("no-ops without a trusted slotMeta.slotId or on other renderers", () => {
    const payload = {};
    expect(
      withContextSelectorEnvelope("@cinatra-ai/x:context-selector", {}, payload),
    ).toBe(payload);
    expect(
      withContextSelectorEnvelope("@cinatra-ai/x:output", values, payload),
    ).toBe(payload);
  });
});

describe("liftRendererApprovalNote", () => {
  it(":list-picker lifts the selected list with defaults + snapshotAt", () => {
    const lift = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listId: "l1", listName: "My list", memberCount: 5 },
      NOW,
    );
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "list",
      listId: "l1",
      listName: "My list",
      memberCount: 5,
      snapshotAt: NOW,
    });
    const empty = liftRendererApprovalNote("@cinatra-ai/x:list-picker", {}, NOW);
    expect(JSON.parse(empty!.approvalNote)).toEqual({
      type: "list",
      listId: "",
      listName: "",
      memberCount: 0,
      snapshotAt: NOW,
    });
  });

  it(":list-picker with several picks lifts every ticked id in tick order, each once, with its name (cinatra#3562)", () => {
    const lift = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      {
        type: "list",
        listIds: ["v2", "v1", "v2", "", 7],
        listNames: ["Second view", "First list", "Second view", "Blank", "Number"],
      },
      NOW,
    );
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "list",
      listIds: ["v2", "v1"],
      listNames: ["Second view", "First list"],
      snapshotAt: NOW,
    });
    const unnamed = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listIds: ["v3"] },
      NOW,
    );
    expect(JSON.parse(unnamed!.approvalNote)).toEqual({
      type: "list",
      listIds: ["v3"],
      listNames: [""],
      snapshotAt: NOW,
    });
  });

  it(":list-picker with an empty pick array keeps the one-pick snapshot (cinatra#3562)", () => {
    const lift = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listIds: [], listId: "l1", listName: "My list", memberCount: 5 },
      NOW,
    );
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "list",
      listId: "l1",
      listName: "My list",
      memberCount: 5,
      snapshotAt: NOW,
    });
  });

  it(":list-picker whose picks are all unusable keeps the one-pick snapshot (cinatra#3562)", () => {
    for (const listIds of [[7, ""], "v1"]) {
      const lift = liftRendererApprovalNote(
        "@cinatra-ai/x:list-picker",
        { listIds, listId: "l1", listName: "My list", memberCount: 5 },
        NOW,
      );
      expect(JSON.parse(lift!.approvalNote)).toEqual({
        type: "list",
        listId: "l1",
        listName: "My list",
        memberCount: 5,
        snapshotAt: NOW,
      });
    }
  });

  it(":list-picker takes a blank (whitespace-only) id for no pick (cinatra#3562)", () => {
    // Only blank picks: the one-pick snapshot stays.
    const blank = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listIds: ["   ", "\t\n"], listId: "l1", listName: "My list", memberCount: 5 },
      NOW,
    );
    expect(JSON.parse(blank!.approvalNote)).toEqual({
      type: "list",
      listId: "l1",
      listName: "My list",
      memberCount: 5,
      snapshotAt: NOW,
    });
    // A blank pick beside a usable one: only the usable one, with its own name.
    const mixed = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listIds: [" ", "v1"], listNames: ["Blank", "First"] },
      NOW,
    );
    expect(JSON.parse(mixed!.approvalNote)).toEqual({
      type: "list",
      listIds: ["v1"],
      listNames: ["First"],
      snapshotAt: NOW,
    });
  });

  it(":list-picker gives a pick an empty name where its name is missing or not a string (cinatra#3562)", () => {
    const lift = liftRendererApprovalNote(
      "@cinatra-ai/x:list-picker",
      { listIds: ["v1", "v2", "v3"], listNames: ["First", 5] },
      NOW,
    );
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "list",
      listIds: ["v1", "v2", "v3"],
      listNames: ["First", "", ""],
      snapshotAt: NOW,
    });
  });

  it("a declared setup form lifts no note; the typed values reach the flow in the response", () => {
    const typed = { offeringCompanyWebsite: "https://x.io", callToAction: "Book", senderName: "Ada" };
    expect(liftRendererApprovalNote(DECLARED_SETUP, typed, NOW)).toBeNull();
    expect(liftRendererApprovalNote(DECLARED_SETUP, {}, NOW)).toBeNull();

    // The road a run surface takes for a mid-run step: the answer is put into
    // words first, and the lift is merged over it.
    const carried = gateSubmit.carryGateAnswer({
      reviewTaskId: "wayflow-task-1",
      xRenderer: DECLARED_SETUP,
      schema: {
        type: "object",
        properties: {
          offeringCompanyWebsite: { type: "string" },
          callToAction: { type: "string" },
          senderName: { type: "string" },
        },
      },
      payload: { ...typed, approved: true },
      now: NOW,
    }) as Record<string, unknown>;
    const sent = gateSubmit.applyRendererApprovalNote(
      DECLARED_SETUP,
      carried,
      liftRendererApprovalNote(DECLARED_SETUP, typed, NOW),
    );
    expect(sent).not.toHaveProperty("approvalNote");
    expect(JSON.parse(sent.userResponse as string)).toMatchObject(typed);
  });

  it("a declared setup form on a `:list-picker` id is no list step: it keeps the three values in the response", () => {
    // The declared kind decides before the end of the id does (cinatra#5445).
    const id = "@example-org/intake-agent:list-picker";
    noteFieldRendererBindingKinds([{ id, kind: "wayflow-setup-form" }]);
    const typed = { offeringCompanyWebsite: "https://x.io", callToAction: "Book", senderName: "Ada" };
    const carried = gateSubmit.carryGateAnswer({
      reviewTaskId: "wayflow-task-1",
      xRenderer: id,
      schema: {
        type: "object",
        properties: {
          offeringCompanyWebsite: { type: "string" },
          callToAction: { type: "string" },
          senderName: { type: "string" },
        },
      },
      payload: { ...typed, approved: true },
      now: NOW,
    }) as Record<string, unknown>;
    const sent = gateSubmit.applyRendererApprovalNote(id, carried, liftRendererApprovalNote(id, typed, NOW));
    // red-first-expect: to not have property "approvalNote"
    expect(sent).not.toHaveProperty("approvalNote");
    expect(JSON.parse(sent.userResponse as string)).toMatchObject(typed);
    expect(gateSubmit.isMidRunListStepGate(id, "wayflow-task-1")).toBe(false);
  });

  // The server reads the response before a note, and a declared setup form has
  // no note: its response carries what was cleared too (cinatra#5445).
  const CLEARABLE = {
    type: "object",
    properties: {
      callToAction: { type: "string" },
      senderName: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      source: { type: "string", readOnly: true },
      internal: { type: "string", "x-hidden": true },
    },
  };
  const SENDER = { senderName: { type: "string" } };

  it.each([
    ["an empty string", CLEARABLE, { senderName: "" }, { senderName: "" }],
    ["whitespace only", CLEARABLE, { senderName: "  " }, { senderName: "  " }],
    ["null", CLEARABLE, { senderName: null }, { senderName: null }],
    ["an empty list", CLEARABLE, { tags: [] }, { tags: [] }],
    ["every asked field left out", CLEARABLE, { source: "seen", internal: "kept" }, {}],
    ["a schema without the object type", { properties: SENDER }, { senderName: "Ada" }, { senderName: "Ada" }],
    [
      "a required name the schema does not declare",
      { type: "object", properties: SENDER, required: ["missing"] },
      { senderName: "Ada" },
      { senderName: "Ada" },
    ],
  ])("a declared setup form is never resumed without its words: %s", (_kind, schema, typed, words) => {
    const carry = (xRenderer: string) =>
      gateSubmit.carryGateAnswer({
        reviewTaskId: "wayflow-task-1",
        xRenderer,
        schema,
        payload: { ...typed, approved: true },
        now: NOW,
      }) as Record<string, unknown>;
    const sent = carry(DECLARED_SETUP);
    // red-first-expect: expected undefined to be
    expect(sent.userResponse).toBe(JSON.stringify(words));
    expect(sent).toMatchObject(typed);
    expect(gateSubmit.requireGivenAnswer(schema, sent, DECLARED_SETUP)).toBe(sent);
    // Only a declared setup form: the same submit of any other step is unchanged.
    expect(carry(UNDECLARED_SUFFIX)).not.toHaveProperty("userResponse");
  });

  it(":scrape-schema-review lifts instructions/outputSchema/seedUrls with defaults", () => {
    const lift = liftRendererApprovalNote("@cinatra-ai/x:scrape-schema-review", {}, NOW);
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "scrape-schema",
      instructions: "",
      outputSchema: { type: "object", properties: {} },
      seedUrls: [],
      snapshotAt: NOW,
    });
  });

  it(":final-list-review lifts listName/memberRefs/memberCount with defaults", () => {
    const lift = liftRendererApprovalNote(
      "@cinatra-ai/x:final-list-review",
      { listName: "Leads", memberRefs: [{ objectType: "person", objectId: "p1" }], memberCount: 1 },
      NOW,
    );
    expect(JSON.parse(lift!.approvalNote)).toEqual({
      type: "final-list",
      listName: "Leads",
      memberRefs: [{ objectType: "person", objectId: "p1" }],
      memberCount: 1,
      snapshotAt: NOW,
    });
  });

  it("returns null for renderers without a lift", () => {
    expect(liftRendererApprovalNote("@cinatra-ai/x:output", { a: 1 }, NOW)).toBeNull();
    expect(liftRendererApprovalNote(GROUPED_SETUP_FORM_RENDERER_ID, {}, NOW)).toBeNull();
  });
});

describe("hasUsableListPick (cinatra#3562)", () => {
  it("reads no buffer, an empty one and one with only blank or non-string ids as no pick", () => {
    expect(typeof hasUsableListPick).toBe("function");
    expect(hasUsableListPick(null)).toBe(false);
    expect(hasUsableListPick(undefined)).toBe(false);
    expect(hasUsableListPick({})).toBe(false);
    expect(hasUsableListPick({ listIds: [] })).toBe(false);
    expect(hasUsableListPick({ listIds: ["", "  ", "\t\n"] })).toBe(false);
    expect(hasUsableListPick({ listIds: [1, null, { id: "l1" }] })).toBe(false);
    expect(hasUsableListPick({ listId: "" })).toBe(false);
    expect(hasUsableListPick({ listId: "   " })).toBe(false);
    expect(hasUsableListPick({ listId: 7 })).toBe(false);
    expect(hasUsableListPick({ listIds: ["  "], listId: " " })).toBe(false);
  });

  it("reads a usable id in listIds as a pick, also among blank and non-string ids", () => {
    expect(typeof hasUsableListPick).toBe("function");
    expect(hasUsableListPick({ listIds: ["l1"] })).toBe(true);
    expect(hasUsableListPick({ listIds: ["", 3, " ", "l2"] })).toBe(true);
    expect(hasUsableListPick({ listIds: ["l1"], listId: "" })).toBe(true);
  });

  it("reads a usable listId as a pick when listIds is empty, holds only blank ids or is not an array", () => {
    expect(typeof hasUsableListPick).toBe("function");
    expect(hasUsableListPick({ listId: "l1" })).toBe(true);
    expect(hasUsableListPick({ listIds: [], listId: "l1" })).toBe(true);
    expect(hasUsableListPick({ listIds: [" ", ""], listId: "l1" })).toBe(true);
    expect(hasUsableListPick({ listIds: "l9", listId: "l1" })).toBe(true);
    // A non-array listIds is no pick of its own, even when it is a usable string.
    expect(hasUsableListPick({ listIds: "l9" })).toBe(false);
    expect(hasUsableListPick({ listIds: { 0: "l9" } })).toBe(false);
  });
});

describe("buildChatGateSubmitPayload", () => {
  it("setup single-field: wraps the value under fieldName over the buffer, no WayFlow metadata", () => {
    const { payload, payloadFieldName } = buildChatGateSubmitPayload({
      reviewTaskId: "setup-run-1",
      fieldName: "postTitle",
      value: "Hello",
      buffered: { keep: 1 },
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload).toEqual({ keep: 1, postTitle: "Hello" });
    expect(payloadFieldName).toBe("postTitle");
    expect(payload.approved).toBeUndefined();
    expect(payload.userResponse).toBeUndefined();
  });

  it("setup single-field: unwraps an object value that already carries the fieldName key", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "setup-run-1",
      fieldName: "postTitle",
      value: { postTitle: "From form" },
      buffered: {},
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload).toEqual({ postTitle: "From form" });
  });

  it("grouped setup: merges the field object OVER the buffer, no WayFlow metadata", () => {
    const { payload, payloadFieldName } = buildChatGateSubmitPayload({
      reviewTaskId: "setup-run-1",
      value: { a: 1, b: 2 },
      buffered: { a: 0, c: 3 },
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload).toEqual({ a: 1, b: 2, c: 3 });
    expect(payloadFieldName).toBeUndefined();
    expect(payload.approved).toBeUndefined();
  });

  it("grouped setup: a primitive value contributes nothing beyond the buffer", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "setup-run-1",
      value: "yes",
      buffered: { a: 1 },
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload).toEqual({ a: 1 });
  });

  it("mid-run object: WayFlow metadata + userResponse is the JSON of the object", () => {
    const { payload, payloadFieldName } = buildChatGateSubmitPayload({
      reviewTaskId: "rt-9",
      value: { recipients: ["a@b.c"] },
      buffered: { campaignId: "c1" },
      pendingAttachments: [],
      now: NOW,
    });
    expect(payloadFieldName).toBeUndefined();
    expect(payload.campaignId).toBe("c1");
    expect(payload.recipients).toEqual(["a@b.c"]);
    expect(payload.approved).toBe(true);
    expect(payload.approvedAt).toBe(NOW);
    // No attachments → byte-identical legacy text (back-compat invariant).
    expect(payload.userResponse).toBe(JSON.stringify({ recipients: ["a@b.c"] }));
  });

  it("mid-run primitive: userResponse is the JSON of the primitive", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "rt-9",
      value: "looks good",
      buffered: {},
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload.userResponse).toBe(JSON.stringify("looks good"));
    expect(payload.approved).toBe(true);
  });

  it("mid-run empty object: falls back to {approved:true} as the resume text", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "rt-9",
      value: {},
      buffered: {},
      pendingAttachments: [],
      now: NOW,
    });
    expect(payload.userResponse).toBe(JSON.stringify({ approved: true }));
  });

  it("mid-run with attachments: wraps the legacy text in the user_envelope", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "rt-9",
      value: { note: "hi" },
      buffered: {},
      pendingAttachments: [ATTACHMENT],
      now: NOW,
    });
    const envelope = JSON.parse(payload.userResponse as string) as {
      text: string;
      attachments: unknown[];
    };
    // Legacy text is preserved BYTE-IDENTICAL inside the envelope.
    expect(envelope.text).toBe(JSON.stringify({ note: "hi" }));
    expect(envelope.attachments).toHaveLength(1);
  });

  it("setup gates never wrap attachments (the setup-loop server ignores userResponse)", () => {
    const { payload } = buildChatGateSubmitPayload({
      reviewTaskId: "setup-run-1",
      fieldName: "postTitle",
      value: "Hello",
      buffered: {},
      pendingAttachments: [ATTACHMENT],
      now: NOW,
    });
    expect(payload.userResponse).toBeUndefined();
  });
});

describe("applyAttachmentEnvelopeUserResponseOnly", () => {
  it("no attachments → identical payload reference", () => {
    const payload = { approved: true };
    expect(applyAttachmentEnvelopeUserResponseOnly(payload, [])).toBe(payload);
  });

  it("wraps a renderer-authored userResponse", () => {
    const out = applyAttachmentEnvelopeUserResponseOnly(
      { userResponse: '{"campaignId":"c1"}' },
      [ATTACHMENT],
    );
    const envelope = JSON.parse(out.userResponse as string) as { text: string };
    expect(envelope.text).toBe('{"campaignId":"c1"}');
  });

  it("falls back to the server default text when none was buffered — and does NOT consult approvalNote (pre-existing divergence from the orchestrator's pickLegacyResumeText)", () => {
    const out = applyAttachmentEnvelopeUserResponseOnly(
      { approvalNote: "should not be used" },
      [ATTACHMENT],
    );
    const envelope = JSON.parse(out.userResponse as string) as { text: string };
    expect(envelope.text).toBe("[Approved by operator]");
  });
});

/**
 * cinatra#2484 (codex round 2) — the per-field panels hand EVERY field the whole
 * `currentValues` envelope under the placeholder `fieldName="hitl-field"`, so
 * the renderer cannot recover its own slot. For an object-typed field that is a
 * correctness bug (sub-fields seed from unrelated run inputs that merely share a
 * name), and no renderer-side heuristic fixes it. The caller resolves it.
 */
describe("setupFieldRendererValue (cinatra#2484)", () => {
  const ENVELOPE = {
    title: "an unrelated run input",
    idea: { title: "the real sub-value" },
    tone: "informative",
  };

  it("unwraps the field's own value for an OBJECT-typed field", () => {
    expect(
      setupFieldRendererValue(ENVELOPE, "idea", { type: "object" }),
    ).toEqual({ title: "the real sub-value" });
  });

  it("passes the envelope THROUGH for non-object fields — no behaviour change", () => {
    // Unwrapping for every type would start pre-filling string/number/array
    // gates from previously-submitted values, which the per-field surface
    // deliberately avoids.
    expect(setupFieldRendererValue(ENVELOPE, "tone", { type: "string" })).toBe(ENVELOPE);
    expect(setupFieldRendererValue(ENVELOPE, "tone", { type: "array" })).toBe(ENVELOPE);
    expect(setupFieldRendererValue(ENVELOPE, "tone", undefined)).toBe(ENVELOPE);
  });

  it("passes the envelope through when there is no fieldName (grouped gate)", () => {
    expect(setupFieldRendererValue(ENVELOPE, undefined, { type: "object" })).toBe(ENVELOPE);
  });

  it("yields undefined for an object field with nothing stored yet", () => {
    expect(setupFieldRendererValue({}, "idea", { type: "object" })).toBeUndefined();
  });
});

/**
 * cinatra#2541 — the stepper → field-label handoff.
 *
 * `fieldName` is the renderer's whole field identity: the DOM id AND the label
 * source (`resolveFieldLabel`). Both single-field HITL panels used to hardcode
 * the internal `hitl-field` placeholder there while the interrupt's real key sat
 * one line away, so every per-field setup gate labelled itself "Hitl Field".
 *
 * The pair of assertions below is the point: the helper returns the REAL name,
 * and that real name is what makes `resolveFieldLabel` produce a real label.
 */
describe("hitlRendererFieldName (cinatra#2541)", () => {
  it("returns the interrupt's real field name", () => {
    expect(hitlRendererFieldName("idea")).toBe("idea");
    expect(hitlRendererFieldName("blogPostUrl")).toBe("blogPostUrl");
  });

  it("falls back to the placeholder ONLY when the interrupt carries no field name", () => {
    // Mid-run gates and output renderers carry no `fieldName` — see
    // InterruptContext.fieldName.
    expect(hitlRendererFieldName(undefined)).toBe(HITL_PLACEHOLDER_FIELD_NAME);
    expect(hitlRendererFieldName("")).toBe(HITL_PLACEHOLDER_FIELD_NAME);
    expect(hitlRendererFieldName("   ")).toBe(HITL_PLACEHOLDER_FIELD_NAME);
  });

  it("feeds the label path a REAL label for a real field, and never 'Hitl Field'", () => {
    // Titleless field schema — the exact blog-draft-writer `idea` shape from
    // the issue.
    expect(resolveFieldLabel(hitlRendererFieldName("idea"))).toBe("Idea");
    // OAS emits title === key (the #1162 shape) — still humanized.
    expect(resolveFieldLabel(hitlRendererFieldName("blogPostUrl"), "blogPostUrl")).toBe(
      "Blog Post URL",
    );
    // No field identity at all — neutral, never the wiring token.
    expect(resolveFieldLabel(hitlRendererFieldName(undefined))).toBe(
      GENERIC_FIELD_LABEL,
    );
  });
});

describe("createGateValidityStore (cinatra#3562)", () => {
  it("holds a gate only while a report on it is false, and only that gate", () => {
    const store = createGateValidityStore();
    const a = {};
    const b = {};
    store.attach(a);
    store.attach(b);
    expect(store.isHeld("g1")).toBe(false);
    expect(store.isHeld(null)).toBe(false);
    store.report(a, "g1", false);
    expect(store.isHeld("g1")).toBe(true);
    expect(store.isHeld("g2")).toBe(false);
    expect(store.isHeld(null)).toBe(false);
    store.report(b, "g2", true);
    expect(store.isHeld("g1")).toBe(true);
    expect(store.isHeld("g2")).toBe(false);
    store.report(a, "g1", true);
    expect(store.isHeld("g1")).toBe(false);
    // An owner keeps one report, its latest: a report on another gate replaces it.
    store.report(a, "g2", false);
    expect(store.isHeld("g1")).toBe(false);
    expect(store.isHeld("g2")).toBe(true);
  });

  it("a release drops only its owner's report, and tells the listeners only on a change", () => {
    const store = createGateValidityStore();
    const a = {};
    const b = {};
    store.attach(a);
    store.attach(b);
    let calls = 0;
    const unsubscribe = store.subscribe(() => {
      calls += 1;
    });
    store.release({});
    expect(calls).toBe(0);
    store.report(a, "g1", false);
    store.report(a, "g1", false);
    expect(calls).toBe(1);
    store.report(b, "g1", true);
    expect(calls).toBe(2);
    expect(store.isHeld("g1")).toBe(true);
    store.release(b);
    expect(calls).toBe(3);
    expect(store.isHeld("g1")).toBe(true);
    store.release(a);
    expect(calls).toBe(4);
    expect(store.isHeld("g1")).toBe(false);
    store.release(a);
    expect(calls).toBe(4);
    const c = {};
    store.attach(c);
    expect(calls).toBe(4);
    unsubscribe();
    store.report(c, "g1", false);
    expect(calls).toBe(4);
    expect(store.isHeld("g1")).toBe(true);
  });

  it("a report made under a new owner before the old owner's release stays", () => {
    const store = createGateValidityStore();
    const before = {};
    const after = {};
    store.attach(before);
    store.report(before, "g1", false);
    // The replacing renderer reports from its own layout effect, before its
    // owner is attached and before the old owner is released.
    store.report(after, "g1", false);
    store.attach(after);
    store.release(before);
    expect(store.isHeld("g1")).toBe(true);
    store.release(after);
    expect(store.isHeld("g1")).toBe(false);
  });

  it("a report that is not exactly true holds the gate, as false does", () => {
    const store = createGateValidityStore();
    const a = {};
    store.attach(a);
    for (const report of [1, "yes", undefined, null]) {
      store.report(a, "g1", report as unknown as boolean);
      expect(store.isHeld("g1")).toBe(true);
      store.report(a, "g1", true);
      expect(store.isHeld("g1")).toBe(false);
    }
  });

  it("a report through an owner that is not attached, or no longer is, holds nothing", () => {
    const store = createGateValidityStore();
    const live = {};
    const gone = {};
    store.attach(live);
    store.attach(gone);
    let calls = 0;
    store.subscribe(() => {
      calls += 1;
    });
    store.report(gone, "g1", true);
    store.release(gone);
    expect(calls).toBe(2);
    // A renderer that has left the screen reports late: nothing is held.
    store.report(gone, "g1", false);
    expect(store.isHeld("g1")).toBe(false);
    // An owner that was never attached holds nothing either.
    store.report({}, "g1", false);
    expect(store.isHeld("g1")).toBe(false);
    expect(calls).toBe(2);
    // The attached owner still holds on anything but true.
    store.report(live, "g1", false);
    expect(store.isHeld("g1")).toBe(true);
    expect(calls).toBe(3);
  });

  it("an owner attached again holds with its latest report, as StrictMode and a shown subtree attach it again", () => {
    const store = createGateValidityStore();
    const a = {};
    store.attach(a);
    store.report(a, "g1", false);
    expect(store.isHeld("g1")).toBe(true);
    store.release(a);
    expect(store.isHeld("g1")).toBe(false);
    store.attach(a);
    expect(store.isHeld("g1")).toBe(true);
    store.release(a);
    store.report(a, "g1", true);
    store.attach(a);
    expect(store.isHeld("g1")).toBe(false);
    store.report(a, "g1", false);
    expect(store.isHeld("g1")).toBe(true);
  });
});

// cinatra#3562, two gates never share one identity: the gate identity is
// injective. Reached through the module namespace, so each case fails on its
// own assertion where a helper is missing. The identity is
// `hitlGateIdentityKey` (cinatra#3380), the one gate key of every run surface.
describe("the run gate identity, hitlGateIdentityKey (cinatra#3562)", () => {
  const key = (reviewTaskId: string, xRenderer: string, fieldName?: string | null) =>
    gateSubmit.hitlGateIdentityKey({ reviewTaskId, xRenderer, fieldName });

  it("gives two gates whose parts join to the same `::` string two identities", () => {
    expect(typeof gateSubmit.hitlGateIdentityKey).toBe("function");
    expect(["a", "r", "b::r::c"].join("::")).toBe(["a::r::b", "r", "c"].join("::"));
    expect(key("a", "r", "b::r::c")).not.toBe(key("a::r::b", "r", "c"));
    expect(key("a", "r::x", "c")).not.toBe(key("a::r", "x", "c"));
  });

  it("is one identity for one gate, and a missing field is the null field", () => {
    expect(typeof gateSubmit.hitlGateIdentityKey).toBe("function");
    expect(key("t", "r", "f")).toBe(key("t", "r", "f"));
    expect(key("t", "r", undefined)).toBe(key("t", "r", null));
    expect(key("t", "r", "f")).not.toBe(key("t2", "r", "f"));
  });

  it("is the only gate identity the module exports", () => {
    expect(gateSubmit).not.toHaveProperty("runGateIdentityKey");
  });
});

// cinatra#3562, fold 3 (MUST-FIX 3): a lifted list-step note is the resume
// text, so a buffered `userResponse` cannot shadow it on the server.
describe("applyRendererApprovalNote (cinatra#3562)", () => {
  const LIST = "@cinatra-test/pack-agent:list-picker";
  const buffered = { listIds: ["L1"], listNames: ["One"], userResponse: "continue" };

  it("removes a list step's userResponse and keeps the lifted note", () => {
    const apply = gateSubmit.applyRendererApprovalNote;
    expect(typeof apply).toBe("function");
    const lift = liftRendererApprovalNote(LIST, buffered, NOW);
    const out = apply(LIST, { ...buffered, approved: true }, lift);
    expect(out).not.toHaveProperty("userResponse");
    expect(out).toMatchObject({ approved: true, listIds: ["L1"], approvalNote: lift!.approvalNote });
    expect(JSON.parse(out.approvalNote as string)).toMatchObject({ type: "list", listIds: ["L1"] });
  });

  it("merges every other renderer's lift as before, its userResponse kept", () => {
    const apply = gateSubmit.applyRendererApprovalNote;
    expect(typeof apply).toBe("function");
    const REVIEW = "@cinatra-test/pack-agent:final-list-review";
    const lift = liftRendererApprovalNote(REVIEW, { listName: "Leads" }, NOW);
    expect(lift).not.toBeNull();
    const out = apply(REVIEW, { userResponse: "keep", approved: true }, lift);
    expect(out).toMatchObject({ userResponse: "keep", approvalNote: lift!.approvalNote });
  });

  it("returns the payload itself when there is no lift", () => {
    const apply = gateSubmit.applyRendererApprovalNote;
    expect(typeof apply).toBe("function");
    const payload = { userResponse: "continue" };
    expect(apply(LIST, payload, null)).toBe(payload);
  });
});
