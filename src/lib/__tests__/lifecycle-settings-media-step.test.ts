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
 * (src/app/api/llm-bridge/route.ts, `POST`) for a verified run: once without
 * `media`, which is the text road, and once per media call (a URL the provider
 * reads itself, and an uploaded file). Each media call must carry every skill
 * assigned at every scope, or every skill chosen at run start at the revision
 * the choice pinned for that skill, and of the made-up skills exactly those the
 * text road hands over.
 *
 * LIMITS.
 *   - The leaf reads are doubles: the provider adapter (it records the call),
 *     the text road's orchestration (it records the injected set), the run store
 *     and its actor, the run's selection rows, the skill catalogue, the revision
 *     store and the assignment lookup. Each chosen skill is pinned to a revision
 *     of its own, and the revision doubles answer only that pair. The selection
 *     rows answer only for the run. The lookup answers only for the agent the
 *     step names, when that is the package name or the slug of an installed
 *     agent, and cuts rows at all five scopes to the run's scopes with the real
 *     chain.
 *   - No provider connector is active: every provider is taken to accept media,
 *     and the step's preferred model is not sent.
 *   - The agent's own skill and its declared skill dependencies are not read; no
 *     personal skill is stored.
 *   - The compiled data is posted with its templates unrendered; the media URLs
 *     are made up.
 *   - The made-up skill texts are short: the size budget is not exercised.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite: a
 * required pack that is not checked out fails its fleet cases, and a pack pinned
 * for development only that is left out is counted and not read.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({
  run: {
    id: "run-1",
    orgId: "org-1",
    runBy: "user-1",
    sourceType: null,
    templateId: null,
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
  /** What the route handed the text road's orchestration. */
  textSet: null as unknown,
  /** The model calls of the media road: the adapter member and its instruction text. */
  mediaCalls: [] as Array<{ member: string; system: string }>,
  liveBody: (id: string) => `INSTALLED-TEXT-OF-${id.split(":")[1]}.`,
  pinnedBody: (id: string) => `PINNED-TEXT-OF-${id.split(":")[1]}.`,
  /** The revision a run start pins a skill to: one of its own, so a swapped pin is not delivered. */
  pinOf: (id: string) => `rev-of-${id.split(":")[1]}`,
}));

