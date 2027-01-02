/**
 * WHAT A PERSON SETS REACHES A MODEL STEP THAT SENDS MEDIA (cinatra#6800, a
 * stage of cinatra#6457).
 *
 * THE RULE. The skills a person assigned to an agent, and the skills chosen
 * when a run was started, reach a model step that sends media by the same rules
 * as a text step.
 *
 * WHY A CHECK OF ITS OWN. lifecycle-settings-take-effect.test.ts hands the
 * injected set of every model step to the model orchestration, the text road. A
 * step that sends media is answered by the model bridge's media road, which
 * never reaches that orchestration and which that check does not read. Here each
 * such step goes through the bridge's real route.
 *
 * WHAT IT READS. Every pinned agent (both extension locks and
 * `cinatra.devExtensions`, each pack at its lock's commit), and of its flow each
 * model step that sends media: the step's data carries `media` and its model
 * block requires `media_input`, both as the compiler leaves the step (its own
 * two injections run first). That data is posted to the route
 * (src/app/api/llm-bridge/route.ts, `POST`) for a verified run, once per media
 * call of the route: a URL the provider reads itself, and an uploaded file.
 *
 * WHAT EACH MEDIA CALL MUST CARRY. Exactly these made-up skill texts, each once:
 * with nothing chosen at run start, the skill assigned at each of the five
 * scopes; with skills chosen at run start, those, each at the revision the choice
 * pinned for it, and no assigned one. The expected sets are written here; they
 * are not read from the text road.
 *
 * WHICH PROVIDER IS ASKED. A step that names a provider is answered by that one; a
 * step that names none, by a provider that takes media. Each provider has an
 * adapter of its own here, and a call records whose adapter was asked. For the
 * uploaded file the same provider must hold the file and answer.
 *
 * LIMITS.
 *   - The leaf reads are doubles: the provider adapter (it records the call),
 *     the text road's orchestration (it only marks a call that took that road),
 *     the run store and its actor, the run's selection rows, the skill catalogue,
 *     the revision store and the assignment lookup. Each chosen skill is pinned
 *     to a revision of its own, and the revision doubles answer only that pair.
 *     The selection rows answer only for the run. The lookup answers only for the
 *     agent the step names, when that is the package name or the slug of an
 *     installed agent, and cuts rows at all five scopes to the run's scopes with
 *     the real chain.
 *   - What is read is the instruction text of the provider call.
 *   - No provider connector is active: which providers are set up and which of
 *     them take media is stated by the test. The step's preferred model is not sent.
 *   - The agent's own skill and its declared skill dependencies are not read; no
 *     personal skill is stored.
 *   - The compiled data is posted with its templates unrendered and without its
 *     run id field; the media URLs are made up.
 *   - The made-up skill texts are short: the size budget is not exercised.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite: a
 * required pack that is not checked out fails its fleet cases, and a pack pinned
 * for development only that is left out is counted and not read.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  run: {
    id: "run-1",
    orgId: "org-1",
    runBy: "user-1",
    oboCeiling: [{ tier: "organization", id: "org-1" }],
    sourceType: null,
    templateId: "template-1",
    projectId: "project-1",
    dependentInstallId: null,
    assignmentScopeSnapshot: { v: 1 as const, orgId: "org-1", projectId: "project-1", teamIds: ["team-1"], originatingHumanUserId: "user-1" },
  },
  /** Every name an installed agent goes by. */
  installed: new Set<string>(),
  /** The skills a person assigned to each installed agent, one row per scope. */
  assigned: [] as Array<{ skillId: string; scopeKind: "project" | "user" | "team" | "organization" | "workspace"; scopeId: string }>,
  /** The run's stored selection of a run start. */
  selected: [] as Array<{ skillId: string; skillRevisionId: string }>,
  /** The agent the step being posted names. */
  named: "",
  /** The providers that are set up, and those of all providers that take media. */
  setUp: [] as string[],
  takesMedia: [] as string[],
  /** The model calls of one request: whose adapter was asked, what was called, and its instruction text. */
  calls: [] as Array<{ provider: string; member: string; system: string }>,
  liveBody: (id: string) => `INSTALLED-TEXT-OF-${id.split(":")[1]}.`,
  pinnedBody: (id: string) => `PINNED-TEXT-OF-${id.split(":")[1]}.`,
  /** The revision a run start pins a skill to: one of its own, so a swapped pin is not delivered. */
  pinOf: (id: string) => `rev-of-${id.split(":")[1]}`,
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", async () => {
  // The real text delivery, pinned-revision read and skill reader.
  const skills = await vi.importActual<Record<string, unknown>>("../../../packages/llm/src/tools/skills");
  const adapterOf = (provider: string) => {
    const record = (member: string) => async (input: { system?: string; mediaFileUri?: string }) => {
      if (member === "generateFromMediaFile" && input.mediaFileUri !== `files/held-by-${provider}`) {
        throw new Error(`${provider} does not hold ${input.mediaFileUri}`);
      }
      world.calls.push({ provider, member, system: input.system ?? "" });
      return { text: "ok" };
    };
    return {
      provider,
      defaultModel: "made-up-model",
      mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["media.example.invalid"] },
      generate: record("generate"),
      uploadFile: async () => ({ id: `files/held-by-${provider}` }),
      generateFromMediaFile: record("generateFromMediaFile"),
      deleteFile: async () => undefined,
    };
  };
  return {
    ...skills,
    resolveProviderAdapter: async (provider: string) => (world.setUp.includes(provider) ? adapterOf(provider) : null),
    runResolvedSkillAwareDeterministicLlmTask: async () => {
      world.calls.push({ provider: "", member: "the text road", system: "" });
      return { text: "ok", artifacts: [] };
    },
    resolveConfiguredLlmRuntime: async () => ({ provider: "made-up", model: "made-up-model" }),
    resolveImplicitGlobalProviderOrder: () => ({ storedProvider: "made-up", policy: "exact" }),
    PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {},
  };
});
// No provider connector is active here, so what a provider can do is stated: some take media, none has native MCP.
vi.mock("@cinatra-ai/agents/llm-provider-policy", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canProviderSatisfyCapability: (provider: string, capability: string) => capability === "media_input" && world.takesMedia.includes(provider),
}));
vi.mock("@cinatra-ai/agents", async () => ({
  ...(await import("@cinatra-ai/agents/llm-provider-policy")),
  publishCallAllowed: async () => true,
  readAgentRunByContextId: async () => null,
  readAgentRunById: async () => world.run,
  readAgentRunByTokenHash: async () => ({ id: world.run.id, orgId: world.run.orgId, runBy: world.run.runBy }),
  readAgentRunTokenHashById: async () => null,
  readAgentTemplateById: async () => ({ packageName: world.named }),
}));
vi.mock("@/lib/a2a-auth", () => ({ verifyLangGraphBridgeToken: async () => ({ ok: false, response: new Response("forbidden", { status: 403 }) }) }));
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => "/nonexistent-install-dir",
  resolveDevExtensionSourceRoot: () => "/nonexistent-install-dir",
}));
vi.mock("@cinatra-ai/metric-usage-api", () => ({ emitUsageEvent: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({
  resolveDeclaredSkillEdgeForExtensionDir: async () => null,
  resolveDeclaredSkillEdgeForExtensionPackage: async () => null,
  getCustomSkillForCurrentUserAndAgent: async () => null,
  isRuntimeDeliverableLifecycleState: () => true,
  readSkillsCatalog: async () => ({ skills: [], skillPackages: [] }),
  registerExtensionSkill: async (input: { skillMdPath: string }) => ({ sourcePath: input.skillMdPath }),
  readSkillFileContent: async () => "",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({ installed: { get: async (id: string) => ({ id, body: world.liveBody(id) }) } }),
}));
vi.mock("@/lib/database", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readSkillLifecycleStates: (ids: string[]) => ({ ok: true, states: new Map(ids.map((id) => [id, "active"])) }),
  readSkillActiveRevisionFromDatabase: (id: string) => ({ activeRevisionId: "rev-2", contentDigest: "digest-rev-2", content: world.liveBody(id) }),
  readSkillRevisionContentForRollback: (id: string, revisionId: string) =>
    revisionId === world.pinOf(id) ? { revisionId, contentDigest: `digest-${revisionId}`, content: world.pinnedBody(id) } : null,
}));
// Each pinned revision is stored with its text and no further files.
vi.mock("@/lib/skill-bundle-store", () => ({
  readRevisionBundleFromDatabase: (id: string, revisionId: string) => (revisionId === world.pinOf(id) ? { files: [] } : null),
}));
vi.mock("@/lib/agents-store", async () => {
  const { resolveEffectiveAssignedSkills } = await vi.importActual<typeof import("../../../packages/agents/src/effective-assigned-skills")>(
    "../../../packages/agents/src/effective-assigned-skills",
  );
  return {
    // Every chosen skill of these runs is assigned; one that were not would leave the choice.
    keepChosenSkills: async (ids: readonly string[]) => [...ids],
    getAssignedSkillIdsForAgent: async (agentId: string, actor: unknown, runScope: Parameters<typeof resolveEffectiveAssignedSkills>[1]) =>
      actor && agentId === world.named && world.installed.has(agentId) ? resolveEffectiveAssignedSkills(world.assigned, runScope).skillIds : [],
  };
});
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSkillChoice: (runId: string) =>
    runId === world.run.id && world.selected.length
      ? { kind: "selected", selections: world.selected }
      : { kind: "unanswered" },
}));
vi.mock("@/lib/better-auth-db", () => import("../../../tests/__stubs__/run-owner-membership"));
vi.mock("@/lib/authz/build-actor-context-from-run", () => ({
  buildActorContextFromRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" }),
}));
vi.mock("@/lib/agent-run-actor-resolve", async (importOriginal) => ({
  ...await importOriginal<object>(),
  resolveAgentRunMcpActor: async () => null,
}));
vi.mock("@/lib/agent-run-skills-used", () => ({
  recordSkillExposure: () => undefined,
  recordSkillInjectionDrops: () => undefined,
  incrementSkillInvocation: () => undefined,
}));

