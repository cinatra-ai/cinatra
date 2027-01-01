// THE BORDER, PROVEN WITH AN EXTENSION CORE DOES NOT KNOW (cinatra#5057, stage 1).
//
// What works for a made-up extension works for any extension. This suite builds
// packages that occur nowhere in core — a connector, an agent, an artifact and a
// skill, in a scope of their own — signs them with a key it makes itself, and
// installs each through the host's run-time install road
// (`runHostExtensionInstallAndActivate`) with the PRODUCTION install-pipeline
// dependencies (`makeDefaultInstallPipelineDeps`): the real trust classifier,
// the real materializer, the real PRE-FINALIZE PROBE
// (`probeUpdateActivatableBeforeFinalize`: integrity re-verify, import and
// `register(ctx)` against the probe host context), the real provenance writer
// and lifecycle primitive, the real grant and journal hooks, the real in-process
// activation and the real trust-anchor resolver. Then it asks, per extension
// point, whether the package's contribution REACHES ITS CONSUMER IN CORE.
//
// THE POINTS (pass, or expected failure with its issue):
//   connector.mcp-tool-call         the real MCP server build (`registerAllCapabilities`)
//                                   serves the tool; a call under an MCP request context answers
//   connector.capability-consumer   `buildToolboxProviderTools` builds the made-up toolbox
//   connector.ui-action             `resolveExtensionUiAction` (the action route's resolveAction) answers
//   connector.jobs-worker           a person's action queues the connector's own job (`ctx.jobs.enqueue`);
//                                   the real dispatcher hands it to the worker the connector registered
//                                   (`ctx.jobs.registerWorker`), run as that person (cinatra#5075)
//   connector.schema-config-setup   the trusted runtime UI record (org member, workspace install)
//                                   drives the schema-config render decision
//   artifact.object-type-listed     the object-type registry lists the made-up type
//   artifact.renderer-resolution    the real effective identity + semantic dispatch pick the made-up renderer
//   artifact.representation-resolution   the product's reconcile pre-step + `resolveRepresentationDispatch`
//                                   return the made-up renderer for its own MIME type, nothing for a type
//                                   no renderer declares, and leave a system renderer's type with its owner
//   artifact.create-from-template   "create from template" accepts the made-up package: it answers `auth-required`
//   AN AGENT BRINGS NO PROGRAM CODE (cinatra#3828): each is uploaded and refused with the rule named.
//   agent.tool-module-refused-at-upload          a tool module of its own (`cinatra.tools`)
//   agent.renderer-component-refused-at-upload   a screen component (`cinatra.fieldRenderers[].component`)
//   agent.extension-tool-step-refused-at-upload  a flow step that calls `extension_tool`
//   agent.flow-step-kinds-compile   the install's template seed (`buildAgentTemplateInstallSeed`) compiles the
//                                   made-up flow from the installed package: one step per node kind the
//                                   compiler steps (AgentNode, InputMessageNode, FlowNode), each of its kind
//   agent.gate-renderer-kind        the gate step's renderer id is the made-up agent's own binding to a
//                                   core renderer kind; the run-time binding collector reads it from the
//                                   projected install and the field-renderer registry resolves the gate to it
//   A BRAND-NEW AGENT, BUILT FROM SCRATCH (cinatra#5380, stage 1: what runs in this process, each point
//   asserted on what the run page draws or on the classifier the panels call):
//   agent.start-inputs              the run page's rail row for the start input (`buildRunInputRailSteps`,
//                                   rendered here) shows the label the made-up agent's own flow file declares
//   agent.gate-class-without-id-ending   the panels' classifiers give a made-up gate id with none of the special
//                                   endings the generic class, and the mid-run class by its manifest
//                                   (`midRunHitl: true`)
//   family.llm-provider-surface / crm-provider / pm-provider / email-send   pass
//   connector.email-provider-routed the made-up connector's `email-send` provider, with a definition
//                                   complete by the SDK contract (`EmailConnectorDefinition`), is in the
//                                   provider rows the routing page (/connectors/email) draws, beside a
//                                   second eligible provider, and platform mail (`sendPlatformEmail`,
//                                   src/lib/email-system.ts) goes only to the provider the stored choice names
//   family.blog-system / social-media-system / email-system   pass (cinatra#4850): with two
//                                   providers and no choice the product returns
//                                   none; the choice (`setCapabilityProviderChoice`)
//                                   of the made-up provider makes it the one returned
//   family.llm-provider-adapter     expected failure, cinatra#5116 (the admin grant)
//   llm-provider.offered            the made-up connector declares a made-up LLM provider in its
//                                   `cinatra.llmProvider` block; the lists the setup screens offer
//                                   (`buildKnownWizardEligibleProviders`, /setup/model;
//                                   `buildKnownDefaultCapableProviders`, /configuration/llm) hold it.
//                                   Expected failure, cinatra#5115 (the closed provider list)
//   llm-provider.default-choice     the default-provider sink's check (`isGlobalDefaultLlmProviderEligible`,
//                                   the write and the read of `llm_default_provider` in src/lib/database.ts)
//                                   accepts it. Expected failure, cinatra#5115 (the closed provider list)
//   llm-provider.serves-call        the runtime's one adapter mint point (`resolveProviderAdapter`,
//                                   packages/llm/src/registry.ts) gives the made-up adapter, and one
//                                   `generate` call returns its answer. Expected failure, cinatra#5116
//                                   (the adapter registration is refused)
//   skill.step-skill-lookup         the store scan reads the installed skill package, registration
//                                   registers its skill, and the flow step's skill lookup
//                                   (`fetchSkillsBySlug`) finds it by the made-up slug and package (cinatra#5302)
//   skill.start-registration-pass   the registration pass core runs at start (`registerBundledColocatedSkills`)
//                                   registers the made-up skill into an empty catalog (cinatra#5312)
//   skill.step-lookup-access-checks the lookup's real access checks (`skills_installed_get`) hide the skill
//                                   without a session and return it to a signed-in admin (cinatra#5312)
//   agent.declared-skill            the made-up agent declares the made-up skill; the run's resolver
//                                   (`resolveDeclaredSkillEdgeForExtensionDir`) gives its bundle (cinatra#5312)
//   agent.saves-a-list-from-a-list  the store receives one mapped note per entry of the run's list
//   A MADE-UP AGENT READS AN ARTIFACT AT A NAMED REVISION (cinatra#5571, stage 1). A flow step of an
//   agent that declares the made-up artifact package as a dependency calls the host tool
//   `artifact_content_read` through the real dispatch (`dispatchExtensionScopedTool`):
//   agent.reads-a-named-revision    the text of exactly the named revision comes back, not the latest text,
//                                   while a newer revision exists; a read that names none gets the latest
//   agent.reads-named-revisions-in-a-batch   the batch form answers each named revision's text, in order
//   agent.reads-a-context-pick   a context pick reads its pinned text only for the required type
//   agent.named-revision-refusals   the real answers for: an artifact of another organisation, a revision of
//                                   another organisation, a revision that is another artifact's, a
//                                   representation that is not text (single read and batch), and an agent
//                                   that declares no artifact dependency
//   The read itself does not check approval. The review cases in test_bridge_declared_failure_no_retry.py
//   show a flow extracting the decision and pair from the resume answer and branching before the read.
//   agent.uploaded-bound-output-stored   a made-up agent and a made-up artifact package, both zip files never
//                                   published, go down the upload screen's road (`prepareSuppliedArchiveSnapshot`,
//                                   `installSuppliedCandidate`: the dispatcher, the install pipeline, each kind's
//                                   handler). The dispatch binds the source the install put on the run mount; at the
//                                   run's end (`handleWayflowTaskState`) the bound output of the agent's step is
//                                   stored as an object of the type its manifest declares, its text in the blob
//                                   store (src/lib/artifacts/run-artifact-materializer.ts) (cinatra#5559)
//   A MADE-UP AGENT'S MODEL STEP (cinatra#5560): four more uploaded agents, each with one model step (an ApiNode
//   that calls the LLM bridge). The outside LLM provider is a scripted adapter that is offered tools and calls
//   them. The bridge route itself and the flow runtime are not run: the points take the route's steps in its
//   order, so a break in the route's own wiring does not fail them, and no step of the flow runs after the model
//   step. A run through the real flow runtime with a model that calls a tool is not in CI: the end-to-end
//   suite's scripted provider offers no tools (tests/e2e/extensions-upload/made-up-agent-run.spec.ts):
//   agent.model-step-calls-connector-tool   the step still carries a tool list (`metadata.cinatra.tools`),
//                                   which the run no longer reads (cinatra#6459): the model call is offered the
//                                   product's tool server with its normal allowed tools (a signed run token, no
//                                   list); the model's call reaches the connector's handler under the token's
//                                   frame, and its answer is the step's answer. A step whose list names another
//                                   tool is offered and admitted the same way
//   agent.model-step-uses-package-skill   the agent declares the made-up skill package as a run-time dependency;
//                                   the route's mount (the declared edge by the agent's package name, the skill
//                                   registered, the local shell tool) offers the skill to the step's model call,
//                                   and the model reads the skill's file through that tool
//   agent.model-step-tool-answer-is-stored-with-the-run   the same offer and call as the first point, one step
//                                   further: the tool's answer reaches the model as the text of an MCP result, the
//                                   model is asked for the step's declared output (`ANSWER_SCHEMA`) and answers the
//                                   JSON `{"answer":"vellith:hello"}`, and the run ends completed with that value in
//                                   its stored result (`handleWayflowTaskState`). Two things are written by the test:
//                                   the route's turning of the model's text into its response (a `JSON.parse`) and
//                                   the flow runtime's last answer, which carries the step's answer to the end node
//   THE OTHER HALVES of "the run goes on with the tool's result" meet this point on the bytes
//   `{"answer":"vellith:hello"}`, the model's text above:
//   (1) the route test src/app/api/llm-bridge/__tests__/declared-step-failure.test.ts, case "answers the model's
//   schema-shaped JSON as the response, byte for byte", runs the REAL POST handler (its answer part is
//   src/app/api/llm-bridge/route.ts:2526-2535) with those bytes as the model's text and asserts the response body is
//   those bytes; the model call there is the executor seam that suite stands in for;
//   (2) the flow runtime's own suite, docker/wayflow/tests/test_bridge_declared_failure_no_retry.py, test
//   `test_a_model_steps_answer_reaches_the_next_step_and_the_end_of_the_run` (run by
//   .github/workflows/validate-agents.yml, job validate-wayflow-mount), mounts a made-up flow (a model step that
//   declares a tool, a second step that takes the model step's answer, the end) through the loader and the pinned
//   runtime library, takes those bytes as the host's answer to the model step's bridge call, and asserts the second
//   call's body and the end outputs. It also asserts that the request the loader sends for the step carries
//   `ANSWER_SCHEMA`, the schema this suite hands the model.
//   Where this suite ends and those begin: here the run ends at the model's answer and the stored result, and the
//   route's handling and the flow runtime's carry are written by hand; there they are run, and the model is a
//   stand-in. WHAT STAYS UNPROVEN: one single run through all of it (the route over HTTP with the runtime's real
//   request and a model that calls a tool; the end-to-end suite's scripted provider offers no tools), and the run
//   token over HTTP: here it is minted by the real issuer and verified by the real `verifyAgentRunMcpActorToken`
//   but never carried as a bearer header through the real `/api/mcp` transport, and no test does that (the
//   verifier is pinned in src/lib/__tests__/agent-run-mcp-actor-token.test.ts; the transport's tests use stand-in
//   actors, e.g. packages/mcp-server/src/__tests__/meta-claims-cannot-override-authz.test.ts)
//   THE STEP SCREENS OF A MADE-UP AGENT (cinatra#5576): one uploaded agent whose review step, choice step and form
//   step name no renderer:
//   agent.step-screens-drawn        each step carries one of core's generic declarations
//                                   (`metadata.cinatra.artifactReview.targetsInput`, `.choice`, `.inputMessageSchema`).
//                                   The run pauses at each through the real pause handler (`handleWayflowTaskState`).
//                                   The review pause raises the review and hands on core's review card, with no step
//                                   surface; the choice and form pauses publish the surfaces of the real A2UI adapter,
//                                   which the surface reader (`readA2UiSurface`) reads. Core's components then draw
//                                   each step in a DOM: the review card, the surface of the choice, and the generic
//                                   form, which core keeps for a form step that asks no decision. Not run here: the
//                                   flow runtime (each pause is its answer, written by hand), the card's resolve route
//                                   (its answer is written by hand), and a person's answer
//   THE MANIFEST FIELDS CORE READS AT BUILD (cinatra#5057: each is read into a generated map by
//   scripts/extensions/generate-extension-manifest.mjs, and its consumer reads only that map).
//   connector.webhook               the connector's `cinatra.webhooks` hook: the webhook route's lookup
//                                   (`resolveWebhook`, src/lib/webhook-registry.server.ts) resolves it
//                                   and `buildWebhookHandler` builds the made-up handler; for a connector
//                                   installed at run time the hook is read from the install
//                                   (cinatra#5459, src/lib/runtime-package-loader.ts); the teardown removes it
//   Expected failures, the three below until cinatra#5459 (the fields reach core for a package installed at
//   run time; a stream slug and a role are global names that need an ownership rule across run-time installs,
//   a chat view is a client component):
//   connector.stream                the connector's `cinatra.streams` stream: the stream route's lookup
//                                   (`resolveStream`, src/lib/stream-registry.server.ts) resolves it
//                                   and `buildStreamHandler` builds the made-up handler
//   artifact.chat-view              the artifact's `cinatra.views` entry: the chat page's view catalog
//                                   (`resolveChatViewCatalog`, src/lib/chat-views-catalog.server.ts)
//                                   holds the made-up component under its view type
//   artifact.role                   the artifact's `cinatra.roles` claim: the role lookup
//                                   (`resolveExtensionRole`, src/lib/extension-roles.ts) names the package
//
// NEXT STAGE (left out of this stage; each is proven by the tests of its own fix):
//   - connector.ui-action THROUGH the action route: the route's authorization
//     reads the extension access tables, which this harness does not hold; this
//     stage proves the route's action resolution only.
//   - the made-up agent RUN TO ITS END (cinatra#5380): the gate's resume and the run
//     itself need a database and the flow runtime container in one CI job; no
//     current job has both. The stored output is proven from the runtime's last
//     answer on (agent.uploaded-bound-output-stored). Also not in this stage:
//     * an uploaded agent that files its output with the `artifact_materialize` tool
//       instead of a binding (cinatra#5559): `authorizeToolMaterializeWrite`
//       (src/lib/artifacts/run-artifact-materializer.ts) still reads the agent's
//       manifest from the registry;
//     * the HTTP leg of a model step's tool call (the call is a request of the MCP
//       protocol over an in-memory pair) and the mint of its token
//       (cinatra#5560): the transport's bearer check, its membership reads and the
//       attestation signature, and the actor and ceiling re-derivation the route
//       does before it signs; and the provider's native-tool capability gate
//       (`canProviderSatisfyCapability`);
//     * the gate answer handed to the flow: `approveReviewTaskInternal`
//       (packages/agents/src/review-task-actions.ts) claims the gate in the
//       database first;
//     * the chat assistant offered an extension tool: a sound proof reads the
//       admission record the install writes, never a store replaced after it;
//     * a step's own description as the person sees it: a sound proof covers
//       the page's mapping (instance-screens.tsx) and the stepper's drawing;
//     * a schema-only step's form: a sound proof asserts the drawn title, help
//       text and property labels only, not the whole drawn text.
//   - No test here runs the flow runtime together with the database. The review cases in
//     docker/wayflow/tests/test_bridge_declared_failure_no_retry.py supply the resume answer.
//     A generic extract step reads the decision and target pair and a branch sends a read
//     for exactly the approved revision of the expected artifact.
//
// THE ONE EXPECTED-FAILURE LIST. A point that does not work for a made-up
// package stands in `EXPECTED_FAILURES` with the issue that opens it, and in
// `EXPECTED_FAILURE_REASONS` with the failure it must show. A listed point must
// fail for that reason (a point that starts to work, or fails for another
// reason, fails the run); an unlisted point must pass. The list only shrinks
// against the base branch (the last describe block, through the shared floor
// base guard of scripts/audit/lib/floor-base-guard.mjs). One exception: a
// point that the base copy of this file does not have is new in this change,
// and its entry is its seed, not growth (the rule a new class of a floor
// follows in scripts/audit/agent-extension-code-gate.mjs `listGrowth`). An
// entry for a point the base already has is growth and fails.
//
// WHAT IS STUBBED — only outer edges; every decision on the install and consume
// road is the production function:
//   - `@cinatra-ai/extensions/canonical-store` row reads and its row writes
//     (`readInstalledExtensionsByPackageName`, `readInstalledExtensionsByPackageNames`
//     (the per-organisation reconcile of the representation viewers),
//     `readEffectiveStatusByPackageNames` (the chat view catalog's status read),
//     `readInstalledExtensionById`,
//     `listInstalledExtensions`, the source, metadata and status writers): the
//     installed_extension table, held in memory. A writer stores what the real
//     caller passes it. A row status changes only when the real lifecycle
//     primitive (`transitionExtensionLifecycle`) hands the store a new status;
//     this file sets a status by hand only where it seeds a fixture row. The
//     row picking, the lifecycle primitive's checks and the anchor resolution
//     above it are the real ones.
//   - the host-port grant table: the real store functions run, with the SQL
//     query function injected (`HostPortGrantDeps.query`) over an in-memory
//     table — the database driver edge.
//   - the install-op journal table (`@/lib/extension-install-ops` reads and
//     writes): store functions that are SQL only, held in memory.
//   - the registry: `resolveIntegrity` returns the packed tarball's SRI and
//     signature, and the real materializer gets the tarball bytes through its
//     `fetchTarball` seam — the network edge.
//   - the deployment registry configuration (environment): the public registry
//     URL the real trust classifier reads.
//   - the audit writer (`logAuditEvent`): a database write.
//   - the connector-config store (`@/lib/database`): the suite-wide in-memory
//     stand-in every test file gets through the vitest alias
//     (tests/__stubs__/database.ts). It holds the capability provider choice;
//     the real `getCapabilityProviderChoice` / `setCapabilityProviderChoice`
//     run over it.
//   - the session read (`getAuthSession` / `getActorContext`): no signed-in
//     session. Where a consumer takes an actor argument, the point passes the
//     actor a session of an organization member would produce. The skill points
//     sign in a platform admin's session for the length of one lookup.
//   - the skills catalog table (`cinatra.skills`): its write
//     (`registerExtensionSkill`) stores the id and package the real registration
//     passes; its reads (the row by id `getInstalledSkillById`, the snapshot
//     `readSkillsCatalogSnapshot`, the lifecycle column `readSkillLifecycleStates`)
//     and its rebuild lease (`withSkillsCatalogRebuildLease`, a database row lock)
//     answer from that store. The step lookup's primitive `skills_installed_get`
//     and its access checks run for real over it. The root suite stubs the bare
//     `@cinatra-ai/skills` barrel; the lookup's one import from it,
//     `deriveSkillRegistration`, is the real function.
//   - the list save registers a made-up artifact claim with a record key. For that call the
//     claim probe answers from memory and the object store holds the list and writes.
//   - the artifact rows (cinatra#5571): the objects row read (`getArtifact`), the representation
//     lookup (`resolveArtifactVersionForServe`, a SQL read keyed by revision, artifact and organisation)
//     and the claim registry read (`readArtifactTypeClaimsForOrg`, the owner of the made-up type), held in
//     memory and answering only for the made-up artifacts and claims of the read points; every
//     other id goes to the real function. The stand-ins mirror the SQL keys, so the organisation and
//     revision refusals those points show are the product's own code reading a store with the SQL's
//     rule, not a proof of the SQL itself (that needs the database). The bytes are real files under a temporary artifact data root, read by the
//     real blob store; the run's template row and the registry manifest read
//     (`resolveRunExtensionContext`) answer for the made-up reader agent's template only.
//   - the tables of the uploaded run (cinatra#5559), answering for that one point only: the row insert and delete
//     of `installed_extension`, the agents package's database handle (template, version, run and bound-source
//     rows), the raw statements of the claim registry, the artifact writer and the ledger, and the two registry
//     reads of a published manifest, which answer "not found". The statements are the product's own; these tables
//     store what each one is given, so the SQL itself (its conflicts and its locks) is not proven here. Also
//     stood in for: the flow runtime (its answer naming the mounted source, its last answer with the end
//     outputs) and the Redis expiry of the ended run's event stream.
//   - the model step's provider (cinatra#5560): an adapter registered through the capability registry for a
//     provider of core's own list, scripted by the point. It may call only a tool of a server it was offered,
//     and a call is a `tools/call` request of the MCP protocol, over a linked in-memory pair, to the tool
//     server's real server object under the frame of the verified signed token. What the model does with a
//     tool's answer (it reads the text of the result and answers with the value in it) is the script.
//     The held tables above also answer a join of two tables (the run row and its bound policy), pairing
//     their rows without reading the ON clause, as a WHERE is not read.
//   - the run's event log (cinatra#5576): while the step screens point runs, the two publishers of
//     `@cinatra-ai/agent-ui-protocol/server` keep what they are given in memory and `readLatestAgUiInterrupt` answers
//     the newest interrupt kept (a Redis stream), and the two Redis records of a pause in `@cinatra-ai/a2a` store
//     nothing. The adapters that build the frames are the real ones.
//     The durable copy of a pause and the notice to the person need a database this file does not have: the handler
//     logs that neither is stored and goes on.
// NOT STUBS, SET UP: the made-up INCUMBENT of each family is registered in the
// capability registry through the registry's own function before the made-up
// connector arrives (as a provider already in force would be), so the made-up
// provider is always the SECOND one; the agent point gets the published
// manifest's `cinatra` block, which production reads from the registry for the
// run's template binding.
// NOT HELD, AND READ BY NO POINT: two best-effort writes reach the root suite's
// unanswered placeholder database and are logged as non-fatal by the product
// itself — the artifact's durable claim activation and the delegated-chat
// admission revocation at capability teardown.
// No network, no database server: the tarball bytes are injected.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash, createPrivateKey, sign as cryptoSign } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as tar from "tar";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import {
  LLM_TOOLBOX_CAPABILITY,
  CRM_PROVIDER_CAPABILITY,
  PM_PROVIDER_CAPABILITY,
  EMAIL_SEND_CAPABILITY,
  BLOG_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  EMAIL_SYSTEM_CAPABILITY,
  LLM_PROVIDER_SURFACE_CAPABILITY,
  LLM_PROVIDER_ADAPTER_CAPABILITY,
} from "@cinatra-ai/sdk-extensions/internal";
import { LLM_PROVIDER_ADAPTER_ABI_VERSION } from "@cinatra-ai/sdk-extensions";
import { ARTIFACT_UI_ABI_VERSION } from "@cinatra-ai/sdk-extensions/artifact-contract";
import {
  LLM_PROVIDERS,
  LLM_PROVIDER_ABI_VERSION,
  buildKnownDefaultCapableProviders,
  buildKnownWizardEligibleProviders,
} from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import {
  buildClientBundleSignaturePayload,
  type AdmittedClientBundleTuple,
} from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

// The floor base guard every ratchet gate shares (no workflow change needed: it
// reads the pull request's base branch from the platform's own variable).
import {
  compareFloorWithBase,
  newKeys,
} from "../../../scripts/audit/lib/floor-base-guard.mjs";

// ---------------------------------------------------------------------------
// The made-up extensions. The scope and the slug occur nowhere in core.
// ---------------------------------------------------------------------------
const SCOPE = "@quorvane";
const SLUG = "vellith";
const CONNECTOR = `${SCOPE}/${SLUG}-connector`;
const AGENT = `${SCOPE}/${SLUG}-agent`;
const ARTIFACT = `${SCOPE}/${SLUG}-artifact`;
const SKILL = `${SCOPE}/${SLUG}-skill`;
// The negative control: a connector the real pre-finalize probe must refuse.
const OVERREACH = `${SCOPE}/${SLUG}-overreach-connector`;
// A made-up INCUMBENT: the provider already in force for each family, so the
// made-up connector arrives as the SECOND provider (cinatra#5057 family rule).
const INCUMBENT = `${SCOPE}/first-${SLUG}-connector`;
// A made-up connector whose package name carries NO kind suffix (cinatra#5362):
// its manifest declares the kind; the name says nothing about it.
const BARE = `${SCOPE}/${SLUG}`;
const BARE_TOOL = `${SLUG}_bare`;
// It also holds the jobs worker: the first connector declares an LLM provider, and an
// assistant requests no jobs port (cinatra#8000).
const QUEUE_ACTION = `${SLUG}-queue`;
const JOB_LOCAL = `${SLUG}-sync`;
const BARE_PORTS = ["mcp", "ui", "jobs", "authSession"];
const BARE_REGISTER = `
globalThis.__vellithEvents ??= {};
export function register(ctx) {
  ctx.mcp.registerTool({
    name: ${JSON.stringify(BARE_TOOL)},
    description: "A tool of a connector whose name carries no kind suffix.",
    handler: async () => ({ answer: "bare" }),
  });
  ctx.jobs.registerWorker(${JSON.stringify(JOB_LOCAL)}, async (payload) => {
    const actor = await ctx.authSession.getActor();
    (globalThis.__vellithEvents.jobs ??= []).push({ payload, actor });
  });
  ctx.ui.registerAction({
    id: ${JSON.stringify(QUEUE_ACTION)},
    handler: async (input) => ctx.jobs.enqueue(${JSON.stringify(JOB_LOCAL)}, input),
  });
}
`;
const VERSION = "1.0.0";
const REGISTRY = "https://registry.cinatra.ai";
const TOOL = `${SLUG}_echo`;
const OVERREACH_TOOL = `${SLUG}_overreach`;
const ACTION = `${SLUG}-ping`;
const OVERREACH_ACTION = `${SLUG}-overreach-ping`;
const SKILL_SLUG = `${SLUG}-note`;
const SKILL_DESCRIPTION = "A skill of a made-up package.";
const SKILL_INSTRUCTION = "Write a vellith note.";
const ARTIFACT_TYPE = `${ARTIFACT}:note`;
const ARTIFACT_MIME = `text/x-${SLUG}`;
const DECLARED_TOOL = `${SLUG}_tally`;
const PROVIDER_ID = `${SLUG}-provider`;
// The made-up connector's `cinatra.llmProvider` block: the made-up provider id,
// a made-up model, and both setup flags on, so every setup list may offer it.
const LLM_PROVIDER_DECLARATION = {
  abiVersion: LLM_PROVIDER_ABI_VERSION,
  provider: PROVIDER_ID,
  capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
  models: { default: `${SLUG}-model`, allowed: [`${SLUG}-model`] },
  defaultCapable: true,
  wizardEligible: true,
};
// The answer the made-up adapter gives to every call.
const ADAPTER_ANSWER = `${SLUG}:answer`;
// The manifest fields core reads at build (cinatra#5057): the connector's hook
// and stream, the artifact's chat view and role, and the module of each.
const WEBHOOK_HOOK = `${SLUG}-ping`;
const WEBHOOK_FACTORY = "createPingHandler";
const STREAM_SLUG = `${SLUG}-feed`;
const STREAM_FACTORY = "createFeedHandler";
const CHAT_VIEW_TYPE = `${SLUG}_note`;
const ROLE = `${SLUG}-note-keeper`;
// The answer each made-up module gives, so a point sees that the module reached is the made-up one.
const MODULE_ANSWER = `${SLUG}:module`;
const MEMBER_ORG = "org-made-up";
// A representation a required SYSTEM renderer owns at the detail slot, taken from
// the generated build map at run time (never a pinned package name in this file).
const SYSTEM_OWNED = (() => {
  const spec = systemRepresentationProviderSpecs().find((s) => s.slot === "detail");
  if (!spec) throw new Error("the generated build map holds no required renderer with a detail representation");
  return spec;
})();

// ---------------------------------------------------------------------------
// THE ONE EXPECTED-FAILURE LIST. One line per point: "<point id>": "<issue>".
// The block between the two marker lines is read again at the base branch by the
// shrink guard below — keep one entry per line.
// ---------------------------------------------------------------------------
// BEGIN EXPECTED-FAILURES
const EXPECTED_FAILURES: Readonly<Record<string, string>> = {
  "family.llm-provider-adapter": "cinatra#5116",
  "llm-provider.offered": "cinatra#5115",
  "llm-provider.default-choice": "cinatra#5115",
  "llm-provider.serves-call": "cinatra#5116",
  "connector.stream": "cinatra#5459",
  "artifact.chat-view": "cinatra#5459",
  "artifact.role": "cinatra#5459",
};
// END EXPECTED-FAILURES

