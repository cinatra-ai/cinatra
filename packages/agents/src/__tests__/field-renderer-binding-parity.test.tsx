// Field-renderer binding RESOLUTION PARITY (cinatra#151 Stage 5).
//
// The hand map in register-default-renderers.ts was replaced by
// manifest-driven bindings (each agent's `cinatra.fieldRenderers` -> the
// generated src/lib/generated/agent-bindings.ts -> the host kind table).
// This suite pins that EVERY string the retired hand map + its predicate
// aliases accepted still resolves to the SAME component at the SAME
// priority — canonical ids, screen-specific compat ids, legacy-scope ids,
// and the bare unscoped aliases (stored interrupts / resume payloads).
// The table below is the FROZEN pre-cutover behavior (transcribed from the
// hand map at main 7074205); a regression here means stored/in-flight runs
// would resolve differently.

import { describe, it, expect, beforeAll } from "vitest";
import type { ComponentType } from "react";
import {
  fieldRendererRegistry,
  hasSetupFormBinding,
  noteFieldRendererBindingKinds,
  SETUP_FORM_BINDING_KINDS,
} from "../field-renderer-registry";
import {
  ensureDefaultFieldRenderersRegistered,
  knownFieldRendererKinds,
  registerFieldRendererBindings,
} from "../register-default-renderers";
import {
  KNOWN_FIELD_RENDERER_KINDS,
  validateFieldRendererDeclarations,
} from "../../../../scripts/extensions/agent-binding-kinds.mjs";
import * as bindingKinds from "../../../../scripts/extensions/agent-binding-kinds.mjs";
import {
  GENERATED_FIELD_RENDERER_BINDINGS,
} from "@/lib/generated/agent-bindings";
import { ListPickerRenderer } from "../list-picker-renderer";
import { ContextSelectorRenderer } from "../context-selector-renderer";
import { CampaignRecipientsReviewRenderer } from "../campaign-recipients-review-renderer";
import { CtaRenderer } from "../cta-renderer";
import { SchemaOnlyFloorRenderer } from "../schema-field-renderer";
import { GroupedSetupFormRenderer } from "../grouped-setup-form-renderer";
import { classifyMidRunHitl, hasMidRunHitlBinding } from "../orchestrator-mid-run-hitl";

// Gmail context: the gmail-sender condition is context-gated (gmail
// connected + aliases present) — the gating itself is pinned separately
// below.
const GMAIL_CONTEXT = {
  connectedApps: ["gmail"],
  gmailAliases: [{ sendAsEmail: "a@b.c" }],
};
const EMPTY_CONTEXT = { connectedApps: [] as string[] };

// The retired LinkedIn publish screen's binding id (cinatra#4150); its package
// is the part before the colon.
const LINKEDIN_DRAFT_REVIEW_ID = "@cinatra-ai/blog-linkedin-publish-agent:draft-review";
const LINKEDIN_PUBLISH_PACKAGE = LINKEDIN_DRAFT_REVIEW_ID.split(":")[0]!;

function resolveWith(xRenderer: string, context: Record<string, unknown> = EMPTY_CONTEXT) {
  return fieldRendererRegistry.resolve(
    "field",
    { "x-renderer": xRenderer },
    context as never,
  );
}

beforeAll(() => {
  ensureDefaultFieldRenderersRegistered();
});

// ---------------------------------------------------------------------------
// THE FROZEN PRE-CUTOVER RESOLUTION TABLE (hand map @ main 7074205).
// [accepted string, component, priority, context]
// ---------------------------------------------------------------------------
const PARITY_TABLE: ReadonlyArray<
  [string, ComponentType<never>, number, Record<string, unknown>?]