import { POST } from "@/app/api/llm-bridge/route";
import { LLM_PROVIDERS, type OasCinatraLlm } from "../../../packages/agents/src/llm-provider-policy";
import { injectCinatraLlmIntoApiNodes, propagateToolboxesIntoApiNodes } from "../../../packages/agents/src/oas-compiler";
import { forEachRunStep, isModelBridgeApiNode } from "../../../packages/agents/src/validate-oas-runtime-invariants";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../../scripts/audit/lib/assert-extensions-cloned.mjs";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const REQUIRED_LOCK = "cinatra-required-extensions.lock.json";
const FLOW_REL = "cinatra/oas.json";
const BRIDGE_TOKEN = "made-up-bridge-token-0123456789";

/** The two calls of the media road: the road is chosen by the URL's host. */
const MEDIA_CALLS = [
  { call: "a URL the provider reads itself", member: "generate", url: "https://media.example.invalid/a.mp3" },
  { call: "an uploaded file", member: "generateFromMediaFile", url: "https://files.example.invalid/a.mp3" },
];

/** Core's providers by their places in its list: every one is set up, and all but the first take media. */
const [NO_MEDIA, MEDIA, MEDIA_TOO] = LLM_PROVIDERS;
const allSetUp = () => Object.assign(world, { setUp: [NO_MEDIA, MEDIA, MEDIA_TOO], takesMedia: [MEDIA, MEDIA_TOO] });
allSetUp();