// The failure each listed point must show today (its stated reason). Another
// failure is a harness fault, not the listed one, and fails the run.
const EXPECTED_FAILURE_REASONS: Readonly<Record<string, RegExp>> = {
  // Every pattern matches text the PRODUCT produced (a thrown message, a returned
  // reason, a returned value), never the wording of an assertion in this file.
  // The ctx.capabilities port throws its own guard message: the made-up package
  // is not a first-party host-build extension (src/lib/extension-host-context.ts).
  "family.llm-provider-adapter": /not a first-party host-build extension\) may not register the host-internal system capability/,
  // The two setup lists answer from a closed list of three provider ids
  // (packages/sdk-extensions/src/llm-provider-contract.ts `LLM_PROVIDERS` and
  // `BUILD_KNOWN_LLM_PROVIDER_FLAGS`); neither list holds the made-up id.
  "llm-provider.offered": /^the setup wizard offers "vellith-provider": no; the default picker offers it: no \(wanted: /,
  // The sink's check reads the same closed list (src/lib/database.ts
  // `isGlobalDefaultLlmProviderEligible`); it answers false for the made-up id.
  "llm-provider.default-choice": /^the default-provider sink accepts "vellith-provider": no \(wanted: /,
  // The adapter registration was refused (see family.llm-provider-adapter), so
  // the runtime's mint point returns null for the made-up id.
  "llm-provider.serves-call": /^the runtime's adapter for "vellith-provider": none \(wanted: /,
  // The three lookups below read only their generated build map
  // (src/lib/generated/*), which a package installed at run time never enters;
  // each answers its own "nothing" for the made-up package.
  "connector.stream": /^the stream route's entry for "vellith-feed": none \(wanted: /,
  "artifact.chat-view": /^the chat view catalog's component for "vellith_note": none \(wanted: /,
  "artifact.role": /^the role "vellith-note-keeper" resolves to: none \(wanted: /,
};

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "..", "..", "..");
const THIS_FILE_REL = path.relative(REPO_ROOT, THIS_FILE).split(path.sep).join("/");

// ---------------------------------------------------------------------------
// The in-memory tables: the install road WRITES them, every reader READS them.
// ---------------------------------------------------------------------------
type MemRow = Record<string, unknown> & {
  id: string;
  packageName: string;
  status: string;
  organizationId: string | null;
  source: Record<string, unknown>;
};
type MemGrantRow = {
  id: string;
  package_name: string;
  org_id: string | null;
  approved_ports: string[];
  requested_ports_hash: string;
  status: string;
  approved_by: string | null;
};
type MemOp = {
  installOpId: string;
  packageName: string;
  orgId: string | null;
  phase: string;
  digest: string | null;
  version: string;
  seq: number;
};
const mem = vi.hoisted(() => ({
  // installed_extension rows, by id.
  rows: new Map<string, MemRow>(),
  // extension_host_port_grant rows, by "<package>|<org>".
  grants: new Map<string, MemGrantRow>(),
  // extension_install_ops rows, in write order.
  ops: [] as MemOp[],
  seq: 0,
}));

const copyRow = (r: MemRow) => ({ ...r, source: { ...r.source } });
const rowsOf = (packageName: string) => [...mem.rows.values()].filter((r) => r.packageName === packageName);

// Database edge: the installed_extension table.
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const byId = (id: string) => {
    const row = mem.rows.get(id);
    if (!row) throw new Error(`installed_extension ${id} not found`);
    return row;
  };
  return {
    ...actual,
    readInstalledExtensionsByPackageName: async (packageName: string) => rowsOf(packageName).map(copyRow),
    // The per-organisation reconcile of the representation viewers reads the rows
    // of every candidate package at once (the same table, grouped by package name).
    readInstalledExtensionsByPackageNames: async (packageNames: readonly string[]) => {
      const out = new Map<string, ReturnType<typeof copyRow>[]>();
      for (const name of packageNames) {
        const found = rowsOf(name).map(copyRow);
        if (found.length > 0) out.set(name, found);
      }
      return out;
    },
    // The status of each package by name (read by the chat view catalog), over
    // the same table; the aggregation is the product's own.
    readEffectiveStatusByPackageNames: async (packageNames: string[]) =>
      (actual.aggregateEffectiveStatusByPackageName as (rows: MemRow[]) => Map<string, string>)(
        packageNames.flatMap((name) => rowsOf(name)),
      ),
    readInstalledExtensionById: async (id: string) => {
      const row = mem.rows.get(id);
      return row ? copyRow(row) : null;
    },
    listInstalledExtensions: async (filters: { kind?: string; status?: string; organizationId?: string | null } = {}) =>
      [...mem.rows.values()]
        .filter((r) => (filters.kind === undefined || r.kind === filters.kind))
        .filter((r) => (filters.status === undefined || r.status === filters.status))
        .filter((r) => (filters.organizationId === undefined || r.organizationId === filters.organizationId))
        .map(copyRow),
    // The row insert of the upload road (cinatra#5559): the row the dispatcher wrote,
    // with the store's own defaults (a supplied row has no registry version: 0.0.0).
    _internalInsertInstalledExtension: async (row: MemRow & { ownerLevel: string; ownerId: string | null }) => {
      const stored = {
        ...row,
        version: row.version ?? (row.source.type === "verdaccio" ? row.source.version : "0.0.0"),
        isDefault: row.isDefault ?? true,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      };
      mem.rows.set(row.id, stored);
      return copyRow(stored);
    },
    // The dispatcher takes the row of an install that did not finalize out again.
    _internalDeleteInstalledExtension: async (id: string) => void mem.rows.delete(id),
    readInstalledExtensionByIdentity: async (i: { organizationId: string | null; ownerLevel: string; ownerId: string | null; packageName: string }) => {
      const row = rowsOf(i.packageName).find(
        (r) => r.organizationId === i.organizationId && r.ownerLevel === i.ownerLevel && (r.ownerId ?? null) === (i.ownerId ?? null),
      );
      return row ? copyRow(row) : null;
    },
    _internalUpdateInstalledExtensionSource: async (id: string, source: Record<string, unknown>) => {
      const row = byId(id);
      row.source = { ...source };
      return copyRow(row);
    },
    // The status writer: it stores the status the real lifecycle primitive
    // passes. Nothing else in this file calls it.
    _internalUpdateInstalledExtensionStatus: async (id: string, status: string) => {
      const row = byId(id);
      row.status = status;
      return copyRow(row);
    },
    _internalUpdateInstalledExtensionMetadata: async (id: string, patch: Record<string, unknown>) => {
      const row = byId(id);
      for (const [k, v] of Object.entries(patch)) if (v !== undefined) row[k] = v;
      return copyRow(row);
    },
  };
});

// Database driver edge: the host-port grant table. The real store functions run;
// only their SQL query function answers from memory. A statement this table does
// not know throws, so a new query shape cannot pass silently.
vi.mock("@/lib/extension-host-port-grants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-host-port-grants")>();
  const key = (pkg: unknown, org: unknown) => `${String(pkg)}|${org == null ? "" : String(org)}`;
  const ports = (json: unknown) => (typeof json === "string" ? (JSON.parse(json) as string[]) : []);
  const query = async <T,>(text: string, values: readonly unknown[] = []): Promise<T[]> => {
    const sql = text.replace(/\s+/g, " ").trim();
    const orgNull = sql.includes("org_id IS NULL");
    const answer = (row: MemGrantRow | undefined) => (row ? [{ ...row, approved_ports: [...row.approved_ports] } as T] : []);
    if (sql.startsWith("SELECT")) return answer(mem.grants.get(key(values[0], orgNull ? null : values[1])));
    if (sql.startsWith("INSERT")) {
      const restore = sql.includes("status, approved_by)");
      const row: MemGrantRow = restore
        ? { id: `grant-${mem.grants.size + 1}`, package_name: String(values[0]), org_id: (values[1] as string | null) ?? null,
            approved_ports: ports(values[2]), requested_ports_hash: String(values[3]), status: String(values[4]),
            approved_by: (values[5] as string | null) ?? null }
        : { id: `grant-${mem.grants.size + 1}`, package_name: String(values[0]), org_id: (values[1] as string | null) ?? null,
            approved_ports: [], requested_ports_hash: String(values[2]), status: "pending", approved_by: null };
      mem.grants.set(key(row.package_name, row.org_id), row);
      return answer(row);
    }
    if (sql.startsWith("UPDATE")) {
      const at = (pkgIndex: number) => mem.grants.get(key(values[pkgIndex], orgNull ? null : values[pkgIndex + 1]));
      if (sql.includes("SET requested_ports_hash = $1")) {
        const row = at(1);
        if (row) Object.assign(row, { requested_ports_hash: String(values[0]), status: "pending", approved_ports: [], approved_by: null });
        return answer(row);
      }
      if (sql.includes("SET status = 'approved'")) {
        const row = at(2);
        if (row) Object.assign(row, { status: "approved", approved_ports: ports(values[0]), approved_by: String(values[1]) });
        return answer(row);
      }
      if (sql.includes("SET status = $1")) {
        const row = at(4);
        if (row) Object.assign(row, { status: String(values[0]), approved_ports: ports(values[1]),
          requested_ports_hash: String(values[2]), approved_by: (values[3] as string | null) ?? null });
        return answer(row);
      }
    }
    throw new Error(`the in-memory grant table does not know this statement: ${sql.slice(0, 80)}`);
  };
  const deps = { query: query as never, schema: "cinatra" };
  return {
    ...actual,
    recordRequestedGrant: (i: Parameters<typeof actual.recordRequestedGrant>[0]) => actual.recordRequestedGrant(i, deps),
    approveGrant: (i: Parameters<typeof actual.approveGrant>[0]) => actual.approveGrant(i, deps),
    readApprovedPorts: (i: Parameters<typeof actual.readApprovedPorts>[0]) => actual.readApprovedPorts(i, deps),
    readGrant: (i: Parameters<typeof actual.readGrant>[0]) => actual.readGrant(i, deps),
    readGrantForScope: (i: Parameters<typeof actual.readGrantForScope>[0]) => actual.readGrantForScope(i, deps),
    restoreGrant: (i: Parameters<typeof actual.restoreGrant>[0]) => actual.restoreGrant(i, deps),
  };
});

// Database edge: the install-op journal table (its store functions are SQL only).
vi.mock("@/lib/extension-install-ops", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const TERMINAL = new Set(["finalized", "superseded", "failed", "rolled_back"]);
  const out = (op: MemOp) => ({
    installOpId: op.installOpId, packageName: op.packageName, orgId: op.orgId, phase: op.phase,
    digest: op.digest, version: op.version, startedAt: "", updatedAt: "",
  });
  const byId = (id: string) => {
    const op = mem.ops.find((o) => o.installOpId === id);
    if (!op) throw new Error(`extension_install_ops: no row for install_op_id ${id}`);
    return op;
  };
  const touch = (op: MemOp) => { op.seq = ++mem.seq; };
  const latest = (pkg: string, org: string | null, rank: (o: MemOp) => number[], version?: string) =>
    mem.ops
      .filter((o) => o.packageName === pkg && o.orgId === org && (version === undefined || o.version === version))
      .sort((a, b) => {
        const ra = rank(a), rb = rank(b);
        for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i]! - ra[i]!;
        return 0;
      })[0];
  const brief = (op: MemOp | undefined) => (op ? { phase: op.phase, installOpId: op.installOpId, digest: op.digest } : null);
  const advance = async (i: { installOpId: string; phase: string; digest?: string | null }) => {
    const op = byId(i.installOpId);
    op.phase = i.phase;
    if (i.digest !== undefined) op.digest = i.digest;
    touch(op);
    return out(op);
  };
  return {
    ...actual,
    beginInstallOp: async (i: { installOpId: string; packageName: string; orgId: string | null; phase?: string; digest?: string | null; version?: string }) => {
      const existing = mem.ops.find((o) => o.installOpId === i.installOpId);
      if (existing && TERMINAL.has(existing.phase)) return out(existing);
      const op: MemOp = existing ?? { installOpId: i.installOpId, packageName: i.packageName, orgId: i.orgId, phase: "", digest: null, version: i.version ?? "0.0.0", seq: 0 };
      op.phase = i.phase ?? "materialized";
      op.digest = i.digest ?? null;
      touch(op);
      if (!existing) mem.ops.push(op);
      return out(op);
    },
    advanceInstallOpPhase: advance,
    failInstallOp: async (id: string) => advance({ installOpId: id, phase: "failed" }),
    finalizeInstallOp: async (id: string) => {
      const self = byId(id);
      for (const o of mem.ops) {
        if (o !== self && o.packageName === self.packageName && o.orgId === self.orgId && o.version === self.version && o.phase === "finalized") {
          o.phase = "superseded";
          touch(o);
        }
      }
      self.phase = "finalized";
      touch(self);
      return out(self);
    },
    readInstallOp: async (pkg: string, org: string | null) =>
      brief(latest(pkg, org, (o) => [o.phase === "finalized" ? 1 : 0, o.version === "0.0.0" ? 1 : 0, o.seq])),
    readInstallOpForVersion: async (pkg: string, org: string | null, version: string) =>
      brief(latest(pkg, org, (o) => [o.phase === "finalized" ? 1 : 0, o.seq], version)),
    readLatestInstallOpPhase: async (pkg: string, org: string | null) =>
      latest(pkg, org, (o) => [o.phase === "finalized" ? 1 : 0, o.seq])?.phase ?? null,
  };
});

// Database edge: the audit writer.
vi.mock("@/lib/authz/audit", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, logAuditEvent: async () => undefined };
});

// Queue edge: the BullMQ queue and its Redis connection. A queued job is held
// in memory (name + data, exactly what the queue would store); the jobs point
// hands it to the real dispatcher.
const { queuedJobs } = vi.hoisted(() => ({ queuedJobs: [] as Array<{ name: string; data: unknown }> }));
vi.mock("bullmq", async (importOriginal) => {
  const actual = await importOriginal<typeof import("bullmq")>();
  class HeldQueue {
    async add(name: string, data: unknown) {
      queuedJobs.push({ name, data: JSON.parse(JSON.stringify(data)) });
      return { id: `held-${queuedJobs.length}` };
    }
    async getJob() {
      return null;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertWorker {
    on() {
      return this;
    }
    async waitUntilReady() {}
    async close() {}
  }
  class InertQueueEvents {
    on() {
      return this;
    }
    async close() {}
  }
  return { ...actual, Queue: HeldQueue, Worker: InertWorker, QueueEvents: InertQueueEvents };
});
vi.mock("ioredis", () => ({
  default: class InertRedis {
    on() {
      return this;
    }
    async quit() {
      return "OK";
    }
  },
}));

// Database edge: the extension access tables (policy, installer, co-owners),
// held in memory. The install road's atomic access write stores what the real
// caller passes (this harness's install writes no access row, so the default
// access policy applies); the access decision above them (`canExtensionAccess`)
// is real.
const { accessPolicies } = vi.hoisted(() => ({
  accessPolicies: new Map<string, { policy: unknown; installedBy: string | null; coOwners: string[] }>(),
}));
vi.mock("../../../packages/extensions/src/permissions-store", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const key = (kind: string, id: string) => `${kind}:${id}`;
  return {
    ...actual,
    writeExtensionInstallAccessAtomic: async (a: {
      resourceKind: string;
      resourceId: string;
      policy: unknown;
      installedByUserId: string | null;
      coOwners: Array<{ userId: string }>;
    }) => {
      accessPolicies.set(key(a.resourceKind, a.resourceId), {
        policy: a.policy,
        installedBy: a.installedByUserId,
        coOwners: a.coOwners.map((c) => c.userId),
      });
    },
    readExtensionAccessPolicy: async (kind: string, id: string) => accessPolicies.get(key(kind, id))?.policy ?? null,
    readExtensionInstalledBy: async (kind: string, id: string) => accessPolicies.get(key(kind, id))?.installedBy ?? null,
    readExtensionCoOwners: async (kind: string, id: string) =>
      (accessPolicies.get(key(kind, id))?.coOwners ?? []).map((userId) => ({
        resource_kind: kind,
        resource_id: id,
        user_id: userId,
      })),
  };
});

// Session edge: no signed-in session. Membership edge: the made-up member is a
// "member" of the made-up organisation (read by the job dispatch's current-
// standing check); nobody else is a member of anything. Only the skill points
// sign in, for the length of one lookup (`asSignedIn`).
const { signedIn } = vi.hoisted(() => ({ signedIn: { session: null as unknown } }));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getAuthSession: async () => signedIn.session,
    getActorContext: async () => null,
    resolveOrgRoleForUser: async (orgId: string, userId: string) =>
      orgId === "org-made-up" && userId === "user-made-up" ? "member" : undefined,
    // The skill lookup reads as the signed-in user (cinatra#5313), so its actor
    // adapter reads that user's teams and project grants: none.
    resolveActorGrantsForUserInOrg: async () => ({ teamIds: [], projectGrants: [] }),
  };
});
// Membership detail rows the run-actor builder reads: none (no teams, no
// project grants, no platform admin).
vi.mock("@/lib/better-auth-db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readOrgsWithTeamsForUser: async () => [],
  readTeamsForUser: async () => [],
  readProjectGrantsForUser: async () => [],
  readProjectGrantsForUserInOrg: async () => [],
  readUserIsPlatformAdmin: async () => false,
}));

// The install pipeline's dependencies are the PRODUCTION ones. Only the network
// edge (the registry's packument and tarball) is replaced; every other
// dependency — the pre-finalize probe included — is the function
// `makeDefaultInstallPipelineDeps` wires. (Its `applyMigrations` returns before
// its database edge for a package that declares no migration and no table, as
// every made-up package here does.)
vi.mock("@/lib/extension-install-pipeline-deps", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-pipeline-deps")>();
  return {
    ...actual,
    makeDefaultInstallPipelineDeps: async () => {
      const production = await actual.makeDefaultInstallPipelineDeps();
      const { materializePackageToStore } = await import("@/lib/extension-package-store");
      const packed = globalThis.__madeUpPacked!;
      return {
        ...production,
        resolveIntegrity: async (packageName: string) => {
          const p = packed.get(packageName)!;
          return { integrity: p.integrity, registryUrl: REGISTRY, signature: p.signature };
        },
        materialize: async (i) => {
          const p = packed.get(i.packageName)!;
          const m = await materializePackageToStore(
            {
              packageName: i.packageName,
              version: i.version,
              expectedIntegrity: i.expectedIntegrity,
              registryUrl: i.registryUrl,
              storeRoot: i.storeRoot,
              expectedKind: i.expectedKind,
              plan: i.plan ?? null,
              expectedClosureHash: i.expectedClosureHash ?? null,
            },
            { fetchTarball: async () => ({ bytes: p.bytes, integrity: p.integrity }) },
          );
          return { storeDir: m.storeDir, digest: m.digest, integrity: m.integrity, contentHash: m.contentHash };
        },
      };
    },
  };
});

// Database edge: the skills catalog table. Registration's write stores the id
// and package the real caller hands it; the step lookup's read answers by id.
const { skillCatalog } = vi.hoisted(() => ({
  skillCatalog: new Map<string, { id: string; packageName: string; sourcePath: string; level: string }>(),
}));
vi.mock("../../../packages/skills/src/register-extension-skill", () => ({
  registerExtensionSkill: async (i: { skillId: string; packageName: string; skillMdPath: string }) => {
    // The level is the one `registerExtensionSkill` always writes ("workspace").
    skillCatalog.set(i.skillId, { id: i.skillId, packageName: i.packageName, sourcePath: i.skillMdPath, level: "workspace" });
    return { id: i.skillId, sourcePath: i.skillMdPath };
  },
}));
// The catalog table's reads (the row by id, the snapshot, the lifecycle column)
// and the catalog lease (a database row lock) answer from that store. The
// lookup's access checks above them (`skills_installed_get`) are the real ones.
vi.mock("../../../packages/skills/src/skills-registry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getInstalledSkillById: async (id: string) => skillCatalog.get(id) ?? null,
}));
vi.mock("../../../packages/skills/src/skill-packages", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSkillsCatalogSnapshot: async () => ({ skills: [...skillCatalog.values()], skillPackages: [] }),
  withSkillsCatalogRebuildLease: async <T,>(fn: () => Promise<T>) => fn(),
}));
// The suite-wide database stand-in leaves exports out that other modules only
// name; this mock keeps that (an absent export reads as undefined, as before).
vi.mock("@/lib/database", async (importOriginal) => {
  const stand: Record<string, unknown> = {
    ...(await importOriginal<Record<string, unknown>>()),
    // An extension row's lifecycle column is NULL (derived); an id with no row is absent.
    readSkillLifecycleStates: (ids: string[]) => ({
      ok: true,
      states: new Map(ids.filter((id) => skillCatalog.has(id)).map((id) => [id, null])),
    }),
  };
  return new Proxy(stand, { has: () => true });
});
// A settings change goes to the settings of the stand-in above.
vi.mock("@/lib/connector-config-update", async () => {
  const { readConnectorConfigFromDatabase, writeConnectorConfigToDatabase } = await import("@/lib/database");
  return {
    updateConnectorConfigInDatabase: (id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) =>
      writeConnectorConfigToDatabase(id, change(readConnectorConfigFromDatabase(id, {}))),
  };
});
// The root suite aliases the bare barrel to a stub; the lookup's derivation is
// the real one (the same function registration derives the id with), and so is
// the contained file read the shell tool of a step's skill reads with (cinatra#5560).
vi.mock("@cinatra-ai/skills", async (importOriginal) => {
  const real = await vi.importActual<typeof import("../../../packages/skills/src/extension-skill-resolver")>(
    "../../../packages/skills/src/extension-skill-resolver",
  );
  const store = await vi.importActual<typeof import("../../../packages/skills/src/skills-store")>(
    "../../../packages/skills/src/skills-store",
  );
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    deriveSkillRegistration: real.deriveSkillRegistration,
    readSkillFileContent: store.readSkillFileContent,
  };
});

// Database edge: the artifact rows a made-up agent reads (cinatra#5571). The maps
// stay empty until a read point seeds them, and each stand-in below answers only
// for what they hold (an id they do not hold goes to the real function), so no
// other point sees them.
const { artifactStore } = vi.hoisted(() => ({
  artifactStore: {
    // objects rows, by artifact id.
    artifacts: new Map<string, { orgId: string; objectType: string; latestRevisionId: string | null }>(),
    // representation rows, by revision id.
    revisions: new Map<string, { orgId: string; artifactId: string; mime: string; storageKey: string; sizeBytes: number }>(),
    // The claim registry rows of the made-up artifact type (empty: the real read).
    claims: [] as Array<Record<string, unknown>>,
    // The run's template row and the registry's manifest of the made-up reader agent (null: the real read).
    context: null as null | {
      templateId: string;
      value: { packageName: string; packageVersion: string; cinatra: Record<string, unknown> };
    },
  },
}));
// The objects row read: the row of the run's organisation, else nothing (as the SQL answers).
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/artifacts/artifact-service")>();
  return {
    ...actual,
    getArtifact: (input: Parameters<typeof actual.getArtifact>[0]) => {
      const row = artifactStore.artifacts.get(input.artifactId);
      if (!row) return actual.getArtifact(input);
      if (row.orgId !== input.orgId) return null;
      return {
        artifactId: input.artifactId,
        objectType: row.objectType,
        organizationId: row.orgId,
        latestRepresentationRevisionId: row.latestRevisionId,
      } as unknown as ReturnType<typeof actual.getArtifact>;
    },
  };
});
// The representation lookup: the SQL's key is the revision, its artifact and the organisation, all three.
vi.mock("@/lib/artifacts/artifact-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/artifacts/artifact-read")>();
  return {
    ...actual,
    resolveArtifactVersionForServe: (input: Parameters<typeof actual.resolveArtifactVersionForServe>[0]) => {
      if (!artifactStore.artifacts.has(input.artifactId)) return actual.resolveArtifactVersionForServe(input);
      const rep = artifactStore.revisions.get(input.representationRevisionId);
      if (!rep || rep.artifactId !== input.artifactId || rep.orgId !== input.orgId) return null;
      return { storageKey: rep.storageKey, mime: rep.mime, sizeBytes: rep.sizeBytes, originKind: "upload" };
    },
  };
});
// The claim registry read: who owns the made-up type (the admission's one source of owners).
vi.mock("@/lib/objects/artifact-claim-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/objects/artifact-claim-store")>();
  return {
    ...actual,
    readArtifactTypeClaimsForOrg: (orgId: string) =>
      artifactStore.claims.length > 0
        ? (artifactStore.claims as unknown as ReturnType<typeof actual.readArtifactTypeClaimsForOrg>)
        : actual.readArtifactTypeClaimsForOrg(orgId),
  };
});
// The run's template row and the registry manifest: the made-up reader agent's template only.
vi.mock("@/lib/extension-run-package", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-run-package")>();
  return {
    ...actual,
    resolveRunExtensionContext: async (...args: Parameters<typeof actual.resolveRunExtensionContext>) =>
      artifactStore.context !== null && args[0].templateId === artifactStore.context.templateId
        ? artifactStore.context.value
        : actual.resolveRunExtensionContext(...args),
  };
});

