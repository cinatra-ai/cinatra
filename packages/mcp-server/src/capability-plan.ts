// ---------------------------------------------------------------------------
// REQUEST-SCOPED CAPABILITY PLAN (cinatra#2817 slice 1).
//
// THE PROBLEM THIS SOLVES. Before this module the runtime server decided
// admission from a NAME and nothing else, and the chat catalog answered the
// same question by reading a static list. Two surfaces, two inputs, and no
// structural reason they had to agree. Version- and declaration-bound admission
// (slice 2) cannot be built on a name: it needs the OWNING PACKAGE, the EXACT
// RESOLVED VERSION and the DECLARATION that the host actually reviewed, for the
// registration that is actually about to serve the call.
//
// SO: one request-scoped PLAN, produced BY the registration pass, and the
// server registers FROM it. Every registration that reaches the choke point
// becomes one `PlannedPrimitive` — normalized name, declared delegated-chat
// class, owning package, exact resolved package version, capability key,
// dispatch target — recorded IN REGISTRATION ORDER. The choke point then makes
// its decision about that planned entry, and the SDK registration is driven
// from the same entry. The outcome (registered / refused, and why) is recorded
// alongside, so `plan.servable` is by construction the set that actually
// registered, never a second replay's guess at it.
//
// WHAT "ONE SOURCE" MEANS HERE, precisely. The plan is a BY-PRODUCT of the one
// pass, not a second pass. `CapabilityPlanRecorder.record()` is called from
// inside `policedRegisterTool` before the decision, and
// `markRegistered`/`markRefused` from the two exits of that same call. Running
// the registration pass a second time against a recording sink would produce a
// plan that could disagree with the server for any caller-dependent
// registration (the S8 discovery union registers a caller-dependent tool set) —
// which is exactly the disagreement class this seam exists to end.
//
// DEPENDENCY-FREE, like the policy module it sits beside: imported by the
// runtime server, by app-layer wiring and by tests, so it must not reach for a
// DB or a Next dep.
// ---------------------------------------------------------------------------

import {
  normalizeDelegatedChatToolClass,
  isMarkedReadOnly,
  readDeclaredDelegatedChatClass,
  type DelegatedChatToolClass,
} from "./delegated-chat-tool-policy";
import {
  admissionRecordFor,
  type DelegatedChatAdmissionRecord,
} from "./delegated-chat-admission";

// ---------------------------------------------------------------------------
// THE HOST'S OWN PRIMITIVE IDENTITY.
//
// The two constants below and the declaration table under them used to be two
// sibling leaf modules (`host-primitive-identity` and
// `host-primitive-declarations`). They live HERE now, in the module that reads
// both, because the plan needs the table (a host-owned primitive's declaration
// comes FROM the host) and the table needs the identity, so the three were one
// unit split across three files purely to break the import cycle that split
// created. One file, no cycle, and one fewer module on every route that
// reaches the plan.
// ---------------------------------------------------------------------------

/** The package that owns core/bundled primitives. */
export const HOST_PRIMITIVE_OWNER_PACKAGE = "@cinatra-ai/host";

/**
 * The RELEASE version core/bundled primitives are planned and admitted against.
 *
 * Core primitives have no package version of their own — they ship with the
 * host — so admission needs a stated release identity to bind to. This constant
 * IS that identity: the migrated core admission records are written against
 * `(HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, name,
 * digest)`, and bumping it is a deliberate act that RE-REVIEWS the whole core
 * surface (every core record must be re-migrated at the new version, and the
 * old ones stop matching). It is deliberately not read from package.json: a
 * routine version bump must not silently invalidate — or silently carry
 * forward — a reviewed security decision.
 */
export const HOST_PRIMITIVE_RELEASE_VERSION = "2817.1.0";

// ---------------------------------------------------------------------------
// HOST-OWNED DECLARATIONS FOR CORE/BUNDLED PRIMITIVES (cinatra#2817 slice 2).
//
// WHAT THIS REPLACES. `delegated-chat-tool-policy.ts` carried an INTERIM table
// (#2771) that SYNTHESIZED a class for each legacy-allowlisted name so the
// owner's "a missing declaration is unexposed" ruling could be applied without
// emptying the catalog. That table was explicitly temporary and explicitly
// forbidden from becoming authorization by inheritance.
//
// THIS IS THE MIGRATION, not the inheritance. Core and bundled primitives ship
// with the host and have no package of their own to declare in, so the host
// declares FOR them — here, explicitly, in one reviewable literal, owned by
// `HOST_PRIMITIVE_OWNER_PACKAGE` at `HOST_PRIMITIVE_RELEASE_VERSION`. The class
// values were migrated from the interim table because that table recorded a
// real classification decision, and re-deriving them from scratch would have
// silently changed the production catalog — which the byte-for-byte invariant
// exists to prevent. What changes is their STATUS: they are no longer a shim
// consulted downstream of a name allowlist, they are the declaration a real
// admission record is written against and digested over.
//
// A DECLARATION IS STILL NOT AUTHORIZATION. Nothing here admits anything. Each
// entry becomes an admission record only through
// `coreDelegatedChatAdmissionRecords()`, and the evaluator requires the record
// AND the declaration to agree on the class before a primitive is reachable.
//
// ADDING AN ENTRY IS A SECURITY DECISION, exactly as adding a name to the old
// allowlist was. The difference is that an entry alone no longer suffices: the
// admission record must also exist, at this exact release version, with a
// digest over this exact declaration.
// ---------------------------------------------------------------------------

/**
 * The classification rule, carried forward verbatim from the migration source
 * so a reviewer can check an entry rather than trust it:
 *
 *   discovery  enumerates the CATALOG of things chat can then act on — screens,
 *              extensions, agents, connected accounts/instances, cube schemas.
 *              Answers "what exists / what can I use?".
 *   read       returns DATA about specific entities — rows, content, versions,
 *              metrics, history, and the read-only lifecycle renders.
 *   dispatch   hands work to an executor that runs under its own actor — agent
 *              runs and run control, artifact emission, proposals into a review
 *              workflow, per-site tool forwarding.
 */