const SCOPE_IDS = { project: "project-1", user: "user-1", team: "team-1", organization: "org-1", workspace: "" } as const;
const ASSIGNED = Object.keys(SCOPE_IDS).map((scope) => `@example/made-up-skill-pack:assigned-at-${scope}`);
const CHOSEN = ASSIGNED.slice(0, 2);
/** Every text a made-up skill can arrive as. */
const BODIES = ASSIGNED.flatMap((id) => [world.liveBody(id), world.pinnedBody(id)]);
/** The made-up texts in an instruction text, one entry for each occurrence, by name. */
const received = (text: string) =>
  BODIES.flatMap((body) => Array.from({ length: text.split(body).length - 1 }, () => body))
    .sort()
    .map((body) => body.replace(/^INSTALLED-TEXT-OF-(.*)\.$/, "$1").replace(/^PINNED-TEXT-OF-(.*)\.$/, "$1 at its pin"))
    .join(", ") || "none";

/** A run start, and the made-up texts every media call must then carry: exactly these, each once. */
type Setting = { label: string; selected: typeof world.selected; receives: string };
const ASSIGNED_SETTING: Setting = {
  label: "with nothing chosen at run start",
  selected: [],
  receives: "assigned-at-organization, assigned-at-project, assigned-at-team, assigned-at-user, assigned-at-workspace",
};
const CHOSEN_SETTING: Setting = {
  label: "with skills chosen at run start",
  selected: CHOSEN.map((skillId) => ({ skillId, skillRevisionId: world.pinOf(skillId) })),
  receives: "assigned-at-project at its pin, assigned-at-user at its pin",
};