// Database and registry edges of the uploaded run (cinatra#5559). They answer only while
// `uploadTables.armed` is set, for the length of that one point; every other point gets
// the real modules. The held tables are small enough that a WHERE is not read: each holds
// the rows of the one made-up agent and its one run. A raw statement these tables do not
// know throws, so a new query shape cannot pass silently.
type HeldRow = Record<string, unknown>;
const uploadTables = vi.hoisted(() => ({
  armed: false,
  // Rows by table name; a column keeps the name its writer gave it.
  rows: new Map<string, Array<Record<string, unknown>>>(),
}));
const held = (table: string): HeldRow[] => {
  const rows = uploadTables.rows.get(table) ?? [];
  uploadTables.rows.set(table, rows);
  return rows;
};
// The agents package's drizzle handle: a select answers the held rows, an insert and an
// update store what the real caller passes.
vi.mock("../../../packages/agents/src/db", async (importOriginal) => {
  const actual = await importOriginal<{ db: object }>();
  const { getTableColumns, getTableName } = await import("drizzle-orm");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  type Table = Parameters<typeof getTableName>[0];
  const project = (table: Table, row: HeldRow, fields?: Record<string, unknown>): HeldRow => {
    if (!fields) return { ...row };
    const columns = Object.entries(getTableColumns(table));
    return Object.fromEntries(
      Object.entries(fields).map(([as, field]) => {
        const key = columns.find(([, column]) => column === field)?.[0];
        return [as, key ? (row[key] ?? null) : null];
      }),
    );
  };
  const statement = (run: (fields?: Record<string, unknown>) => HeldRow[]) => {
    let done: HeldRow[] | null = null;
    let fields: Record<string, unknown> | undefined;
    const step: Record<string, unknown> = {
      returning: (f?: Record<string, unknown>) => ((fields = f), step),
      then: (ok: (rows: HeldRow[]) => unknown, no: (e: unknown) => unknown) =>
        Promise.resolve().then(() => (done ??= run(fields))).then(ok, no),
    };
    for (const word of ["where", "limit", "orderBy", "for", "onConflictDoNothing"]) step[word] = () => step;
    return step;
  };
  const memory = {
    select: (fields?: Record<string, unknown>) => ({
      from: (table: Table) => {
        // A join (cinatra#5560) pairs each row of the first table with each row of the second; as a WHERE is not
        // read, its ON is not either. A field that names a table is that table's row.
        let second: Table | null = null;
        const step = statement(() =>
          second === null
            ? held(getTableName(table)).map((row) => project(table, row, fields))
            : held(getTableName(table)).flatMap((first) =>
                held(getTableName(second!)).map((other) =>
                  Object.fromEntries(Object.entries(fields ?? {}).map(([as, field]) => [as, { ...(field === table ? first : other) }])),
                ),
              ),
        );
        step.innerJoin = (other: Table) => ((second = other), step);
        return step;
      },
    }),
    insert: (table: Table) => ({
      values: (value: HeldRow) =>
        statement((fields) => {
          const defaults = Object.fromEntries(
            Object.entries(getTableColumns(table)).map(([key, column]) => [
              key,
              column.dataType === "date" && column.notNull ? new Date(0) : column.hasDefault && typeof column.default !== "object" ? column.default : null,
            ]),
          );
          const row = { ...defaults, ...Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) };
          held(getTableName(table)).push(row);
          return [project(table, row, fields)];
        }),
    }),
    update: (table: Table) => ({
      set: (patch: HeldRow) =>
        statement((fields) =>
          held(getTableName(table)).map((row) => {
            Object.assign(row, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
            return project(table, row, fields);
          }),
        ),
    }),
    // Raw statements of the write guard: the organisation is there and not archived; its
    // locks and the run's lease hold nothing here.
    execute: async (raw: Parameters<InstanceType<typeof PgDialect>["sqlToQuery"]>[0]) => {
      const { sql } = new PgDialect().sqlToQuery(raw);
      const rows = sql.includes('public."organization"') ? [{ archivedAt: null, archiveEpoch: 0 }] : [];
      return { rows, rowCount: rows.length };
    },
    transaction: async (body: (tx: unknown) => Promise<unknown>): Promise<unknown> => body(memory),
  };
  return {
    ...actual,
    db: new Proxy({}, { get: (_t, word) => Reflect.get(uploadTables.armed ? memory : actual.db, word) }),
  };
});
// The raw statements of the claim registry, the artifact writer, the materializer and its ledger.
function answerStatement(text: string, values: readonly unknown[] = []): { rows: HeldRow[]; rowCount: number } {
  const sql = text.replace(/\s+/g, " ").trim();
  const on = (table: string) => sql.includes(`"${table}"`);
  const answer = (rows: HeldRow[]) => ({ rows, rowCount: rows.length });
  const add = (table: string, row: HeldRow) => (held(table).push(row), answer([row]));
  if (sql.startsWith("SELECT pg_advisory_xact_lock")) return answer([]);
  if (sql.startsWith("INSERT INTO") && on("artifact_type_claims")) {
    const [id, scope, object_type_id, claim_kind, extension_package, extension_version, install_id, dispositions] = values;
    return add("artifact_type_claims", {
      id, scope, object_type_id, claim_kind, extension_package, extension_version, install_id,
      dispositions, status: "reserved", generation: 1,
    });
  }
  // The claim registry's history, read by nothing here.
  if (sql.startsWith("INSERT INTO") && on("artifact_claim_events")) return answer([]);
  // The default claims a dedicated claim puts to sleep: there are none.
  if (sql.startsWith("WITH claim AS") && sql.includes("dormanted")) return answer([]);
  if (sql.startsWith("WITH activated AS")) {
    const claim = held("artifact_type_claims").find((c) => c.id === values[0] && c.status === "reserved");
    if (claim) claim.status = "active";
    return answer(claim ? [claim] : []);
  }
  if (sql.startsWith("SELECT id, scope, object_type_id") && on("artifact_type_claims")) {
    const claims = held("artifact_type_claims");
    if (sql.includes("WHERE id = $1")) return answer(claims.filter((c) => c.id === values[0]));
    if (sql.includes("extension_package = $2")) return answer(claims.filter((c) => c.scope === values[0] && c.extension_package === values[1]));
    return answer(claims.filter((c) => c.scope === "platform" || c.scope === values[0]));
  }
  // Nothing of the two packages was uninstalled before.
  if (sql.startsWith("SELECT") && on("artifact_uninstall_operations")) return answer([]);
  // The claim's activation gate reads the objects already stored under the type.
  if (sql.startsWith("SELECT o.id, o.org_id, o.data") && on("objects")) return answer(held("objects").filter((o) => o.type === values[0]));
  // The copy of the agent template the store keeps as an object row; no output of a run.
  if (sql.startsWith("INSERT INTO") && on("objects")) return answer([{ id: values[0], type: values[1] }]);
  if (sql.startsWith("WITH resource_op AS")) {
    const [resource_id, org_id, , mime, size_bytes, , blob_id, storage_key] = values;
    return add("artifact_blobs", { resource_id, org_id, mime, size_bytes, blob_id, storage_key, is_new: true });
  }
  if (sql.startsWith("WITH upserted AS") && on("objects")) {
    const [id, type, , , data, created_by, org_id] = values;
    return add("objects", { id, type, data: JSON.parse(String(data)), created_by, org_id });
  }
  if (sql.startsWith("INSERT INTO") && on("representation")) {
    const [id, org_id, artifact_id, resource_id, , run_id] = values;
    return add("representation", { id, org_id, artifact_id, resource_id, run_id });
  }
  // Written beside the object in the same transaction, read by nothing here: the audit row and the claim's assertion.
  if (sql.startsWith("INSERT INTO") && on("artifact_audit")) return answer([]);
  if (sql.startsWith("WITH winner AS") && on("semantic_assertion")) return answer([]);
  if (sql.startsWith("INSERT INTO") && on("artifact_materializations")) {
    const [id, org_id, run_id, output_id, , path_, extension] = values;
    return add("artifact_materializations", { id, org_id, run_id, output_id, path: path_, extension, phase: "claimed" });
  }
  if (sql.startsWith("WITH finalized AS") && on("artifact_materializations")) {
    const claim = held("artifact_materializations").find((c) => c.id === values[0] && c.phase === "claimed");
    if (!claim) throw new Error("the ledger holds no open claim to finalize");
    Object.assign(claim, { phase: "finalized", artifact_id: values[2], representation_revision_id: values[3] });
    return answer([{}]);
  }
  if (sql.startsWith("SELECT package_name") && on("agent_templates")) {
    return answer(
      held("agent_templates").map((t) => ({
        package_name: t.packageName,
        package_version: t.packageVersion,
        has_artifact_bindings: t.hasArtifactBindings,
        artifact_bindings: t.artifactBindings,
      })),
    );
  }
  if (sql.startsWith("SELECT owner_level, owner_id") && on("agent_templates")) {
    return answer(held("agent_templates").map((t) => ({ owner_level: t.ownerLevel, owner_id: t.ownerId })));
  }
  if (sql.startsWith("SELECT org_id, package_version, template_id") && on("agent_runs")) {
    return answer(held("agent_runs").map((r) => ({ org_id: r.orgId, package_version: r.packageVersion, template_id: r.templateId })));
  }
  if (sql.startsWith("SELECT project_id") && on("agent_runs")) return answer([{ project_id: null }]);
  if (sql.startsWith("SELECT policy") && on("agent_run_outward_action_policies")) {
    return answer(held("agent_run_outward_action_policies").map((p) => ({ policy: p.policy })));
  }
  throw new Error(`the tables of the uploaded run do not know this statement: ${sql.slice(0, 200)}`);
}
vi.mock("@/lib/postgres-schema-init", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-schema-init")>();
  return { ...actual, ensurePostgresSchema: () => (uploadTables.armed ? undefined : actual.ensurePostgresSchema()) };
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/postgres-sync")>();
  return {
    ...actual,
    runPostgresQueriesSync: (input: Parameters<typeof actual.runPostgresQueriesSync>[0]) =>
      uploadTables.armed
        ? input.queries.map((q) => answerStatement(q.text, q.values))
        : actual.runPostgresQueriesSync(input),
  };
});
vi.mock("@/lib/db/pooled", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/pooled")>();
  const pool = { query: async (text: string, values?: unknown[]) => answerStatement(text, values) };
  return {
    ...actual,
    getPooledDb: (options: Parameters<typeof actual.getPooledDb>[0]) =>
      uploadTables.armed ? (pool as unknown as ReturnType<typeof actual.getPooledDb>) : actual.getPooledDb(options),
  };
});
// Queue edge: the ended run's live event stream (Redis). The root suite's stand-in for the
// package leaves it out.
vi.mock("@cinatra-ai/a2a", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  expireRunStream: async () => undefined,
  // The records of a pause (cinatra#5576).
  rememberLatestWayflowGateTask: async () => undefined,
  rememberWayflowGateNodeClaim: async () => undefined,
}));
// The run's event log (Redis), held while the step screens point runs (cinatra#5576).
const stepLog = vi.hoisted(() => ({
  armed: false,
  interrupts: [] as Array<{ schema: Record<string, unknown>; xRenderer: string; values: Record<string, unknown>; reviewTaskId: string }>,
  surfaces: [] as unknown[],
}));
vi.mock("@cinatra-ai/agent-ui-protocol/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/agent-ui-protocol/server")>();
  return {
    ...actual,
    publishAgUiEvent: async (...args: Parameters<typeof actual.publishAgUiEvent>) => {
      if (!stepLog.armed) return actual.publishAgUiEvent(...args);
      if (args[1].type === "INTERRUPT") stepLog.interrupts.push(args[1] as unknown as (typeof stepLog.interrupts)[number]);
    },
    publishA2UiEvent: async (...args: Parameters<typeof actual.publishA2UiEvent>) => {
      if (!stepLog.armed) return actual.publishA2UiEvent(...args);
      stepLog.surfaces.push(args[1]);
    },
    readLatestAgUiInterrupt: async (...args: Parameters<typeof actual.readLatestAgUiInterrupt>) =>
      stepLog.armed ? (stepLog.interrupts.at(-1) ?? null) : actual.readLatestAgUiInterrupt(...args),
  };
});
// The registry holds nothing of an uploaded, never-published package. The root suite points
// the bare barrel at a narrow stub; the upload road needs the package's real functions.
vi.mock("@cinatra-ai/registries", async () => {
  const actual = await vi.importActual<typeof import("../../../packages/registries/src/index")>(
    "../../../packages/registries/src/index",
  );
  const absent = (packageName: string): never => {
    throw Object.assign(new Error(`404 Not Found - ${packageName}`), { code: "E404", statusCode: 404 });
  };
  return {
    ...actual,
    getAgentPackage: async (...args: Parameters<typeof actual.getAgentPackage>) =>
      uploadTables.armed ? absent(args[0].packageName) : actual.getAgentPackage(...args),
    getPublishedExtensionSummary: async (...args: Parameters<typeof actual.getPublishedExtensionSummary>) =>
      uploadTables.armed ? absent(args[0].packageName) : actual.getPublishedExtensionSummary(...args),
  };
});

// --- product modules (imported after the edge stubs) -----------------------
import { runHostExtensionInstallAndActivate } from "@/lib/extension-runtime-activate";
import { generateExtensionSigningKeyPair, signExtension } from "@/lib/extension-signature";
import { sriForBytes } from "@/lib/extension-package-store-core";
// The kind-ending rules of the other install roads (cinatra#5362).
import { realpath } from "node:fs/promises";
import { prepareSuppliedArchiveSnapshot, validateSuppliedPackageForKind } from "@/lib/archive-supplied-install";
import { __loadOnePackageForTests as loadOneDevPackage } from "@/lib/extensions-dev-watcher";
import { extensionRegistry } from "@cinatra-ai/extensions";
import { checkConnectorRealpathMatch, createConnectorExtensionHandler } from "@cinatra-ai/extensions/connector-handler";
import { createArtifactExtensionHandler } from "@cinatra-ai/extensions/artifact-handler";
import { parseDevExtensionFlags, selectEntries } from "../../../packages/cli/src/cinatra-dev-extensions.mjs";
import { listExtensionMcpTools } from "@/lib/extension-mcp-registry";
import { registerAllCapabilities } from "@/lib/mcp-server";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "../../../packages/mcp-server/src/request-context";
import {
  invalidateProvidersForPackage,
  registerCapabilityProvider,
  resolveCapabilityProviders,
} from "@/lib/extension-capabilities-registry";
import { buildToolboxProviderTools } from "@/lib/llm-toolbox-providers";
import { getLlmProviderSurface, getLlmProviderAdapterSurface } from "@/lib/llm-provider-surfaces";
// The root suite points the bare `@cinatra-ai/llm` barrel at one leaf, so the
// registry is read by its path (the function every runtime caller mints an
// adapter through).
import { resolveProviderAdapter } from "../../../packages/llm/src/registry";
import { findEmailSendProvider } from "@/lib/email-send-providers";
import { listEmailProvidersWithStatus, sendPlatformEmail, setEmailPurposeProvider } from "@/lib/email-system";
import type { BlogSystemProvider, EmailConnector, EmailConnectorDefinition, EmailSystemProvider } from "@cinatra-ai/sdk-extensions";
import { resolveSocialMediaSystem } from "@/lib/social-media-system-provider";
import { chooseCapabilityProvider, setCapabilityProviderChoice } from "@/lib/pm-work-store-selection";

// Core has no blog-system reader of its own (cinatra#4864): the generic chooser reads the family.
const resolveBlogSystem = () =>
  chooseCapabilityProvider(
    BLOG_SYSTEM_CAPABILITY,
    (impl): impl is BlogSystemProvider => typeof (impl as { buildDraftPayload?: unknown } | null)?.buildDraftPayload === "function",
  );
import "@/lib/register-crm-providers";
import "@/lib/register-pm-providers";
import { lookupCrmProvider, lookupPmProvider } from "@cinatra-ai/sdk-extensions";
import { resolveExtensionUiAction } from "@/lib/extension-ui-registry";
import { objectTypeRegistry } from "@cinatra-ai/objects";
import { resolveEffectiveIdentity } from "@cinatra-ai/objects/effective-identity";
import {
  resolveSemanticDispatch,
  resolveRepresentationDispatch,
  classifyLoadablePath,
} from "@/app/artifacts/[id]/renderer-resolution";
import { createArtifactFromTemplate } from "@/app/artifacts/library-import-actions";
import {
  ensureActivatedRepresentationProviders,
  systemRepresentationProviderSpecs,
} from "@/lib/artifacts/system-artifact-renderer-registrar";
import { rescanArtifactBridgeFromStore } from "@/lib/extension-artifact-bridge-rescan";
import { buildAgentTemplateInstallSeed } from "../../../packages/agents/src/build-agent-template-seed";
import { agentPackageManifestSchema } from "../../../packages/agents/src/verdaccio/package-contract";
import { resolveAgentRuntimeMountDir } from "../../../packages/agents/src/agent-runtime-mount";
import {
  __clearInstalledFieldRendererBindingsCache,
  collectInstalledFieldRendererBindings,
  getMergedFieldRendererBindings,
} from "../../../packages/agents/src/field-renderer-bindings.server";
import { registerFieldRendererBindings } from "../../../packages/agents/src/register-default-renderers";
import { fieldRendererRegistry } from "../../../packages/agents/src/field-renderer-registry";
// The brand-new agent's points (cinatra#5380).
import {
  resolveTemplateInputSchema,
  __resetInputSchemaResolverCache,
} from "../../../packages/agents/src/input-schema-resolver";
import { buildRunInputSteps } from "../../../packages/agents/src/run-input-steps";
import { buildRunInputRailSteps } from "../../../packages/agents/src/run-input-rail-steps";
import { isGroupedSetupRenderer } from "../../../packages/agents/src/hitl-gate-submit";
import { classifyMidRunHitl } from "../../../packages/agents/src/orchestrator-mid-run-hitl";
import { renderToStaticMarkup } from "react-dom/server";
// The consumers of the manifest fields core reads at build (cinatra#5057).
import { resolveWebhook, buildWebhookHandler } from "@/lib/webhook-registry.server";
import { resolveStream, buildStreamHandler } from "@/lib/stream-registry.server";
import { resolveChatViewCatalog } from "@/lib/chat-views-catalog.server";
import { resolveExtensionRole } from "@/lib/extension-roles";
import { teardownExtensionCapabilities } from "@/lib/extension-capability-teardown";
import { resolveRuntimeConnectorUiRecord, resolveRuntimeConnectorCardRecord } from "@/lib/extension-install-resolution";
import { chooseConnectorUiRender } from "@/lib/connector-ui-render";
import type { ActorContext } from "@/lib/authz/actor-context";
import { transitionExtensionLifecycle } from "@cinatra-ai/extensions/lifecycle-primitive";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import { __dispatchBackgroundJobForS2Tests as dispatchBackgroundJob } from "@/lib/background-jobs";
import {
  scanSkillExtensions,
  registerColocatedWorkspaceSkills,
} from "../../../packages/skills/src/extension-skill-resolver";
import { fetchSkillsBySlug } from "../../../packages/agents/src/skill-actions";
import { registerBundledColocatedSkills } from "../../../packages/skills/src/bundled-skill-registration";
import { agentMountProjectionPhases } from "@/lib/boot/phases/agent-mount-projection";
// The upload road and the end of an uploaded agent's run (cinatra#5559).
import { candidateFromPreparedArchive, installSuppliedCandidate } from "@/lib/supplied-package-install";
import { runConformanceGate } from "../../../scripts/extensions/conformance-gate.mjs";
import { buildStoredZip } from "../../../packages/agents/src/upload-archive";
import {
  bindRunStepToolPolicy,
  readCurrentRunStepToolPolicy,
  selectWayflowRunStepToolPolicy,
} from "../../../packages/agents/src/agent-run-serde";
import {
  CINATRA_ENDNODE_OUTPUTS_SENTINEL,
  compileMountedPauseSteps,
  handleWayflowTaskState,
} from "../../../packages/agents/src/execution";
import {
  deriveSkillRegistration,
  resolveDeclaredSkillEdgeForExtensionDir,
  resolveDeclaredSkillEdgeForExtensionPackage,
} from "../../../packages/skills/src/extension-skill-resolver";
// The model step of a run (cinatra#5560): the orchestration entry the bridge calls, the tool server's offer, the
// signed run token, the skill's shell tool, and the injected-skill set the bridge hands the entry.
import { runSkillAwareDeterministicLlmTask } from "../../../packages/llm/src/index";
import { registerExtensionSkill } from "../../../packages/skills/src/register-extension-skill";
import { buildLlmMcpServerToolForAgentRun } from "../../../packages/llm/src/mcp-access";
import { createLocalSkillShellTool } from "../../../packages/llm/src/tools/skills";
import { resolveAgentRunCinatraMcpAllowedTools } from "../../../packages/mcp-server/src/in-admin-cms-tool-policy";
import { setMcpPublicBaseUrl } from "../../../packages/mcp-server/src/llm-credentials";
import { issueAgentRunMcpActorToken, verifyAgentRunMcpActorToken } from "@/lib/agent-run-mcp-actor-token";

// The step screens of a made-up agent (cinatra#5576).
import { createHmac } from "node:crypto";
import { a2uiGateSurfaceId, readA2UiFrame, type A2UiFrame, type A2UiMessage } from "@cinatra-ai/agent-ui-protocol";
import { readA2UiSurface } from "@cinatra-ai/agent-ui-protocol/surface-reader";
import { bindArtifactReviewGateSeam } from "../../../packages/agents/src/artifact-review-gate-seam";
import { ARTIFACT_REVIEW_REDIRECT_RENDERER_ID, SCHEMA_FIELD_FALLBACK_RENDERER_ID } from "../../../packages/agents/src/agent-builder-ids";
import { hitlRendererFieldName, readSchemaFieldGate, setupFieldRendererValue } from "../../../packages/agents/src/hitl-gate-submit";
import { decodeLifecycleGateRef } from "@/lib/lifecycle/lifecycle-card-ref";

// ---------------------------------------------------------------------------
// The package builders. The shapes follow tests/e2e/extensions-upload/
// upload-any-kind.spec.ts and src/lib/__tests__/extension-install-e2e.test.ts;
// nothing is derived from a first-party pack.
// ---------------------------------------------------------------------------
const signingKeys = generateExtensionSigningKeyPair();

const ALL_CAPABILITIES = [
  LLM_TOOLBOX_CAPABILITY,
  CRM_PROVIDER_CAPABILITY,
  PM_PROVIDER_CAPABILITY,
  EMAIL_SEND_CAPABILITY,
  BLOG_SYSTEM_CAPABILITY,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY,
  EMAIL_SYSTEM_CAPABILITY,
  LLM_PROVIDER_SURFACE_CAPABILITY,
  LLM_PROVIDER_ADAPTER_CAPABILITY,
];

const CONNECTOR_PORTS = ["mcp", "capabilities", "ui", "authSession"];

// The connector's register(ctx): one contribution per extension point. The
// capability ids are the SDK's contract ids, which any extension writes.
const CONNECTOR_REGISTER = `
globalThis.__vellithEvents ??= {};
export function register(ctx) {
  ctx.mcp.registerTool({
    name: ${JSON.stringify(TOOL)},
    description: "Echo a text back with the connector's own prefix.",
    handler: async (input) => ({ answer: "vellith:" + String((input && input.text) ?? "") }),
  });
  ctx.ui.registerAction({ id: ${JSON.stringify(ACTION)}, handler: async (input) => ({ pong: input }) });
  ctx.capabilities.registerProvider(${JSON.stringify(LLM_TOOLBOX_CAPABILITY)}, {
    impl: {
      toolboxId: ${JSON.stringify(`${SLUG}-toolbox`)},
      build: async () => [{ type: "mcp", serverLabel: ${JSON.stringify(SLUG)}, serverUrl: "https://${SLUG}.invalid/mcp" }],
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(LLM_PROVIDER_SURFACE_CAPABILITY)}, {
    impl: { providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up" },
  });
  try {
    ctx.capabilities.registerProvider(${JSON.stringify(LLM_PROVIDER_ADAPTER_CAPABILITY)}, {
      impl: {
        providerId: ${JSON.stringify(PROVIDER_ID)}, abiVersion: ${JSON.stringify(LLM_PROVIDER_ADAPTER_ABI_VERSION)}, marker: "made-up",
        createAdapter: () => ({
          provider: ${JSON.stringify(PROVIDER_ID)},
          defaultModel: ${JSON.stringify(LLM_PROVIDER_DECLARATION.models.default)},
          generate: async () => ({ text: ${JSON.stringify(ADAPTER_ANSWER)}, status: "completed", incompleteReason: null, rawBody: "" }),
        }),
      },
    });
  } catch (e) {
    globalThis.__vellithEvents.adapterRefused = String(e && e.message);
  }
  ctx.capabilities.registerProvider(${JSON.stringify(CRM_PROVIDER_CAPABILITY)}, {
    impl: { providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up" },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(PM_PROVIDER_CAPABILITY)}, {
    impl: {
      providerId: ${JSON.stringify(PROVIDER_ID)}, marker: "made-up",
      upsertTriggerTask: async () => ({}), deleteTriggerTask: async () => ({}), readTriggerTask: async () => null,
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(EMAIL_SEND_CAPABILITY)}, {
    impl: {
      definition: { connectorId: ${JSON.stringify(PROVIDER_ID)}, name: "Vellith mail" }, marker: "made-up",
      send: async () => ({}), findReply: async () => null, getStatus: async () => ({}),
      // For the routing point (connector.email-provider-routed): a definition
      // complete by the SDK contract, connected, able to send platform mail
      // (modelled on a real instance-level transport), and recording what it is sent.
      ...{
        definition: ${JSON.stringify({
          connectorId: PROVIDER_ID,
          name: "Vellith mail",
          slug: `connector-${SLUG}`,
          description: "Send platform email through a made-up transport.",
          settingsHref: `/connectors/${CONNECTOR.slice(1)}/setup`,
          supportsOAuth: false,
          supportsApiKey: true,
          supportsCustomFrom: false,
          supportsSystemEmail: true,
          connectionScope: "instance",
        })},
        getStatus: async () => ({ status: "connected" }),
        send: async (message) => {
          globalThis.__vellithMail?.madeUp.push(message);
          return { providerId: ${JSON.stringify(PROVIDER_ID)}, providerMessageId: ${JSON.stringify(`${SLUG}-message`)}, sentAt: "1970-01-01T00:00:00.000Z" };
        },
      },
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(BLOG_SYSTEM_CAPABILITY)}, {
    impl: {
      marker: "made-up",
      buildDraftPayload: async () => ({ builtBy: "made-up" }), materializeBlogImage: async () => null, getWordPressContentConverter: () => null,
    },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(SOCIAL_MEDIA_SYSTEM_CAPABILITY)}, {
    impl: { marker: "made-up", publishPost: async () => ({ providerPostId: "made-up" }) },
  });
  ctx.capabilities.registerProvider(${JSON.stringify(EMAIL_SYSTEM_CAPABILITY)}, {
    impl: { marker: "made-up", sendEmail: async () => ({ providerId: "made-up" }) },
  });
}
`;

// The negative control's register(ctx): it registers a tool (a granted port),
// then uses the `ui` port its manifest does NOT request. The probe host context
// keeps an ungranted port fail-loud, so register(ctx) throws in the probe — the
// same throw real activation would meet.
const OVERREACH_REGISTER = `
export function register(ctx) {
  ctx.mcp.registerTool({
    name: ${JSON.stringify(OVERREACH_TOOL)},
    description: "A tool of a connector that overreaches.",
    handler: async () => ({ answer: "overreach" }),
  });
  ctx.ui.registerAction({ id: ${JSON.stringify(OVERREACH_ACTION)}, handler: async () => ({}) });
}
`;

// The made-up agent's gate binds to its own renderer id; the KIND is one core's
// renderer table defines (packages/agents/src/register-default-renderers.ts).
const GATE_RENDERER = `${AGENT}:${SLUG}-pick`;
const GATE_RENDERER_KIND = "cta";
const GATE_FIELD = "choice";
// The start input's label, declared in the made-up flow file (cinatra#5380).
const START_LABEL = "Your vellith note";
// The review task id of a mid-run gate (any id that is not a setup gate's).

// A flow node of the made-up agent's flow, and an edge between two of them.
const ref = (local: string) => ({ $component_ref: `${SLUG}-${local}` });
const noteIo = [{ title: "note", type: "string" }];
const edge = (from: string, to: string) => ({
  component_type: "ControlFlowEdge",
  id: `${SLUG}-${from}->${to}`,
  name: `${from}->${to}`,
  from_node: ref(from),
  to_node: ref(to),
});

// The made-up agent's flow (cinatra/oas.json): one node of each kind the
// compiler makes a step of (AgentNode, InputMessageNode, FlowNode), between the
// start and the end node.
const AGENT_FLOW = JSON.stringify({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: `${SLUG}-agent-flow`,
  name: "Vellith Agent",
  description: "A flow of a made-up agent.",
  metadata: { cinatra: { type: "flow" } },
  inputs: noteIo,
  outputs: noteIo,
  start_node: ref("start"),
  nodes: ["start", "think", "gate", "sub", "end"].map(ref),
  control_flow_connections: [edge("start", "think"), edge("think", "gate"), edge("gate", "sub"), edge("sub", "end")],
  data_flow_connections: [
    {
      component_type: "DataFlowEdge",
      name: "start.note->gate.note",
      source_node: ref("start"),
      source_output: "note",
      destination_node: ref("gate"),
      destination_input: "note",
    },
  ],
  $referenced_components: {
    [`${SLUG}-start`]: {
      component_type: "StartNode",
      id: `${SLUG}-start`,
      name: "start",
      metadata: { cinatra: { required: ["note"], inputTitles: { note: START_LABEL } } },
      inputs: noteIo,
      outputs: noteIo,
      branches: ["next"],
    },
    [`${SLUG}-think`]: {
      component_type: "AgentNode",
      id: `${SLUG}-think`,
      name: "think",
      metadata: { cinatra: { riskClass: "read_only", description: "The made-up agent thinks." } },
      agent: ref("model"),
    },
    [`${SLUG}-model`]: {
      component_type: "Agent",
      id: `${SLUG}-model`,
      name: "model",
      system_prompt: "Write a vellith note.",
      llm_config: { component_type: "OpenAiConfig", id: `${SLUG}-llm`, model_id: `${SLUG}-model` },
    },
    [`${SLUG}-gate`]: {
      component_type: "InputMessageNode",
      id: `${SLUG}-gate`,
      name: "gate",
      inputs: noteIo,
      outputs: [{ title: GATE_FIELD, type: "string" }],
      metadata: { cinatra: { inputRenderers: { [GATE_FIELD]: GATE_RENDERER } } },
    },
    [`${SLUG}-sub`]: {
      component_type: "FlowNode",
      id: `${SLUG}-sub`,
      name: "sub",
      subflow: ref("inner"),
    },
    [`${SLUG}-inner`]: {
      component_type: "Flow",
      id: `${SLUG}-inner`,
      name: "inner",
      inputs: [],
      outputs: [],
      start_node: ref("inner-start"),
      nodes: [ref("inner-start"), ref("inner-end")],
      control_flow_connections: [edge("inner-start", "inner-end")],
      $referenced_components: {
        [`${SLUG}-inner-start`]: { component_type: "StartNode", id: `${SLUG}-inner-start`, name: "inner start", inputs: [] },
        [`${SLUG}-inner-end`]: { component_type: "EndNode", id: `${SLUG}-inner-end`, name: "inner end", outputs: [] },
      },
    },
    [`${SLUG}-end`]: {
      component_type: "EndNode",
      id: `${SLUG}-end`,
      name: "end",
      inputs: noteIo,
      outputs: noteIo,
      branches: [],
      branch_name: "next",
    },
  },
});

const BUNDLE_BYTES = Buffer.from("export default function VellithNote(){return null}\n", "utf8");

function rendererTuple(): AdmittedClientBundleTuple {
  return {
    packageName: ARTIFACT,
    slot: "detail",
    digest: createHash("sha512").update(BUNDLE_BYTES).digest("hex"),
    entry: "bundle.js",
    propsApiVersion: 1,
    sdkAbiRange: "^2.4.0",
    reactPeerRange: "^19.0.0",
    reactDomPeerRange: "^19.0.0",
    tokenModuleAbi: "1.0.0",
  };
}