const CORE_EXACT = {
  system_screen_lookup: "discovery",
  extensions_search: "discovery",
  artifact_extension_search: "discovery",
  artifact_extension_get: "discovery",
  artifact_authoring_emit: "dispatch",
  artifact_authoring_chain_get: "read",
  artifacts_get: "read",
  artifacts_list: "read",
  artifact_assertion_list: "read",
  artifact_assertion_get: "read",
  artifact_representation_list: "read",
  artifact_representation_get: "read",
  artifact_representation_latest: "read",
  artifact_review_gates_list: "read",
  artifact_review_gate_render: "read",
  verification_record_render: "read",
  schedule_proposal_render: "read",
  metric_cost_summary: "read",
  metric_cost_by_provider: "read",
  metric_cost_by_agent: "read",
  metric_cost_recent_events: "read",
  metric_cost_budget_get: "read",
  metric_cost_timeseries: "read",
  metric_usage_events: "read",
  metric_usage_summary: "read",
  // Dry-run only (no mutation, no audit row) — see ADMIN_REQUIRED_TOOLS in
  // packages/extensions/src/mcp/registry.ts.
  extensions_purge: "read",
  // THE ONE UNCOMFORTABLE ENTRY, recorded rather than smoothed over. This
  // primitive EXECUTES the destructive purge saga; it is in that package's
  // MUTATING_TOOLS and admin-gated there. None of the three chat-eligible
  // classes describes it honestly — the module header says chat must not reach
  // raw mutations at all, and this name only survives the destructive-verb
  // backstop because neither "purge" nor "execute" is a denied token.
  // Classified `dispatch` as the least-wrong fit (it hands a saga to an
  // executor). Whether it should be admitted AT ALL is a live question, carried
  // forward from #2771 unresolved: removing it here would change the production
  // catalog, which this migration's byte-for-byte invariant exists to prevent.
  extensions_purge_execute: "dispatch",
  agent_list: "discovery",
  agent_get: "read",
  agent_run: "dispatch",
  agent_run_get: "read",
  agent_run_list: "read",
  agent_run_messages_list: "read",
  agent_registry_list: "discovery",
  agent_version_list: "read",
  agent_version_get: "read",
  agent_version_diff: "read",
  skills_catalog_list: "discovery",
  skills_library_list: "discovery",
  skills_installed_get: "read",
  skills_installed_list: "read",
  skills_installed_resolve_for_agent: "read",
  skills_personal_list: "read",
  skills_personal_list_for_agent: "read",
  skills_personal_get: "read",
  objects_list: "read",
  objects_get: "read",
  crm_list_search: "read",
  crm_list_get: "read",
  crm_list_members_get: "read",
  crm_account_search: "read",
  crm_account_get: "read",
  crm_contact_search: "read",
  crm_contact_get: "read",
  crm_contact_find_by_email: "read",
  projects_list: "read",
  projects_get: "read",
  campaigns_list: "read",
  campaigns_get: "read",
  email_outreach_campaign_list: "read",
  email_outreach_campaign_get: "read",
  media_feeds_list: "discovery",
  // THE ADMISSION RATIONALE, carried forward with the entry (it used to sit
  // beside this name in the deleted allowlist). Safe on the
  // injection-hardened perimeter for three reasons:
  //
  //   1. FIELD ALLOWLIST. The result is a fixed, snapshot-tested projection —
  //      connector key, display name, authorized-connection presence, the
  //      POST-AUTHORIZATION connection ids, and the catalog's MCP
  //      primitive-name prefixes (build-time catalog data, no actor state, no
  //      grant). Never a credential, token, secret ref, owner identity,
  //      organization id, or the raw Nango connection identifier (the
  //      token-vault address). The projector is the only constructor of a
  //      result row and a field-allowlist test fails on any added field, so
  //      widening the model-facing surface cannot happen silently
  //      (src/lib/connector-inventory.server.ts).
  //   2. NO SCOPE OR ACTOR INPUT. The schema is empty and strict; identity
  //      comes from the trusted MCP request frame. A prompt-injected LLM has
  //      nothing to ask another tenant's inventory WITH.
  //   3. PER-ROW AUTHORIZATION, NOT ID SECRECY. The underlying reader returns
  //      the whole org's live connection rows (fine for the page's aggregate
  //      math, a leak if serialized), so every row passes the canonical
  //      per-connection `use` gate before it can be emitted.
  connector_inventory_list: "discovery",
  gmail_aliases_list: "discovery",
  linkedin_accounts_list: "discovery",
  drupal_instances_list: "discovery",
  // The governed-invoker pair (#2022 S7 PR-delta): one enumerates a site's
  // forwardable tools, the other forwards one call to the site. The only
  // admitted names with mutation reach, compensated by the S5
  // destructive-confirmation hook and the per-instance tool-policy floor — see
  // the module header of `delegated-chat-tool-policy.ts`.
  wordpress_site_tools_list: "discovery",
  wordpress_site_tool_call: "dispatch",
  dashboards_list: "read",
  dashboards_get: "read",
  dashboards_cube_discover: "discovery",
  dashboards_cube_validate: "read",
  dashboards_cube_load: "read",
  dashboards_cube_chart: "read",

  // The assistant add flow for appointment schedules (cinatra#2368 acceptance
  // item 3). The tool is registered by its connector's own MCP module
  // (cinatra#4527; before that by a core bridge). A manifest-discovered
  // connector module registers on the host's registration pass WITHOUT a
  // provenance stamp, so the planner reads the primitive as host-owned and
  // takes its class from THIS table, the same as `gmail_aliases_list` and
  // `linkedin_accounts_list` above. Without this declaration the evaluator
  // refuses the tool as "undeclared" and the assistant is never offered it
  // (`appointment_schedule_list`, which has no line here, is not offered).
  // The host's capability read `appointment_schedules_list` (cinatra#5291) has
  // no line here either, on purpose: an agent run's step that declares it gets
  // it, and the chat is not offered it.
  //
  // `dispatch` is the honest class of the three on offer: the primitive hands
  // work to a path that runs under the invoking person's OWN Google
  // credential — it resolves a FRESH account-scoped calendar list and refuses
  // a calendarId absent from it — and then persists per-user state, rather
  // than returning data (`read`) or enumerating a catalog (`discovery`).
  //
  // It belongs in CORE_EXACT, not the override literal: `add` is not a denied
  // verb token, so this name needs no bypass of the destructive-verb backstop.
  // Neither the calendar name nor the user id is ever taken from agent input.
  appointment_schedule_add: "dispatch",

  // The proposal tools of artifact types and skill packages (cinatra#6304), the
  // two-kind counterpart of the agent road's `agent_creation_request_*` (same
  // classes). propose/edit store a proposal in an isolated store for an
  // administrator's later approval and publish nothing (no instant grant, so
  // no outward effect: each registration states `outward: "none"`); list/get
  // read own proposals. In CORE_EXACT, not the override literal: no name
  // carries a denied verb token.
  artifact_creation_request_propose: "dispatch",
  artifact_creation_request_edit: "dispatch",
  artifact_creation_request_list: "read",
  artifact_creation_request_get: "read",
  skill_creation_request_propose: "dispatch",
  skill_creation_request_edit: "dispatch",
  skill_creation_request_list: "read",
  skill_creation_request_get: "read",
} as const;