type StepData = Record<string, unknown>;

/** The model steps of a flow that send media, with the data each sends the bridge. */
function mediaSteps(flow: unknown): Array<{ id: string; data: StepData }> {
  // The two injections compileOasAgentJson makes into bridge steps, by the compiler's own functions: a flow's model
  // block and toolboxes reach the steps the compiler carries them to, which are not all the steps of the flow.
  const compiled = structuredClone(flow) as Record<string, unknown>;
  const meta = (compiled.metadata as { cinatra?: { llm?: OasCinatraLlm; toolboxes?: unknown } } | undefined)?.cinatra;
  injectCinatraLlmIntoApiNodes(compiled, meta?.llm);
  const toolboxes = meta?.toolboxes;
  if (Array.isArray(toolboxes) && toolboxes.every((t) => typeof t === "string")) {
    propagateToolboxesIntoApiNodes(compiled, toolboxes as string[]);
  }
  const steps: Array<{ id: string; data: StepData }> = [];
  forEachRunStep(compiled, ({ node, id }) => {
    if (!isModelBridgeApiNode(node)) return;
    const data = (node.data ?? {}) as StepData;
    const llm = data.cinatra_llm as OasCinatraLlm | undefined;
    if (data.media !== undefined && llm?.capabilityRequired === "media_input") {
      steps.push({ id: id ?? "(no id)", data });
    }
  });
  return steps;
}

/** One step's media call through the route for a verified run. */
async function post(data: StepData, url: string): Promise<void> {
  world.calls = [];
  world.named = String(data.agent_id ?? "");
  const body: StepData = {
    ...data,
    cinatra_llm: { ...(data.cinatra_llm as StepData), preferredModel: undefined },
    media: { ...(data.media as StepData), url },
  };
  // The run token names the run.
  delete body.agent_run_id;
  const res = await POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN, "x-cinatra-run-token": "made-up-run-token" },
      body: JSON.stringify(body),
    }),
  );
  if (res.status !== 200) throw new Error(`the model bridge answers ${res.status}: ${await res.text()}`);
}

/** Findings for one agent: each media step and media call that asks another provider than the step names, or one that
 * takes no media, and each that does not carry exactly what the setting gives. */
async function mediaStepFindings(name: string, flow: unknown, setting: Setting): Promise<{ findings: string[]; steps: number }> {
  const findings: string[] = [];
  const steps = mediaSteps(flow);
  world.selected = setting.selected;
  for (const { id, data } of steps) {
    for (const { call, member, url } of MEDIA_CALLS) {
      const at = `${name}: ${FLOW_REL} ${id}: on the media call with ${call}`;
      await post(data, url);
      const made = world.calls.map((c) => c.member).join(", ") || "none";
      if (made !== member) {
        findings.push(`${at} the one call expected is not made (made: ${made})`);
        continue;
      }
      const named = (data.cinatra_llm as OasCinatraLlm)?.preferredProvider;
      const wanted = named ? [named as string] : world.takesMedia;
      const { provider } = world.calls[0]!;
      if (!wanted.includes(provider)) findings.push(`${at}, the provider asked is ${provider} and should be ${wanted.join(" or ")}`);
      const got = received(world.calls[0]!.system);
      if (got !== setting.receives) {
        findings.push(`${at}, ${setting.label}, the step receives ${got} and should receive ${setting.receives}`);
      }
    }
  }
  return { findings, steps: steps.length };
}