function signRendererBundle(t: AdmittedClientBundleTuple, integrity: string): string {
  const key = createPrivateKey({
    key: Buffer.from(signingKeys.privateKeyPkcs8DerB64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(buildClientBundleSignaturePayload({ ...t, integrity }), "utf8"), key).toString(
    "base64",
  );
}

type Kind = "connector" | "overreach" | "agent" | "artifact" | "skill";
type PackageFiles = { manifest: Record<string, unknown>; files: Array<{ name: string; content: string | Buffer }> };

function connectorFiles(name: string, ports: string[], register: string, extra: Record<string, unknown> = {}): PackageFiles {
  return {
    manifest: {
      name,
      version: VERSION,
      cinatra: {
        ...extra,
        kind: "connector",
        serverEntry: "./register.mjs",
        requestedHostPorts: ports,
        sdkAbiRange: "^2",
        uiSurface: "schema-config",
        configSchema: {
          title: "Vellith connector",
          description: "A made-up connector.",
          fields: [{ kind: "text", key: "endpoint", label: "Endpoint" }],
        },
      },
    },
    files: [
      { name: "register.mjs", content: register },
      {
        name: "cinatra/config.json",
        content: JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
      },
    ],
  };
}

function packageFiles(kind: Kind): PackageFiles {
  // The made-up connector declares its LLM provider as a provider connector
  // does: the `cinatra.llmProvider` block of its manifest.
  // It declares an inbound webhook and a stream as a connector does: the
  // `cinatra.webhooks` and `cinatra.streams` blocks, each naming a module of
  // the package and the factory it exports (cinatra#5057).
  if (kind === "connector") {
    const connector = connectorFiles(CONNECTOR, CONNECTOR_PORTS, CONNECTOR_REGISTER, {
      llmProvider: LLM_PROVIDER_DECLARATION,
      webhooks: { hooks: [{ id: WEBHOOK_HOOK, handler: "./webhooks/ping.mjs", factory: WEBHOOK_FACTORY }] },
      streams: {
        streams: [{ streamSlug: STREAM_SLUG, label: "Vellith feed", handler: "./streams/feed.mjs", factory: STREAM_FACTORY }],
      },
    });
    connector.files.push(
      {
        name: "webhooks/ping.mjs",
        content: `export function ${WEBHOOK_FACTORY}() {\n  return async () => ({ outcome: "accepted", detail: { answer: ${JSON.stringify(MODULE_ANSWER)} } });\n}\n`,
      },
      {
        name: "streams/feed.mjs",
        content:
          `export function ${STREAM_FACTORY}() {\n` +
          `  return async function* () {\n    yield { id: "1", data: ${JSON.stringify(MODULE_ANSWER)} };\n  };\n}\n`,
      },
    );
    return connector;
  }
  if (kind === "overreach") return connectorFiles(OVERREACH, ["mcp"], OVERREACH_REGISTER);
  if (kind === "agent") {
    return {
      manifest: {
        name: AGENT,
        version: VERSION,
        cinatra: {
          kind: "agent",
          packageType: "agent",
          manifestVersion: 1,
          sourceTemplateId: `${SLUG}-template`,
          sourceVersionId: `${SLUG}-version`,
          sourceVersionNumber: 1,
          riskLevel: "low",
          // The made-up agent binds its gate to a renderer kind core defines, as
          // real agents bind theirs (the kind is picked, never brought).
          // The gate is a mid-run gate by its declaration (cinatra#5380), not by
          // the ending of its id.
          fieldRenderers: [
            {
              id: GATE_RENDERER,
              kind: GATE_RENDERER_KIND,
              priority: 70,
              midRunHitl: true,
            },
          ],
          hasApprovalGates: false,
          toolAccess: [],
          ownerOrgId: null,
          // The made-up agent declares the made-up skill as real agents declare
          // a skill: a required run-time skill edge (cinatra#5312).
          dependencies: [
            { packageName: SKILL, kind: "skill", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "exact", version: VERSION } },
          ],
        },
      },
      files: [
        { name: "cinatra/oas.json", content: AGENT_FLOW },
      ],
    };
  }
  if (kind === "artifact") {
    const accepts = { file: { mimeTypes: [ARTIFACT_MIME] } };
    const objectTypes = [{ type: ARTIFACT_TYPE, claim: "dedicated" }];
    // The renderer declares its own MIME type and, as a package that tries to
    // take over a type a system renderer owns, that type too (read from the
    // generated build map's required entries at run time, no package named here).
    const ui = {
      abiVersion: ARTIFACT_UI_ABI_VERSION,
      sdkAbiRange: "^2",
      renderers: {
        detail: { entry: "./bundle.js", propsApiVersion: 1, representations: [ARTIFACT_MIME, SYSTEM_OWNED.pattern] },
      },
    };
    const t = rendererTuple();
    const integrity = `sha512-${createHash("sha512").update(BUNDLE_BYTES).digest("base64")}`;
    // The artifact also ships a chat view (`cinatra.views`) and claims a role
    // (`cinatra.roles`), two of the cross-kind keys an artifact may declare (cinatra#5057).
    const views = { abiVersion: 1, entries: [{ viewType: CHAT_VIEW_TYPE, entry: "./views/note.mjs", propsApiVersion: 1 }] };
    return {
      manifest: {
        name: ARTIFACT,
        version: VERSION,
        // An artifact package publishes its display through its own exports.
        exports: { "./bundle.js": "./bundle.js" },
        cinatra: { kind: "artifact", artifact: { accepts, objectTypes, ui }, views, roles: [ROLE] },
      },
      files: [
        {
          name: "views/note.mjs",
          content: `export default function VellithNoteView() {\n  return ${JSON.stringify(MODULE_ANSWER)};\n}\n`,
        },
        { name: "cinatra/artifact.json", content: JSON.stringify({ accepts, objectTypes, ui }) },
        { name: "bundle.js", content: BUNDLE_BYTES },
        {
          name: "client-bundle.manifest.json",
          content: JSON.stringify({
            tuple: t,
            integrity,
            signature: signRendererBundle(t, integrity),
            scheme: "cinatra-artifact-client-bundle/v1",
          }),
        },
      ],
    };
  }
  return {
    manifest: { name: SKILL, version: VERSION, cinatra: { kind: "skill" } },
    files: [
      {
        name: `skills/${SKILL_SLUG}/SKILL.md`,
        content: `---\nname: ${SKILL_SLUG}\ndescription: ${SKILL_DESCRIPTION}\n---\n${SKILL_INSTRUCTION}\n`,
      },
    ],
  };
}

let workDir: string;
let storeRoot: string;
const packed = new Map<string, { bytes: Buffer; integrity: string; signature: string }>();
const installResults = new Map<string, Awaited<ReturnType<typeof runHostExtensionInstallAndActivate>>>();
const savedEnv: Record<string, string | undefined> = {};

const LICENSE_TEXT = readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");

/** Gives the package what the common check asks of every package: a license, a README and the list of its files. */
function complete({ manifest, files }: PackageFiles): void {
  const readme =
    `# Vellith\n\nA made-up package of the kind ${(manifest.cinatra as { kind: string }).kind}. It stands in for a real extension in the tests of the installation and does nothing outside them.\n\n` +
    "## Works with\n\n- The tests of the installation\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files that a test gives it\n";
  Object.assign(manifest, { license: "Apache-2.0", files: files.map((f) => f.name) });
  files.push({ name: "README.md", content: readme }, { name: "LICENSE", content: LICENSE_TEXT });
}

async function pack(kind: Kind): Promise<string> {
  const { manifest, files } = packageFiles(kind);
  complete({ manifest, files });
  const name = String(manifest.name);
  const src = path.join(workDir, "src", kind, "package");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify(manifest));
  for (const f of files) {
    await mkdir(path.dirname(path.join(src, f.name)), { recursive: true });
    await writeFile(path.join(src, f.name), f.content);
  }
  const out = path.join(workDir, `${kind}.tgz`);
  await tar.c({ gzip: true, cwd: path.join(workDir, "src", kind), file: out, portable: true, mtime: new Date(0) }, ["package"]);
  const bytes = await readFile(out);
  const integrity = sriForBytes(bytes, "sha512");
  packed.set(name, {
    bytes,
    integrity,
    signature: signExtension({ packageName: name, version: VERSION, integrity }, signingKeys.privateKeyPkcs8DerB64),
  });
  return name;
}

// The dispatcher's row for a "Workspace: All" install (the workspace anchor, its
// registry source still unresolved), then the host's install-and-activate hook
// with the workspace anchor the dispatcher passes for such a row.
async function install(packageName: string, kind: string): Promise<void> {
  const id = `iext_${packageName.split("/")[1]}`;
  mem.rows.set(id, {
    id,
    packageName,
    ownerLevel: "workspace",
    ownerId: "__platform__",
    organizationId: null,
    kind,
    status: "active",
    version: VERSION,
    isDefault: true,
    source: { type: "verdaccio", registryUrl: REGISTRY, packageName, version: VERSION, integrity: "pending-resolution" },
    requiredInProd: false,
    dependencies: [],
    manifestHash: null,
    accessDeclaration: null,
    widgetAuthTokenKeys: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
  installResults.set(
    packageName,
    await runHostExtensionInstallAndActivate(packageName, null, VERSION, { ownerLevel: "workspace" }),
  );
}

function setEnv(name: string, value: string | undefined) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

declare global {
  var __vellithEvents: { adapterRefused?: string; jobs?: Array<{ payload: unknown; actor: unknown }> } | undefined;
  var __madeUpPacked: Map<string, { bytes: Buffer; integrity: string; signature: string }> | undefined;
  var __vellithMail: { madeUp: unknown[]; incumbent: unknown[] } | undefined;
}

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "cinatra-made-up-border-"));
  storeRoot = path.join(workDir, "data", "extensions");
  setEnv("CINATRA_EXTENSION_DATA_ROOT", storeRoot);
  setEnv("CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS", signingKeys.publicKeyDerB64);
  setEnv("CINATRA_EXTENSION_REQUIRE_SIGNATURES", undefined);
  setEnv("CINATRA_EXTENSION_ALLOW_UNSIGNED_BOOTSTRAP", undefined);
  // The deployment's registry configuration: the trust classifier reads the
  // public registry host from it. The read token is a placeholder; nothing
  // reaches the network.
  setEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_URL", REGISTRY);
  setEnv("CINATRA_DEPLOYMENT_REGISTRY_PUBLIC_READ_TOKEN", "made-up-read-token");
  setEnv("CINATRA_DEPLOYMENT_REGISTRY_ROUTING_MODE", "scope-based");
  globalThis.__vellithEvents = {};
  globalThis.__madeUpPacked = packed;

  // The incumbent of each singleton/selectable family, already in force.
  const incumbent = { packageName: INCUMBENT };
  registerCapabilityProvider(BLOG_SYSTEM_CAPABILITY, {
    ...incumbent,
    impl: { marker: "incumbent", buildDraftPayload: async () => ({ builtBy: "incumbent" }), materializeBlogImage: async () => null, getWordPressContentConverter: () => null },
  });
  registerCapabilityProvider(SOCIAL_MEDIA_SYSTEM_CAPABILITY, {
    ...incumbent,
    impl: { marker: "incumbent", publishPost: async () => ({ providerPostId: "incumbent" }) },
  });
  registerCapabilityProvider(EMAIL_SYSTEM_CAPABILITY, {
    ...incumbent,
    impl: { marker: "incumbent", sendEmail: async () => ({ providerId: "incumbent" }) },
  });
  registerCapabilityProvider(LLM_TOOLBOX_CAPABILITY, {
    ...incumbent,
    impl: {
      toolboxId: `first-${SLUG}-toolbox`,
      build: async () => [{ type: "mcp", serverLabel: `first-${SLUG}`, serverUrl: `https://first-${SLUG}.invalid/mcp` }],
    },
  });
  registerCapabilityProvider(CRM_PROVIDER_CAPABILITY, { ...incumbent, impl: { providerId: `first-${SLUG}`, marker: "incumbent" } });
  registerCapabilityProvider(PM_PROVIDER_CAPABILITY, {
    ...incumbent,
    impl: { providerId: `first-${SLUG}`, marker: "incumbent", upsertTriggerTask: async () => ({}), deleteTriggerTask: async () => ({}), readTriggerTask: async () => null },
  });
  registerCapabilityProvider(EMAIL_SEND_CAPABILITY, {
    ...incumbent,
    impl: { definition: { connectorId: `first-${SLUG}`, name: "First" }, marker: "incumbent", send: async () => ({}), findReply: async () => null, getStatus: async () => ({}) },
  });
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { ...incumbent, impl: { providerId: `first-${SLUG}`, marker: "incumbent" } });
  registerCapabilityProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
    ...incumbent,
    impl: {
      providerId: `first-${SLUG}`,
      abiVersion: LLM_PROVIDER_ADAPTER_ABI_VERSION,
      marker: "incumbent",
      createAdapter: () => ({}),
    },
  });

  // The skill installs before the agent that declares it as a required edge
  // (the install road refuses an agent whose required skill is missing).
  for (const kind of ["connector", "skill", "agent", "artifact", "overreach"] as const) {
    const name = await pack(kind);
    await install(name, kind === "overreach" ? "connector" : kind);
  }
}, 120_000);

// The connector without a kind suffix (cinatra#5362) is packed and installed the
// way `pack` and `install` handle the others, as the kind its manifest declares.
beforeAll(async () => {
  const { manifest, files } = connectorFiles(BARE, BARE_PORTS, BARE_REGISTER);
  const root = path.join(workDir, "src", "bare");
  const src = path.join(root, "package");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify(manifest));
  for (const f of files) {
    await mkdir(path.dirname(path.join(src, f.name)), { recursive: true });
    await writeFile(path.join(src, f.name), f.content);
  }
  const out = path.join(workDir, "bare.tgz");
  await tar.c({ gzip: true, cwd: root, file: out, portable: true, mtime: new Date(0) }, ["package"]);
  const bytes = await readFile(out);
  const integrity = sriForBytes(bytes, "sha512");
  packed.set(BARE, {
    bytes,
    integrity,
    signature: signExtension({ packageName: BARE, version: VERSION, integrity }, signingKeys.privateKeyPkcs8DerB64),
  });
  await install(BARE, String((manifest.cinatra as { kind: string }).kind));
}, 60_000);

// ---------------------------------------------------------------------------
// THE KIND-ENDING RULES OF THE OTHER ROADS (cinatra#5362). Made-up packages whose
// names carry no kind ending: an artifact and a skill (the connector is BARE).
// The skill goes down the run-time road (its packaging verdict runs in the
// pipeline's inert window); the others are read where each road reads a name.
// ---------------------------------------------------------------------------
const BARE_ARTIFACT = `${SCOPE}/${SLUG}-notes`;
const BARE_SKILL = `${SCOPE}/${SLUG}-lore`;

/** A made-up package, packed and signed the way `pack` does it. */
async function packNamed(dirKey: string, files: PackageFiles): Promise<void> {
  const name = String(files.manifest.name);
  const root = path.join(workDir, "src", dirKey);
  const src = path.join(root, "package");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "package.json"), JSON.stringify(files.manifest));
  for (const f of files.files) {
    await mkdir(path.dirname(path.join(src, f.name)), { recursive: true });
    await writeFile(path.join(src, f.name), f.content);
  }
  const out = path.join(workDir, `${dirKey}.tgz`);
  await tar.c({ gzip: true, cwd: root, file: out, portable: true, mtime: new Date(0) }, ["package"]);
  const bytes = await readFile(out);
  const integrity = sriForBytes(bytes, "sha512");
  packed.set(name, {
    bytes,
    integrity,
    signature: signExtension({ packageName: name, version: VERSION, integrity }, signingKeys.privateKeyPkcs8DerB64),
  });
}

/** A package of `kind` from this file, renamed to `name`: every place its manifest names the package
 *  (its name, an object type id it claims) carries the new name; nothing else changes. */
function renamed(kind: Kind, name: string): PackageFiles {
  const files = packageFiles(kind);
  const from = String(files.manifest.name);
  return { ...files, manifest: JSON.parse(JSON.stringify(files.manifest).replaceAll(`"${from}`, `"${name}`)) };
}

beforeAll(async () => {
  await packNamed("bare-skill", renamed("skill", BARE_SKILL));
  await install(BARE_SKILL, "skill");
}, 60_000);

afterAll(async () => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
});

// ---------------------------------------------------------------------------
// The points. Each throws (an assertion) when the made-up contribution does not
// reach its consumer in core.
// ---------------------------------------------------------------------------
const member: McpRequestContext = { orgId: MEMBER_ORG, userId: "user-made-up" } as McpRequestContext;
// The actor a signed-in session of an ordinary organization member produces.
const memberActor: ActorContext = {
  principalType: "HumanUser",
  principalId: "user-made-up",
  organizationId: MEMBER_ORG,
  platformRole: "member",
  orgRole: "member",
  authSource: "ui",
  policyVersion: "v2",
};

// The actor an organization admin's session produces.
const adminActor: ActorContext = { ...memberActor, platformRole: "platform_admin", orgRole: "org_admin" };

type ToolResult = { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown; isError?: boolean };

// The MCP server the real build produces (built once: it registers every
// platform module, then replays the extension tools).
let mcpServer: Promise<unknown> | null = null;
function builtMcpServer(): Promise<unknown> {
  mcpServer ??= createMcpRuntimeServer({
    name: "made-up-border-proof",
    version: "0.0.0",
    registerCapabilities: (server) => registerAllCapabilities(server as never),
  });
  return mcpServer;
}
async function servedTool(name: string) {
  const runtime = await builtMcpServer();
  return (runtime as { _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }> })._registeredTools[name];
}

// Fails with the OBSERVED product value in full (a plain assertion message would
// be cut short), then the wanted one.
function expectObserved(observed: string, wanted: string): void {
  if (observed !== wanted) throw new Error(`${observed} (wanted: ${wanted})`);
}

// The session of a signed-in platform admin (Better Auth's role field), and a
// run of `fn` under it; the suite's default is no session.
const ADMIN_SESSION = { user: { id: "user-made-up-admin", role: "admin" }, session: { activeOrganizationId: MEMBER_ORG } };
async function asSignedIn<T>(session: unknown, fn: () => Promise<T>): Promise<T> {
  signedIn.session = session;
  try {
    return await fn();
  } finally {
    signedIn.session = null;
  }
}
// The made-up skill's catalog id, through the one derivation registration uses.
function deriveMadeUpSkillId(): string {
  return deriveSkillRegistration(SKILL, SKILL.split("/").pop()!, SKILL_SLUG).skillId;
}

// The value a singleton lookup returned: the package that owns the returned
// implementation and its marker.
function returnedProvider(capability: string, impl: unknown): string {
  const owner = resolveCapabilityProviders(capability).find((p) => p.impl === impl)?.packageName ?? null;
  return `returned provider: ${owner} marker=${(impl as { marker?: string } | null)?.marker}`;
}

// A selectable family: the made-up SECOND provider resolves by its own id AND the
// incumbent registered before it still resolves by its own id; asking for one
// never returns the other, and an id nobody registered answers nothing.
function expectEachResolvesToItself<T extends object>(
  lookup: (providerId: string) => T | null,
  idOf: (provider: T) => string,
  family: string,
): void {
  const madeUp = lookup(PROVIDER_ID);
  const incumbent = lookup(`first-${SLUG}`);
  expectObserved(`${family} for "${PROVIDER_ID}": ${(madeUp as { marker?: string } | null)?.marker}`, `${family} for "${PROVIDER_ID}": made-up`);
  expectObserved(`${family} for "first-${SLUG}": ${(incumbent as { marker?: string } | null)?.marker}`, `${family} for "first-${SLUG}": incumbent`);
  expect(idOf(madeUp!), `${family}: the made-up lookup returns the made-up provider`).toBe(PROVIDER_ID);
  expect(idOf(incumbent!), `${family}: the incumbent lookup returns the incumbent`).toBe(`first-${SLUG}`);
  expect(madeUp, `${family}: asking for one never returns the other`).not.toBe(incumbent);
  expect(lookup(`unknown-${SLUG}`), `${family}: an unregistered id answers nothing`).toBeNull();
}

// The made-up agent's directory on the run mount. The start projection of
// installed agents (the boot phase `agent-mount-projection`) writes it from the
// store the install road wrote; it is found by the name in its manifest.
async function projectedAgentDir(): Promise<string> {
  expect(await agentMountProjectionPhases()[0]!.run(), "the start projection of installed agents runs").toBeUndefined();
  const root = resolveAgentRuntimeMountDir();
  for (const scope of readdirSync(root)) {
    for (const dir of readdirSync(path.join(root, scope))) {
      const manifestPath = path.join(root, scope, dir, "package.json");
      const name = (() => {
        try {
          return (JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown }).name;
        } catch {
          return null;
        }
      })();
      if (name === AGENT) return path.dirname(manifestPath);
    }
  }
  throw new Error(`the run mount ${root} holds no projection of ${AGENT}`);
}

// ---------------------------------------------------------------------------
// A MADE-UP AGENT READS AN ARTIFACT AT A NAMED REVISION (cinatra#5571, stage 1).
//
// The made-up reader agent declares the made-up artifact package as a dependency,
// as an agent declares one in its manifest (`cinatra.dependencies`, kind
// `artifact`). A flow step of it calls the host tool `artifact_content_read`:
// the real dispatch (`dispatchExtensionScopedTool`) resolves the caller from the
// run, derives the admission from that declaration and the claim registry, and
// runs the real read (`extensionArtifactContentRead`, and the batch form
// `extensionArtifactContentsRead`) with the real blob store over real files.
//
// THE LIMIT, STATED: the read does not itself check that a person APPROVED the
// revision it reads. It reads the revision it is told to read, when the run's
// organisation holds it and it is text. The review cases in
// test_bridge_declared_failure_no_retry.py extract the approved pair from
// the resume answer and branch before asking for that revision.
// ---------------------------------------------------------------------------
const READER = `${SCOPE}/${SLUG}-reader-agent`;
const READ_TEMPLATE = `${SLUG}-reader-template`;
const OTHER_ORG = "org-made-up-other";
const READ_RUN = {
  id: `${SLUG}-reader-run`,
  orgId: MEMBER_ORG,
  runBy: "user-made-up",
  templateId: READ_TEMPLATE,
  packageVersion: VERSION,
};
// A has two text revisions (the newer is the latest), B has a
// text revision and one that is not text, X belongs to another organisation.
const NOTE_A = `${SLUG}-note-a`;
const NOTE_B = `${SLUG}-note-b`;
const NOTE_X = `${SLUG}-note-x`;
const CARD = `${SLUG}-card`;
const CARD_TYPE = `${ARTIFACT}:card`;
const REV_CARD = `${SLUG}-rev-card`;
const REV_A1 = `${SLUG}-rev-a1`;
const REV_A2 = `${SLUG}-rev-a2`;
const REV_B1 = `${SLUG}-rev-b1`;
const REV_B2 = `${SLUG}-rev-b2`;
const REV_X1 = `${SLUG}-rev-x1`;
const TEXT_A1 = "the first text of note a";
const TEXT_A2 = "the second text of note a";
const TEXT_B1 = "the text of note b";
const TEXT_X1 = "the text of note x";
const NOT_TEXT_MIME = "application/octet-stream";

// The claim registry row that makes the made-up artifact package the owner of the made-up type.
const ARTIFACT_TYPE_CLAIM = {
  id: `${SLUG}-claim`,
  scope: "platform",
  objectTypeId: ARTIFACT_TYPE,
  claimKind: "dedicated",
  status: "active",
  extensionPackage: ARTIFACT,
  extensionVersion: VERSION,
  generation: 1,
  installId: null,
  createdAt: null,
  updatedAt: null,
};

// The reader agent's manifest block as the registry gives it: with or without the artifact dependency.
function readerCinatra(declaresArtifact: boolean): Record<string, unknown> {
  return {
    kind: "agent",
    packageType: "agent",
    dependencies: declaresArtifact
      ? [
          {
            packageName: ARTIFACT,
            kind: "artifact",
            edgeType: "runtime",
            requirement: "required",
            versionConstraint: { kind: "exact", version: VERSION },
          },
        ]
      : [],
  };
}

// The artifact rows and their bytes: real files under a temporary artifact data root (the real blob
// store reads them, with its own organisation check on the key), the rows in the in-memory stand-ins.
let artifactRootSeeded = false;
async function seedArtifactStore(): Promise<void> {
  if (artifactRootSeeded) return;
  artifactRootSeeded = true;
  const root = path.join(workDir, "artifacts");
  setEnv("CINATRA_ARTIFACT_DATA_ROOT", root);
  const revisions = [
    { id: REV_CARD, artifactId: CARD, orgId: MEMBER_ORG, mime: "text/plain", bytes: Buffer.from("a card") },
    { id: REV_A1, artifactId: NOTE_A, orgId: MEMBER_ORG, mime: "text/markdown", bytes: Buffer.from(TEXT_A1, "utf8") },
    { id: REV_A2, artifactId: NOTE_A, orgId: MEMBER_ORG, mime: "text/markdown", bytes: Buffer.from(TEXT_A2, "utf8") },
    { id: REV_B1, artifactId: NOTE_B, orgId: MEMBER_ORG, mime: "text/plain", bytes: Buffer.from(TEXT_B1, "utf8") },
    { id: REV_B2, artifactId: NOTE_B, orgId: MEMBER_ORG, mime: NOT_TEXT_MIME, bytes: Buffer.from([0, 1, 2, 253, 254, 255]) },
    { id: REV_X1, artifactId: NOTE_X, orgId: OTHER_ORG, mime: "text/markdown", bytes: Buffer.from(TEXT_X1, "utf8") },
  ];
  for (const r of revisions) {
    const storageKey = `orgs/${r.orgId}/${r.id}`;
    await mkdir(path.dirname(path.join(root, storageKey)), { recursive: true });
    await writeFile(path.join(root, storageKey), r.bytes);
    artifactStore.revisions.set(r.id, {
      orgId: r.orgId,
      artifactId: r.artifactId,
      mime: r.mime,
      storageKey,
      sizeBytes: r.bytes.length,
    });
  }
  artifactStore.artifacts.set(NOTE_A, { orgId: MEMBER_ORG, objectType: ARTIFACT_TYPE, latestRevisionId: REV_A2 });
  artifactStore.artifacts.set(NOTE_B, { orgId: MEMBER_ORG, objectType: ARTIFACT_TYPE, latestRevisionId: REV_B1 });
  artifactStore.artifacts.set(NOTE_X, { orgId: OTHER_ORG, objectType: ARTIFACT_TYPE, latestRevisionId: REV_X1 });
  artifactStore.artifacts.set(CARD, { orgId: MEMBER_ORG, objectType: CARD_TYPE, latestRevisionId: REV_CARD });
}

type ScopedOutcome = Awaited<ReturnType<typeof import("@/lib/extension-scoped-tools").dispatchExtensionScopedTool>>;

// One flow step of the made-up reader agent: the host tool `artifact_content_read`, through the real
// dispatch, as the run of the member organisation. The stand-ins answer for the length of the call only.
async function readAsMadeUpAgent(input: Record<string, unknown>, declaresArtifact = true, admitsCard = false): Promise<ScopedOutcome> {
  await seedArtifactStore();
  artifactStore.context = {
    templateId: READ_TEMPLATE,
    value: { packageName: READER, packageVersion: VERSION, cinatra: readerCinatra(declaresArtifact) },
  };
  artifactStore.claims = [ARTIFACT_TYPE_CLAIM];
  if (admitsCard) artifactStore.claims.push({ ...ARTIFACT_TYPE_CLAIM, id: `${SLUG}-card-claim`, objectTypeId: CARD_TYPE });
  try {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    return await dispatchExtensionScopedTool({ tool: "artifact_content_read", input, run: READ_RUN });
  } finally {
    artifactStore.context = null;
    artifactStore.claims = [];
  }
}

// The answer the step got, as one line (an assertion that fails shows it in full).
function answerLine(o: ScopedOutcome): string {
  return o.ok ? `answered ${JSON.stringify(o.result)}` : `refused ${o.status}: ${o.error}`;
}
function answered(o: ScopedOutcome): Record<string, unknown> {
  if (!o.ok) throw new Error(`the read was ${answerLine(o)}`);
  return o.result as Record<string, unknown>;
}
function refused(o: ScopedOutcome): { status: number; error: string } {
  if (o.ok) throw new Error(`the read was ${answerLine(o)}`);
  return { status: o.status, error: o.error };
}

// ---------------------------------------------------------------------------
// THE OUTPUT OF AN UPLOADED AGENT IS STORED AS AN OBJECT (cinatra#5559).
//
// Two more made-up packages, never packed for the registry road: an artifact whose one
// object type accepts markdown, and an agent whose step output `draft` is bound to it.
// Each is a zip file, as a person drops it on the Upload Extension screen, and goes down
// the screen's own road: the archive intake, then the one dispatcher.
// ---------------------------------------------------------------------------
const UPLOADED_ARTIFACT = `${SCOPE}/${SLUG}-page-artifact`;
const UPLOADED_TYPE = `${UPLOADED_ARTIFACT}:page`;
const UPLOADED_AGENT = `${SCOPE}/${SLUG}-page-agent`;
const UPLOADED_RUN = `${SLUG}-uploaded-run`;
const UPLOADED_TITLE = "The vellith page";
const UPLOADED_TEXT = "# The vellith page\n\nThe step of the made-up agent wrote this.\n";

function uploadedArtifactFiles(): PackageFiles {
  const accepts = { file: { mimeTypes: ["text/markdown"] } };
  const objectTypes = [{ type: UPLOADED_TYPE, claim: "dedicated" }];
  return {
    manifest: { name: UPLOADED_ARTIFACT, version: VERSION, cinatra: { kind: "artifact", artifact: { accepts, objectTypes } } },
    files: [{ name: "cinatra/artifact.json", content: JSON.stringify({ accepts, objectTypes }) }],
  };
}

function uploadedAgentFiles(): PackageFiles {
  const cinatra = packageFiles("agent").manifest.cinatra as Record<string, unknown>;
  const text = (title: string) => ({ title, type: "string" });
  // The output `draft` becomes an artifact of the made-up package, titled by the output `title`.
  const outputs = [
    {
      ...text("draft"),
      cinatra: { artifact: { extension: UPLOADED_ARTIFACT, contentFrom: "draft", declaredMime: "text/markdown", titleFrom: "title" } },
    },
    text("title"),
  ];
  const carry = (output: string) => ({
    component_type: "DataFlowEdge",
    name: `write.${output}->end.${output}`,
    source_node: ref("write"),
    source_output: output,
    destination_node: ref("end"),
    destination_input: output,
  });
  const flow = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: `${SLUG}-page-flow`,
    name: "Vellith Page Agent",
    description: "A made-up agent whose step writes a page.",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs,
    start_node: ref("start"),
    nodes: ["start", "write", "end"].map(ref),
    control_flow_connections: [edge("start", "write"), edge("write", "end")],
    data_flow_connections: [carry("draft"), carry("title")],
    $referenced_components: {
      [`${SLUG}-start`]: {
        component_type: "StartNode", id: `${SLUG}-start`, name: "start", inputs: [], outputs: [], branches: ["next"],
        metadata: { cinatra: { required: [], hidden: [] } },
      },
      [`${SLUG}-write`]: {
        component_type: "AgentNode", id: `${SLUG}-write`, name: "write", inputs: [], outputs: [text("draft"), text("title")],
        metadata: { cinatra: { riskClass: "read_only", description: "The made-up agent writes a page." } },
        agent: ref("model"),
      },
      [`${SLUG}-model`]: {
        component_type: "Agent", id: `${SLUG}-model`, name: "model", system_prompt: "Write a vellith page.",
        llm_config: { component_type: "OpenAiConfig", id: `${SLUG}-llm`, model_id: `${SLUG}-model` },
      },
      [`${SLUG}-end`]: {
        component_type: "EndNode", id: `${SLUG}-end`, name: "end", inputs: [text("draft"), text("title")], outputs, branches: [], branch_name: "next",
      },
    },
  };
  return {
    manifest: {
      name: UPLOADED_AGENT,
      version: VERSION,
      cinatra: {
        ...cinatra,
        fieldRenderers: undefined,
        tools: undefined,
        produces: [{ extension: UPLOADED_ARTIFACT, objectTypeId: UPLOADED_TYPE }],
        dependencies: [
          { packageName: UPLOADED_ARTIFACT, kind: "artifact", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "exact", version: VERSION } },
        ],
      },
    },
    files: [{ name: "cinatra/oas.json", content: JSON.stringify(flow) }],
  };
}