vi.mock("server-only", () => ({}));
vi.mock("@cinatra-ai/llm", async () => {
  // The real text delivery, pinned-revision read and skill reader.
  const skills = await vi.importActual<Record<string, unknown>>("../../../packages/llm/src/tools/skills");
  const record = (member: string) => async (input: { system?: string }) => {
    world.mediaCalls.push({ member, system: input.system ?? "" });
    return { text: "ok" };
  };
  const adapter = {
    provider: "made-up",
    defaultModel: "made-up-model",
    mediaInput: { mimeTypes: ["audio/mpeg"], urlHosts: ["media.example.invalid"] },
    generate: record("generate"),
    uploadFile: async () => ({ id: "files/made-up" }),
    generateFromMediaFile: record("generateFromMediaFile"),
    deleteFile: async () => undefined,
  };
  return {
    ...skills,
    resolveProviderAdapter: async () => adapter,
    runResolvedSkillAwareDeterministicLlmTask: async (input: { injectedSkills: unknown }) => {
      world.textSet = input.injectedSkills;
      return { text: "ok", artifacts: [] };
    },
    resolveConfiguredLlmRuntime: async () => ({ provider: "made-up", model: "made-up-model" }),
    resolveImplicitGlobalProviderOrder: () => ({ storedProvider: "made-up", policy: "exact" }),
    PreferredProviderUnavailableError: class PreferredProviderUnavailableError extends Error {},
  };
});
// No provider connector is active here, so what a provider can do is stated: it takes media, and no native MCP.
vi.mock("@cinatra-ai/agents/llm-provider-policy", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canProviderSatisfyCapability: (_provider: string, capability: string) => capability === "media_input",
}));
vi.mock("@cinatra-ai/agents", async () => ({
  ...(await import("@cinatra-ai/agents/llm-provider-policy")),
  publishCallAllowed: async () => true,
  readAgentRunByContextId: async () => null,
  readAgentRunById: async () => world.run,
  readAgentRunByTokenHash: async () => ({ id: world.run.id, orgId: world.run.orgId, runBy: world.run.runBy }),
  readAgentRunTokenHashById: async () => null,
  readAgentTemplateById: async () => null,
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
    getAssignedSkillIdsForAgent: async (agentId: string, actor: unknown, runScope: Parameters<typeof resolveEffectiveAssignedSkills>[1]) =>
      actor && agentId === world.named && world.installed.has(agentId) ? resolveEffectiveAssignedSkills(world.assigned, runScope).skillIds : [],
  };
});
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  readRunSelectedSkillRevisions: (runId: string) => (runId === world.run.id ? world.selected : []),
}));
vi.mock("@/lib/agent-run-actor-resolve", () => ({
  resolveAssignedSkillsActorForRun: async () => ({ principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" }),
  resolveAgentRunMcpActor: async () => null,
}));
vi.mock("@/lib/agent-run-skills-used", () => ({
  recordSkillExposure: () => undefined,
  recordSkillInjectionDrops: () => undefined,
  incrementSkillInvocation: () => undefined,
}));

import { injectedSkillMembers } from "@cinatra-ai/skills/injection";
import { POST } from "@/app/api/llm-bridge/route";
import type { OasCinatraLlm } from "../../../packages/agents/src/llm-provider-policy";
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

const SCOPE_IDS = { project: "project-1", user: "user-1", team: "team-1", organization: "org-1", workspace: "" } as const;
const ASSIGNED = Object.keys(SCOPE_IDS).map((scope) => `@example/made-up-skill-pack:assigned-at-${scope}`);
const CHOSEN = ["chosen-first", "chosen-second"].map((slug) => `@example/made-up-skill-pack:${slug}`);
/** Every text a made-up skill can arrive as. */
const BODIES = [...ASSIGNED, ...CHOSEN].flatMap((id) => [world.liveBody(id), world.pinnedBody(id)]);
const bodiesIn = (text: string) => BODIES.filter((body) => text.includes(body)).sort();

type Setting = { label: string; selected: typeof world.selected; expected: string[] };
const ASSIGNED_SETTING: Setting = { label: "assigned", selected: [], expected: ASSIGNED.map(world.liveBody) };
const CHOSEN_SETTING: Setting = {
  label: "chosen at run start",
  selected: CHOSEN.map((skillId) => ({ skillId, skillRevisionId: world.pinOf(skillId) })),
  expected: CHOSEN.map(world.pinnedBody),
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

/** One step's call through the route for a verified run, with the given media URL or without media. */
async function post(data: StepData, url: string | null): Promise<void> {
  world.textSet = null;
  world.mediaCalls = [];
  const body: StepData = { ...data, cinatra_llm: { ...(data.cinatra_llm as StepData), preferredModel: undefined } };
  // The run token names the run.
  delete body.agent_run_id;
  world.named = String(data.agent_id ?? "");
  if (url) body.media = { ...(data.media as StepData), url };
  else delete body.media;
  const res = await POST(
    new Request("http://localhost:3000/api/llm-bridge", {
      method: "POST",
      headers: { "content-type": "application/json", "x-cinatra-bridge-token": BRIDGE_TOKEN, "x-cinatra-run-token": "made-up-run-token" },
      body: JSON.stringify(body),
    }),
  );
  if (res.status !== 200) throw new Error(`the model bridge answers ${res.status}: ${await res.text()}`);
}

/** Findings for one agent: each media step and media call on which a skill of the setting does not arrive as on a text step. */
async function mediaStepFindings(name: string, flow: unknown, setting: Setting): Promise<{ findings: string[]; steps: number }> {
  const findings: string[] = [];
  const steps = mediaSteps(flow);
  const slugs = (bodies: string[]) => bodies.map((body) => body.replace(/^[A-Z-]+-OF-|\.$/g, "")).join(", ") || "none";
  world.selected = setting.selected;
  for (const { id, data } of steps) {
    const at = `${name}: ${FLOW_REL} ${id}`;
    await post(data, null);
    const textBodies = injectedSkillMembers((world.textSet ?? {}) as Parameters<typeof injectedSkillMembers>[0])
      .map((m) => {
        if (!m.revisionId) return world.liveBody(m.skillId);
        return m.revisionId === world.pinOf(m.skillId) ? world.pinnedBody(m.skillId) : `${m.skillId} at ${m.revisionId}`;
      })
      .sort();
    for (const { call, member, url } of MEDIA_CALLS) {
      await post(data, url);
      const made = world.mediaCalls.map((c) => c.member);
      if (made.join() !== member) {
        findings.push(`${at}: the media call with ${call} is not made (${made.join() || "no adapter call"})`);
        continue;
      }
      const got = bodiesIn(world.mediaCalls[0]!.system);
      const lost = setting.expected.filter((body) => !got.includes(body));
      if (lost.length > 0) {
        findings.push(`${at}: on the media call with ${call} the ${setting.label} skill(s) ${slugs(lost)} do not reach the step`);
      }
      if (got.join() !== textBodies.join()) {
        findings.push(`${at}: on the media call with ${call} the skills are ${slugs(got)}, on a text step ${slugs(textBodies)}`);
      }
    }
  }
  return { findings, steps: steps.length };
}

beforeAll(() => {
  process.env.CINATRA_BRIDGE_TOKEN = BRIDGE_TOKEN;
  world.assigned = Object.entries(SCOPE_IDS).map(([scopeKind, scopeId], i) => ({
    skillId: ASSIGNED[i]!,
    scopeKind: scopeKind as keyof typeof SCOPE_IDS,
    scopeId,
  }));
  // The uploaded-file call fetches the media first; nothing leaves this process.
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(8), { headers: { "content-type": "audio/mpeg" } }));
});
afterAll(() => vi.unstubAllGlobals());

// --- made-up agents ---------------------------------------------------------
const MADE_UP = "@example/made-up-listener-agent";
/** A made-up flow of one media step that names the given agent; the flow states the model block, as pinned flows do. */
const madeUpFlow = (agentId: string) => ({
  component_type: "Flow",
  id: "made-up-flow",
  metadata: { cinatra: { type: "flow", llm: { capabilityRequired: "media_input" } } },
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

  // red-first-pin: a skill assigned at any scope reaches a made-up media step on both media calls
  it("a skill assigned at any scope reaches a made-up media step on both media calls", async () => {
    expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent"), ASSIGNED_SETTING)).toEqual({ findings: [], steps: 1 });
  });

  // red-first-pin: the skills chosen at run start reach a made-up media step in place of the assigned ones
  it("the skills chosen at run start reach a made-up media step in place of the assigned ones", async () => {
    expect(await mediaStepFindings(MADE_UP, madeUpFlow("made-up-listener-agent"), CHOSEN_SETTING)).toEqual({ findings: [], steps: 1 });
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
    const { findings } = await mediaStepFindings(MADE_UP, madeUpFlow("nobody"), ASSIGNED_SETTING);
    const lost = Object.keys(SCOPE_IDS).map((scope) => `assigned-at-${scope}`).join(", ");
    expect(findings).toEqual(
      MEDIA_CALLS.map(({ call }) => `${MADE_UP}: ${FLOW_REL} transcribe: on the media call with ${call} the assigned skill(s) ${lost} do not reach the step`),
    );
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

describe("every pinned agent: a person's skills reach its media steps as they reach a text step", () => {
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