const CORE_PROPOSAL_OVERRIDE = {
  dashboards_create: "dispatch",
  dashboards_update: "dispatch",
  agent_run_stop: "dispatch",
  agent_creation_request_propose: "dispatch",
  agent_creation_request_edit: "dispatch",
  agent_creation_request_list: "read",
  agent_creation_request_get: "read",
  // cinatra#2932 (lifecycle-b W5a, merged in from main as cinatra#2988) — the
  // LENT ACTION.
  //
  // RE-DERIVED, NOT INHERITED. Main added this name to the INTERIM declaration
  // shim in `delegated-chat-tool-policy.ts`. This branch DELETED that shim,
  // which is the obligation the shim's own header set for #2817: "the classes
  // must be RE-DERIVED from what registrations actually declare, never
  // inherited from here". So the class is restated here, at the host's real
  // declaration table, where it becomes a release-versioned admission record
  // bound to `(owner, version, name, digest(declaration))` rather than a name
  // on a list. Without it the merge would silently WITHDRAW a feature main has
  // already shipped: the primitive stays on the widget perimeter and falls off
  // chat, which is the parity break `lifecycle-no-decide-primitives` catches.
  //
  // `dispatch` is the honest class of the three on offer: the primitive hands
  // work to a path that runs under its OWN actor — the person's own credential,
  // resolved live — rather than returning data (`read`) or enumerating a
  // catalog (`discovery`). It sits in the OVERRIDE literal, not `CORE_EXACT`,
  // because the name carries `decide` and must pass the destructive-verb
  // backstop by the separately-audited mechanism.
  //
  // ADMISSION IS STILL NOT PERMISSION. The handler refuses unless the request
  // frame carries a server-minted, signed, SINGLE-USE grant naming the person,
  // the message, the one bound card and the one control.
  lifecycle_bound_card_decide: "dispatch",
  // cinatra#2934 (lifecycle-b W5c) — THE FILL, re-derived here for the same
  // reason its sibling above is: the interim declaration shim this branch was
  // written against has been deleted, and its header's own obligation was that
  // the classes be RE-DERIVED at the host's real declaration table rather than
  // inherited from a list. Without this line the primitive would be admitted by
  // name and carry no declaration at all, which the ordered decision reads as
  // "unexposed" — the feature would be silently withdrawn from chat while it
  // stayed on the widget perimeter, the parity break
  // `lifecycle-no-decide-primitives` catches.
  //
  // `dispatch` for the same reason, and with LESS authority than any other
  // member: the fill resolves nothing — it places values in the fields of the
  // one screen the person's own message was bound to and submits nothing. It
  // sits in the OVERRIDE literal because it is admitted beside the lent action
  // it belongs to, and admission is still not permission: the handler refuses
  // unless the frame carries a verified grant naming the person, the
  // organization and that card.
  lifecycle_bound_screen_fill: "dispatch",
} as const;
/**
 * Every core/bundled primitive the host declares for, and the class it declares.
 *
 * The two source literals stay SEPARATE above and are merged only here, for the
 * same reason the interim tables did: the proposal-override members are
 * admitted past the destructive-verb backstop by a separately audited
 * mechanism, and folding them into one object would erase the structural signal
 * that says so — a reviewer diffing the core set against its class table would
 * silently pick up eight names that are not in it.
 */
export const HOST_PRIMITIVE_DECLARATIONS: Readonly<Record<string, DelegatedChatToolClass>> =
  Object.freeze({ ...CORE_EXACT, ...CORE_PROPOSAL_OVERRIDE });

/** The class the host declares for a core/bundled primitive, if it declares one. */
export function hostDeclaredDelegatedChatClass(
  name: string,
): DelegatedChatToolClass | undefined {
  return HOST_PRIMITIVE_DECLARATIONS[name.toLowerCase()];
}

/**
 * The RELEASE-VERSIONED admission records the migration writes for the core
 * surface.
 *
 * Each is bound to `(HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION,
 * name, digest(declaration))`, so it authorizes this release's core primitive
 * and nothing else: not a different version of the host, not an extension that
 * registers the same name, and not the same primitive after its declared class
 * changes.
 *
 * A `"none"` declaration would be a core primitive DECLINING chat; it produces
 * no record, because an admission that approves nothing is a contradiction and
 * the absence of a record is already the refusal.
 */
export function coreDelegatedChatAdmissionRecords(options?: {
  reviewedAt?: string;
  reviewedMint?: string;
}): DelegatedChatAdmissionRecord[] {
  const records: DelegatedChatAdmissionRecord[] = [];
  for (const [name, declaredClass] of Object.entries(HOST_PRIMITIVE_DECLARATIONS)) {
    if (declaredClass === "none") continue;
    records.push(
      admissionRecordFor(
        {
          ownerPackage: HOST_PRIMITIVE_OWNER_PACKAGE,
          resolvedVersion: HOST_PRIMITIVE_RELEASE_VERSION,
          primitiveName: name,
          declaredClass,
        },
        options,
      ),
    );
  }
  return records;
}


/**
 * The registration-config key the host uses to stamp a primitive's PROVENANCE
 * onto the registration that carries it.
 *
 * HOST-OWNED, never author-supplied in any meaningful sense. The two paths that
 * reach `registerTool` with a non-host owner both go through host code that
 * stamps this: the extension replay in `@/lib/mcp-server` (which knows the
 * resolved package + version from the discovery plan) and the self-primitive
 * capture that mirrors it. A connector CAN write this key onto its own config —
 * and that is exactly why the stamped values are never trusted as authorization
 * on their own: they are the LOOKUP KEY into host-owned admission state
 * (slice 2), and a self-asserted owner/version simply fails to match any
 * reviewed record, which denies.
 */
export const PRIMITIVE_PROVENANCE_KEY = "cinatraPrimitive";

/**
 * WHERE a planned primitive's call actually goes. Slice 3's evaluator resolves
 * the caller's ACTUAL default/retained version from this, so a same-name
 * admission belonging to another owner or another version cannot authorize the
 * call that is really about to run.
 */
export type PrimitiveDispatchTarget = {
  /**
   * `host` — a core/bundled module registration (platform module or
   * manifest-discovered connector module).
   * `extension-default` — the DEFAULT version of an installed extension's tool.
   * `extension-versioned` — a RETAINED, version-pinned tool served only to a
   * caller whose edge pins that exact version.
   */
  readonly kind: "host" | "extension-default" | "extension-versioned";
  readonly packageName: string;
  readonly version: string;
  /** The primitive name the dispatch resolves against (normalized). */
  readonly name: string;
  /**
   * cinatra#3745: the loaded identity of the very registration the dispatch
   * invokes (its install id and digest, as the host's loader minted it), taken
   * from the same registry entry as the handler. Carried by reference and never
   * read here (the host's outward run action reads it, and accepts only the
   * minted, current object). Absent for a registration the loader stamped no
   * identity for.
   */
  readonly loadedIdentity?: object;
  /**
   * cinatra#3745: the registration object (the registry or retained entry)
   * whose declaration was planned and whose handler the host's pinned
   * dispatch invokes, carried by reference so the dispatch never looks the
   * registration up again by name and version. Never read here.
   */
  readonly registration?: object;
};

/** Why a registration could not be given a trustworthy identity. */
export type PrimitiveIdentityFailure =
  /** The provenance stamp is present but unreadable (throwing getter / Proxy). */
  | "provenance_unreadable"
  /** The provenance stamp is present but structurally invalid. */
  | "provenance_malformed"
  /**
   * The provenance stamp names the HOST package as its owner. Only a
   * STAMP-LESS registration is host-owned; a stamped one that claims
   * `@cinatra-ai/host` is claiming an identity the host reserves for
   * itself, so the plan refuses it outright instead of relying on the
   * release-version and collision-skip rules to make it unreachable.
   */
  | "host_owner_claimed";