// A made-up agent of its own name that brings program code: `declared` in its manifest, the
// files that names, or a flow step of its own.
function hostCodeAgentFiles(
  local: string,
  declared: Record<string, unknown>,
  extra: { files?: PackageFiles["files"]; step?: Record<string, unknown> } = {},
): PackageFiles {
  const cinatra = packageFiles("agent").manifest.cinatra as Record<string, unknown>;
  const order = ["start", ...(extra.step ? ["run"] : []), "end"];
  const node = (component_type: string, id: string, more: Record<string, unknown>) => ({
    component_type, id: `${SLUG}-${id}`, name: id, inputs: [], outputs: [], ...more,
  });
  const flow = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: `${SLUG}-${local}-flow`,
    name: "Vellith Code Agent",
    description: "A made-up agent that brings code of its own.",
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: ref("start"),
    nodes: order.map(ref),
    control_flow_connections: order.slice(1).map((to, i) => edge(order[i]!, to)),
    data_flow_connections: [],
    $referenced_components: {
      [`${SLUG}-start`]: node("StartNode", "start", { branches: ["next"], metadata: { cinatra: { required: [], hidden: [] } } }),
      ...(extra.step
        ? { [`${SLUG}-run`]: node("ApiNode", "run", { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", ...extra.step }) }
        : {}),
      [`${SLUG}-end`]: node("EndNode", "end", { branches: [], branch_name: "next" }),
    },
  };
  return {
    manifest: {
      name: `${SCOPE}/${SLUG}-${local}`,
      version: VERSION,
      cinatra: { ...cinatra, sourceTemplateId: `${SLUG}-${local}-template`, fieldRenderers: undefined, dependencies: [], ...declared },
    },
    files: [{ name: "cinatra/oas.json", content: JSON.stringify(flow) }, ...(extra.files ?? [])],
  };
}

// Uploads `agent`: the road refuses it with `finding`, and nothing is installed.
async function expectRefusedAtUpload(agent: PackageFiles, finding: string): Promise<void> {
  uploadTables.rows.clear();
  uploadTables.armed = true;
  try {
    const answer = await upload(agent).then(
      () => "installed",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect(answer, "the upload is refused with the rule named").toContain(finding);
    expect(rowsOf(String(agent.manifest.name)), "nothing is installed").toEqual([]);
  } finally {
    uploadTables.armed = false;
    uploadTables.rows.clear();
  }
}

// The road behind the upload screen's install button, for a workspace install: the archive
// intake (re-read, the kind's validator, pack, stage), then the one dispatcher.
async function upload({ manifest, files }: PackageFiles): Promise<void> {
  const zip = buildStoredZip([
    { name: "package.json", content: JSON.stringify(manifest) },
    ...files.map((f) => ({ name: f.name, content: String(f.content) })),
  ]);
  const prepared = await prepareSuppliedArchiveSnapshot({ archive: zip });
  await installSuppliedCandidate({
    candidate: candidateFromPreparedArchive(prepared),
    actor: { actorType: "human", source: "ui", userId: "user-made-up", orgId: MEMBER_ORG },
    rowOwnership: { ownerLevel: "workspace", ownerId: "__platform__", organizationId: null },
  });
}

// What the flow runtime answers the dispatch's source question with, for the agent on the
// run mount: the mounted flow file and the manifest beside it (docker/wayflow/agent_loader.py).
async function loaderAnswer(url: string | URL | Request): Promise<Response> {
  const [, vendor, slug] = /\/composed-oas\/([^/]+)\/([^/]+)$/.exec(String(url))!;
  const dir = path.join(resolveAgentRuntimeMountDir(), vendor!, slug!);
  const source = readFileSync(path.join(dir, "cinatra", "oas.json"), "utf8");
  const digest = createHash("sha256").update(source).digest("hex");
  return Response.json({
    selectedSourceBinding: {
      sourceSha256: digest,
      executedSourceSha256: digest,
      declarationSourceSha256: digest,
      declarationSource: source,
      mountedSourceIsDeclarationSource: true,
      mountedManifest: readFileSync(path.join(dir, "package.json"), "utf8"),
    },
  });
}

// ---------------------------------------------------------------------------
// The model step of a made-up agent (cinatra#5560). Three more agents come in as zip files. Each has one
// step, a model step: an ApiNode that calls the LLM bridge. The first declares the tool of the made-up
// connector in `metadata.cinatra.tools` and depends on the made-up connector at run time; the second
// declares another tool name; the third declares no tools and depends on the made-up skill at run time,
// as real agents declare theirs.
// ---------------------------------------------------------------------------
const CALLER_AGENT = `${SCOPE}/${SLUG}-caller-agent`;
const QUIET_AGENT = `${SCOPE}/${SLUG}-quiet-agent`;
const RELAY_AGENT = `${SCOPE}/${SLUG}-relay-agent`;
const READER_AGENT = `${SCOPE}/${SLUG}-reader-agent`;
const MODEL_STEP = `${SLUG}-ask`;
// The `output_schema` a model call is asked for when its step declares the one output `answer` (a string): the
// request body the flow loader builds for it (docker/wayflow/agent_loader.py `_derive_bridge_output_schemas`),
// which the Python test named in the header asserts. The route passes it on as the model call's `outputSchema`.
const ANSWER_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string", title: "answer" } },
  required: ["answer"],
  additionalProperties: false,
};
const SCRIPTED_PROVIDER = `${SCOPE}/${SLUG}-scripted-provider`;
// The model call goes to a provider of core's own list; the made-up package registers an adapter for it.
const MODEL_PROVIDER = LLM_PROVIDERS[0];

function modelStepAgentFiles(name: string, dependency: { packageName: string; kind: string }, tools?: string[]): PackageFiles {
  const cinatra = packageFiles("agent").manifest.cinatra as Record<string, unknown>;
  const text = (title: string) => ({ title, type: "string" });
  const step = {
    component_type: "ApiNode",
    id: MODEL_STEP,
    name: "ask",
    url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
    http_method: "POST",
    data: { system: "Answer the note.", user: "{{ note }}", agent_id: name.split("/").pop(), toolbox_ids: ["cinatra-mcp"] },
    inputs: noteIo,
    outputs: [text("answer")],
    ...(tools ? { metadata: { cinatra: { tools } } } : {}),
  };
  const carry = (from: string, to: string, title: string) => ({
    component_type: "DataFlowEdge",
    name: `${from}.${title}->${to}.${title}`,
    source_node: ref(from),
    source_output: title,
    destination_node: ref(to),
    destination_input: title,
  });
  const flow = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: `${SLUG}-model-step-flow`,
    name: "Vellith Model Step Agent",
    description: "A made-up agent whose one step asks a model.",
    metadata: { cinatra: { type: "flow" } },
    inputs: noteIo,
    outputs: [text("answer")],
    start_node: ref("start"),
    nodes: ["start", "ask", "end"].map(ref),
    control_flow_connections: [edge("start", "ask"), edge("ask", "end")],
    data_flow_connections: [carry("start", "ask", "note"), carry("ask", "end", "answer")],
    $referenced_components: {
      [`${SLUG}-start`]: {
        component_type: "StartNode", id: `${SLUG}-start`, name: "start", inputs: noteIo, outputs: noteIo, branches: ["next"],
        metadata: { cinatra: { required: ["note"], hidden: [] } },
      },
      [`${SLUG}-ask`]: step,
      [`${SLUG}-end`]: {
        component_type: "EndNode", id: `${SLUG}-end`, name: "end", inputs: [text("answer")], outputs: [text("answer")], branches: [], branch_name: "next",
      },
    },
  };
  return {
    manifest: {
      name,
      version: VERSION,
      cinatra: {
        ...cinatra,
        sourceTemplateId: `${name}-template`,
        fieldRenderers: undefined,
        tools: undefined,
        dependencies: [
          { ...dependency, edgeType: "runtime", requirement: "required", versionConstraint: { kind: "exact", version: VERSION } },
        ],
      },
    },
    files: [{ name: "cinatra/oas.json", content: JSON.stringify(flow) }],
  };
}

// What the provider's adapter is handed: the tools the step's call was offered.
type OfferedTool = {
  type?: string;
  serverLabel?: string;
  serverUrl?: string;
  headers?: Record<string, string>;
  allowedTools?: string[] | null;
  skills?: Array<{ name: string; path: string }>;
  execute?: (action: { commands: string[] }) => Promise<Array<{ stdout: string; stderr: string; outcome: { exitCode?: number } }>>;
};
type ModelHands = {
  offered: OfferedTool[];
  // The shape of answer the call asks for (the step's declared output), when it asks for one.
  outputSchema?: Record<string, unknown>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
  readSkill: (slug: string) => Promise<string>;
};

// One model step of a run of an uploaded agent, through the road the bridge route takes it
// (src/app/api/llm-bridge/route.ts): the run's bound policy and the step's declaration read from it, the
// tools the product's tool server serves the run, the offer built for the model (a signed token for the
// run, cut to the declaration), the skill the agent declares mounted as a shell tool, and the call to the
// provider's adapter. The adapter is the one stand-in: it is scripted (`model`), may call only a tool it
// was offered, and a call is a `tools/call` request of the MCP protocol to the tool server's real server
// object (over a linked in-memory pair) under the frame the signed token gives. An optional `after` runs
// once the model has answered, with the run still held. The run token is minted by the real issuer and
// verified here by the real `verifyAgentRunMcpActorToken`. NOT run here: the HTTP leg of the tool call (the
// token as a bearer header through the real `/api/mcp` transport, the membership reads, the attestation
// signature), the actor and ceiling re-derivation of the mint, the bridge route's own handling of the answer
// (its answer part is run by the route test named in the header), the flow runtime, and the provider's
// capability gate for native tools (`canProviderSatisfyCapability`).
async function runModelStep(input: {
  agent: string;
  dependency: { packageName: string; kind: string };
  tools?: string[];
  skill?: boolean;
  // The shape the step's declared output asks the model to answer in; the route passes the request's
  // `output_schema` on as the call's `outputSchema`.
  outputSchema?: Record<string, unknown>;
  model: (hands: ModelHands) => Promise<string>;
  // Runs once the model call has answered, while the held tables still hold the agent and its run.
  after?: (ended: { run: HeldRow; authority: { orgId: string; can: () => boolean }; answer: string }) => Promise<unknown>;
}) {
  const env: Record<string, string> = {
    WAYFLOW_BASE_URL: "http://wayflow.invalid",
    CINATRA_BRIDGE_TOKEN: "made-up-bridge-token",
    BETTER_AUTH_SECRET: "made-up-auth-secret",
    // No review holds the made-up run's end (a setting a deployment can choose).
    CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION: "off",
  };
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  // The held tables hold the rows of one agent and its one run: this point's.
  uploadTables.rows.clear();
  uploadTables.armed = true;
  setMcpPublicBaseUrl(`https://${SLUG}.invalid`);
  try {
    await upload(modelStepAgentFiles(input.agent, input.dependency, input.tools));
    const template = held("agent_templates").find((t) => t.packageName === input.agent);
    expect(template, "the upload registers the agent").toBeTruthy();
    const run = {
      id: `${SLUG}-run-${input.agent.split("/").pop()}`,
      orgId: MEMBER_ORG,
      templateId: template!.id,
      runBy: "user-made-up",
      status: "running",
      packageVersion: null,
      sourceType: "agent_builder",
      inputParams: "{}",
      a2aContextId: `${SLUG}-context`,
      a2aTaskId: `${SLUG}-task`,
      executionAttemptId: `${SLUG}-attempt`,
    };
    held("agent_runs").push(run);
    const authority = { orgId: MEMBER_ORG, can: () => true };
    const policy = await selectWayflowRunStepToolPolicy(
      { agentUrl: `${env.WAYFLOW_BASE_URL}/agents/${input.agent.slice(1)}/`, contextId: run.a2aContextId },
      loaderAnswer as typeof fetch,
    );
    await bindRunStepToolPolicy({
      runId: run.id,
      orgId: run.orgId,
      executionAttemptId: run.executionAttemptId,
      policy,
      authority,
      pauseSteps: await compileMountedPauseSteps(policy.mountedSource, input.agent, policy.mountedManifest),
    });
    // The call's verified source, as the flow runtime signs it and the bridge verifies it.
    const verified = {
      contextId: run.a2aContextId,
      stepId: MODEL_STEP,
      executionAttemptId: run.executionAttemptId,
      sourceSha256: policy.sourceSha256,
      executedSourceSha256: policy.executedSourceSha256,
      declarationSourceSha256: policy.declarationSourceSha256,
    };
    // The bridge proves the source current and keeps the default offer: the step's tool list is not read
    // (cinatra#6459).
    await readCurrentRunStepToolPolicy(run.id, run.orgId, verified);
    const stepToolPolicy = { kind: "undeclared" } as const;

    // The self-MCP server entry the model is offered, built with the run's signed token, with its normal
    // allowed tools (no list of served names).
    const served = null;
    const actor = {
      delegation: "agent_run" as const,
      userId: run.runBy,
      orgId: run.orgId,
      runId: run.id,
      platformRole: "member" as const,
      oboCeiling: [
        { tier: "user", id: run.runBy },
        { tier: "organization", id: run.orgId },
      ],
      executionAttemptId: run.executionAttemptId,
      verifiedStepId: MODEL_STEP,
      verifiedExecutedSource: verified,
    };
    const cinatraMcpToolOverride = () =>
      buildLlmMcpServerToolForAgentRun(
        MODEL_PROVIDER,
        actor as never,
        issueAgentRunMcpActorToken as never,
        resolveAgentRunCinatraMcpAllowedTools(false, served),
      );

    // The agent's declared skill, mounted as the route mounts it: resolved by the run's agent package name,
    // registered, and offered through the local shell tool.
    const extraTools: unknown[] = [];
    if (input.skill) {
      await registerBundledColocatedSkills();
      expect(await agentMountProjectionPhases()[0]!.run(), "the start projection of installed agents runs").toBeUndefined();
      const edge = await resolveDeclaredSkillEdgeForExtensionPackage(input.agent);
      expect(edge, "the run resolves the agent's declared skill by its package name").not.toBeNull();
      const registered = await registerExtensionSkill({ skillId: edge!.skillId, packageName: edge!.packageName, skillMdPath: edge!.sourcePath });
      const slug = path.basename(path.dirname(edge!.sourcePath));
      extraTools.push(
        createLocalSkillShellTool({
          mountedSkills: [
            { id: slug, name: slug, slug, description: "Agent skill instructions", sourcePath: registered.sourcePath, directoryPath: path.dirname(registered.sourcePath) },
          ],
        }),
      );
    }

    // The scripted outside provider.
    const received: OfferedTool[][] = [];
    registerCapabilityProvider(LLM_PROVIDER_ADAPTER_CAPABILITY, {
      packageName: SCRIPTED_PROVIDER,
      impl: {
        providerId: MODEL_PROVIDER,
        abiVersion: LLM_PROVIDER_ADAPTER_ABI_VERSION,
        createAdapter: () => ({
          provider: MODEL_PROVIDER,
          defaultModel: `${SLUG}-model`,
          generate: async (call: { tools?: OfferedTool[]; outputSchema?: Record<string, unknown> }) => {
            const offered = call.tools ?? [];
            received.push(offered);
            const text = await input.model({
              offered,
              ...(call.outputSchema ? { outputSchema: call.outputSchema } : {}),
              callTool: async (name, args) => {
                // A model calls only a tool of a server it was offered, under a name that server lists.
                const server = offered.find((t) => t.type === "mcp" && (t.allowedTools == null || t.allowedTools.includes(name)));
                if (!server) throw new Error(`the tool "${name}" was not offered to the model`);
                // The tool server takes the call under the signed token: verified, then served under its frame.
                const verifiedActor = verifyAgentRunMcpActorToken({
                  authHeader: server.headers?.Authorization ?? null,
                  request: new Request(server.serverUrl!),
                  expectedAudience: server.serverUrl!,
                  expectedIssuer: `${new URL(server.serverUrl!).origin}/api/auth`,
                });
                if (!verifiedActor) throw new Error("the tool server refuses the bearer token");
                const runtime = (await createMcpRuntimeServer({
                  name: "made-up-border-proof",
                  version: "0.0.0",
                  registerCapabilities: registerAllCapabilities,
                  registerRequestContext: { verifiedAgentRunId: verifiedActor.runId },
                })) as unknown as {
                  _registeredTools: Record<string, unknown>;
                  connect: (transport: unknown) => Promise<void>;
                };
                if (!runtime._registeredTools[name]) throw new Error(`the tool server serves no tool "${name}" to this run`);
                const frame = {
                  clientId: verifiedActor.userId,
                  orgId: verifiedActor.orgId,
                  userId: verifiedActor.userId,
                  runId: verifiedActor.runId,
                  verifiedStepId: verifiedActor.verifiedStepId,
                  verifiedExecutedSource: verifiedActor.verifiedExecutedSource,
                  platformRole: verifiedActor.platformRole,
                  delegatedActor: verifiedActor,
                  delegatedRestricted: false,
                  oboCeiling: verifiedActor.oboCeiling,
                } as unknown as McpRequestContext;
                // The call is a `tools/call` request of the MCP protocol, answered by the real server object (its
                // input check and the envelope of its answer), over a linked in-memory pair instead of HTTP. What
                // comes back is what a provider's MCP client hands its model.
                const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
                const client = new Client({ name: "made-up-model-provider", version: "0.0.0" });
                await runtime.connect(serverSide);
                await client.connect(clientSide);
                try {
                  return (await mcpRequestContextStorage.run(frame, () => client.callTool({ name, arguments: args }))) as ToolResult;
                } finally {
                  await client.close();
                }
              },
              readSkill: async (slug) => {
                const shell = offered.find((t) => t.type === "shell" && t.skills?.some((k) => k.path === `/skills/${slug}`));
                if (!shell) throw new Error(`the skill "${slug}" was not offered to the model`);
                const [out] = await shell.execute!({ commands: [`cat /skills/${slug}/SKILL.md`] });
                if (out?.outcome.exitCode !== 0) throw new Error(out?.stderr);
                return out.stdout;
              },
            });
            return { text, status: "completed", incompleteReason: null, rawBody: "" };
          },
        }),
      },
    });
    const response = await runSkillAwareDeterministicLlmTask({
      provider: MODEL_PROVIDER,
      system: "Answer the note.",
      user: "hello",
      declaredToolboxIds: ["cinatra-mcp"],
      injectedSkills: { members: [], dropped: [] },
      skillSelectionMode: "general",
      skipExternalMcpRegistry: true,
      toolboxBuildContext: { surface: "agent_run" },
      actorContext: { principalType: "ExternalA2AAgent", principalId: "wayflow-bridge", authSource: "a2a", policyVersion: "v2" },
      cinatraMcpToolOverride,
      stepToolPolicy,
      ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      ...(extraTools.length > 0 ? { extraTools } : {}),
    } as never);
    const answer = (response as { text: string }).text;
    const after = input.after ? await input.after({ run, authority, answer }) : undefined;
    return { stepToolPolicy, served, offered: received, answer, after };
  } finally {
    invalidateProvidersForPackage(SCRIPTED_PROVIDER);
    setMcpPublicBaseUrl(null);
    uploadTables.armed = false;
    uploadTables.rows.clear();
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// The step screens of a made-up agent (cinatra#5576): a review step, a choice step and a form step, each with one of
// core's generic declarations and no renderer.
// ---------------------------------------------------------------------------
const STEPS_AGENT = `${SCOPE}/${SLUG}-steps-agent`;
const REVIEW_TARGET = { artifactId: `${SLUG}-reviewed`, representationRevisionId: `${SLUG}-reviewed-r1` };
const CHOICE_ROWS = [
  { id: "row-a", title: "Vellith one" },
  { id: "row-b", title: "Vellith two" },
];
const CHOICE = {
  rowsFrom: "candidates",
  selection: "one",
  minSelected: 1,
  question: "Which vellith?",
  submitLabel: "Use it",
  emptyText: "No vellith.",
  errorText: "The velliths cannot be read.",
};
const FORM_SCHEMA = {
  type: "object",
  title: "Vellith details",
  properties: {
    vellithNote: { type: "string", title: "Vellith note" },
    vellithStory: { type: "string", title: "Vellith story", format: "multiline" },
  },
  required: ["vellithNote"],
};

function stepsAgentFiles(): PackageFiles {
  const cinatra = packageFiles("agent").manifest.cinatra as Record<string, unknown>;
  const list = (title: string) => ({ title, type: "array", items: { type: "object" } });
  const given = [list("review_targets"), list("candidates")];
  const gate = (local: string, declared: Record<string, unknown>, inputs: unknown[], output: string) => ({
    component_type: "InputMessageNode", id: `${SLUG}-${local}`, name: local, inputs, outputs: [{ title: output, type: "string" }], branches: ["next"],
    metadata: { cinatra: { requiresApproval: true, ...declared } },
  });
  const flow = {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: `${SLUG}-steps-flow`,
    name: "Vellith Steps Agent",
    description: "A made-up agent that asks for a review, a choice and a form.",
    metadata: { cinatra: { type: "flow" } },
    inputs: given,
    outputs: [],
    start_node: ref("start"),
    nodes: ["start", "review", "pick", "details", "end"].map(ref),
    control_flow_connections: [edge("start", "review"), edge("review", "pick"), edge("pick", "details"), edge("details", "end")],
    data_flow_connections: [
      {
        component_type: "DataFlowEdge", name: "start.candidates->pick.candidates",
        source_node: ref("start"), source_output: "candidates", destination_node: ref("pick"), destination_input: "candidates",
      },
    ],
    $referenced_components: {
      [`${SLUG}-start`]: {
        component_type: "StartNode", id: `${SLUG}-start`, name: "start", inputs: given, outputs: given, branches: ["next"],
        metadata: { cinatra: { required: ["review_targets", "candidates"], hidden: [] } },
      },
      [`${SLUG}-review`]: gate("review", { artifactReview: { targetsInput: "review_targets" } }, [], "decision"),
      [`${SLUG}-pick`]: gate("pick", { surfaceGateInputs: true, choice: CHOICE }, [list("candidates")], "picked"),
      [`${SLUG}-details`]: gate("details", { inputMessageSchema: FORM_SCHEMA }, [], "details"),
      [`${SLUG}-end`]: { component_type: "EndNode", id: `${SLUG}-end`, name: "end", inputs: [], outputs: [], branches: [], branch_name: "next" },
    },
  };
  return {
    manifest: {
      name: STEPS_AGENT,
      version: VERSION,
      cinatra: { ...cinatra, sourceTemplateId: `${STEPS_AGENT}-template`, fieldRenderers: undefined, tools: undefined, dependencies: [] },
    },
    files: [{ name: "cinatra/oas.json", content: JSON.stringify(flow) }],
  };
}

type StepPause = (typeof stepLog.interrupts)[number] & { surface: A2UiMessage[] };

// The frames of a run by the surface id each frame carries, as the run stream keeps them (`applyA2UiFrame` of
// use-ag-ui-run-stream.ts): a frame that names no surface of the run is dropped, and so is one for a surface never created.
function framesBySurface(runId: string, messages: readonly A2UiMessage[]): Record<string, A2UiFrame[]> {
  const surfaces: Record<string, A2UiFrame[]> = {};
  for (const message of messages) {
    const frame = readA2UiFrame(message, runId);
    if (frame === null) continue;
    if (frame.kind === "createSurface") surfaces[frame.surfaceId] = [frame];
    else if (frame.kind === "deleteSurface") delete surfaces[frame.surfaceId];
    else surfaces[frame.surfaceId]?.push(frame);
  }
  return surfaces;
}

// Draws the three pauses with core's own components in a DOM made for this call, and gives the text of each.
async function drawStepScreens(runId: string, pauses: Record<"review" | "pick" | "details", StepPause>) {
  const { builtinEnvironments } = await import("vitest/runtime");
  const dom = await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: `https://${SLUG}.invalid/` } });
  const realFetch = globalThis.fetch;
  try {
    const { createElement: h } = await import("react");
    const { render, cleanup, waitFor } = await import("@testing-library/react");
    const { AppRouterContext } = await import("next/dist/shared/lib/app-router-context.shared-runtime");
    const { GateSurfaceMount, selectGateSurface } = await import("../../../packages/agents/src/agent-hitl-screen-card");
    const { SchemaOnlyFloorRenderer } = await import("../../../packages/agents/src/schema-field-renderer");
    const { ReviewGateCard } = await import("../../../packages/agents/src/review-gate-card");
    const { LifecycleCardSurfaceProvider } = await import("../../../packages/agents/src/lifecycle-card-runtime");
    const surfaces = framesBySurface(runId, [pauses.review, pauses.pick, pauses.details].flatMap((p) => p.surface));
    const gateOf = (p: StepPause) => ({ reviewTaskId: p.reviewTaskId, xRenderer: p.xRenderer, fieldName: null, schema: p.schema, values: p.values });
    try {
      // The review: the card asks the resolve route for its state by the reference the pause handed on.
      const asked: string[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        asked.push(String(init?.body ?? ""));
        return Response.json({ kind: "artifact_review_gate", state: { state: "pending", canDecide: true, canComment: true }, body: null });
      }) as typeof fetch;
      const cardRef = String(pauses.review.values.lifecycleCardRef);
      const review = render(
        h(AppRouterContext.Provider, { value: { refresh() {}, push() {}, replace() {}, back() {}, forward() {}, prefetch() {} } as never },
          h(LifecycleCardSurfaceProvider, { host: "run_card" } as never,
            h(ReviewGateCard, { view: { viewType: "artifact_review_gate", schemaVersion: 1, ref: cardRef } as never }))),
      ).container;
      await waitFor(() => {
        if (!review.querySelector('[data-conformance-id="review-decision-bar"]')) throw new Error("the review card draws no decision bar");
      });
      const reviewDrawn = { asked: asked.some((body) => body.includes(cardRef)), target: review.querySelector("iframe")?.getAttribute("src") ?? "", cardRef };
      cleanup();

      const pickGate = gateOf(pauses.pick);
      const picked = selectGateSurface({ runId, gate: pickGate, surfaces });
      if (!picked) throw new Error("the run card picks no surface for the choice step");
      const choice = render(h(GateSurfaceMount, { surface: picked, gate: pickGate, submitting: false, onSend: () => undefined })).container;
      const choiceDrawn = {
        kind: picked.kind,
        drawn: choice.querySelector('[data-a2ui-surface="drawn"]') !== null,
        rows: choice.querySelectorAll('[role="radio"], [role="checkbox"]').length,
        text: choice.textContent ?? "",
      };
      cleanup();

      const formGate = gateOf(pauses.details);
      const formSurface = selectGateSurface({ runId, gate: formGate, surfaces });
      const reading = readSchemaFieldGate(formGate.schema);
      if (reading.kind !== "fields") throw new Error(`the generic form reads the step as "${reading.kind}"`);
      const form = render(
        h(SchemaOnlyFloorRenderer, {
          fieldName: hitlRendererFieldName(undefined),
          schema: reading.renderSchema,
          value: setupFieldRendererValue({ ...formGate.values }, undefined, reading.renderSchema),
          onChange: () => undefined,
          context: { connectedApps: [] } as never,
        }),
      ).container;
      const formDrawn = {
        takenOver: formSurface !== undefined,
        text: form.textContent ?? "",
        lines: form.querySelectorAll("input").length,
        areas: form.querySelectorAll("textarea").length,
      };
      return { review: reviewDrawn, choice: choiceDrawn, form: formDrawn };
    } finally {
      cleanup();
    }
  } finally {
    globalThis.fetch = realFetch;
    // React runs what it still has scheduled on later turns and reads `window` there: let those turns pass first.
    for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    await dom.teardown(globalThis);
  }
}