beforeAll(() => {
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", BRIDGE_TOKEN);
  world.assigned = Object.entries(SCOPE_IDS).map(([scopeKind, scopeId], i) => ({
    skillId: ASSIGNED[i]!,
    scopeKind: scopeKind as keyof typeof SCOPE_IDS,
    scopeId,
  }));
  // The uploaded-file call fetches the media first; nothing leaves this process.
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(8), { headers: { "content-type": "audio/mpeg" } }));
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// --- made-up agents ---------------------------------------------------------
const MADE_UP = "@example/made-up-listener-agent";
/** A made-up flow of one media step that names the given agent and, if given, a provider; the flow states the model
 * block, as pinned flows do. */
const madeUpFlow = (agentId: string, preferredProvider?: string) => ({
  component_type: "Flow",
  id: "made-up-flow",
  metadata: { cinatra: { type: "flow", llm: { capabilityRequired: "media_input", ...(preferredProvider ? { preferredProvider } : {}) } } },
  $referenced_components: {
    transcribe: {
      component_type: "ApiNode",
      id: "transcribe",
      url: "{{CINATRA_BASE_URL}}/api/llm-bridge",
      data: { agent_id: agentId, system: "BASE", user: "u", media: { url: "{{ mediaUrl }}", kind: "{{ kind }}" } },
    },
  },
});

describe("made-up agents: a media step that gets a person's skills passes, one that does not is a finding", () => {
  beforeAll(() => {
    world.installed = new Set([MADE_UP, "made-up-listener-agent"]);
  });
  afterEach(() => {
    allSetUp();
  });

  // red-first-pin: a skill assigned at any scope reaches a made-up media step on both media calls
  it("a skill assigned at any scope reaches a made-up media step on both media calls", async () => {
    expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent"), ASSIGNED_SETTING)).toEqual({ findings: [], steps: 1 });
  });

  // red-first-pin: the skills chosen at run start reach a made-up media step in place of the assigned ones
  it("the skills chosen at run start reach a made-up media step in place of the assigned ones", async () => {
    expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent"), CHOSEN_SETTING)).toEqual({ findings: [], steps: 1 });
  });

  // red-first-pin: the provider a media step names is asked, also where another one takes media too
  it("the provider a media step names is asked, also where another one takes media too", async () => {
    for (const provider of [MEDIA, MEDIA_TOO]) {
      const flow = madeUpFlow("made-up-listener-agent", provider);
      for (const setting of [ASSIGNED_SETTING, CHOSEN_SETTING]) {
        expect(await mediaStepFindings(MADE_UP, flow, setting), provider).toEqual({ findings: [], steps: 1 });
      }
    }
  });

  // red-first-pin: a media step that names no provider asks one that takes media, whichever that is
  it("a media step that names no provider asks one that takes media, whichever that is", async () => {
    for (const provider of world.setUp) {
      world.takesMedia = [provider];
      expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent"), ASSIGNED_SETTING), provider).toEqual({ findings: [], steps: 1 });
    }
  });

  // red-first-pin: where the named provider is not set up, another one is asked, which is a finding, and it gets the person's skills
  it("where the named provider is not set up, another one is asked, which is a finding, and it gets the person's skills", async () => {
    world.setUp = [NO_MEDIA, MEDIA_TOO];
    const at = `${MADE_UP}: ${FLOW_REL} transcribe: on the media call with`;
    for (const setting of [ASSIGNED_SETTING, CHOSEN_SETTING]) {
      expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent", MEDIA), setting)).toEqual({
        findings: ["a URL the provider reads itself", "an uploaded file"].map((call) => `${at} ${call}, the provider asked is ${MEDIA_TOO} and should be ${MEDIA}`),
        steps: 1,
      });
    }
  });

  // red-first-pin: a nested step is a media step only where the compiler carries the flow's model block to it
  it("a nested step is a media step only where the compiler carries the flow's model block to it", async () => {
    const flow = madeUpFlow("made-up-listener-agent");
    // Each step with data of its own: the compiler writes the block into the data.
    const step = (id: string) => ({ ...flow.$referenced_components.transcribe, id, data: { ...flow.$referenced_components.transcribe.data } });
    const inner = (id: string) => ({ component_type: "Flow", id: `${id}-flow`, $referenced_components: { [id]: step(id) } });
    Object.assign(flow.$referenced_components, {
      // A referenced child flow is compiled with the flow's block; a flow inlined in a parallel node is not, so its
      // step takes the text road and is not this check's.
      child: inner("in-child"),
      fan: { component_type: "ParallelFlowNode", id: "fan", subflows: [inner("in-parallel")] },
    });
    expect(mediaSteps(flow).map((s) => s.id)).toEqual(["transcribe", "in-child"]);
    expect(await mediaStepFindings(MADE_UP, flow, ASSIGNED_SETTING)).toEqual({ findings: [], steps: 2 });
  });

  // red-first-pin: a media step that names no installed agent gets no assigned skill and is a finding
  it("a media step that names no installed agent gets no assigned skill and is a finding", async () => {
    const at = `${MADE_UP}: ${FLOW_REL} transcribe: on the media call with`;
    const said = `with nothing chosen at run start, the step receives none and should receive ${ASSIGNED_SETTING.receives}`;
    expect(await mediaStepFindings(MADE_UP, madeUpFlow("nobody"), ASSIGNED_SETTING)).toEqual({
      findings: [`${at} a URL the provider reads itself, ${said}`, `${at} an uploaded file, ${said}`],
      steps: 1,
    });
  });
});