/**
 * What a registration states about acting outward (cinatra#4515):
 *
 * - `"acts-outward"`: it declares that the tool acts outward, or it carries an
 *   `outward` value the host cannot read. `declaredOutward` is then not null;
 * - `"none"`: it states, with the exact value `outward: "none"`, that the tool
 *   does not act outward;
 * - `"unstated"`: it states nothing.
 *
 * The run boundary holds a tool by `declaredOutward`, which is null for the
 * last two, so today both are decided by the boundary's other rules. They are
 * told apart here so that a rule about silence can never reach a tool whose
 * author answered the question.
 */
export type PlannedOutwardStatement = "acts-outward" | "none" | "unstated";

/**
 * A registration's outward declaration as the plan carries it: the tool acts
 * outward on a person's behalf, and `subject` names the two input fields that
 * carry the stored item the call acts on and its revision, or is `null`.
 */
export type PlannedOutwardDeclaration = {
  /**
   * The two input fields that carry the item the tool acts on and its revision;
   * `null` when the tool declares no subject (absent or null `outward.subject`);
   * `MALFORMED_OUTWARD_SUBJECT` when a subject is present but cannot be read as
   * those two fields (cinatra#3745: such a tool is never bound to a decision
   * alone, so its outward run call is refused).
   */
  readonly subject:
    | { readonly artifactId: string; readonly representationRevisionId: string }
    | typeof MALFORMED_OUTWARD_SUBJECT
    | null;
  /**
   * cinatra#4860: present only beside a readable subject, when the tool declares
   * that the HOST fills its arguments from the released publish decision. The
   * call then carries only the two subject fields, and the item must be one the
   * card's island drew (a revision this run made, in its organization).
   *
   * Limits, stated as they are today:
   * - The binding holds on a RUN FRAME only. A call outside a run is not
   *   prepared at all (as for every outward tool today), so it is neither
   *   filled nor refused by this declaration.
   * - The fixed-step road (the agents passthrough route) does not fill a bound
   *   call. A registered tool reaches that road only by its `passthroughStep`
   *   declaration, and one that also declares `bind` is refused there
   *   (cinatra#3745). The route's own fixed tools are core handlers and
   *   connectors' `create*PrimitiveHandlers` factories; a bound tool's
   *   connector must not export a handler of the same name there.
   * Note for tool authors: the tool server checks a call against the tool's
   * input schema BEFORE the host fills it, so a bound tool's schema must not
   * make a bound argument required (declare only the two subject fields).
   */
  readonly bind?: PlannedOutwardBind;
};

/**
 * One bound source: a publish row the card draws, named by the row's input. A
 * source without `field` is a text row's value. A source with `field` is that
 * column of a list row and must name its `key`: the record's field that holds
 * the item's artifact id. The host takes the record at the item's position in
 * the decision's artifacts row AND refuses unless that record's `key` value is
 * the item's artifact id: same position and matching key, never a search, so a
 * shifted list is refused and never paired again silently. Pairing by position
 * alone is never available. The key field need not be a drawn column; the
 * value's `field` must be.
 */
export type PlannedOutwardRowSource =
  | { readonly input: string; readonly field?: never; readonly key?: never }
  | { readonly input: string; readonly field: string; readonly key: string };

export const OUTWARD_BELONGS_TO_ARGUMENT = "belongsTo";

/**
 * What the host fills (cinatra#4860): `fromRow` maps a tool argument to the
 * drawn row it is taken from; `revisionText` names the tool argument that
 * receives the text of the item's pinned revision (null: none).
 *
 * `belongsTo` is only a reference to what the call belongs to. It must never
 * change what is sent or to whom. The host stores it with the decision when
 * the run stops, before the person decides. The approver does not see it on
 * the card. The fixed argument name keeps a connector from declaring a
 * recipient, subject or text as undrawn without core needing a list of names.
 * Connector code could still misuse the value. Reviewers must check for that.
 */
export type PlannedOutwardBind = {
  readonly fromRow: Readonly<Record<string, PlannedOutwardRowSource>>;
  readonly revisionText: string | null;
  readonly belongsTo?: { readonly input: string };
};

/**
 * How the chat shows a call of a tool as a step, as the plan carries it
 * (cinatra#5102): the label of a completed call (`null`: none stated) and
 * whether a call gets no step (`null`: not stated). Presentation only; nothing
 * that decides admission or what the model sees reads it.
 */
export type PlannedChatStep = {
  readonly label: string | null;
  readonly hidden: boolean | null;
};

/** The longest chat step label the plan carries. */
const CHAT_STEP_LABEL_MAX = 120;

/** The most arguments a bind may fill, and the longest name or input it may hold. */
const OUTWARD_BIND_MAX_ARGUMENTS = 16;
const OUTWARD_BIND_MAX_NAME = 256;
/** Argument names a bind may never fill: they name an object's prototype machinery. */
const OUTWARD_BIND_RESERVED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** The planned subject of an `outward` declaration whose subject is present but unreadable. */
export const MALFORMED_OUTWARD_SUBJECT = "malformed" as const;

/**
 * One planned primitive: everything an admission decision needs about ONE
 * registration, resolved once, at the moment the registration happened.
 */
export type PlannedPrimitive = {
  /** Lower-cased name — the form every policy and admission lookup keys on. */
  readonly name: string;
  /** The name exactly as registered, so the SDK registration is byte-faithful. */
  readonly registeredName: string;
  /** 0-based position in REGISTRATION ORDER. */
  readonly order: number;
  /**
   * The delegated-chat class this registration DECLARED, or `undefined` for a
   * registration that declared nothing. Read with the same total reader the
   * declaration choke point uses, so a hostile accessor lands on `"none"` here
   * exactly as it does there.
   */
  readonly declaredClass: DelegatedChatToolClass | undefined;
  /**
   * True when the registration declared something the host could NOT read as a
   * class (an unknown value, a wrong type, a throwing accessor).
   *
   * `declaredClass` already normalizes all of those to `"none"` — fail-closed
   * in the narrowing direction — so this changes no decision. It exists so the
   * REFUSAL can say "malformed declaration" instead of "declines chat", which
   * are the same outcome and completely different bugs to an author staring at
   * a primitive that will not appear.
   */
  readonly declarationMalformed: boolean;
  /**
   * What this registration declared with `outward` (cinatra#3745): `null` when
   * it declared nothing or states that its tool does not act outward (which of
   * the two: `outwardStatement`), otherwise the tool acts outward on a person's
   * behalf. Read once, with `readOutwardStatement`, when the registration
   * happened; the tool server's boundary reads it from this entry.
   */
  readonly declaredOutward: PlannedOutwardDeclaration | null;
  /**
   * Which of the three states the same single reading of `outward` found
   * (cinatra#4515). `"acts-outward"` exactly when `declaredOutward` is not null.
   */
  readonly outwardStatement: PlannedOutwardStatement;
  /** True only when isMarkedReadOnly confirms a read and the tool does not state
   * that it acts outward. A missing or unclear marking counts as a write. */
  readonly onlyReads: boolean;
  /**
   * What this registration declared with `passthroughStep` (cinatra#3745), read
   * once with `readDeclaredPassthroughStep` when the registration happened.
   * Absent or `null`: no flow step may call the tool without a model.
   */
  readonly declaredPassthroughStep?: PlannedPassthroughStep | null;
  /**
   * What this registration declared with `chatStep` (cinatra#5102), read once
   * with `readDeclaredChatStep` when the registration happened. Absent or
   * `null`: it declared nothing readable, and the chat keeps its own
   * presentation for the tool.
   */
  readonly declaredChatStep?: PlannedChatStep | null;
  /** The package that owns the primitive. `null` when identity failed. */
  readonly ownerPackage: string | null;
  /** The EXACT resolved package version. `null` when identity failed. */
  readonly resolvedVersion: string | null;
  /** The capability whose availability gates this primitive, if any. */
  readonly capabilityKey: string | null;
  /** Where the call goes. `null` when identity failed. */
  readonly dispatchTarget: PrimitiveDispatchTarget | null;
  /**
   * Set when the identity could not be resolved. An entry carrying this can
   * never be admitted — slice 3's evaluator denies on it authoritatively rather
   * than falling back to a host identity, which would let an unreadable stamp
   * inherit the host's admissions.
   */
  readonly identityFailure: PrimitiveIdentityFailure | null;
  /** True for a host built-in the runtime server registers itself. */
  readonly reserved: boolean;
};