const POINTS: Record<string, () => Promise<void>> = {
  // --- The kind-ending rules of the other roads (cinatra#5362) ---------------
  // (k1) The upload road runs the kind's own validator over the supplied
  // package.json before any write (src/lib/archive-supplied-install.ts
  // `validateSuppliedPackageForKind`, with the product's resolver over the kind
  // handlers): a connector named without a kind ending.
  "kind-ending.upload-connector-validator": async () => {
    extensionRegistry.registerIfAbsent(createConnectorExtensionHandler());
    const verdict = await validateSuppliedPackageForKind({
      kind: "connector",
      packageJson: JSON.stringify(connectorFiles(BARE, BARE_PORTS, BARE_REGISTER).manifest),
    });
    expect(verdict.ran, "the connector validator ran").toBe(true);
  },

  // (k2) The same road for an artifact named without a kind ending.
  "kind-ending.upload-artifact-validator": async () => {
    extensionRegistry.registerIfAbsent(createArtifactExtensionHandler());
    const verdict = await validateSuppliedPackageForKind({
      kind: "artifact",
      packageJson: JSON.stringify(renamed("artifact", BARE_ARTIFACT).manifest),
    });
    expect(verdict.ran, "the artifact validator ran").toBe(true);
  },

  // (k3) A skill named without a kind ending, down the run-time road: the skill
  // packaging verdict runs in the pipeline's inert window
  // (src/lib/skill-packaging-install-gate.ts).
  "kind-ending.skill-packaging-verdict": async () => {
    // It ends as the made-up skill whose name ends in `-skill` ends: finalized,
    // with the same reason (a skill is not activated in process).
    const r = installResults.get(BARE_SKILL);
    const named = installResults.get(SKILL);
    expect(named?.finalized, "control: the `-skill` named skill finalizes").toBe(true);
    expect({ finalized: r?.finalized, reason: r?.reason }).toEqual({ finalized: true, reason: named?.reason });
  },

  // (k4) The on-disk connector boundary: a connector at `<extensions>/<vendor>/<slug>`
  // must resolve to exactly that path (connector-handler.ts `checkConnectorRealpathMatch`).
  "kind-ending.on-disk-connector-path-match": async () => {
    const root = await mkdtemp(path.join(workDir, "on-disk-"));
    const dir = path.join(root, ...BARE.slice(1).split("/"));
    await mkdir(dir, { recursive: true });
    const verdict = checkConnectorRealpathMatch({
      packageName: BARE,
      packageRealpath: await realpath(dir),
      extensionsRootRealpath: await realpath(root),
    });
    expect(verdict).toEqual({ valid: true });
  },

  // (k5) The dev loader reads an on-disk package and names its kind
  // (src/lib/extensions-dev-watcher.ts `loadOnePackage`).
  "kind-ending.dev-loader-kind": async () => {
    const root = await mkdtemp(path.join(workDir, "dev-"));
    const dir = path.join(root, ...BARE.slice(1).split("/"));
    await mkdir(dir, { recursive: true });
    const { manifest, files } = connectorFiles(BARE, BARE_PORTS, BARE_REGISTER);
    await writeFile(path.join(dir, "package.json"), JSON.stringify(manifest));
    for (const f of files) {
      await mkdir(path.dirname(path.join(dir, f.name)), { recursive: true });
      await writeFile(path.join(dir, f.name), f.content);
    }
    const loaded = await loadOneDevPackage(await realpath(dir));
    expect(`the dev loader reads "${BARE}" as: ${loaded.kind}`).toBe(`the dev loader reads "${BARE}" as: connector`);
  },

  // (k6) The dev-extension CLI selects the `cinatra.devExtensions` entries it
  // clones (packages/cli/src/cinatra-dev-extensions.mjs `selectEntries`, with the
  // flags `parseDevExtensionFlags` reads). An entry may declare its kind
  // (`{ url, kind }`); the CLI honours the declaration before any name ending.
  // A made-up connector without a kind ending, declared as a connector, is
  // selected by `--kind connector` as a connector.
  // red-first-pin: kind-ending.cli-declared-kind — passes
  "kind-ending.cli-declared-kind": async () => {
    const config = { [BARE]: { url: "https://example.invalid/quorvane/vellith.git", kind: "connector" } };
    const selected = selectEntries(config, parseDevExtensionFlags(["--kind", "connector"]));
    expect(selected.map((e) => `${e.pkgName} ${e.kind}`)).toEqual([`${BARE} connector`]);
  },
  // --- end of the kind-ending rules ------------------------------------------

  // (a) The tool a `ctx.mcp.registerTool` registers is served by the real MCP
  // server build (`registerAllCapabilities`: the discovery plan, the replay, the
  // effective set the boundary keys on) and answers a call made under an MCP
  // request context through the runtime server's choke point.
  "connector.mcp-tool-call": async () => {
    const served = await servedTool(TOOL);
    expect(served, "the real MCP server build serves the made-up tool").toBeTruthy();
    const result = (await mcpRequestContextStorage.run(member, () =>
      served!.handler({ text: "hello" }, {}),
    )) as ToolResult;
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toEqual({ answer: "vellith:hello" });
  },

  // (b) A capability the connector provides is the one a core consumer resolves.
  "connector.capability-consumer": async () => {
    const tools = await buildToolboxProviderTools(`${SLUG}-toolbox`, "openai");
    expect(tools).toEqual([{ type: "mcp", serverLabel: SLUG, serverUrl: `https://${SLUG}.invalid/mcp` }]);
    // The consumer keys on the requested id: the incumbent's toolbox (registered
    // first) still answers its own id, and an unknown id answers nothing.
    expect(await buildToolboxProviderTools(`first-${SLUG}-toolbox`, "openai")).toEqual([
      { type: "mcp", serverLabel: `first-${SLUG}`, serverUrl: `https://first-${SLUG}.invalid/mcp` },
    ]);
    expect(await buildToolboxProviderTools(`unknown-${SLUG}-toolbox`, "openai")).toBeNull();
  },

  // A `ctx.ui.registerAction` action is resolved by id through the function the
  // extension action route resolves actions with, and answers. (The route's
  // authorization is the next stage, see the header.)
  "connector.ui-action": async () => {
    const action = resolveExtensionUiAction(CONNECTOR, ACTION);
    expect(action, "the action route's resolver resolves the made-up action").toBeTruthy();
    await expect(action!.handler({ n: 1 })).resolves.toEqual({ pong: { n: 1 } });
    // The resolution keys on package AND action id: neither an unknown action of
    // the made-up package nor its action under another package resolves.
    expect(resolveExtensionUiAction(CONNECTOR, `unknown-${ACTION}`)).toBeFalsy();
    expect(resolveExtensionUiAction(OVERREACH, ACTION)).toBeFalsy();
  },

  // A person's action (the connector's own ui action, run in that person's actor
  // frame) queues the connector's job through `ctx.jobs.enqueue`; the queue holds
  // it under the connector's namespace with the person attached; the real job
  // dispatcher, with the real per-organisation switched-on check, hands it to the
  // worker the connector registered, which sees the payload and that person.
  "connector.jobs-worker": async () => {
    // The first connector is an assistant, so the installation refuses the jobs
    // port in it (cinatra#8000); the second connector holds the worker.
    const { enforceKindRoleRulesInertly } = await import("@/lib/extension-kind-role-install-gate");
    const enforced = async (ports: string[]) => {
      const { manifest, files } = connectorFiles(CONNECTOR, ports, CONNECTOR_REGISTER, { llmProvider: LLM_PROVIDER_DECLARATION });
      const storeDir = await mkdtemp(path.join(workDir, "assistant-jobs-"));
      for (const f of [{ name: "package.json", content: JSON.stringify(manifest) }, ...files]) {
        await mkdir(path.dirname(path.join(storeDir, f.name)), { recursive: true });
        await writeFile(path.join(storeDir, f.name), f.content);
      }
      return enforceKindRoleRulesInertly({}, { storeDir, packageName: CONNECTOR, isLiveDigest: () => false, expectedKind: "connector" }).then(() => "not refused", (err: Error) => err.message);
    };
    expect(await enforced([...CONNECTOR_PORTS, "jobs"])).toMatch(/refusing to install [^]*\[assistant\.chat-port\] package\.json/);
    expect(await enforced(CONNECTOR_PORTS)).toBe("not refused");

    // Read here, not at the top, so this file still loads on a tree without
    // the two boot modules (the red-first gate runs it there).
    const { registerExtensionJobAccess } = await import("../extension-job-access");
    const { registerExtensionJobDispatch } = await import("../extension-job-dispatch");
    registerExtensionJobAccess();
    registerExtensionJobDispatch();
    queuedJobs.length = 0;
    globalThis.__vellithEvents!.jobs = [];
    const action = resolveExtensionUiAction(BARE, QUEUE_ACTION);
    expect(action, "the connector's queueing action").toBeTruthy();
    await withActorContext(memberActor, () => action!.handler({ n: 1 }));
    expect(queuedJobs.map((j) => j.name)).toEqual([`${BARE}/${JOB_LOCAL}`]);
    const queued = queuedJobs[0]!;
    expect((queued.data as { __actorContext?: unknown }).__actorContext).toEqual(memberActor);
    await dispatchBackgroundJob({ name: queued.name, id: "held-1", data: queued.data } as never);
    expect(globalThis.__vellithEvents!.jobs).toEqual([
      { payload: { n: 1 }, actor: { userId: memberActor.principalId, organizationId: MEMBER_ORG, orgRole: "member" } },
    ]);
    // Another package's namespace never reaches this worker.
    await expect(
      dispatchBackgroundJob({ name: `${OVERREACH}/${JOB_LOCAL}`, id: "held-2", data: queued.data } as never),
    ).rejects.toThrow(/no worker is registered for it/);
  },

  // (f) The connector's schema-config setup surface resolved from its manifest
  // through the trusted runtime record — for an ordinary organization member, a
  // "Workspace: All" install — and the render decision it drives.
  "connector.schema-config-setup": async () => {
    const record = await resolveRuntimeConnectorUiRecord(CONNECTOR, memberActor);
    expect(record, "the trusted runtime UI record of the made-up connector").toBeTruthy();
    const decision = chooseConnectorUiRender(record);
    expect(decision.kind).toBe("schema-config");
    if (decision.kind !== "schema-config") return;
    expect(JSON.stringify(decision.surface)).toContain('"endpoint"');
  },

  // (c) The artifact's object type is listed.
  "artifact.object-type-listed": async () => {
    expect(objectTypeRegistry.listArtifacts().map((t) => t.type)).toContain(ARTIFACT_TYPE);
    expect(objectTypeRegistry.getTypesForPackage(ARTIFACT)).toContain(ARTIFACT_TYPE);
  },

  // (c) The real effective identity of the made-up type names the made-up
  // package, and with it the semantic dispatch picks the made-up renderer,
  // loadable through the runtime (digest-pinned) road.
  "artifact.renderer-resolution": async () => {
    const identity = resolveEffectiveIdentity(ARTIFACT_TYPE);
    expect(identity, "the effective identity of the made-up type").toEqual({ kind: "extension", extension: ARTIFACT });
    const res = resolveSemanticDispatch(ARTIFACT_TYPE, identity);
    expect(res, "the semantic dispatch resolves a renderer for the made-up type").toBeTruthy();
    expect(res!.packageName).toBe(ARTIFACT);
    expect(res!.built, "the made-up renderer is loadable").toBe(true);
    expect(classifyLoadablePath(res!.generatedKey)).toBe("runtime");
  },

  // The representation viewer for the MIME type the artifact's renderer declares
  // is the made-up renderer. The package is installed for the whole workspace, so
  // the per-organisation reconcile (the pre-step every resolve surface awaits,
  // `resolveArtifactDisplayMount`) binds it for the organisation; then the
  // dispatch answers.
  "artifact.representation-resolution": async () => {
    await ensureActivatedRepresentationProviders(MEMBER_ORG);
    const res = resolveRepresentationDispatch(MEMBER_ORG, ARTIFACT_MIME, "detail");
    expect(res, "the viewer of the made-up MIME type").toBeTruthy();
    expect(res!.packageName).toBe(ARTIFACT);
    expect(res!.slot).toBe("detail");
    expect(res!.built, "the made-up renderer is loadable").toBe(true);
    // Keyed on the MIME type: a type no renderer declares resolves to nothing.
    expect(resolveRepresentationDispatch(MEMBER_ORG, `text/x-unknown-${SLUG}`, "detail")).toBeNull();
    // The made-up renderer also DECLARES a type a system renderer owns (fixture):
    // the system renderer keeps it.
    const system = resolveRepresentationDispatch(MEMBER_ORG, SYSTEM_OWNED.pattern, "detail");
    expect(system?.packageName, "the owner of a system-owned type").toBe(SYSTEM_OWNED.packageName);
    expect(system?.packageName).not.toBe(ARTIFACT);
  },

  // "Create from template" accepts the made-up artifact package. The action
  // checks the package NAME first (src/app/artifacts/library-import-actions.ts:
  // the name pattern answers "invalid-extension"), then the SESSION. This
  // harness has no signed-in session (`getAuthSession` answers null), so a
  // package the name check ACCEPTED can only stop at the session check, and the
  // one answer that proves it is "auth-required". "ok" is impossible without a
  // session and fails the point (an authentication bypass must not pass), as
  // does every other answer.
  "artifact.create-from-template": async () => {
    const result = await createArtifactFromTemplate(ARTIFACT);
    const answer = result.ok ? "ok" : `${result.reason}: ${result.message}`;
    expect(result.ok, `create from template answered "${answer}"`).toBe(false);
    expect(result.ok ? null : result.reason, `create from template answered "${answer}"`).toBe("auth-required");
  },

  // (e) An agent brings no program code of its own. A connector brings the tool, and the
  // shared fields draw a step's form (cinatra#3828).
  "agent.tool-module-refused-at-upload": async () => {
    await expectRefusedAtUpload(
      hostCodeAgentFiles("module-agent", { tools: [{ name: DECLARED_TOOL, module: "./tools/tally.mjs" }] }, {
        files: [{ name: "tools/tally.mjs", content: "export async function extensionTool() {\n  return {};\n}\n" }],
      }),
      "[roles.host-run-code-declared-in-agent] package.json",
    );
  },

  "agent.renderer-component-refused-at-upload": async () => {
    await expectRefusedAtUpload(
      hostCodeAgentFiles(
        "screen-agent",
        { fieldRenderers: [{ id: `${SCOPE}/${SLUG}-screen-agent:pick`, kind: GATE_RENDERER_KIND, component: { entry: "./renderers/pick.mjs", propsApiVersion: 1 } }] },
        { files: [{ name: "renderers/pick.mjs", content: "export default function VellithPick() {\n  return null;\n}\n" }] },
      ),
      "[roles.host-run-code-declared-in-agent] package.json",
    );
  },

  "agent.extension-tool-step-refused-at-upload": async () => {
    await expectRefusedAtUpload(
      hostCodeAgentFiles("step-agent", {}, { step: { data: { tool: "extension_tool", input: { name: DECLARED_TOOL } } } }),
      "[roles.extension-tool-step] cinatra/oas.json",
    );
  },

  // The made-up agent's flow compiles through the install's own template seed
  // (packages/agents/src/build-agent-template-seed.ts, the seed of the
  // agent_templates row a run is started from), read from the package the
  // install road projected onto the run mount, with its manifest parsed by the
  // install's schema. Each node of a kind the compiler steps
  // (packages/agents/src/oas-compiler.ts COMPONENT_TYPES_HANDLED) gives one step
  // of its kind; the gate step carries the made-up agent's renderer id. A scope
  // filter in the compile or the seed turns this point red.
  // red-first-pin: agent.flow-step-kinds-compile — passes
  "agent.flow-step-kinds-compile": async () => {
    const seeded = await buildAgentTemplateInstallSeed({
      extractedTempDir: await projectedAgentDir(),
      packageName: AGENT,
      packageVersion: VERSION,
      manifest: agentPackageManifestSchema.parse(packageFiles("agent").manifest),
    }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    // A refused compile reaches the assertion with the product's own message.
    expect(seeded instanceof Error ? seeded.message : "seeded", "the install seeds the made-up agent").toBe("seeded");
    const seed = seeded as Awaited<ReturnType<typeof buildAgentTemplateInstallSeed>>;
    const steps = (seed.approvalPolicy as { steps: Array<{ stepNumber: number; name?: string; nodeType?: string; xRenderer?: string }> }).steps;
    expect(
      steps.map((s) => `${s.stepNumber} ${s.name} ${s.nodeType ?? "-"}`),
      "the setup step, then one step per steppable node in flow order",
    ).toEqual(["0 start -", "1 think agent", "2 gate input_message", "3 sub agent"]);
    expect(steps.find((s) => s.name === "gate")?.xRenderer, "the gate step names the made-up renderer").toBe(GATE_RENDERER);
    expect(seed.name).toBe("Vellith Agent");
    expect(seed.type).toBe("flow");
  },

  // The gate's renderer kind is resolved for the made-up agent. The run-time
  // collector (packages/agents/src/field-renderer-bindings.server.ts, the source
  // of the panels' `getRuntimeFieldRendererBindingsAction`) reads the binding
  // from the agent the install road projected onto the run mount; the binding
  // registers through `registerFieldRendererBindings` (the panels' hook road);
  // then the registry resolves a field carrying the gate step's renderer id to
  // that binding, not to the schema fallback. A scope filter in the collector or
  // in the registration turns this point red.
  // red-first-pin: agent.gate-renderer-kind — passes
  "agent.gate-renderer-kind": async () => {
    await projectedAgentDir();
    __clearInstalledFieldRendererBindingsCache();
    const collected = collectInstalledFieldRendererBindings().filter((b) => b.declaredBy === AGENT);
    expect(
      collected.map((b) => `${b.id} ${b.kind}`),
      "the run-time collector reads the made-up agent's binding",
    ).toEqual([`${GATE_RENDERER} ${GATE_RENDERER_KIND}`]);
    expect(
      getMergedFieldRendererBindings().filter((b) => b.id === GATE_RENDERER).map((b) => `${b.declaredBy} ${b.kind}`),
      "the merged snapshot holds the binding once, as the made-up agent declared it",
    ).toEqual([`${AGENT} ${GATE_RENDERER_KIND}`]);
    registerFieldRendererBindings(collected);
    const gate = fieldRendererRegistry.resolve(GATE_FIELD, { type: "string", "x-renderer": GATE_RENDERER }, {} as never);
    expect(gate?.id, "the registry resolves the gate to the made-up binding").toBe(GATE_RENDERER);
    // Keyed on the renderer id: an id nobody bound resolves to nothing. This
    // point registers no default entry (no schema floor), so `resolve`
    // (packages/agents/src/field-renderer-registry.ts) finds no matching
    // condition and returns null.
    const unbound = fieldRendererRegistry.resolve(GATE_FIELD, { type: "string", "x-renderer": `${AGENT}:unknown-${SLUG}` }, {} as never);
    expect(unbound, "an id nobody bound resolves to nothing").toBeNull();
  },

  // ---- A BRAND-NEW AGENT, BUILT FROM SCRATCH (cinatra#5380, stage 1) ----

  // The start input. A template row whose stored input schema is empty gets
  // its start fields from the agent's own mounted flow file
  // (packages/agents/src/input-schema-resolver.ts `resolveTemplateInputSchema`).
  // The run page turns them into input steps (run-input-steps.ts
  // `buildRunInputSteps`) and those into its rail rows
  // (run-input-rail-steps.tsx `buildRunInputRailSteps`, instance-screens.tsx).
  // The point renders the rows the person sees: one row, showing the label the
  // flow file declares. A made-up package with no mounted flow gets no row.
  // red-first-pin: agent.start-inputs — passes
  "agent.start-inputs": async () => {
    await projectedAgentDir();
    __resetInputSchemaResolverCache();
    const railRows = async (packageName: string) => {
      const form = await resolveTemplateInputSchema({ packageName, packageVersion: VERSION, inputSchema: {} });
      const steps = buildRunInputSteps({ required: form.required, properties: form.properties, inputParams: {}, atInputMoment: true });
      return buildRunInputRailSteps(steps, null).map((r) => renderToStaticMarkup(r.row as never).replace(/<[^>]+>/g, " "));
    };
    const rows = await railRows(AGENT);
    expect(rows, "one rail row for the made-up agent's start input").toHaveLength(1);
    expect(rows[0], "the row shows the label the flow file declares").toContain(START_LABEL);
    expect(await railRows(`${SCOPE}/unknown-${SLUG}-agent`), "no mounted flow, no row").toEqual([]);
  },

  // The class of a gate without a special id ending. Core classes one id by
  // its ending (packages/agents/src/hitl-gate-submit.ts: `:context-selector`);
  // orchestrator-mid-run-hitl.ts reads no ending. The made-up gate's id does
  // not have that one. The point reads
  // the classifiers the panels call: the grouped setup form (`isGroupedSetupRenderer`)
  // and the orchestrator stepper's mid-run class (`classifyMidRunHitl`,
  // orchestrator-stepper-panel.tsx). They give the made-up id the generic
  // class, and the mid-run class by its manifest (`midRunHitl: true`, read by
  // the run-time collector).
  // red-first-pin: agent.gate-class-without-id-ending — passes
  "agent.gate-class-without-id-ending": async () => {
    await projectedAgentDir();
    __clearInstalledFieldRendererBindingsCache();
    registerFieldRendererBindings(collectInstalledFieldRendererBindings().filter((b) => b.declaredBy === AGENT));
    expect(isGroupedSetupRenderer(GATE_RENDERER, { includeSetupFormSuffix: true }), "the made-up id is no grouped setup form").toBe(false);
    expect(classifyMidRunHitl(GATE_RENDERER), "its manifest makes it a mid-run gate").toBe(true);
    expect(classifyMidRunHitl(`${AGENT}:unknown-${SLUG}`), "an id with no declaration and no ending is not").toBe(false);
    for (const ending of ["list-picker", "scrape-schema-review", "final-list-review"]) {
      expect(classifyMidRunHitl(`${AGENT}:${ending}`), "no step is classed by the name of one pack's step").toBe(false);
    }
  },

  // (g) The family contracts: the made-up SECOND provider registers and a
  // generic consumer chooses it.
  "family.llm-provider-surface": async () => {
    expectEachResolvesToItself((id) => getLlmProviderSurface(id), (p) => p.providerId, "LLM surface");
  },
  // The made-up incumbent adapter is registered first (control test below); the
  // made-up connector's adapter must arrive as the SECOND one, and the generic
  // consumer must resolve each provider to its own adapter.
  "family.llm-provider-adapter": async () => {
    // The port's own message reaches the failure verbatim, so any other
    // exception fails with its own text and is not taken for the listed reason.
    const refused = globalThis.__vellithEvents?.adapterRefused;
    if (refused !== undefined) throw new Error(refused);
    const owners = resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY)
      .map((p) => p.packageName)
      .filter((n) => n === INCUMBENT || n === CONNECTOR);
    expect(owners, "the made-up adapter is the second, after the incumbent").toEqual([INCUMBENT, CONNECTOR]);
    expect((getLlmProviderAdapterSurface(PROVIDER_ID) as { marker?: string } | null)?.marker).toBe("made-up");
    expect((getLlmProviderAdapterSurface(`first-${SLUG}`) as { marker?: string } | null)?.marker).toBe("incumbent");
  },
  // The made-up LLM provider (cinatra#5358). The connector declares it in its
  // `cinatra.llmProvider` block with both setup flags on.
  // (1) It is offered: the setup wizard (/setup/model page.tsx and its action's
  // schema) offers `buildKnownWizardEligibleProviders()`; the default picker of
  // /configuration/llm (apis-page.tsx) and the admin route's schema offer
  // `buildKnownDefaultCapableProviders()`. Both lists must hold the made-up id.
  "llm-provider.offered": async () => {
    const yesNo = (list: readonly string[]) => (list.includes(PROVIDER_ID) ? "yes" : "no");
    expectObserved(
      `the setup wizard offers "${PROVIDER_ID}": ${yesNo(buildKnownWizardEligibleProviders())}; ` +
        `the default picker offers it: ${yesNo(buildKnownDefaultCapableProviders())}`,
      `the setup wizard offers "${PROVIDER_ID}": yes; the default picker offers it: yes`,
    );
  },
  // (2) It can be the default: every write of the stored default goes through
  // `writeDefaultLlmProviderToDatabase`, which drops a provider its check
  // `isGlobalDefaultLlmProviderEligible` refuses; the read
  // (`readDefaultLlmProviderFromDatabase`) turns such a stored value back into
  // the fallback by the same check. The check must accept the made-up id. The
  // module is read by its path: the suite points `@/lib/database` at a stand-in.
  "llm-provider.default-choice": async () => {
    const { isGlobalDefaultLlmProviderEligible } = await import("../database");
    expectObserved(
      `the default-provider sink accepts "${PROVIDER_ID}": ${isGlobalDefaultLlmProviderEligible(PROVIDER_ID) ? "yes" : "no"}`,
      `the default-provider sink accepts "${PROVIDER_ID}": yes`,
    );
  },
  // (3) It serves a call: `resolveProviderAdapter` is the one place where any
  // runtime caller gets an adapter (it calls the connector's `createAdapter`
  // and wraps the result in the usage meter). For the made-up id it must give
  // the made-up adapter, and one `generate` call must return its answer.
  "llm-provider.serves-call": async () => {
    const adapter = await resolveProviderAdapter(PROVIDER_ID as never);
    expectObserved(
      `the runtime's adapter for "${PROVIDER_ID}": ${adapter === null ? "none" : "one"}`,
      `the runtime's adapter for "${PROVIDER_ID}": one`,
    );
    const response = await adapter!.generate({ system: "", prompt: "hello" });
    expect(response.text, "the call reaches the made-up adapter and returns its answer").toBe(ADAPTER_ANSWER);
  },
  "family.crm-provider": async () => {
    expectEachResolvesToItself((id) => lookupCrmProvider(id), (p) => p.providerId, "CRM");
  },
  "family.pm-provider": async () => {
    expectEachResolvesToItself((id) => lookupPmProvider(id), (p) => p.providerId, "PM");
  },
  "family.email-send": async () => {
    expectEachResolvesToItself((id) => findEmailSendProvider(id), (p) => p.definition.connectorId, "email send");
  },
  // A core consumer offers the made-up email provider and routes mail to it by
  // the stored choice. The routing page (/connectors/email) draws one row per
  // provider from `listEmailProvidersWithStatus` (name, status, description,
  // the settings link) and offers the connected providers able to send platform
  // mail for the platform purpose; its action stores an operator's choice
  // through `setEmailPurposeProvider`. Platform mail (password reset, email
  // verification) goes out through `sendPlatformEmail`, which reads that choice
  // and calls the chosen provider's `send`. For the length of the point the
  // incumbent is made eligible too, with a definition as complete as the made-up
  // one, so two providers are offered. The stored choice decides, in both
  // directions; with two eligible providers and no choice the product sends
  // through none and says so; a provider id nobody registered routes nowhere.
  // The point does not draw the page: it reads the rows the page draws from.
  // It puts the incumbent's own registration back and clears the choice and
  // the record.
  // red-first-pin: connector.email-provider-routed — passes
  "connector.email-provider-routed": async () => {
    // The definition fields the SDK contract requires. The `satisfies` clause
    // makes the type check refuse this object if it misses a required field of
    // `EmailConnectorDefinition` or names one the contract does not require.
    const requiredFields = {
      connectorId: true,
      name: true,
      slug: true,
      description: true,
      settingsHref: true,
    } satisfies {
      [K in keyof EmailConnectorDefinition as object extends Pick<EmailConnectorDefinition, K> ? never : K]-?: true;
    };
    const missingFields = (definition: unknown) =>
      Object.keys(requiredFields).filter(
        (field) => typeof (definition as Record<string, unknown> | null)?.[field] !== "string" || !(definition as Record<string, string>)[field],
      );
    const incumbentId = `first-${SLUG}`;
    const incumbentDefinition: EmailConnectorDefinition = {
      connectorId: incumbentId,
      name: "First mail",
      slug: `connector-first-${SLUG}`,
      description: "Send platform email through the made-up incumbent transport.",
      settingsHref: `/connectors/${INCUMBENT.slice(1)}/setup`,
      supportsOAuth: false,
      supportsApiKey: true,
      supportsCustomFrom: false,
      supportsSystemEmail: true,
      connectionScope: "instance",
    };
    const original = resolveCapabilityProviders(EMAIL_SEND_CAPABILITY).find((p) => p.packageName === INCUMBENT);
    expect(original, "the incumbent email provider is registered").toBeTruthy();
    const record = { madeUp: [] as unknown[], incumbent: [] as unknown[] };
    globalThis.__vellithMail = record;
    try {
      const incumbentImpl: EmailConnector = {
        definition: incumbentDefinition,
        send: async (message) => {
          record.incumbent.push(message);
          return { providerId: incumbentId, providerMessageId: `${incumbentId}-message`, sentAt: "1970-01-01T00:00:00.000Z" };
        },
        findReply: async () => null,
        getStatus: async () => ({ status: "connected" }),
      };
      registerCapabilityProvider(EMAIL_SEND_CAPABILITY, { packageName: INCUMBENT, impl: incumbentImpl });

      // Both definitions are complete by the contract (the made-up one is the
      // one the signed connector's register(ctx) passed).
      const madeUpDefinition = findEmailSendProvider(PROVIDER_ID)?.definition;
      expect(missingFields(madeUpDefinition), "the made-up definition misses no required field").toEqual([]);
      expect(missingFields(findEmailSendProvider(incumbentId)?.definition), "nor does the incumbent's").toEqual([]);

      // The rows the routing page draws, as the data function returns them.
      const rows = await listEmailProvidersWithStatus();
      const rowOf = (definition: EmailConnectorDefinition | undefined) => ({
        connectorId: definition?.connectorId,
        name: definition?.name,
        description: definition?.description,
        settingsHref: definition?.settingsHref,
        status: "connected",
        detail: undefined,
        accountEmail: undefined,
        supportsSystemEmail: true,
      });
      expect(rows.find((r) => r.connectorId === PROVIDER_ID), "the routing page's row of the made-up provider").toEqual(
        rowOf(madeUpDefinition),
      );
      expect(rows.find((r) => r.connectorId === incumbentId), "and of the incumbent, also eligible").toEqual(
        rowOf(incumbentDefinition),
      );

      const message = { to: `someone@${SLUG}.invalid`, subject: `${SLUG} subject`, text: `${SLUG} text` };
      const sent = { to: [message.to], subject: message.subject, textBody: message.text };
      // The receipt's provider, or the product's own refusal as a value, so a
      // refused send fails the assertion with the product's message.
      const sendThroughRouting = () =>
        sendPlatformEmail(message).then(
          (receipt) => receipt.providerId,
          (error: unknown) => `refused: ${error instanceof Error ? error.message : String(error)}`,
        );

      setEmailPurposeProvider("platform", PROVIDER_ID);
      expect(await sendThroughRouting(), "chosen: the made-up provider's receipt").toBe(PROVIDER_ID);
      expect(record.madeUp, "the made-up provider received the mail").toEqual([sent]);
      expect(record.incumbent, "the incumbent received nothing").toEqual([]);

      setEmailPurposeProvider("platform", incumbentId);
      expect(await sendThroughRouting(), "chosen: the incumbent's receipt").toBe(incumbentId);
      expect(record.incumbent, "the incumbent received the mail").toEqual([sent]);
      expect(record.madeUp, "the made-up provider got no second mail").toEqual([sent]);

      // No choice, two eligible providers: the product's purpose resolver
      // (src/lib/email-system.ts `resolvePurposeConnectorId`) picks none.
      setEmailPurposeProvider("platform", null);
      await expect(sendPlatformEmail(message), "no choice: none is picked").rejects.toThrow(/assigned to platform mail/);
      setEmailPurposeProvider("platform", `unknown-${SLUG}`);
      await expect(sendPlatformEmail(message), "a choice nobody registered routes nowhere").rejects.toThrow(
        /assigned to platform mail/,
      );
      expect([record.madeUp.length, record.incumbent.length], "neither got more mail").toEqual([1, 1]);
    } finally {
      if (original) registerCapabilityProvider(EMAIL_SEND_CAPABILITY, original);
      setEmailPurposeProvider("platform", null);
      globalThis.__vellithMail = undefined;
    }
  },
  // The singleton families (cinatra#4850, the owner's rule): with the incumbent
  // and the made-up provider registered and no choice, the product returns none
  // (no provider wins by order); the product's own choice of the made-up
  // provider makes it the one returned, and a call through it reaches it.
  "family.blog-system": async () => {
    expect(resolveBlogSystem(), "two blog providers and no choice: none is returned").toBeNull();
    setCapabilityProviderChoice(BLOG_SYSTEM_CAPABILITY, CONNECTOR);
    const chosen = resolveBlogSystem();
    expectObserved(returnedProvider(BLOG_SYSTEM_CAPABILITY, chosen), `returned provider: ${CONNECTOR} marker=made-up`);
    const built = await chosen!.buildDraftPayload({} as never, {} as never);
    expect(built, "the call reaches the made-up implementation").toEqual({ builtBy: "made-up" });
  },
  "family.social-media-system": async () => {
    expect(resolveSocialMediaSystem(), "two social media providers and no choice: none is returned").toBeNull();
    setCapabilityProviderChoice(SOCIAL_MEDIA_SYSTEM_CAPABILITY, CONNECTOR);
    const chosen = resolveSocialMediaSystem();
    expectObserved(returnedProvider(SOCIAL_MEDIA_SYSTEM_CAPABILITY, chosen), `returned provider: ${CONNECTOR} marker=made-up`);
    const receipt = await chosen!.publishPost({} as never, {} as never);
    expect(receipt, "the call reaches the made-up implementation").toEqual({ providerPostId: "made-up" });
  },
  // Core has no email-system reader of its own, so use the generic chooser (cinatra#5118).
  "family.email-system": async () => {
    const resolveEmailSystemFacade = () =>
      chooseCapabilityProvider(
        EMAIL_SYSTEM_CAPABILITY,
        (impl): impl is EmailSystemProvider =>
          typeof (impl as { sendEmail?: unknown } | null)?.sendEmail === "function",
      );
    expect(resolveEmailSystemFacade(), "two email providers and no choice: none is returned").toBeNull();
    setCapabilityProviderChoice(EMAIL_SYSTEM_CAPABILITY, CONNECTOR);
    const chosen = resolveEmailSystemFacade();
    expectObserved(returnedProvider(EMAIL_SYSTEM_CAPABILITY, chosen), `returned provider: ${CONNECTOR} marker=made-up`);
    const receipt = await chosen!.sendEmail({} as never, {} as never);
    expect(receipt, "the call reaches the made-up implementation").toEqual({ providerId: "made-up" });
  },

  // The flow step's skill lookup finds the made-up skill (cinatra#5302). The
  // boot registration of installed skills (`registerBundledColocatedSkills`) is
  // the two functions run here over the store the install road wrote: the scan
  // reads the installed package, registration registers its skill under the id
  // it derives. A step names its skill by slug and package; the lookup
  // (packages/agents/src/skill-actions.ts `fetchSkillsBySlug`) must find that
  // id for a scope and a package name core does not know. The lookup already
  // takes any scope (cinatra#5061), so this point passes before and with this
  // change; restricting the lookup to the first-party scope turns it red.
  // red-first-pin: skill.step-skill-lookup — passes
  "skill.step-skill-lookup": async () => {
    const installed = (await scanSkillExtensions()).find((d) => d.pkgName === SKILL);
    expect(installed, "the store scan reads the installed made-up skill package").toBeTruthy();
    const registered = await registerColocatedWorkspaceSkills({
      pkgDir: installed!.pkgDir,
      pkgName: installed!.pkgName,
      pkgDirName: installed!.pkgDirName,
    });
    expect(registered, "registration registers the made-up skill").toHaveLength(1);
    const found = await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(SKILL_SLUG, SKILL));
    expect(
      found.map((s) => `${s.id} of ${s.packageName}`),
      "the step lookup finds the made-up skill under the id registration gave it",
    ).toEqual([`${registered[0]} of ${SKILL}`]);
    // The lookup keys on slug AND package: an unknown slug of the made-up
    // package, and the made-up slug under another made-up package, find nothing.
    expect(await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(`unknown-${SKILL_SLUG}`, SKILL))).toEqual([]);
    expect(await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(SKILL_SLUG, OVERREACH))).toEqual([]);
  },

  // The registration pass core runs at start (cinatra#5312): the boot phase's
  // `registerBundledColocatedSkills` (packages/skills/src/bundled-skill-registration.ts,
  // its `runRegistrationPass`) scans the store, drops retired packages, and
  // registers each skill package's bundles. The catalog starts empty; the pass
  // alone must register the made-up skill under the id the one derivation
  // gives, retire nothing, and the step lookup must then find it. A scope
  // filter inside the pass turns this point red.
  // red-first-pin: skill.start-registration-pass — passes
  "skill.start-registration-pass": async () => {
    skillCatalog.clear();
    const pass = await registerBundledColocatedSkills();
    const id = deriveMadeUpSkillId();
    expect(pass.registered, "the start pass registers the made-up skill").toContain(id);
    expect(pass.retired, "the start pass retires nothing of a live package").toEqual([]);
    expect([...skillCatalog.keys()], "the catalog holds what the start pass wrote").toContain(id);
    const found = await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(SKILL_SLUG, SKILL));
    expect(found.map((s) => s.id), "the step lookup finds the skill the start pass registered").toEqual([id]);
  },

  // The step lookup's own access checks run (cinatra#5312): `skills_installed_get`
  // (packages/skills/src/mcp/handlers.ts) reads the row, resolves the actor
  // from the session, checks it against the skill's resource reference and its
  // lifecycle state, then reads the body from the installed package through the
  // skill-root containment check. Without a session the check hides the made-up
  // skill; with a signed-in platform admin it is returned with its body.
  // red-first-pin: skill.step-lookup-access-checks — passes
  "skill.step-lookup-access-checks": async () => {
    await registerBundledColocatedSkills();
    const id = deriveMadeUpSkillId();
    expect(await fetchSkillsBySlug(SKILL_SLUG, SKILL), "no session: the access check hides the skill").toEqual([]);
    const found = await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(SKILL_SLUG, SKILL));
    expect(found.map((s) => `${s.id} of ${s.packageName}`), "signed in: the lookup returns it").toEqual([`${id} of ${SKILL}`]);
  },

  // The made-up agent's declared skill is resolved for a run (cinatra#5312).
  // The agent's manifest declares a run-time skill edge to the made-up skill.
  // At start, core registers installed skills and projects installed agents
  // onto the run mount (the boot phase `agent-mount-projection`, which the
  // scan of the declared-edge resolver reads); the run's skill mount (src/app/api/llm-bridge/route.ts) resolves it by the
  // agent's directory name through `resolveDeclaredSkillEdgeForExtensionDir`.
  // That must give the made-up skill's bundle in the installed package, under
  // the id registration gave it, and the step lookup must find that id.
  // Limiting the resolver to the first-party scope turns this point red.
  // red-first-pin: agent.declared-skill — passes
  "agent.declared-skill": async () => {
    await registerBundledColocatedSkills();
    const projection = await agentMountProjectionPhases()[0]!.run();
    expect(projection, "the start projection of installed agents runs (it is not skipped)").toBeUndefined();
    const agentDir = AGENT.split("/").pop()!;
    const edge = await resolveDeclaredSkillEdgeForExtensionDir(agentDir);
    expect(edge, "the run resolves the made-up agent's declared skill").not.toBeNull();
    expect(`${edge!.packageName} ${edge!.slug} ${edge!.skillId}`).toBe(`${SKILL} ${SKILL_SLUG} ${deriveMadeUpSkillId()}`);
    expect(path.relative(storeRoot, edge!.sourcePath).startsWith(".."), "the bundle is in the installed package").toBe(false);
    expect(await readFile(edge!.sourcePath, "utf8")).toContain(SKILL_DESCRIPTION);
    const found = await asSignedIn(ADMIN_SESSION, () => fetchSkillsBySlug(edge!.slug, edge!.packageName));
    expect(found.map((s) => s.id), "the declared skill is the one the catalog holds").toEqual([edge!.skillId]);
    // An agent the store does not hold declares nothing.
    expect(await resolveDeclaredSkillEdgeForExtensionDir(`unknown-${agentDir}`)).toBeNull();
  },

  // ---- THE MANIFEST FIELDS CORE READS AT BUILD (cinatra#5057) ----

  // The connector's inbound webhook. The webhook route
  // (src/app/webhook/[vendor]/[slug]/[hook]/[bindingId]/route.ts) resolves a
  // hook by `<vendor>/<slug>/<hook>` (`resolveWebhook`; the segments are the
  // package scope and name, as the generator derives them) and builds its
  // handler (`buildWebhookHandler`). The made-up hook must resolve, and the
  // handler built must be the made-up module's.
  "connector.webhook": async () => {
    const [vendor, slug] = CONNECTOR.slice(1).split("/") as [string, string];
    const entry = resolveWebhook(vendor, slug, WEBHOOK_HOOK);
    expectObserved(
      `the webhook route's entry for "${vendor}/${slug}/${WEBHOOK_HOOK}": ${entry === null ? "none" : entry.packageName}`,
      `the webhook route's entry for "${vendor}/${slug}/${WEBHOOK_HOOK}": ${CONNECTOR}`,
    );
    const handler = await buildWebhookHandler(`${vendor}/${slug}/${WEBHOOK_HOOK}`, entry!);
    expect(await handler({} as never), "the call reaches the made-up handler").toEqual({
      outcome: "accepted",
      detail: { answer: MODULE_ANSWER },
    });
  },

  // The connector's stream. The stream route (src/app/api/streams/[streamSlug]/route.ts)
  // resolves a stream by its slug (`resolveStream`) and builds its handler
  // (`buildStreamHandler`). The made-up stream must resolve, and its first
  // frame must be the made-up module's.
  // red-first-pin: connector.stream — fails as listed
  "connector.stream": async () => {
    const entry = resolveStream(STREAM_SLUG);
    expectObserved(
      `the stream route's entry for "${STREAM_SLUG}": ${entry === null ? "none" : entry.packageName}`,
      `the stream route's entry for "${STREAM_SLUG}": ${CONNECTOR}`,
    );
    const handler = await buildStreamHandler(STREAM_SLUG, entry!);
    const frames: Array<{ data: string }> = [];
    for await (const frame of await handler({ request: new Request(`https://${SLUG}.invalid/`), streamId: "1" })) {
      frames.push(frame);
    }
    expect(frames.map((f) => f.data), "the frames come from the made-up handler").toEqual([MODULE_ANSWER]);
  },

  // The artifact's chat view. The chat page (src/app/chat/[[...slug]]/page.tsx)
  // gets its view components from `resolveChatViewCatalog`, keyed by view type.
  // The catalog must hold the made-up component under the made-up view type.
  // red-first-pin: artifact.chat-view — fails as listed
  "artifact.chat-view": async () => {
    const catalog = await resolveChatViewCatalog();
    const view = Object.hasOwn(catalog, CHAT_VIEW_TYPE) ? catalog[CHAT_VIEW_TYPE] : undefined;
    expectObserved(
      `the chat view catalog's component for "${CHAT_VIEW_TYPE}": ${view === undefined ? "none" : "one"}`,
      `the chat view catalog's component for "${CHAT_VIEW_TYPE}": one`,
    );
    expect((view as unknown as () => string)(), "the component is the made-up one").toBe(MODULE_ANSWER);
  },

  // The artifact's role. Host code finds the package for a role through
  // `resolveExtensionRole` (src/lib/extension-roles.ts), a lookup by role name.
  // The role the made-up artifact claims must resolve to it. (The function's
  // type names the roles host code asks for today; the lookup itself takes any
  // name.)
  // red-first-pin: artifact.role — fails as listed
  "artifact.role": async () => {
    const claimant = resolveExtensionRole(ROLE as Parameters<typeof resolveExtensionRole>[0]);
    expectObserved(`the role "${ROLE}" resolves to: ${claimant ?? "none"}`, `the role "${ROLE}" resolves to: ${ARTIFACT}`);
  },

  "agent.saves-a-list-from-a-list": async () => {
    const { dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools");
    const store = await import("@/lib/objects-store");
    const claims = await import("@/lib/objects/claim-activation-gate");
    const { registerParsedArtifactManifest } = await import("@cinatra-ai/objects/register-artifact-extensions");
    const pack = `${SCOPE}/${SLUG}-notes`;
    const record = `${SCOPE}/${SLUG}-rows:note`;
    const list = {
      id: `${SLUG}-bundle`, type: ARTIFACT_TYPE, orgId: MEMBER_ORG, runId: READ_RUN.id,
      data: { bundle: { rows: [{ ref: "leaf", line: "First", skip: true }, { ref: "stem", line: "Second" }] } },
    };
    const active = vi.spyOn(claims, "typeHasActiveDedicatedClaim").mockImplementation(
      (org, id) => org === MEMBER_ORG && id === record,
    );
    const read = vi.spyOn(store, "getObjectById").mockImplementation((id, scope) =>
      id === list.id && scope.orgId === MEMBER_ORG ? structuredClone(list) as never : null,
    );
    const write = vi.spyOn(store, "upsertObjectAndEnqueue").mockImplementation(({ upsertInput }) =>
      ({ ...upsertInput, version: 1, changeSetId: "made-up-change" }) as never,
    );
    // The reader's manifest with its artifact dependency pointed at the made-up list pack.
    const manifest = readerCinatra(true);
    const dependencies = (manifest.dependencies as Record<string, unknown>[]).map((edge) => ({ ...edge, packageName: pack }));
    artifactStore.context = {
      templateId: READ_TEMPLATE,
      value: { packageName: READER, packageVersion: VERSION, cinatra: { ...manifest, dependencies } },
    };
    artifactStore.claims = [{ ...ARTIFACT_TYPE_CLAIM, extensionPackage: pack, objectTypeId: record }];
    try {
      registerParsedArtifactManifest({
        accepts: { file: { mimeTypes: ["text/plain"] } },
        objectTypes: [{
          type: record, claim: "dedicated",
          schema: {
            type: "object", properties: { key: { type: "string" }, boundTo: { type: "string" } },
            required: ["key", "boundTo"], additionalProperties: true, "x-cinatra-identity": ["boundTo", "key"],
          },
        }],
      }, pack);
      const answer = await dispatchExtensionScopedTool({
        tool: "objects_save_many", run: READ_RUN, actor: memberActor,
        saveActor: { actorType: "human", source: "a2a", userId: READ_RUN.runBy, orgId: MEMBER_ORG, platformRole: "member" },
        input: {
          type: record, listFrom: { objectId: list.id, path: "bundle.rows" },
          listFields: { ref: "key", line: "text" }, listConstants: { origin: "vellith", rank: 1 },
          listRunField: "boundTo",
        },
      });
      expect(answer.ok, answerLine(answer)).toBe(true);
      const saved = (key: string, text: string) => ({
        type: record, runId: READ_RUN.id, orgId: MEMBER_ORG,
        data: { key, text, origin: "vellith", rank: 1, boundTo: READ_RUN.id, cinatraAgentRunId: READ_RUN.id },
      });
      expect(write.mock.calls.map(([{ upsertInput: { type, runId, orgId, data } }]) => ({ type, runId, orgId, data })))
        .toEqual([saved("leaf", "First"), saved("stem", "Second")]);
    } finally {
      artifactStore.context = null;
      artifactStore.claims = [];
      write.mockRestore();
      read.mockRestore();
      active.mockRestore();
      objectTypeRegistry.removeByPackage(pack);
    }
  },

  // ---- A MADE-UP AGENT READS AN ARTIFACT AT A NAMED REVISION (cinatra#5571, stage 1) ----
  // The limit of these points: the read does not check that a person approved the
  // revision (see the header and the note above the helpers). It reads the revision it is told to.

  // One revision, named. The artifact has two text revisions and the newer one is the latest;
  // naming the older one gets the older text, naming none gets the latest, naming the newer
  // gets the newer. The answer carries the revision it read.
  // red-first-pin: agent.reads-a-named-revision — passes
  "agent.reads-a-named-revision": async () => {
    const named = await readAsMadeUpAgent({ artifactId: NOTE_A, representationRevisionId: REV_A1, objectType: ARTIFACT_TYPE });
    expect(answered(named), "the older revision, named").toMatchObject({
      artifactId: NOTE_A,
      representationRevisionId: REV_A1,
      mime: "text/markdown",
      text: TEXT_A1,
      truncated: false,
      objectType: ARTIFACT_TYPE,
    });
    expect(answered(named).text, "not the latest text").not.toBe(TEXT_A2);
    const latest = await readAsMadeUpAgent({ artifactId: NOTE_A, objectType: ARTIFACT_TYPE });
    expect(answered(latest), "no revision named: the latest").toMatchObject({ representationRevisionId: REV_A2, text: TEXT_A2 });
    const newer = await readAsMadeUpAgent({ artifactId: NOTE_A, representationRevisionId: REV_A2, objectType: ARTIFACT_TYPE });
    expect(answered(newer), "the newer revision, named").toMatchObject({ representationRevisionId: REV_A2, text: TEXT_A2 });
  },

  // Several revisions, named, through the batch form: each entry answers the text of the
  // revision it names, in the order given; an entry that names none gets the latest.
  // red-first-pin: agent.reads-named-revisions-in-a-batch — passes
  "agent.reads-named-revisions-in-a-batch": async () => {
    const batch = await readAsMadeUpAgent({
      objectType: ARTIFACT_TYPE,
      references: [
        { artifactId: NOTE_A, representationRevisionId: REV_A1 },
        { artifactId: NOTE_B, representationRevisionId: REV_B1 },
        { artifactId: NOTE_A, representationRevisionId: REV_A2 },
        { artifactId: NOTE_A },
      ],
    });
    expect(answered(batch).contents).toEqual([
      { artifactId: NOTE_A, representationRevisionId: REV_A1, text: TEXT_A1, truncated: false },
      { artifactId: NOTE_B, representationRevisionId: REV_B1, text: TEXT_B1, truncated: false },
      { artifactId: NOTE_A, representationRevisionId: REV_A2, text: TEXT_A2, truncated: false },
      { artifactId: NOTE_A, representationRevisionId: REV_A2, text: TEXT_A2, truncated: false },
    ]);
  },

  // The context step's selectedRefs travel as JSON text. Admit both types on the second
  // call so only the required note type keeps the card out.
  // red-first-pin: agent.reads-a-context-pick — passes
  "agent.reads-a-context-pick": async () => {
    const pick = [{ artifactId: NOTE_A, representationRevisionId: REV_A1, semanticAssertionId: `${SLUG}-assert-a` }];
    const read = await readAsMadeUpAgent({ objectType: ARTIFACT_TYPE, references: JSON.stringify(pick) });
    expect(answered(read).contents).toEqual([
      { artifactId: NOTE_A, representationRevisionId: REV_A1, text: TEXT_A1, truncated: false },
    ]);

    const card = [{ artifactId: CARD, representationRevisionId: REV_CARD, semanticAssertionId: `${SLUG}-assert-card` }];
    const wrong = await readAsMadeUpAgent({ objectType: ARTIFACT_TYPE, references: JSON.stringify(card) }, true, true);
    expect(answered(wrong).contents).toEqual([
      { artifactId: CARD, representationRevisionId: REV_CARD, text: null, truncated: false, reason: "type-mismatch" },
    ]);
  },

  // What the read really answers when it must not read (the product's own answers, read from
  // src/lib/artifacts/extension-artifact-reads.ts and artifact-representation-text.ts):
  //   an artifact of another organisation        not-found (404), as for a missing one
  //   a revision of another organisation, or one that is another artifact's, or one nobody
  //   holds, named for an artifact of the run's organisation
  //                                              revision-not-resolvable (403)
  //   a representation that is not text          not-text (403)
  // The batch form answers each of those as an entry with a null text and the same reason code.
  // An agent that does not declare the artifact package as a dependency is refused outright.
  // red-first-pin: agent.named-revision-refusals — passes
  "agent.named-revision-refusals": async () => {
    const own = { objectType: ARTIFACT_TYPE };
    const foreignArtifact = refused(await readAsMadeUpAgent({ artifactId: NOTE_X, representationRevisionId: REV_X1, ...own }));
    expect(foreignArtifact.status, "an artifact of another organisation").toBe(404);
    expect(foreignArtifact.error).toMatch(/is not an artifact this run's organisation can see/);
    for (const [what, artifactId, revision] of [
      ["a revision of another organisation", NOTE_A, REV_X1],
      ["a revision that is another artifact's", NOTE_A, REV_B1],
      ["a revision nobody holds", NOTE_A, `${SLUG}-rev-none`],
    ] as const) {
      const r = refused(await readAsMadeUpAgent({ artifactId, representationRevisionId: revision, ...own }));
      expect(r.status, what).toBe(403);
      expect(r.error, what).toMatch(/does not resolve/);
    }
    const notText = refused(await readAsMadeUpAgent({ artifactId: NOTE_B, representationRevisionId: REV_B2, ...own }));
    expect(notText.status, "a representation that is not text").toBe(403);
    expect(notText.error).toMatch(new RegExp(`${NOT_TEXT_MIME.replace("/", "\\/")} is not a text representation`));

    // The batch form: one entry for each, none of them read, and the text revision beside them is.
    const batch = await readAsMadeUpAgent({
      objectType: ARTIFACT_TYPE,
      references: [
        { artifactId: NOTE_X, representationRevisionId: REV_X1 },
        { artifactId: NOTE_A, representationRevisionId: REV_X1 },
        { artifactId: NOTE_A, representationRevisionId: REV_B1 },
        { artifactId: NOTE_B, representationRevisionId: REV_B2 },
        { artifactId: NOTE_B, representationRevisionId: REV_B1 },
      ],
    });
    const entry = (artifactId: string, representationRevisionId: string, reason: string) => ({
      artifactId,
      representationRevisionId,
      text: null,
      truncated: false,
      reason,
    });
    expect(answered(batch).contents).toEqual([
      entry(NOTE_X, REV_X1, "not-found"),
      entry(NOTE_A, REV_X1, "revision-not-resolvable"),
      entry(NOTE_A, REV_B1, "revision-not-resolvable"),
      entry(NOTE_B, REV_B2, "not-text"),
      { artifactId: NOTE_B, representationRevisionId: REV_B1, text: TEXT_B1, truncated: false },
    ]);

    // The admission is the agent's declaration, not its name: the same step of an agent that
    // declares no artifact dependency is refused, single and batch.
    const undeclared = refused(await readAsMadeUpAgent({ artifactId: NOTE_A, representationRevisionId: REV_A1, ...own }, false));
    expect(undeclared.status, "an agent with no artifact dependency").toBe(403);
    expect(undeclared.error).toMatch(/does not declare/);
    const undeclaredBatch = refused(
      await readAsMadeUpAgent({ objectType: ARTIFACT_TYPE, references: [{ artifactId: NOTE_A, representationRevisionId: REV_A1 }] }, false),
    );
    expect(undeclaredBatch.status, "an agent with no artifact dependency, batch").toBe(403);
  },

  // --- The output of an uploaded agent (cinatra#5559) ------------------------
  // (u1) The agent and its artifact come in as zip files and were never published. Its run ends with the bound
  // output of its step, and that output is an object of the type its manifest declares, its text in the blob store.
  "agent.uploaded-bound-output-stored": async () => {
    const artifactRoot = path.join(workDir, "artifacts");
    const env: Record<string, string> = {
      CINATRA_ARTIFACT_DATA_ROOT: artifactRoot,
      // No review holds the made-up run's end (a setting a deployment can choose).
      CINATRA_LIFECYCLE_REVIEW_ORCHESTRATION: "off",
      WAYFLOW_BASE_URL: "http://wayflow.invalid",
      CINATRA_BRIDGE_TOKEN: "made-up-bridge-token",
    };
    const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    uploadTables.armed = true;
    try {
      await upload(uploadedArtifactFiles());
      await upload(uploadedAgentFiles());
      for (const name of [UPLOADED_ARTIFACT, UPLOADED_AGENT]) {
        expect(rowsOf(name).map((r) => [r.status, r.source.type]), `${name} is installed from the uploaded file`).toEqual([["active", "local"]]);
      }
      // The install's claim on the made-up type, written by the install itself.
      expect(held("artifact_type_claims")).toMatchObject([
        { object_type_id: UPLOADED_TYPE, extension_package: UPLOADED_ARTIFACT, scope: "platform", status: "active" },
      ]);
      const [template] = held("agent_templates");
      expect(template, "the upload registers the agent").toMatchObject({ packageName: UPLOADED_AGENT });

      // The run, started from the agent's Run link (it pins no package version), at its first dispatch.
      const run = {
        id: UPLOADED_RUN,
        orgId: MEMBER_ORG,
        templateId: template!.id,
        runBy: "user-made-up",
        status: "running",
        packageVersion: null,
        sourceType: "agent_builder",
        a2aContextId: `${SLUG}-context`,
        a2aTaskId: `${SLUG}-task`,
        executionAttemptId: `${SLUG}-attempt`,
      };
      held("agent_runs").push(run);
      // The worker's write authority over its run's organisation (who may mint one is not this point's subject).
      const authority = { orgId: MEMBER_ORG, can: () => true };
      const policy = await selectWayflowRunStepToolPolicy(
        { agentUrl: `${env.WAYFLOW_BASE_URL}/agents/${UPLOADED_AGENT.slice(1)}/`, contextId: run.a2aContextId },
        loaderAnswer as typeof fetch,
      );
      await bindRunStepToolPolicy({
        runId: run.id,
        orgId: run.orgId,
        executionAttemptId: run.executionAttemptId,
        policy,
        authority,
        pauseSteps: await compileMountedPauseSteps(policy.mountedSource, UPLOADED_AGENT, policy.mountedManifest),
      });

      // The flow runtime's last answer: the flow completed with these end outputs.
      await handleWayflowTaskState({
        runId: run.id,
        run: run as unknown as Parameters<typeof handleWayflowTaskState>[0]["run"],
        fromStatus: "running",
        authority,
        task: {
          id: run.a2aTaskId,
          contextId: run.a2aContextId,
          status: { state: "completed", message: { parts: [] } },
          history: [
            { role: "agent", parts: [{ kind: "text", text: "done" }] },
            { role: "agent", parts: [{ kind: "data", data: { [CINATRA_ENDNODE_OUTPUTS_SENTINEL]: { draft: UPLOADED_TEXT, title: UPLOADED_TITLE } } }] },
          ],
        } as Parameters<typeof handleWayflowTaskState>[0]["task"],
      });

      const [ended] = held("agent_runs") as Array<{ status: string; error?: string | null }>;
      expect([ended!.status, ended!.error ?? null], "the run ends").toEqual(["completed", null]);
      expect(held("objects"), "one object, of the type the made-up manifest declares").toMatchObject([
        { type: UPLOADED_TYPE, org_id: MEMBER_ORG, created_by: "user-made-up", data: { title: UPLOADED_TITLE } },
      ]);
      const [object] = held("objects");
      const [revision] = held("representation");
      expect(revision).toMatchObject({ artifact_id: object!.id, org_id: MEMBER_ORG, run_id: run.id });
      const blob = held("artifact_blobs").find((b) => b.resource_id === revision!.resource_id);
      expect(await readFile(path.join(artifactRoot, String(blob?.storage_key)), "utf8"), "the stored text is the step's output").toBe(UPLOADED_TEXT);
      expect(held("artifact_materializations")).toMatchObject([
        { run_id: run.id, output_id: "draft", extension: UPLOADED_ARTIFACT, phase: "finalized", artifact_id: object!.id },
      ]);
    } finally {
      uploadTables.armed = false;
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },

  // --- The step screens of a made-up agent (cinatra#5576) ---------------------
  // One uploaded agent declares a review step, a choice step and a form step and names no renderer. Its run pauses at
  // each through the real pause handler, each pause placed by the signed node claim, and core draws each: the review
  // card, the surface of the choice, the generic form. The pause a step declaration does not reach (a review drawn as
  // a form, a choice with no surface, a form with no fields) turns this point red.
  // red-first-pin: agent.step-screens-drawn — passes
  "agent.step-screens-drawn": async () => {
    const env: Record<string, string> = {
      WAYFLOW_BASE_URL: "http://wayflow.invalid",
      CINATRA_BRIDGE_TOKEN: "made-up-bridge-token",
      BETTER_AUTH_SECRET: "made-up-auth-secret",
      CINATRA_CONTEXT_ATTEST_KEY: "made-up-attest-key",
    };
    const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    const slot = globalThis as { __cinatraArtifactReviewGateSeam?: unknown };
    const seamBefore = slot.__cinatraArtifactReviewGateSeam;
    Object.assign(process.env, env);
    uploadTables.rows.clear();
    uploadTables.armed = true;
    stepLog.armed = true;
    try {
      // Boot binds the review store to the run executor this way.
      bindArtifactReviewGateSeam();
      await upload(stepsAgentFiles());
      const template = held("agent_templates").find((t) => t.packageName === STEPS_AGENT);
      expect(template, "the upload registers the agent").toBeTruthy();
      const inputs = { review_targets: [REVIEW_TARGET], candidates: CHOICE_ROWS };
      const run = {
        id: `${SLUG}-steps-run`,
        orgId: MEMBER_ORG,
        templateId: template!.id,
        runBy: "user-made-up",
        status: "running",
        packageVersion: null,
        sourceType: "agent_builder",
        inputParams: JSON.stringify(inputs),
        a2aContextId: `${SLUG}-context`,
        a2aTaskId: `${SLUG}-task`,
        executionAttemptId: `${SLUG}-attempt`,
        resetGeneration: 0,
      };
      held("agent_runs").push(run);
      const authority = { orgId: MEMBER_ORG, can: () => true };
      const policy = await selectWayflowRunStepToolPolicy(
        { agentUrl: `${env.WAYFLOW_BASE_URL}/agents/${STEPS_AGENT.slice(1)}/`, contextId: run.a2aContextId },
        loaderAnswer as typeof fetch,
      );
      const pauseSteps = await compileMountedPauseSteps(policy.mountedSource, STEPS_AGENT, policy.mountedManifest);
      await bindRunStepToolPolicy({ runId: run.id, orgId: run.orgId, executionAttemptId: run.executionAttemptId, policy, authority, pauseSteps });

      // The flow runtime's answer at a pause: input required, with the step's message and the signed id of its node.
      const pauseAt = async (local: string, message: string): Promise<StepPause> => {
        const seen = { interrupts: stepLog.interrupts.length, surfaces: stepLog.surfaces.length };
        const node = `${SLUG}-${local}`;
        const taskId = `${SLUG}-task-${local}`;
        const signature = createHmac("sha256", env.CINATRA_CONTEXT_ATTEST_KEY!).update(`g1\n${run.a2aContextId}\n${taskId}\n${node}`).digest("hex");
        // The run is running again before each pause, as the answer to the pause before it leaves it.
        const [row] = held("agent_runs");
        Object.assign(row!, { status: "running" });
        await handleWayflowTaskState({
          runId: run.id,
          run: { ...row, inputParams: inputs } as unknown as Parameters<typeof handleWayflowTaskState>[0]["run"],
          fromStatus: "running",
          authority,
          task: {
            id: taskId,
            contextId: run.a2aContextId,
            status: { state: "input-required", message: { parts: [] } },
            history: [{ role: "agent", parts: [{ kind: "text", text: message }], metadata: { cinatra_gate_node: { node, attestation: `g1:${signature}` } } }],
          } as unknown as Parameters<typeof handleWayflowTaskState>[0]["task"],
        });
        await vi.waitFor(() => expect(stepLog.interrupts.length, `the ${local} step hands on one interrupt`).toBe(seen.interrupts + 1));
        // The adapter publishes its frames one after the other, each on its own turn.
        await new Promise((resolve) => setTimeout(resolve, 0));
        const [parked] = held("agent_runs") as Array<{ status: string; error?: string | null }>;
        expect([parked!.status, parked!.error ?? null], `the run waits at the ${local} step`).toEqual(["pending_approval", null]);
        return { ...stepLog.interrupts.at(-1)!, surface: stepLog.surfaces.slice(seen.surfaces) as A2UiMessage[] };
      };
      const surfaceText = (pause: StepPause): string => {
        const surfaces = framesBySurface(run.id, pause.surface);
        const lookedUp = a2uiGateSurfaceId(run.id, pause.reviewTaskId);
        expect(Object.keys(surfaces), "the step's frames carry the surface id the run card looks up").toEqual([lookedUp]);
        const read = readA2UiSurface(surfaces[lookedUp]!);
        expect(read.ok ? "read" : read.reason, "the surface reader reads the step's surface").toBe("read");
        return JSON.stringify(read.ok ? read.model.root : null);
      };

      const review = await pauseAt("review", "Please review.");
      expect(review.xRenderer, "the review step hands on core's review card").toBe(ARTIFACT_REVIEW_REDIRECT_RENDERER_ID);
      expect(review.surface, "and publishes no step surface").toEqual([]);
      const cardNames = decodeLifecycleGateRef(String(review.values.lifecycleCardRef));
      expect(cardNames, "the card's reference names this review").toMatchObject({ runId: run.id, reviewTaskId: review.reviewTaskId });
      // The card's resolver reads the stored review by both ids of the reference (lifecycle-card-refetch.ts).
      expect(held("artifact_review_gates"), "one stored review, the one the reference names, of exactly the step's revision").toMatchObject([
        { runId: cardNames!.runId, reviewTaskId: cardNames!.reviewTaskId, orgId: MEMBER_ORG, status: "pending", pinnedTargets: [REVIEW_TARGET] },
      ]);

      const pick = await pauseAt("pick", JSON.stringify({ candidates: CHOICE_ROWS }));
      expect(pick.xRenderer, "the choice step names no renderer").toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
      for (const text of [CHOICE.question, ...CHOICE_ROWS.map((r) => r.title)]) expect(surfaceText(pick)).toContain(text);

      const details = await pauseAt("details", "The details, please.");
      expect(details.xRenderer, "the form step names no renderer").toBe(SCHEMA_FIELD_FALLBACK_RENDERER_ID);
      for (const text of ["Vellith details", "Vellith note", "Vellith story"]) expect(surfaceText(details)).toContain(text);

      const drawn = await drawStepScreens(run.id, { review, pick, details });
      expect(drawn.review.asked, "the review card resolves the reference the pause handed on").toBe(true);
      expect(drawn.review.target, "and draws the target of that reference").toContain(encodeURIComponent(drawn.review.cardRef));
      expect(drawn.choice, "the choice is drawn from its surface, one control per row").toMatchObject({ kind: "choice", drawn: true, rows: 2 });
      for (const text of [CHOICE.question, ...CHOICE_ROWS.map((r) => r.title)]) expect(drawn.choice.text).toContain(text);
      expect(drawn.form, "a form that asks no decision is drawn by the generic form").toMatchObject({ takenOver: false, lines: 1, areas: 1 });
      for (const text of ["Vellith note", "Vellith story"]) expect(drawn.form.text).toContain(text);
    } finally {
      stepLog.armed = false;
      stepLog.interrupts.length = 0;
      stepLog.surfaces.length = 0;
      uploadTables.armed = false;
      uploadTables.rows.clear();
      slot.__cinatraArtifactReviewGateSeam = seamBefore;
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  },

  // --- The model step of a made-up agent (cinatra#5560) -----------------------
  // (m1) An uploaded agent's model step still lists the tool of the made-up connector; the list is not read
  // (cinatra#6459). The call to the model is offered the product's own tool server with its normal allowed
  // tools; the model calls the made-up tool, the connector's handler answers, and the answer is the step's
  // answer. A step whose list names another tool is offered the same server and its call is admitted.
  // red-first-pin: agent.model-step-calls-connector-tool — passes
  "agent.model-step-calls-connector-tool": async () => {
    const asked = await runModelStep({
      agent: CALLER_AGENT,
      dependency: { packageName: CONNECTOR, kind: "connector" },
      tools: [TOOL],
      model: async ({ callTool }) => {
        const result = await callTool(TOOL, { text: "hello" });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return String((result.structuredContent as { answer: string }).answer);
      },
    });
    expect(asked.stepToolPolicy, "the step's list is not read").toEqual({ kind: "undeclared" });
    expect(
      asked.offered.map((tools) => tools.map((t) => ({ type: t.type, serverLabel: t.serverLabel, allowedTools: t.allowedTools ?? null }))),
      "the one model call is offered the one server, with its normal allowed tools",
    ).toEqual([[{ type: "mcp", serverLabel: "cinatra", allowedTools: null }]]);
    expect(asked.answer, "the connector's answer is the step's answer").toBe("vellith:hello");

    const quiet = await runModelStep({
      agent: QUIET_AGENT,
      dependency: { packageName: CONNECTOR, kind: "connector" },
      tools: [`${TOOL}_other`],
      model: async ({ callTool }) => {
        const result = await callTool(TOOL, { text: "hello" });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return String((result.structuredContent as { answer: string }).answer);
      },
    });
    expect(quiet.answer, "a step whose list names another tool is offered and admitted the made-up tool").toBe("vellith:hello");
  },

  // (m2) An uploaded agent depends at run time on the made-up skill. Its model step (which declares no
  // tools) is offered the skill the way the route mounts it, resolved by the agent's package name; the model
  // reads the skill's file through the offered shell tool, and the instruction in the skill is what it
  // answers with.
  // red-first-pin: agent.model-step-uses-package-skill — passes
  "agent.model-step-uses-package-skill": async () => {
    const asked = await runModelStep({
      agent: READER_AGENT,
      dependency: { packageName: SKILL, kind: "skill" },
      skill: true,
      model: async ({ readSkill }) => `skill: ${await readSkill(SKILL_SLUG)}`,
    });
    expect(asked.stepToolPolicy, "the step declares no tools").toEqual({ kind: "undeclared" });
    expect(
      asked.offered.map((tools) => tools.flatMap((t) => (t.type === "shell" ? (t.skills ?? []).map((k) => k.path) : []))),
      "the one model call is offered the made-up skill",
    ).toEqual([[`/skills/${SKILL_SLUG}`]]);
    expect(asked.answer, "the instruction the made-up skill ships reached the step").toContain(SKILL_INSTRUCTION);
  },

  // (m3) The same road, one step further: what the connector's tool answered is stored with the run. The model
  // is offered the made-up connector's tool and calls it; the tool's answer comes back as the text of an MCP
  // result. The step declares one output, `answer`, so the model is asked for `ANSWER_SCHEMA` and answers the
  // JSON `{"answer":"vellith:hello"}` with the tool's value in it. The route returns such a text as the response
  // as it is, the flow runtime reads the declared output from it and carries it to the end node, and the run
  // ends completed with the value in its stored result.
  // Real: the upload and the run's bound source, the offer, its token (minted by the real issuer, verified by the
  // real `verifyAgentRunMcpActorToken`), the tool server (its input check, the connector's handler, the envelope
  // of the answer), the model entry the bridge calls (`runSkillAwareDeterministicLlmTask`, which hands the model
  // the schema), the run's end (`handleWayflowTaskState`: its terminal write).
  // Stood in: the model (it chooses the call and writes its answer from the result it read), the transport (an
  // in-memory pair, not HTTP: the token is not carried as a bearer header through the real `/api/mcp` transport),
  // the route's handling of the model's text (the test parses it, where the route returns it as the response:
  // run for real, with these bytes, by the route test named in the header), the flow runtime (the test writes
  // its last answer, carrying the declared output to the end node as the flow's data edge does: run for real,
  // with these bytes as the host's answer, by the Python test named in the header; no later step runs here),
  // and the database (the held tables, which store what the terminal write hands them).
  // red-first-pin: agent.model-step-tool-answer-is-stored-with-the-run — passes
  "agent.model-step-tool-answer-is-stored-with-the-run": async () => {
    let toolText: string | undefined;
    const asked = await runModelStep({
      agent: RELAY_AGENT,
      dependency: { packageName: CONNECTOR, kind: "connector" },
      tools: [TOOL],
      outputSchema: ANSWER_SCHEMA,
      model: async ({ callTool, outputSchema }) => {
        expect(outputSchema, "the model call is asked for the step's declared output").toEqual(ANSWER_SCHEMA);
        // The model's first turn asks for the tool. Its next turn has the answer in front of it as text, which
        // is all a model reads of a tool's result, and answers in the shape asked for, with the value in it.
        const result = await callTool(TOOL, { text: "hello" });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        toolText = result.content?.find((part) => part.type === "text")?.text;
        const value = (JSON.parse(toolText ?? "null") as { answer?: unknown } | null)?.answer;
        if (typeof value !== "string") throw new Error(`the tool's answer carries no value: ${toolText}`);
        return JSON.stringify({ answer: value });
      },
      after: async ({ run, authority, answer }) => {
        // The route returns the model's JSON text as the response; the flow runtime's last answer carries the
        // declared output `answer` of that response to the end node of the completed flow.
        const response = JSON.parse(answer) as { answer?: unknown };
        await handleWayflowTaskState({
          runId: String(run.id),
          run: run as unknown as Parameters<typeof handleWayflowTaskState>[0]["run"],
          fromStatus: "running",
          authority,
          task: {
            id: String(run.a2aTaskId),
            contextId: String(run.a2aContextId),
            status: { state: "completed", message: { parts: [] } },
            history: [
              { role: "agent", parts: [{ kind: "text", text: "done" }] },
              { role: "agent", parts: [{ kind: "data", data: { [CINATRA_ENDNODE_OUTPUTS_SENTINEL]: { answer: response.answer } } }] },
            ],
          } as Parameters<typeof handleWayflowTaskState>[0]["task"],
        });
        return (held("agent_runs") as Array<{ status: string; error?: string | null; stepResults?: string }>)[0];
      },
    });
    expect(JSON.parse(toolText ?? "null"), "the model was handed the connector's value, as the text of the tool's result").toEqual({ answer: "vellith:hello" });
    expect(asked.offered.map((tools) => tools.map((t) => t.allowedTools ?? null)), "the one model call is offered the server with its normal allowed tools").toEqual([[null]]);
    expect(asked.answer, "the step's answer is the schema-shaped JSON with that value, the bytes the other halves start from").toBe('{"answer":"vellith:hello"}');
    const ended = asked.after as { status: string; error?: string | null; stepResults?: string };
    expect([ended.status, ended.error ?? null], "the run ends completed").toEqual(["completed", null]);
    // The run's stored result is the JSON the terminal write stores (`step_results`).
    const stored = JSON.parse(ended.stepResults ?? "[]") as Array<{ output_data?: unknown }>;
    expect(stored[0]?.output_data, "the stored result of the run holds the connector's value").toEqual({ answer: "vellith:hello" });
  },
};

describe("a made-up extension of each kind installs through the run-time road", () => {
  it.each([CONNECTOR, AGENT, ARTIFACT, SKILL])("%s finalizes", (name) => {
    const r = installResults.get(name);
    expect(r?.finalized, JSON.stringify(r)).toBe(true);
  });

  // The folder is the one that `pack` packed for the installation (cinatra#7704).
  // red-first-pin: the common check passes the installed connector
  // red-first-pin: the common check passes the installed agent
  // red-first-pin: the common check passes the installed artifact
  // red-first-pin: the common check passes the installed skill
  it.each([["connector", CONNECTOR], ["agent", AGENT], ["artifact", ARTIFACT], ["skill", SKILL]])(
    "the common check passes the installed %s",
    (kind, name) => {
      const result = runConformanceGate({ packageDir: path.join(workDir, "src", kind, "package"), sdkRoot: REPO_ROOT, baseline: {} });
      expect(result).toMatchObject({ infra: false, packageName: name, kind, blocking: [] });
      expect(installResults.get(name)?.finalized).toBe(true);
    },
    60_000,
  );

  it("the connector activates in process with its signed grant", () => {
    const r = installResults.get(CONNECTOR);
    expect(r?.activated, JSON.stringify(r)).toBe(true);
    const grant = mem.grants.get(`${CONNECTOR}|`);
    expect(grant?.status).toBe("approved");
    expect([...(grant?.approved_ports ?? [])].sort()).toEqual([...CONNECTOR_PORTS].sort());
  });
});

// ---------------------------------------------------------------------------
// NEGATIVE CONTROL: the pre-finalize admission is the production probe. The
// overreaching connector requests only `mcp` but calls `ctx.ui` in register(ctx);
// `verifyDigestImportsAndRegisters` (src/lib/extension-runtime-activate.ts) runs
// register(ctx) against `createExtensionProbeHostContext`, whose ungranted `ui`
// port throws, and answers `register-threw:…`; the pipeline then refuses before
// its first durable write. An admission that always answered success would
// finalize this package.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// A PACKAGE NAME IS NO KIND (cinatra#5362, its second reading). A made-up
// connector of another scope, named `@quorvane/vellith` with no kind suffix,
// installs on the run-time road from the registry source its row names, as the
// connector its manifest declares, and the tool it registers is served.
// ---------------------------------------------------------------------------
describe("a made-up extension whose name carries no kind suffix", () => {
  // red-first-pin: installs as the connector its manifest declares, from the source it names, and its tool is served
  it("installs as the connector its manifest declares, from the source it names, and its tool is served", async () => {
    const r = installResults.get(BARE);
    expect(`finalized: ${r?.finalized}; activated: ${r?.activated}; reason: ${r?.reason ?? "none"}`).toBe(
      "finalized: true; activated: true; reason: none",
    );
    const row = rowsOf(BARE)[0];
    expect(`${row?.kind} ${row?.source.type} ${row?.source.registryUrl}`).toBe(`connector verdaccio ${REGISTRY}`);
    expect(row?.source.integrity, "the source is resolved to the packed bytes").toBe(packed.get(BARE)!.integrity);
    const served = await servedTool(BARE_TOOL);
    expect(served, "the real MCP server build serves the tool of the connector without a kind suffix").toBeTruthy();
    const result = (await mcpRequestContextStorage.run(member, () => served!.handler({}, {}))) as ToolResult;
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    expect(result.structuredContent).toEqual({ answer: "bare" });
  }, 60_000);
});

describe("the real pre-finalize probe refuses a package it must refuse", () => {
  it("the overreaching connector is not finalized and nothing of it is committed or reachable", async () => {
    const r = installResults.get(OVERREACH);
    expect(r?.finalized, JSON.stringify(r)).toBe(false);
    expect(r?.activated).toBe(false);
    expect(r?.reason).toMatch(/could not activate \(register-threw:/);
    // Nothing committed: no journal op, no grant row, no provenance.
    expect(mem.ops.filter((o) => o.packageName === OVERREACH)).toEqual([]);
    expect(mem.grants.get(`${OVERREACH}|`)).toBeUndefined();
    expect(rowsOf(OVERREACH)[0]?.source.integrity).toBe("pending-resolution");
    // Nothing reachable: not the tool it registered before the throw, not its action.
    expect(listExtensionMcpTools().map((t) => t.name)).not.toContain(OVERREACH_TOOL);
    expect(await servedTool(OVERREACH_TOOL)).toBeUndefined();
    expect(resolveExtensionUiAction(OVERREACH, OVERREACH_ACTION)).toBeFalsy();
  });

  // The refused fixture declares: requested port `mcp` (grant: checked above), a
  // `register` that registers one MCP tool and one UI action (checked above), a
  // schema-config setup surface with its config schema, and a `cinatra/config.json`
  // access declaration. The last two are checked here, and every capability
  // provider the registry holds is read for the package (it declares none).
  it("the refused connector's setup surface, card and access declaration are not reachable either", async () => {
    // Control: the accepted connector's record resolves for both actors, so a
    // null for the refused one is the refusal and not a harness fault.
    expect(await resolveRuntimeConnectorUiRecord(CONNECTOR, memberActor), "control: member").toBeTruthy();
    expect(await resolveRuntimeConnectorUiRecord(CONNECTOR, adminActor), "control: admin").toBeTruthy();
    expect(await resolveRuntimeConnectorUiRecord(OVERREACH, memberActor), "member sees no setup surface").toBeNull();
    expect(await resolveRuntimeConnectorUiRecord(OVERREACH, adminActor), "admin sees no setup surface").toBeNull();
    expect(await resolveRuntimeConnectorCardRecord(OVERREACH, memberActor), "member sees no card").toBeNull();
    expect(await resolveRuntimeConnectorCardRecord(OVERREACH, adminActor), "admin sees no card").toBeNull();
    // The access declaration of `cinatra/config.json` is cached on the row only at
    // finalize: the accepted connector's row holds it, the refused one's does not.
    expect(rowsOf(CONNECTOR)[0]?.accessDeclaration, "control: accepted row holds its declaration").toBeTruthy();
    expect(rowsOf(OVERREACH)[0]?.accessDeclaration ?? null).toBeNull();
    // No capability provider of any family is registered for the refused package.
    for (const capability of ALL_CAPABILITIES) {
      expect(
        resolveCapabilityProviders(capability).filter((p) => p.packageName === OVERREACH),
        `capability ${capability}`,
      ).toEqual([]);
    }
  });
});

describe("each extension point reaches its consumer in core, or stands on the expected-failure list", () => {
  it("the review answers the made-up flow receives match the host's resume texts", async () => {
    const { buildReviewResumeText } = await import("@/lib/artifacts/artifact-review-rejection");
    const file = path.join(REPO_ROOT, "docker/wayflow/tests/vellith-review-answers.json");
    const answers = JSON.parse(await readFile(file, "utf8"));
    for (const [key, disposition, artifactId, representationRevisionId] of [
      ["approved", "approve", NOTE_A, REV_A2],
      ["rejected", "reject", NOTE_A, REV_A2],
      ["other", "approve", NOTE_B, REV_B1],
    ] as const) {
      const resume = buildReviewResumeText({
        disposition, reviewTaskId: `${SLUG}-review`, comment: null, targets: [{ artifactId, representationRevisionId }],
      });
      expect(answers[key]).toEqual(JSON.parse(resume.kind === "approve" ? resume.userResponse : resume.rejectResponse));
    }
  });

  it("every listed point names a point of this suite, an issue and its reason", () => {
    for (const [id, issue] of Object.entries(EXPECTED_FAILURES)) {
      expect(Object.keys(POINTS), `listed point ${id}`).toContain(id);
      expect(issue).toMatch(/^(cinatra#\d+|NEEDS-ISSUE: .+)$/);
      expect(EXPECTED_FAILURE_REASONS[id], `the stated reason of ${id}`).toBeInstanceOf(RegExp);
    }
    expect(Object.keys(EXPECTED_FAILURE_REASONS).sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
  });

  // Control: what a listed point builds on works, so the point's failure is its
  // own and not the harness's.
  it("control: the made-up incumbent adapter is registered first and resolves", async () => {
    const owners = resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY).map((p) => p.packageName);
    expect(owners[0]).toBe(INCUMBENT);
    expect((getLlmProviderAdapterSurface(`first-${SLUG}`) as { marker?: string } | null)?.marker).toBe("incumbent");
    // The runtime's mint point gives an adapter for a provider whose adapter is
    // registered, so "none" for the made-up id is that point's own failure.
    expect(await resolveProviderAdapter(`first-${SLUG}` as never), "control: the incumbent's adapter").not.toBeNull();
  });

  for (const [id, run] of Object.entries(POINTS)) {
    const issue = EXPECTED_FAILURES[id];
    if (issue === undefined) {
      it(`${id} — passes`, async () => {
        await run();
      }, 60_000);
    } else {
      it(`${id} — fails as listed (${issue}); remove it from the list once it passes`, async () => {
        let failure: unknown = null;
        try {
          await run();
        } catch (error) {
          failure = error ?? new Error("thrown without a value");
        }
        expect(failure, `${id} now PASSES: remove it from EXPECTED_FAILURES (${issue})`).not.toBeNull();
        expect(String((failure as Error)?.message ?? failure), `${id} fails, but not for its stated reason`).toMatch(
          EXPECTED_FAILURE_REASONS[id]!,
        );
      }, 60_000);
    }
  }
});

// ---------------------------------------------------------------------------
// NEGATIVE CONTROL: the artifact bridge's REAL decisions run over the install
// state. Withheld, the bridge refuses the made-up artifact; restored, it
// registers it again. (Runs after the points: it takes the type down for a
// moment.)
// ---------------------------------------------------------------------------
describe("the artifact bridge decides over the install state", () => {
  it("withheld install state: the made-up artifact is not registered; restored: it is", async () => {
    const row = rowsOf(ARTIFACT)[0]!;
    const savedOps = mem.ops.filter((o) => o.packageName === ARTIFACT);
    const rescan = () => rescanArtifactBridgeFromStore({ storeRoot, onlyPackage: ARTIFACT });
    const setLifecycle = (op: "archive" | "activate") =>
      transitionExtensionLifecycle(row.id, op, { actor: { source: "made-up-extension-border-proof" }, reason: `negative control: ${op}` });
    try {
      // The canonical row is archived through the product's lifecycle primitive
      // (the status store only stores what the primitive hands it): the write
      // gate refuses.
      await setLifecycle("archive");
      objectTypeRegistry.removeByPackage(ARTIFACT);
      let r = await rescan();
      expect(r.registered).not.toContain(ARTIFACT);
      expect(r.skippedNotActive).toContain(ARTIFACT);
      expect(objectTypeRegistry.getTypesForPackage(ARTIFACT)).not.toContain(ARTIFACT_TYPE);

      // The row is live but its install journal is withheld: the anchor is
      // refused and the live-row probe fails the bridge closed.
      await setLifecycle("activate");
      mem.ops = mem.ops.filter((o) => o.packageName !== ARTIFACT);
      r = await rescan();
      expect(r.registered).not.toContain(ARTIFACT);
      expect(objectTypeRegistry.getTypesForPackage(ARTIFACT)).not.toContain(ARTIFACT_TYPE);
    } finally {
      if (row.status !== "active") await setLifecycle("activate");
      mem.ops = [...mem.ops.filter((o) => o.packageName !== ARTIFACT), ...savedOps];
    }
    const restored = await rescan();
    expect(restored.registered).toContain(ARTIFACT);
    expect(objectTypeRegistry.getTypesForPackage(ARTIFACT)).toContain(ARTIFACT_TYPE);
  });
});

// ---------------------------------------------------------------------------
// THE LIST ONLY SHRINKS against the base branch.
// ---------------------------------------------------------------------------
const BEGIN = "// BEGIN EXPECTED-FAILURES";
const END = "// END EXPECTED-FAILURES";

/** The point ids of the expected-failure block in a copy of this file. */
export function parseExpectedFailureIds(text: string): string[] {
  const lines = text.split("\n");
  const begin = lines.findIndex((l) => l.trim() === BEGIN);
  const end = lines.findIndex((l) => l.trim() === END);
  if (begin < 0 || end < begin) throw new Error("the expected-failure block markers are missing");
  const ids: string[] = [];
  for (const line of lines.slice(begin + 1, end)) {
    const m = /^\s*"([^"]+)":\s*"[^"]*",?\s*$/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

const POINTS_OPEN = "const POINTS: Record<string, () => Promise<void>> = {";

/** The point ids of the POINTS object in a copy of this file (one `  "<id>": async` line each). */
export function parsePointIds(text: string): string[] {
  const lines = text.split("\n");
  const open = lines.findIndex((l) => l.trim() === POINTS_OPEN);
  if (open < 0) throw new Error("the POINTS object is missing");
  const close = lines.findIndex((l, i) => i > open && l === "};");
  if (close < 0) throw new Error("the POINTS object is not closed");
  const ids: string[] = [];
  for (const line of lines.slice(open + 1, close)) {
    const m = /^ {2}"([^"]+)": async \(\) => \{\s*$/.exec(line);
    if (m) ids.push(m[1]!);
  }
  return ids;
}

/** The entries the head adds for points the base already has. An entry for a
 *  point the base does not have is that new point's seed, not growth. */
export function listGrowth(base: { listed: string[]; points: string[] }, headListed: string[]): string[] {
  const known = new Set(base.points);
  return newKeys(base.listed, headListed).filter((id) => known.has(id));
}

describe("the expected-failure list only shrinks against the base branch", () => {
  const head = parseExpectedFailureIds(readFileSync(THIS_FILE, "utf8"));

  it("every point of this suite is read from this file", () => {
    expect([...parsePointIds(readFileSync(THIS_FILE, "utf8"))].sort()).toEqual(Object.keys(POINTS).sort());
  });

  it("an entry for a point the base has is growth; an entry for a new point is its seed", () => {
    const base = { listed: ["a"], points: ["a", "b"] };
    expect(listGrowth(base, ["a", "b"]), "b is a point of the base").toEqual(["b"]);
    expect(listGrowth(base, ["a", "c"]), "c is a new point").toEqual([]);
    expect(listGrowth(base, []), "a removed entry is not growth").toEqual([]);
  });

  it("the block in this file is the list the suite runs", () => {
    expect([...head].sort()).toEqual(Object.keys(EXPECTED_FAILURES).sort());
  });

  it("a point added at head is growth; a point removed is not", () => {
    expect(newKeys(["a", "b"], ["a"])).toEqual([]);
    expect(newKeys(["a"], ["a", "c"])).toEqual(["c"]);
  });

  it("no point joins the list against the base", () => {
    const result = compareFloorWithBase({
      gate: "made-up-extension-border-proof",
      floorPath: THIS_FILE_REL,
      headFloor: head,
      parse: (text: string) => ({ listed: parseExpectedFailureIds(text), points: parsePointIds(text) }),
      grown: (base: { listed: string[]; points: string[] }, headIds: string[]) => listGrowth(base, headIds),
      repoRoot: REPO_ROOT,
    });
    // The pull request that introduces this file has no copy on its base: the
    // list is new, so it cannot have grown. Every other unreadable base fails.
    const introduced =
      result.status === "unreadable" && result.lines.some((l: string) => l.includes(`${THIS_FILE_REL} is not on the base`));
    expect(result.ok || introduced, result.lines.join("\n")).toBe(true);
  }, 90_000);
});

it("core exports no CRM list reader for extensions", async () => {
  const providers = await import("@/lib/crm-integration-providers");
  expect(Object.keys(providers)).not.toContain("resolveCrmListReader");
});

describe("core keeps no email-system reader of its own (cinatra#4860)", () => {
  it("the transport provider module is gone, so that point asks the generic chooser", () => {
    expect(existsSync(path.join(REPO_ROOT, "src/lib/email-transport-provider.ts"))).toBe(false);
  });
});

describe("core keeps no blog-system reader of its own (cinatra#4864)", () => {
  it("the blog provider module is gone, so that point asks the generic chooser", () => {
    expect(existsSync(path.join(REPO_ROOT, "src/lib/blog-system-provider.ts"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// UNINSTALL REMOVES THE WEBHOOK OF A RUN-TIME INSTALL (cinatra#5459). The teardown
// of the platform-wide retire paths (archive, uninstall, purge) takes the made-up
// hook away; an org admin's org-scoped archive or uninstall does not fire it.
// Runs last: it tears the made-up connector down.
// ---------------------------------------------------------------------------
describe("the webhook of a run-time install: uninstall removes it", () => {
  it("the teardown of uninstall removes the made-up webhook", () => {
    const [vendor, slug] = CONNECTOR.slice(1).split("/") as [string, string];
    expect(resolveWebhook(vendor, slug, WEBHOOK_HOOK)?.packageName, "installed: the hook resolves").toBe(CONNECTOR);
    const result = teardownExtensionCapabilities(CONNECTOR);
    expect(result.removedWebhooks).toEqual([`${vendor}/${slug}/${WEBHOOK_HOOK}`]);
    expect(resolveWebhook(vendor, slug, WEBHOOK_HOOK)).toBeNull();
  });
});