// --- the pinned fleet -------------------------------------------------------
/** The pinned agents with a flow, read from git objects at the pinned commits; `world.installed` gets their names. */
function readPinnedAgents(): { agents: Array<{ name: string; flow: unknown }>; notRead: string[] } {
  const required = new Set<string>(
    (JSON.parse(readFileSync(path.join(REPO_ROOT, REQUIRED_LOCK), "utf8")).packages ?? []).map((p: { packageName: string }) => p.packageName),
  );
  const agents: Array<{ name: string; flow: unknown }> = [];
  const notRead: string[] = [];
  world.installed = new Set();
  for (const { name, sha } of pinnedPacks(REPO_ROOT) as Array<{ name: string; sha: string }>) {
    let checkout: { dir: string; rel: string };
    try {
      checkout = packCheckout(REPO_ROOT, name, sha);
    } catch (err) {
      // A pack pinned for development only may be left out of a checkout; anything else is an error.
      if (required.has(name) || !String(err).includes("is not checked out")) throw err;
      notRead.push(name);
      continue;
    }
    const { dir, rel } = checkout;
    const entries = new Map((packFiles(dir, sha, rel) as Array<{ rel: string; mode: string }>).map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, entries.get("package.json"), `${rel}/package.json`) as { cinatra?: { kind?: string } };
    if (pkg.cinatra?.kind !== "agent") continue;
    world.installed.add(name).add(name.replace(/^@[^/]+\//, ""));
    const flow = entries.get(FLOW_REL);
    if (flow) agents.push({ name, flow: readPinnedJson(dir, sha, flow, `${rel}/${FLOW_REL}`) });
  }
  return { agents, notRead };
}

describe("every pinned agent: a person's skills reach its media steps", () => {
  let fleet: ReturnType<typeof readPinnedAgents>;
  beforeAll(() => {
    fleet = readPinnedAgents();
  });

  async function fleetFindings(setting: Setting): Promise<string[]> {
    const findings: string[] = [];
    let steps = 0;
    for (const { name, flow } of fleet.agents) {
      const r = await mediaStepFindings(name, flow, setting);
      findings.push(...r.findings);
      steps += r.steps;
    }
    console.info(
      `[lifecycle-settings] media road, ${setting.label}: ${fleet.agents.length} pinned agents, ${steps} media steps, ${fleet.notRead.length} packs not checked out`,
    );
    // Refuse to pass vacuously: with every pinned pack read, the fleet has a media step.
    if (fleet.notRead.length === 0) expect(steps).toBeGreaterThan(0);
    return findings;
  }

  // red-first-pin: a skill assigned at any scope reaches every media step of every pinned agent
  it("a skill assigned at any scope reaches every media step of every pinned agent", async () => {
    expect(await fleetFindings(ASSIGNED_SETTING)).toEqual([]);
  }, 120_000);

  // red-first-pin: the skills chosen at run start reach every media step of every pinned agent
  it("the skills chosen at run start reach every media step of every pinned agent", async () => {
    expect(await fleetFindings(CHOSEN_SETTING)).toEqual([]);
  }, 120_000);
});