/** What the choke point did with one planned entry. */
export type PrimitiveRegistrationOutcome = {
  readonly planned: PlannedPrimitive;
  /** True iff `registerTool` accepted it into the live server. */
  readonly registered: boolean;
  /** Machine-readable refusal label; absent when registered. */
  readonly reason?: string;
};

/** The finished plan for ONE request-scoped registration pass. */
export type CapabilityPlan = {
  /** Every planned primitive, in REGISTRATION ORDER. */
  readonly entries: readonly PlannedPrimitive[];
  /** One outcome per entry, same order. */
  readonly outcomes: readonly PrimitiveRegistrationOutcome[];
  /** Exactly the entries that ACTUALLY registered — the servable subset. */
  readonly servable: readonly PlannedPrimitive[];
};

/** The raw provenance stamp shape. */
export type PrimitiveProvenance = {
  readonly ownerPackage: string;
  readonly resolvedVersion: string;
  readonly capabilityKey?: string | null;
  readonly dispatchTarget?: PrimitiveDispatchTarget;
};

export type PrimitiveProvenanceRead =
  /** No stamp at all — a core/bundled host registration. */
  | { readonly kind: "absent" }
  | { readonly kind: "resolved"; readonly provenance: PrimitiveProvenance }
  | { readonly kind: "failed"; readonly failure: PrimitiveIdentityFailure };

const DISPATCH_KINDS: ReadonlySet<string> = new Set([
  "host",
  "extension-default",
  "extension-versioned",
]);