> = [
  // gmail-sender (scoped id + bare alias) MIGRATED into @cinatra-ai/email-artifacts
  // (cinatra#1625) — now the ExtensionFieldRenderer wrapper at priority 100,
  // still context-gated. Asserted in the gmail-sender migrated block below (it needs
  // GMAIL_CONTEXT, so it is not in this context-free frozen table).
  // The outreach agent's `:list-picker` binding (and the bare `list-picker` alias) LEFT the
  // table with the email artifact package's pin of c41b8292 (cinatra#3828): the list step is
  // a declared choice the application draws. The kind stays in the host table; the retirement
  // case and the runtime-path case below pin that the ids resolve to nothing at this pin and
  // that an older pack installed at runtime still gets the host's list picker at priority 90.
  ["@cinatra-ai/context-selection-agent:context-selector", ContextSelectorRenderer as never, 90],
  ["context-selector", ContextSelectorRenderer as never, 90],
  // MIGRATED field-renderer COMPONENTS (cinatra#1625 S8/M3): list-curator's
  // scrape-schema-review + final-list-review (→ @cinatra-ai/list-curator-agent).
  // Their ids now resolve to the ExtensionFieldRenderer wrapper (still priority
  // 90, same strict-id condition) — asserted in the dedicated migrated-binding
  // block below, not in this frozen host-component table. blog-wordpress's
  // draft-confirm (cinatra#3650, #4150) and blog-linkedin's draft-review
  // (cinatra#4150) are retired: their ids resolve to no renderer, asserted in
  // their own cases below.
  // follow-up-cadence (2 scoped ids + bare alias) MIGRATED into
  // @cinatra-ai/email-artifacts (cinatra#1625) — now the
  // ExtensionFieldRenderer wrapper at priority 90 (both scoped ids load the SAME
  // pack component). Asserted in the migrated-binding it.each + the bare-alias
  // block below, not in this frozen host-component table.
  // The outreach agent's `:setup-form` and `:cta` bindings left its package
  // with its pin at 4840232a (its start inputs and call-to-action step are now
  // generic steps); they resolve to no renderer, asserted in their own case
  // below, so they are not in this table.
  // The non-reviewer campaign-recipients-review gate renderer COMPONENT relocated
  // into @cinatra-ai/email-artifacts (cinatra#1960): the agent-namespaced
  // `:campaign-recipients-review` id + the bare `campaign-recipients-review` alias
  // now resolve to the ExtensionFieldRenderer wrapper (asserted in the
  // migrated-binding block + the bare-alias test below), NOT this frozen host
  // table. The reviewer `:contacts-output` gate + this agent's own `:output` id
  // carry NO component and KEEP the host renderer (the retain-host guardrail).
  ["@cinatra-ai/email-recipient-selection-agent:output", CampaignRecipientsReviewRenderer as never, 80],
  // The drafts/follow-up gate renderer COMPONENTS relocated into
  // @cinatra-ai/email-artifacts (cinatra#1959): both agent-namespaced
  // `:email-drafts-review` ids + the bare `email-drafts-review` alias now resolve
  // to the ExtensionFieldRenderer wrapper (asserted in the migrated-binding block
  // + the bare-alias test below), NOT this frozen host table. The drafting
  // agent's own `:output` id carries NO component and KEEPS the host renderer.
  // The follow-up agent's `:output` binding, which no step used, left its
  // package (cinatra#5444); its absence is asserted in its own case below.
  // The drafting agent's `:output` binding left its package
  // (email-drafting-agent#61), so it is not in this table.
  // NOTE (cinatra#1796 retirement teardown): the four retiring reviewer bindings
  // (:contacts-output / :drafts-output / :followups-output / :output) and the
  // `@cinatra/email-reviewer-agent:output` legacy-scope alias were DELETED with
  // the reviewer-output dispatcher they pointed at. Every flow that used them now
  // holds on its own gate or on the core-opened review gate. They resolve to NO
  // custom entry (asserted below), the same accepted unresumable dead-end as the
  // ai-review-panel alias retired before them.
  // NOTE: the `@cinatra/email-reviewer-agent:ai-review-panel` legacy-scope alias
  // was DELETED (cinatra#1625 S8/M3, owner action-boundary ruling 2026-07-18) —
  // a retired-scope binding whose review-check mutations were already inert stubs
  // (its "Approve review" action did still resume the interrupt). It now resolves
  // to NO custom entry (asserted below); a stored pre-rename interrupt therefore
  // shows "no renderer configured" with no Continue and cannot be resumed — an
  // unresumable dead-end accepted under the owner's backward-compat waiver (NOT
  // a SchemaFieldRenderer floor).
  // send-confirmation SHELL renderer COMPONENT relocated into
  // @cinatra-ai/email-artifacts (cinatra#1961, S8 successor): both agent-namespaced
  // ids (`:output` + `:send-confirmation`) + the bare `send-confirmation` alias now
  // resolve to the ExtensionFieldRenderer wrapper (asserted in the migrated-binding
  // it.each + the bare-alias test below), NOT this frozen host table. Unlike
  // email-drafts-review, send-confirmation is single-family (email-delivery-agent
  // only, no reviewer coupling), so ALL its ids repoint to the pack — the host
  // renderer is deleted, none retained.
  // test-delivery-input (the email-test-delivery-agent:input binding) MIGRATED into
  // @cinatra-ai/email-artifacts (cinatra#1958, S8 successor) — now the
  // ExtensionFieldRenderer wrapper at priority 80. Asserted in the migrated-binding
  // it.each below, not in this frozen host-component table.
  // The terminal schema-field-fallback is the TRUE registry-bypass floor
  // (cinatra#1625, codex 2026-07-20): SchemaOnlyFloorRenderer renders the same
  // schema-driven UI as the raw SchemaFieldRenderer but never re-enters the
  // registry (a floor that re-resolved its own fallback xRenderer would recurse).
  ["@cinatra-ai/agent-builder:schema-field-fallback", SchemaOnlyFloorRenderer as never, 1],
  ["@cinatra-ai/agent-builder:grouped-setup-form", GroupedSetupFormRenderer as never, 50],
  // NOTE: the auditor-review binding was RETIRED with its extension
  // (cinatra#1796 / #2047 row 8) — the package is gone from devExtensions, its
  // kind left the vocabulary, and the id now resolves to null (asserted by "an
  // unknown namespaced id resolves to NO custom entry" below).
  // NOTE: the @cinatra-ai/trigger-agent renderers (:configure / the never-bound
  // :confirm) were RETIRED with the trigger-agent extension (cinatra#1034).
  // Scheduling is now a platform default rendered by the host TriggerScreen
  // (first-step scheduling gate) + the persistent /trigger tab — no agent
  // declares a trigger renderer, so no trigger id appears in this table. The id
  // now resolves to null (asserted by "an unknown namespaced id resolves to NO
  // custom entry" below).
];

describe("resolution parity with the retired hand map", () => {
  it.each(PARITY_TABLE)(
    "%s resolves to the pre-cutover component at the pre-cutover priority",
    (xRenderer, component, priority, context) => {
      const entry = resolveWith(xRenderer, context ?? EMPTY_CONTEXT);
      expect(entry, xRenderer).toBeTruthy();
      // For params-wrapped kinds the registered renderer is a wrapper —
      // compare the resolved COMPONENT IDENTITY through the wrapper's
      // displayName marker instead when wrapped.
      const resolved = entry!.renderer as ComponentType & { displayName?: string };
      if (resolved.displayName?.startsWith("WithBindingParams(")) {
        expect(resolved.displayName).toBe(
          `WithBindingParams(${(component as ComponentType & { displayName?: string; name?: string }).displayName ?? (component as { name?: string }).name})`,
        );
      } else {
        expect(resolved, xRenderer).toBe(component);
      }
      expect(entry!.priority, xRenderer).toBe(priority);
    },
  );

  it.each([
    ["@cinatra-ai/list-curator-agent:scrape-schema-review", 90],
    ["@cinatra-ai/list-curator-agent:final-list-review", 90],
    // The email artifact package's relocated step screens (follow-up-cadence,
    // email-drafts-review, campaign-recipients-review, test-delivery-input,
    // send-confirmation, gmail-sender; cinatra#1958 to #1961) left the generated
    // component map with the pin of c41b8292: no pinned flow names them. They are
    // asserted gone in the retirement case below.
  ] as const)(
    "migrated field-renderer binding %s resolves to the extension wrapper at the pre-cutover priority",
    (id, priority) => {
      // The COMPONENT relocated into its claiming extension (cinatra#1625): the
      // binding is present in the generated component map, so it registers as
      // the ExtensionFieldRenderer wrapper (which lazy-loads the extension
      // module and floors on any degrade) — NOT a host KIND component. The id +
      // priority are unchanged, so stored/in-flight runs still resolve the SAME
      // binding.
      const entry = resolveWith(id);
      expect(entry, id).toBeTruthy();
      expect(entry!.priority, id).toBe(priority);
      const resolved = entry!.renderer as ComponentType & { displayName?: string };
      expect(resolved.displayName).toBe(`ExtensionFieldRenderer(${id})`);
    },
  );

  // cinatra#3650 / #4150: the WordPress publish pack at this pin declares no
  // field renderer (the host's review card, then its publish card, replace its
  // draft-confirm screen), so the bundled tree carries no binding for the old
  // id. The KIND stays in the host's vocabulary: a workspace that still has an
  // older version of the pack installed at runtime keeps its binding, so a run
  // parked on that screen keeps the host's schema floor with its Continue (the
  // runtime-path case below).
  it("the WordPress draft-confirm id has no bundled binding at this pin, and its kind stays", () => {
    const id = "@cinatra-ai/blog-wordpress-publish-agent:draft-confirm";
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === id)).toBe(false);
    expect(resolveWith(id), id).toBeNull();
    expect(KNOWN_FIELD_RENDERER_KINDS).toContain("wordpress-draft-confirm");
    expect(knownFieldRendererKinds()).toContain("wordpress-draft-confirm");
  });

  // cinatra#4150: the LinkedIn publish pack at this pin declares no field
  // renderer either (the host's review card, then its publish card, replace its
  // draft-review screen), so the bundled tree carries no binding for the old
  // id. The KIND stays in the host's vocabulary for an older version of the
  // pack installed at runtime (the runtime-path case below).
  it("the LinkedIn draft-review id has no bundled binding at this pin, and its kind stays", () => {
    const id = LINKEDIN_DRAFT_REVIEW_ID;
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === id)).toBe(false);
    expect(resolveWith(id), id).toBeNull();
    expect(KNOWN_FIELD_RENDERER_KINDS).toContain("linkedin-draft-review");
    expect(knownFieldRendererKinds()).toContain("linkedin-draft-review");
  });

  // cinatra#5444: the follow-up agent at this pin declares no `:output`
  // binding (no step of its flow used it), so the bundled tree carries no
  // binding and no a2ui translator for that id.
  it("the follow-up agent's unused :output id has no bundled binding at this pin", () => {
    const id = "@cinatra-ai/email-follow-up-agent:output";
    expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === id)).toBe(false);
    expect(resolveWith(id), id).toBeNull();
  });

  // cinatra#3828: the email artifact package at c41b8292 ships no step screen and
  // the agents that named its screens declare no such binding any more (the list
  // step and the recipients review are declared choices; the send waits on the
  // publish card). Every id below was a bundled binding at the previous pin; each
  // is now in no bundled binding and resolves to no renderer. The KINDS stay in the
  // host's vocabulary for an older version of a pack installed at runtime (the
  // runtime-path cases below).
  const RETIRED_EMAIL_SCREEN_IDS = [
    "@cinatra-ai/email-outreach-agent:list-picker",
    "list-picker",
    "@cinatra-ai/email-outreach-agent:gmail-sender",
    "gmail-sender",
    "@cinatra-ai/email-follow-up-agent:follow-up-cadence",
    "@cinatra-ai/email-drafting-agent:follow-up-cadence",
    "follow-up-cadence",
    "@cinatra-ai/email-drafting-agent:email-drafts-review",
    "@cinatra-ai/email-follow-up-agent:email-drafts-review",
    "email-drafts-review",
    "@cinatra-ai/email-recipient-selection-agent:campaign-recipients-review",
    "@cinatra-ai/email-test-delivery-agent:input",
    "test-delivery-input",
    "@cinatra-ai/email-delivery-agent:output",
    "@cinatra-ai/email-delivery-agent:send-confirmation",
    "send-confirmation",
  ];

  it.each(RETIRED_EMAIL_SCREEN_IDS)(
    "the retired email step screen id %s has no bundled binding at this pin and resolves to NO custom entry",
    (id) => {
      expect(GENERATED_FIELD_RENDERER_BINDINGS.some((b) => b.id === id), id).toBe(false);
      expect(resolveWith(id, GMAIL_CONTEXT), id).toBeNull();
    },
  );

  it("the bundled bindings of the email agents are the recipient selection's `:output` only", () => {
    expect(
      GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => /^@cinatra-ai\/email-/.test(b.id)).map((b) => b.id),
    ).toEqual(GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.kind === "campaign-recipients-review").map((b) => b.id));
    // ... and that one is the recipient selection's result binding, which no step screen of the email packages replaces.
    expect(GENERATED_FIELD_RENDERER_BINDINGS.filter((b) => b.kind === "campaign-recipients-review")).toHaveLength(1);
  });

  it.each([
    "list-picker",
    "gmail-sender",
    "follow-up-cadence",
    "email-drafts-review",
    "campaign-recipients-review",
    "test-delivery-input",
    "send-confirmation",
  ])("the %s kind stays in the host's vocabulary", (kind) => {
    expect(KNOWN_FIELD_RENDERER_KINDS).toContain(kind);
    expect(knownFieldRendererKinds()).toContain(kind);
  });

  it("an older outreach pack installed at runtime keeps its list step on the host's list picker, mid-run, at priority 90", () => {
    // The declaration the pack shipped before this pin (version 0.1.10).
    const id = "@example-org/older-outreach-agent:list-picker";
    registerFieldRendererBindings([{ id, kind: "list-picker", priority: 90 }]);
    const entry = resolveWith(id);
    expect(entry?.renderer).toBe(ListPickerRenderer);
    expect(entry?.priority).toBe(90);
    // No manifest flag: the `:list-picker` suffix makes it mid-run, as before.
    expect(hasMidRunHitlBinding(id)).toBe(false);
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it("an older delivery pack installed at runtime keeps its send-confirmation gate on the floor, with its Continue and held mid-run", () => {
    // The declaration the pack shipped before this pin: the gate binding flagged
    // midRunHitl, so the renderer's mount-time onChange can never auto-approve a send.
    const id = "@example-org/older-delivery-agent:send-confirmation";
    registerFieldRendererBindings([{ id, kind: "send-confirmation", priority: 80, midRunHitl: true }]);
    const entry = resolveWith(id);
    expect(entry?.renderer).toBe(SchemaOnlyFloorRenderer);
    expect(entry?.drawsOwnSubmit).toBe(true);
    expect(entry?.priority).toBe(80);
    expect(hasMidRunHitlBinding(id)).toBe(true);
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it.each([
    ["follow-up-cadence", 90],
    ["email-drafts-review", 80],
    ["test-delivery-input", 80],
  ] as const)(
    "an older email pack installed at runtime keeps a %s step on its kind at priority %i",
    (kind, priority) => {
      const id = `@example-org/older-email-pack:${kind}`;
      registerFieldRendererBindings([{ id, kind, priority }]);
      const entry = resolveWith(id);
      expect(entry, id).toBeTruthy();
      expect(entry!.priority, id).toBe(priority);
    },
  );

  it("an older email pack's re-entrant gate bindings stay strictly mid-run when the pack flags them (no mount-time auto-approve)", () => {
    for (const kind of ["email-drafts-review", "campaign-recipients-review"]) {
      const id = `@example-org/older-email-pack:${kind}-gate`;
      registerFieldRendererBindings([{ id, kind, priority: 80, midRunHitl: true }]);
      expect(hasMidRunHitlBinding(id), id).toBe(true);
      expect(classifyMidRunHitl(id), id).toBe(true);
    }
  });

  it("a gmail-sender step of an older pack keeps its CONTEXT GATING (no gmail connection => no match)", () => {
    // The host-owned condition (makeGmailSenderCondition, now in
    // ./gmail-sender-condition) still gates on gmail connected + aliases, so with
    // no gmail the binding does not match and nothing else claims the id.
    const id = "@example-org/older-outreach-agent:gmail-sender";
    registerFieldRendererBindings([{ id, kind: "gmail-sender", priority: 100 }]);
    const gated = resolveWith(id, GMAIL_CONTEXT);
    expect(gated?.id).toBe(id);
    expect(gated?.priority).toBe(100);
    expect(resolveWith(id, EMPTY_CONTEXT)).toBeNull();
  });

  it("a sender field that names no renderer is claimed by none, whatever its name (cinatra#5849)", () => {
    for (const name of ["senderEmail", "from", "replyTo", "sender_address"]) {
      for (const schema of [{ type: "string" }, { type: "string", format: "email" }]) {
        expect(fieldRendererRegistry.resolve(name, schema, GMAIL_CONTEXT as never)?.id ?? null, name).toBeNull();
      }
    }
    // A field that names a binding of the sender kind gets it, whatever the field is called.
    const MADE_UP_SENDER = "@example-org/plinth-agent:sender";
    registerFieldRendererBindings([{ id: MADE_UP_SENDER, kind: "gmail-sender", priority: 100 }]);
    const named = { type: "string", "x-renderer": MADE_UP_SENDER };
    expect(fieldRendererRegistry.resolve("plinth", named, GMAIL_CONTEXT as never)?.id).toBe(MADE_UP_SENDER);
  });

  it("the campaign-recipients-review bare alias resolves to the host renderer through the recipient selection's `:output` binding", () => {
    // The kind is no longer pack-served: its one bundled binding is the agent's
    // `:output` result (a2ui translator `recipients-output`), which keeps the host
    // renderer at priority 80.
    const entry = resolveWith("campaign-recipients-review");
    expect(entry?.id).toBe("@cinatra-ai/email-recipient-selection-agent:output");
    expect(entry!.priority).toBe(80);
    expect(entry!.renderer).toBe(CampaignRecipientsReviewRenderer);
  });

  it("an unknown namespaced id resolves to NO custom entry (schema-fallback path)", () => {
    expect(resolveWith("@cinatra-ai/unknown-agent:whatever")).toBeNull();
  });

  it("the outreach agent's retired setup-form and call-to-action ids resolve to NO custom entry", () => {
    // No pinned pack declares a binding of the call-to-action kind any more,
    // so its bare alias resolves to nothing either.
    for (const id of [
      "@cinatra-ai/email-outreach-agent:setup-form",
      "@cinatra-ai/email-outreach-agent:cta",
      "cta",
    ]) {
      expect(resolveWith(id), id).toBeNull();
    }
  });

  it("cinatra#1796: every RETIRED reviewer/auditor binding resolves to NO custom entry", () => {
    // The retirement teardown deleted the reviewer-output dispatcher, the four
    // reviewer bindings that pointed at it, its legacy-scope alias, and the
    // auditor-review binding + kind. Ids are reassembled from parts so this
    // frozen parity table holds no live reference to a retired identity (the
    // same technique the retirement-identity gate uses on itself) — the
    // repo-wide exact-identity grep must stay at zero.
    const SCOPE = "@cinatra-ai/";
    const RETIRED_IDS = [
      `${SCOPE}${"reviewer"}-agent:output`,
      `${SCOPE}${"reviewer"}-agent:drafts-output`,
      `${SCOPE}${"reviewer"}-agent:followups-output`,
      `${SCOPE}${"reviewer"}-agent:contacts-output`,
      `${SCOPE}${"auditor"}-agent:review`,
      "@cinatra/email-reviewer-agent:output",
    ];
    for (const id of RETIRED_IDS) {
      expect(resolveWith(id), id).toBeNull();
    }
    // And the two kinds left the neutral vocabulary entirely.
    expect(KNOWN_FIELD_RENDERER_KINDS).not.toContain("reviewer-output");
    expect(KNOWN_FIELD_RENDERER_KINDS).not.toContain("auditor-review");
  });

  it("the DELETED ai-review-panel legacy alias resolves to NO custom entry (unresumable dead-end, not a schema floor)", () => {
    // cinatra#1625 S8/M3: the retired-scope `ai-review-panel` alias was
    // deleted (owner action-boundary ruling 2026-07-18). Neither the qualified
    // legacy id nor the bare unscoped alias resolves to a custom renderer now —
    // and neither is the `schema-field-fallback` id, so the HITL surface shows
    // "no renderer configured" (no floor, no Continue). Accepted under the
    // owner's backward-compat waiver.
    expect(resolveWith("@cinatra/email-reviewer-agent:ai-review-panel")).toBeNull();
    expect(resolveWith("ai-review-panel")).toBeNull();
  });
});

describe("the idea step's binding holds its Continue until a pick", () => {
  const IDEA_BINDING_ID = "@cinatra-ai/blog-pipeline-agent:idea-selection";

  it("the extension's renderer keeps the step's Continue held until a pick (cinatra#3035)", () => {
    const entry = resolveWith(IDEA_BINDING_ID);
    expect(entry).toBeTruthy();
    expect(entry!.holdsContinueUntilPicked).toBe(true);
  });
});

describe("mid-run HITL classification parity", () => {
  it.each([
    "@cinatra-ai/context-selection-agent:context-selector",
    // cinatra#3828: the drafts, follow-ups, recipients-review and send-confirmation
    // gate bindings the email artifact package declared left the bundled map (their
    // flows name no screen); an older pack installed at runtime that flags them
    // midRunHitl is asserted in the runtime-path cases above.
  ])("manifest-flagged strict id %s classifies as mid-run", (id) => {
    expect(hasMidRunHitlBinding(id)).toBe(true);
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it.each([
    "@cinatra-ai/email-drafting-agent:email-drafts-review",
    "@cinatra-ai/email-follow-up-agent:email-drafts-review",
    "@cinatra-ai/email-recipient-selection-agent:campaign-recipients-review",
    "@cinatra-ai/email-delivery-agent:send-confirmation",
  ])("the retired gate id %s carries no strict classification at this pin", (id) => {
    expect(hasMidRunHitlBinding(id)).toBe(false);
    expect(classifyMidRunHitl(id)).toBe(false);
  });

  it("non-flagged ids do NOT carry the strict classification", () => {
    expect(hasMidRunHitlBinding("@cinatra-ai/email-outreach-agent:cta")).toBe(false);
    expect(hasMidRunHitlBinding("@cinatra-ai/email-outreach-agent:setup-form")).toBe(false);
  });

  it("suffix fallbacks are preserved (endsWith :output et al.)", () => {
    expect(classifyMidRunHitl("@cinatra-ai/anything:output")).toBe(true);
    // The setup form step is found by its declared kind, not by the id's end (cinatra#5445).
    expect(classifyMidRunHitl("@cinatra-ai/anything:setup-form")).toBe(false);
    noteFieldRendererBindingKinds([{ id: "@example-org/intake-agent:intake", kind: "wayflow-setup-form" }]);
    expect(classifyMidRunHitl("@example-org/intake-agent:intake")).toBe(true);
    expect(classifyMidRunHitl("@cinatra-ai/anything:unrelated")).toBe(false);
  });
});

describe("setup form kind facts (cinatra#5445)", () => {
  it("every setup form kind is a core binding kind", () => {
    expect(SETUP_FORM_BINDING_KINDS.size).toBeGreaterThan(0);
    for (const kind of SETUP_FORM_BINDING_KINDS) {
      expect(KNOWN_FIELD_RENDERER_KINDS).toContain(kind);
    }
  });

  it("a build-time binding is a setup form exactly when its declared kind is one", () => {
    for (const b of GENERATED_FIELD_RENDERER_BINDINGS) {
      expect(hasSetupFormBinding(b.id)).toBe(SETUP_FORM_BINDING_KINDS.has(b.kind));
    }
  });

  it("a later declaration of an id replaces the earlier one", () => {
    noteFieldRendererBindingKinds([{ id: "@example-org/swap-agent:step", kind: "wayflow-setup-form" }]);
    expect(hasSetupFormBinding("@example-org/swap-agent:step")).toBe(true);
    noteFieldRendererBindingKinds([{ id: "@example-org/swap-agent:step", kind: "cta" }]);
    expect(hasSetupFormBinding("@example-org/swap-agent:step")).toBe(false);
  });
});

describe("kind vocabulary cannot drift", () => {
  it("host kind table keys == shared validator vocabulary", () => {
    expect([...knownFieldRendererKinds()]).toEqual([...KNOWN_FIELD_RENDERER_KINDS]);
  });

  it("every generated binding kind is a known kind (fail-closed generation held)", () => {
    for (const b of GENERATED_FIELD_RENDERER_BINDINGS) {
      expect(KNOWN_FIELD_RENDERER_KINDS, b.id).toContain(b.kind);
    }
  });

  it("the binding validator lists no translator names (cinatra#5849)", () => {
    expect(Object.keys(bindingKinds).filter((name) => /TRANSLATOR/.test(name))).toEqual([]);
  });

  it("the a2ui translator parity: the email :output gates carry their kinds", () => {
    const byId = new Map(GENERATED_FIELD_RENDERER_BINDINGS.map((b) => [b.id, b]));
    expect(byId.get("@cinatra-ai/email-recipient-selection-agent:output")?.a2uiTranslator).toBe("recipients-output");
    // The drafting agent's `:output` binding left its package (email-drafting-agent#61).
    expect(byId.has("@cinatra-ai/email-drafting-agent:output")).toBe(false);
    // The delivery agent's `:output` binding left with the email artifact package's pin
    // (cinatra#3828): its send waits on the publish card and no step names the binding.
    expect(byId.has("@cinatra-ai/email-delivery-agent:output")).toBe(false);
  });
});

describe("registerFieldRendererBindings (runtime path)", () => {
  it("an older LinkedIn publish pack installed at runtime keeps its draft-review step on the floor, with its Continue", () => {
    // The declaration the pack shipped before this pin (version 0.5.4).
    const id = LINKEDIN_DRAFT_REVIEW_ID;
    const { entries, errors } = validateFieldRendererDeclarations(LINKEDIN_PUBLISH_PACKAGE, [
      {
        id,
        kind: "linkedin-draft-review",
        priority: 90,
        midRunHitl: true,
        component: { entry: "./src/renderers/draft-review.tsx", propsApiVersion: 1 },
      },
    ]);
    expect(errors.join("\n")).toBe("");
    registerFieldRendererBindings(entries);
    const entry = resolveWith(id);
    expect(entry?.renderer).toBe(SchemaOnlyFloorRenderer);
    expect(entry?.drawsOwnSubmit).toBe(true);
    expect(hasMidRunHitlBinding(id)).toBe(true);
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it("an older WordPress publish pack installed at runtime keeps its draft-confirm step on the floor, with its Continue", () => {
    // The declaration the pack shipped before this pin (version 0.5.0).
    const id = "@cinatra-ai/blog-wordpress-publish-agent:draft-confirm";
    const { entries, errors } = validateFieldRendererDeclarations(
      "@cinatra-ai/blog-wordpress-publish-agent",
      [
        {
          id,
          kind: "wordpress-draft-confirm",
          priority: 90,
          midRunHitl: true,
          component: { entry: "./src/renderers/draft-confirm.tsx", propsApiVersion: 1 },
        },
      ],
    );
    expect(errors.join("\n")).toBe("");
    registerFieldRendererBindings(entries);
    const entry = resolveWith(id);
    expect(entry?.renderer).toBe(SchemaOnlyFloorRenderer);
    expect(entry?.drawsOwnSubmit).toBe(true);
    expect(hasMidRunHitlBinding(id)).toBe(true);
    expect(classifyMidRunHitl(id)).toBe(true);
  });

  it("registers a runtime binding idempotently and skips unknown kinds with a warning", () => {
    registerFieldRendererBindings([
      { id: "@cinatra-ai/future-agent:thing", kind: "cta", priority: 70 },
      { id: "@cinatra-ai/future-agent:unknown", kind: "no-such-kind", priority: 70 },
    ]);
    expect(resolveWith("@cinatra-ai/future-agent:thing")?.renderer).toBe(CtaRenderer);
    expect(resolveWith("@cinatra-ai/future-agent:unknown")).toBeNull();
    // replace-by-id idempotency
    registerFieldRendererBindings([
      { id: "@cinatra-ai/future-agent:thing", kind: "cta", priority: 70 },
    ]);
    expect(
      fieldRendererRegistry.list().filter((e) => e.id === "@cinatra-ai/future-agent:thing"),
    ).toHaveLength(1);
  });
});