function readGuarded(source: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: (source as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

/**
 * Is the property PRESENT on the config at all?
 *
 * Distinguishing presence from an `undefined` value is load-bearing, not
 * pedantry: an ABSENT stamp means "core/bundled" and inherits the HOST identity
 * (and, from slice 2, the host's admission records), whereas a PRESENT stamp
 * that is `null`/`undefined`/a scalar is a broken one and must deny. Reading
 * the value alone cannot tell those apart. Guarded, because `in` runs a Proxy's
 * `has` trap and `hasOwnProperty` can be shadowed.
 */
function isPropertyPresent(source: object, key: string): boolean | "unreadable" {
  try {
    return Object.prototype.hasOwnProperty.call(source, key) || key in source;
  } catch {
    return "unreadable";
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Read the provenance stamp off a registration config.
 *
 * TOTAL, and fail-closed in the same direction as
 * `readDeclaredDelegatedChatClass`: a config is an arbitrary object supplied by
 * a connector, so every property read is guarded. An escaping throw here would
 * propagate out of the per-request capability build and take the whole request
 * down rather than refuse one name.
 *
 * THE THREE OUTCOMES ARE DISTINCT ON PURPOSE:
 *  - `absent`   nothing stamped → a core/bundled host registration. The caller
 *               supplies the host identity. This is the ONLY case that inherits
 *               an identity it did not state.
 *  - `resolved` a well-formed stamp → that exact owner/version is the identity.
 *  - `failed`   a stamp that is PRESENT and unreadable or structurally invalid.
 *               NEVER re-read as `absent`: doing so would let a broken (or
 *               hostile) stamp inherit the HOST's identity and, with it, the
 *               host's admission records. It denies instead.
 */
export function readPrimitiveProvenance(config: unknown): PrimitiveProvenanceRead {
  if (typeof config !== "object" || config === null) return { kind: "absent" };
  const present = isPropertyPresent(config, PRIMITIVE_PROVENANCE_KEY);
  if (present === "unreadable") return { kind: "failed", failure: "provenance_unreadable" };
  if (!present) return { kind: "absent" };
  const raw = readGuarded(config, PRIMITIVE_PROVENANCE_KEY);
  if (!raw.ok) return { kind: "failed", failure: "provenance_unreadable" };
  const value = raw.value;
  // PRESENT but not an object — including an explicit `null` or `undefined`.
  // Never re-read as absent: that would hand a broken stamp the host identity.
  if (typeof value !== "object" || value === null) {
    return { kind: "failed", failure: "provenance_malformed" };
  }

  const owner = readGuarded(value, "ownerPackage");
  const version = readGuarded(value, "resolvedVersion");
  const capability = readGuarded(value, "capabilityKey");
  const target = readGuarded(value, "dispatchTarget");
  if (!owner.ok || !version.ok || !capability.ok || !target.ok) {
    return { kind: "failed", failure: "provenance_unreadable" };
  }
  if (!nonEmptyString(owner.value) || !nonEmptyString(version.value)) {
    return { kind: "failed", failure: "provenance_malformed" };
  }
  if (capability.value !== undefined && capability.value !== null && typeof capability.value !== "string") {
    return { kind: "failed", failure: "provenance_malformed" };
  }

  let dispatchTarget: PrimitiveDispatchTarget | undefined;
  if (target.value !== undefined && target.value !== null) {
    if (typeof target.value !== "object") {
      return { kind: "failed", failure: "provenance_malformed" };
    }
    const kind = readGuarded(target.value, "kind");
    const pkg = readGuarded(target.value, "packageName");
    const ver = readGuarded(target.value, "version");
    const nm = readGuarded(target.value, "name");
    const loaded = readGuarded(target.value, "loadedIdentity");
    const reg = readGuarded(target.value, "registration");
    if (!kind.ok || !pkg.ok || !ver.ok || !nm.ok || !loaded.ok || !reg.ok) {
      return { kind: "failed", failure: "provenance_unreadable" };
    }
    if (
      typeof kind.value !== "string" ||
      !DISPATCH_KINDS.has(kind.value) ||
      !nonEmptyString(pkg.value) ||
      !nonEmptyString(ver.value) ||
      !nonEmptyString(nm.value) ||
      (loaded.value !== undefined && loaded.value !== null && typeof loaded.value !== "object") ||
      (reg.value !== undefined && reg.value !== null && typeof reg.value !== "object")
    ) {
      return { kind: "failed", failure: "provenance_malformed" };
    }
    dispatchTarget = {
      kind: kind.value as PrimitiveDispatchTarget["kind"],
      packageName: pkg.value,
      version: ver.value,
      name: nm.value.toLowerCase(),
      ...(typeof loaded.value === "object" && loaded.value !== null ? { loadedIdentity: loaded.value } : {}),
      ...(typeof reg.value === "object" && reg.value !== null ? { registration: reg.value } : {}),
    };
  }

  return {
    kind: "resolved",
    provenance: {
      ownerPackage: owner.value,
      resolvedVersion: version.value,
      capabilityKey: typeof capability.value === "string" ? capability.value : null,
      ...(dispatchTarget ? { dispatchTarget } : {}),
    },
  };
}



/**
 * Did the registration declare a value the host could not read as a class?
 *
 * TOTAL and guarded, like every other read of a connector-supplied config. A
 * present value that is not one of the four classes — including one whose
 * accessor throws — is malformed. An ABSENT declaration is not malformed; it is
 * simply undeclared, which is a different refusal with a different fix.
 */
function readDeclarationIsMalformed(config: unknown): boolean {
  if (typeof config !== "object" || config === null) return false;
  let raw: unknown;
  try {
    raw = (config as { delegatedChat?: unknown }).delegatedChat;
  } catch {
    return true;
  }
  if (raw === undefined || raw === null) return false;
  return normalizeDelegatedChatToolClass(raw) === "none" && raw !== "none";
}

/**
 * Read a registration's `outward` field: what it states, and the declaration it
 * carries when it acts outward (cinatra#3745, cinatra#4515).
 *
 * TOTAL, and a declaration can only add a tool to what the host holds. A config
 * that is not an object, or an `outward` that is `undefined` or `null`, states
 * nothing. The exact string `"none"` states that the tool does not act outward.
 * Both carry no declaration (`null`). No other value reads as that statement: a
 * value that is nearly `"none"` (another case, a space, `false`) is a value the
 * host cannot read, and every such value acts outward. Every other primitive
 * `outward` (`true`, `false`, another string, a number) and a plain
 * object with no own key but `subject`, whose `subject` is `undefined` or
 * `null`, read as outward without a subject. A plain object whose `subject` is
 * a plain object naming two non-empty input fields reads as those two names,
 * copied. Every other present subject (a missing or empty name, a non-plain
 * object), a plain object with any other own key (a misspelt `subjects`,
 * `Subject` or `item`), a function or other non-plain object as `outward`, and
 * any accessor that throws read as outward with a malformed subject
 * (`MALFORMED_OUTWARD_SUBJECT`), never as no subject.
 * cinatra#4860: the one other key is `bind`, read only beside a readable
 * subject (`readDeclaredOutwardBind`); a `bind` without one, or one the reader
 * cannot read, is a malformed subject too. Any key this reader does not know
 * stays malformed, so a host that predates a key refuses the tool rather than
 * ignoring what the key asks for.
 * Each property is read once.
 */
export function readOutwardStatement(config: unknown): {
  readonly statement: PlannedOutwardStatement;
  readonly declaration: PlannedOutwardDeclaration | null;
} {
  if (typeof config !== "object" || config === null) return { statement: "unstated", declaration: null };
  let outward: unknown;
  try {
    outward = (config as { outward?: unknown }).outward;
  } catch {
    return { statement: "acts-outward", declaration: { subject: MALFORMED_OUTWARD_SUBJECT } };
  }
  if (outward === undefined || outward === null) return { statement: "unstated", declaration: null };
  if (outward === "none") return { statement: "none", declaration: null };
  return { statement: "acts-outward", declaration: readPresentOutward(outward) };
}

/**
 * The outward declaration of a registration, or `null` when it states nothing
 * or states that its tool does not act outward. See `readOutwardStatement`.
 */
export function readDeclaredOutward(config: unknown): PlannedOutwardDeclaration | null {
  return readOutwardStatement(config).declaration;
}

/** The declaration of a present `outward` value that does not state `"none"`. Total. */
function readPresentOutward(outward: unknown): PlannedOutwardDeclaration {
  if (typeof outward !== "object" && typeof outward !== "function") return { subject: null };
  try {
    if (!isPlainObject(outward)) return { subject: MALFORMED_OUTWARD_SUBJECT };
    const keys = Reflect.ownKeys(outward as object);
    if (keys.some((key) => key !== "subject" && key !== "bind")) {
      return { subject: MALFORMED_OUTWARD_SUBJECT };
    }
    const declaresBind = keys.includes("bind");
    const subject: unknown = (outward as { subject?: unknown }).subject;
    if (subject === undefined || subject === null) {
      return declaresBind ? { subject: MALFORMED_OUTWARD_SUBJECT } : { subject: null };
    }
    if (!isPlainObject(subject)) return { subject: MALFORMED_OUTWARD_SUBJECT };
    const artifactId: unknown = (subject as { artifactId?: unknown }).artifactId;
    const representationRevisionId: unknown = (subject as { representationRevisionId?: unknown })
      .representationRevisionId;
    if (!nonEmptyString(artifactId) || !nonEmptyString(representationRevisionId)) {
      return { subject: MALFORMED_OUTWARD_SUBJECT };
    }
    if (!declaresBind) return { subject: { artifactId, representationRevisionId } };
    const bind = readDeclaredOutwardBind((outward as { bind?: unknown }).bind, [artifactId, representationRevisionId]);
    if (bind === null) return { subject: MALFORMED_OUTWARD_SUBJECT };
    return { subject: { artifactId, representationRevisionId }, bind };
  } catch {
    return { subject: MALFORMED_OUTWARD_SUBJECT };
  }
}

/**
 * Which flow steps may call a tool without a model, through the agents
 * passthrough route (cinatra#3745). `"read"`: a verified step of the running
 * agent whose call names the tool. `"publishing"`: such a step that also is a
 * publishing step whose card a person released; each call uses one release up.
 */
export type PlannedPassthroughStep = "read" | "publishing";

/**
 * Read a registration's `passthroughStep` (cinatra#3745), or null when it
 * declares nothing. TOTAL, like `readDeclaredOutward`, but the other way round:
 * this declaration opens a road, so everything except the two exact values
 * (another value or type, a throwing accessor) declares nothing and the tool
 * stays closed on that road. The property is read once.
 */
export function readDeclaredPassthroughStep(config: unknown): PlannedPassthroughStep | null {
  if (typeof config !== "object" || config === null) return null;
  try {
    const step: unknown = (config as { passthroughStep?: unknown }).passthroughStep;
    return step === "read" || step === "publishing" ? step : null;
  } catch {
    return null;
  }
}

/**
 * Read a registration's `chatStep` (cinatra#5102), or null when it declares
 * nothing readable. `label` counts only as a non-empty string of at most
 * `CHAT_STEP_LABEL_MAX` characters after trimming; `hidden` only as a boolean.
 * A member of any other kind reads as not stated, and a field with no readable
 * member, a non-plain object or a throwing accessor reads as null. Each
 * property is read once. The result is a frozen copy.
 */
export function readDeclaredChatStep(config: unknown): PlannedChatStep | null {
  if (typeof config !== "object" || config === null) return null;
  try {
    const chatStep: unknown = (config as { chatStep?: unknown }).chatStep;
    if (!isPlainObject(chatStep)) return null;
    const rawLabel: unknown = (chatStep as { label?: unknown }).label;
    const rawHidden: unknown = (chatStep as { hidden?: unknown }).hidden;
    const trimmed = typeof rawLabel === "string" ? rawLabel.trim() : "";
    const label = trimmed.length > 0 && trimmed.length <= CHAT_STEP_LABEL_MAX ? trimmed : null;
    const hidden = typeof rawHidden === "boolean" ? rawHidden : null;
    if (label === null && hidden === null) return null;
    return Object.freeze({ label, hidden });
  } catch {
    return null;
  }
}

/**
 * Read an outward declaration's `bind` (cinatra#4860), or null when it cannot be
 * read. At least one argument must come from `fromRow` or `revisionText`,
 * even with `belongsTo`. `fromRow` is a plain object whose every own key is a tool
 * argument and whose every value is a plain object of exactly `{input}` (a text
 * row's value) or `{input, field, key}` (a list row's column, and the record
 * field that holds the item's artifact id): nothing else names a value the
 * publish card draws. A list source without `key` is unreadable, so pairing by
 * position alone is never declared; `key` is not `__proto__`, `constructor` or
 * `prototype`, and two sources over one input name the same key.
 * `revisionText` is one argument name. No argument is a subject field,
 * `__proto__`, `constructor` or `prototype`, or named twice. The result is a
 * frozen copy.
 */
function readDeclaredOutwardBind(value: unknown, subjectFields: readonly string[]): PlannedOutwardBind | null {
  const name = (v: unknown): v is string => nonEmptyString(v) && v.length <= OUTWARD_BIND_MAX_NAME;
  // An argument name that names an object's own machinery is never a tool argument.
  const argument = (v: unknown): v is string => name(v) && !OUTWARD_BIND_RESERVED_NAMES.has(v);
  if (!isPlainObject(value)) return null;
  const keys = Reflect.ownKeys(value as object);
  if (keys.some((key) => key !== "fromRow" && key !== "revisionText" && key !== OUTWARD_BELONGS_TO_ARGUMENT)) return null;
  const used = new Set<string>(subjectFields);
  let belongsTo: PlannedOutwardBind["belongsTo"];
  if (keys.includes(OUTWARD_BELONGS_TO_ARGUMENT)) {
    if (used.has(OUTWARD_BELONGS_TO_ARGUMENT)) return null;
    const member = Object.getOwnPropertyDescriptor(value, OUTWARD_BELONGS_TO_ARGUMENT);
    if (!member?.enumerable || !("value" in member)) return null;
    const source = member.value;
    if (!isPlainObject(source) || Reflect.ownKeys(source).length !== 1) return null;
    const input = Object.getOwnPropertyDescriptor(source, "input");
    if (!input?.enumerable || !("value" in input) || !name(input.value)) return null;
    belongsTo = Object.freeze({ input: input.value });
    used.add(OUTWARD_BELONGS_TO_ARGUMENT);
  }
  const fromRow: Record<string, PlannedOutwardRowSource> = Object.create(null);
  // The key each list source over an input names: all sources over one input name the same key.
  const keyOfInput = new Map<string, string>();
  if (keys.includes("fromRow")) {
    const map: unknown = (value as { fromRow?: unknown }).fromRow;
    if (!isPlainObject(map)) return null;
    const argumentNames = Reflect.ownKeys(map as object);
    if (argumentNames.length > OUTWARD_BIND_MAX_ARGUMENTS) return null;
    for (const argumentName of argumentNames) {
      if (!argument(argumentName) || used.has(argumentName)) return null;
      const descriptor = Object.getOwnPropertyDescriptor(map, argumentName);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return null;
      const source: unknown = descriptor.value;
      if (!isPlainObject(source)) return null;
      const sourceKeys = Reflect.ownKeys(source as object);
      const input: unknown = (source as { input?: unknown }).input;
      if (!name(input)) return null;
      if (sourceKeys.length === 1 && sourceKeys[0] === "input") {
        fromRow[argumentName] = Object.freeze({ input });
      } else if (sourceKeys.length === 3 && sourceKeys.includes("input") && sourceKeys.includes("field") &&
          sourceKeys.includes("key")) {
        const field: unknown = (source as { field?: unknown }).field;
        const key: unknown = (source as { key?: unknown }).key;
        if (!name(field) || !argument(key)) return null;
        const keyBefore = keyOfInput.get(input);
        if (keyBefore !== undefined && keyBefore !== key) return null;
        keyOfInput.set(input, key);
        fromRow[argumentName] = Object.freeze({ input, field, key });
      } else {
        return null;
      }
      used.add(argumentName);
    }
  }
  let revisionText: string | null = null;
  if (keys.includes("revisionText")) {
    const argumentName: unknown = (value as { revisionText?: unknown }).revisionText;
    if (!argument(argumentName) || used.has(argumentName)) return null;
    revisionText = argumentName;
  }
  if (Object.keys(fromRow).length === 0 && revisionText === null) return null;
  return Object.freeze({ fromRow: Object.freeze(fromRow), revisionText, ...(belongsTo && { belongsTo }) });
}

/** An object literal: its prototype is `Object.prototype` or `null`. */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The host identity a stamp-less (core/bundled) registration inherits. */
export type HostPrimitiveIdentity = {
  readonly packageName: string;
  /** The RELEASE version core/bundled primitives are admitted against. */
  readonly version: string;
};

export type PlanPrimitiveInput = {
  readonly name: string;
  readonly config: unknown;
  readonly order: number;
  readonly host: HostPrimitiveIdentity;
  readonly reserved?: boolean;
  /**
   * Resolves the capability key that gates a primitive, when the stamp does not
   * name one. Injected so this module stays free of the connector catalog.
   */
  readonly resolveCapabilityKey?: (name: string) => string | null | undefined;
};

/**
 * Turn one registration into one planned primitive. PURE — no I/O, no policy
 * decision. The decision is slice 3's evaluator, applied to what this returns.
 */
export function planPrimitiveRegistration(input: PlanPrimitiveInput): PlannedPrimitive {
  const normalized = input.name.toLowerCase();
  const registrationDeclaredClass = readDeclaredDelegatedChatClass(input.config);
  const declarationMalformed = readDeclarationIsMalformed(input.config);
  const { statement: outwardStatement, declaration: declaredOutward } = readOutwardStatement(input.config);
  const declaredPassthroughStep = readDeclaredPassthroughStep(input.config);
  const declaredChatStep = readDeclaredChatStep(input.config);
  const provenance = readPrimitiveProvenance(input.config);

  if (provenance.kind === "failed") {
    return {
      name: normalized,
      registeredName: input.name,
      order: input.order,
      declaredClass: registrationDeclaredClass,
      declarationMalformed,
      declaredOutward,
      outwardStatement,
      onlyReads: false,
      declaredPassthroughStep,
      declaredChatStep,
      ownerPackage: null,
      resolvedVersion: null,
      capabilityKey: null,
      dispatchTarget: null,
      identityFailure: provenance.failure,
      reserved: input.reserved === true,
    };
  }

  // THE HOST OWNER IS NOT CLAIMABLE. A stamped
  // registration reaching this line came through the extension registration
  // path, and the stamp's owner is the INSTALLED package's own name. The host
  // declaration table below is gated on that owner, and the migrated core
  // records are keyed on it, so a package that named itself `@cinatra-ai/host`
  // would be reaching for a host identity. It is not exploitable today (it
  // would also have to resolve to HOST_PRIMITIVE_RELEASE_VERSION, and core
  // names are collision-skipped before the replay), but "not exploitable
  // today" is an accident of two other rules. Refuse it structurally instead.
  if (
    provenance.kind === "resolved" &&
    provenance.provenance.ownerPackage === HOST_PRIMITIVE_OWNER_PACKAGE
  ) {
    return {
      name: normalized,
      registeredName: input.name,
      order: input.order,
      declaredClass: registrationDeclaredClass,
      declarationMalformed,
      declaredOutward,
      outwardStatement,
      onlyReads: false,
      declaredPassthroughStep,
      declaredChatStep,
      ownerPackage: null,
      resolvedVersion: null,
      capabilityKey: null,
      dispatchTarget: null,
      identityFailure: "host_owner_claimed",
      reserved: input.reserved === true,
    };
  }

  const ownerPackage =
    provenance.kind === "resolved" ? provenance.provenance.ownerPackage : input.host.packageName;
  const resolvedVersion =
    provenance.kind === "resolved" ? provenance.provenance.resolvedVersion : input.host.version;
  const stampedCapability =
    provenance.kind === "resolved" ? provenance.provenance.capabilityKey ?? null : null;
  const capabilityKey =
    stampedCapability ?? input.resolveCapabilityKey?.(normalized) ?? null;
  // THE DECLARATION IN FORCE. A registration that declares wins, in BOTH
  // directions — declaring `none` withdraws a primitive the host would have
  // declared for. A registration that declares NOTHING inherits the host's own
  // declaration, and ONLY when the host owns it.
  //
  // WHY THAT IS NOT THE DELETED INTERIM SHIM. The shim supplied a synthesized
  // class for any name a NAME ALLOWLIST admitted, downstream of the admission
  // decision. This is the opposite direction: core and bundled primitives have
  // no package of their own to declare in, so the host declares FOR them, in
  // one reviewable table, and that declaration is what gets digested and
  // reviewed like any other. It is gated on the OWNER, so an extension can
  // never reach it: an extension's registration is stamped by host code with
  // its own package name, and a stamp it wrote itself is either rejected as
  // malformed or names a package with no core records.
  const declaredClass =
    registrationDeclaredClass ??
    (ownerPackage === HOST_PRIMITIVE_OWNER_PACKAGE
      ? hostDeclaredDelegatedChatClass(normalized)
      : undefined);

  const dispatchTarget: PrimitiveDispatchTarget =
    (provenance.kind === "resolved" ? provenance.provenance.dispatchTarget : undefined) ?? {
      kind: "host",
      packageName: ownerPackage,
      version: resolvedVersion,
      name: normalized,
    };

  return {
    name: normalized,
    registeredName: input.name,
    order: input.order,
    declaredClass,
    declarationMalformed,
    declaredOutward,
    outwardStatement,
    onlyReads: isMarkedReadOnly(input.config) && outwardStatement !== "acts-outward",
    declaredPassthroughStep,
    declaredChatStep,
    ownerPackage,
    resolvedVersion,
    capabilityKey,
    dispatchTarget,
    identityFailure: null,
    reserved: input.reserved === true,
  };
}

/**
 * Records the plan AS the registration pass runs.
 *
 * Order is the recording order, which IS the registration order — the recorder
 * is driven from inside the one choke point every registration passes through.
 */
export class CapabilityPlanRecorder {
  private readonly entries: PlannedPrimitive[] = [];
  private readonly outcomes: PrimitiveRegistrationOutcome[] = [];
  private readonly host: HostPrimitiveIdentity;
  private readonly resolveCapabilityKey?: (name: string) => string | null | undefined;

  constructor(input: {
    host: HostPrimitiveIdentity;
    resolveCapabilityKey?: (name: string) => string | null | undefined;
  }) {
    this.host = input.host;
    this.resolveCapabilityKey = input.resolveCapabilityKey;
  }

  /** Plan one registration. Call ONCE per `registerTool` call, before deciding. */
  record(name: string, config: unknown, options?: { reserved?: boolean }): PlannedPrimitive {
    const planned = planPrimitiveRegistration({
      name,
      config,
      order: this.entries.length,
      host: this.host,
      reserved: options?.reserved === true,
      resolveCapabilityKey: this.resolveCapabilityKey,
    });
    this.entries.push(planned);
    return planned;
  }

  /** Record that `registerTool` accepted the entry into the live server. */
  markRegistered(planned: PlannedPrimitive): void {
    this.outcomes.push({ planned, registered: true });
  }

  /** Record that the entry was refused, and why. */
  markRefused(planned: PlannedPrimitive, reason: string): void {
    this.outcomes.push({ planned, registered: false, reason });
  }

  /** The finished, frozen plan. */
  plan(): CapabilityPlan {
    const outcomes = [...this.outcomes];
    return Object.freeze({
      entries: Object.freeze([...this.entries]),
      outcomes: Object.freeze(outcomes),
      servable: Object.freeze(outcomes.filter((o) => o.registered).map((o) => o.planned)),
    });
  }
}

/**
 * The primitive names a plan's servable entries were REGISTERED UNDER, sorted.
 *
 * `registeredName`, deliberately, NOT the normalized `name`. The registered
 * name is what the SDK holds, what `tools/list` advertises and what
 * `tools/call` resolves — so it is the only projection that can be compared
 * against the live server without lying. Projecting the normalized name instead
 * would collapse two case-distinct registrations into one entry and report a
 * catalog name the wire does not serve.
 *
 * @internal The tests compare a plan with the live server through this view.
 */
export function plannedServableNames(plan: CapabilityPlan): string[] {
  return [...plan.servable.map((entry) => entry.registeredName)].sort();
}

/**
 * The NORMALIZED names of a plan's servable entries, deduped and sorted — the
 * form every policy and admission lookup keys on. Use this for a set-membership
 * question about policy, never for a claim about what the wire serves.
 */
export function plannedServableNormalizedNames(plan: CapabilityPlan): string[] {
  return [...new Set(plan.servable.map((entry) => entry.name))].sort();
}

/**
 * Build the registration-config provenance stamp. The ONE place host code
 * writes the key, so the reader above and every writer stay in lockstep.
 */
export function primitiveProvenanceStamp(provenance: PrimitiveProvenance): Record<string, unknown> {
  return { [PRIMITIVE_PROVENANCE_KEY]: provenance };
}
