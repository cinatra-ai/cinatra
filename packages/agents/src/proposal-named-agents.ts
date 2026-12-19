import "server-only";

// ---------------------------------------------------------------------------
// cinatra#6407 — a new agent may name only agents that are installed here and
// approved (maintainer decision of 2026-12-19).
//
// A new agent's flow can name another agent in two places:
//   - a subflow that carries the other agent's steps: a `FlowNode` whose
//     `metadata.cinatra.packageName` names it (the compiler makes that name the
//     step's `childAgent.packageName`), and an `A2AAgent` component whose
//     `metadata.cinatra.packageName` names it;
//   - its package.json: a `cinatra.dependencies` entry of `kind: "agent"`, or an
//     entry of the legacy `cinatra.agentDependencies` map (read through the
//     shared manifest reader, `parseManifestDependencyEdges`).
// Every agent named there must be installed on this instance at a version that
// passed the install's trust check (`readInstalledAgentTrust`), or that shipped
// with the instance: an agent from the instance's own local registry, one from
// the marketplace, and one shipped in the image or synced from the development
// lock (`shippedRowImage`) all count; a
// proposal that waits for a decision or was rejected, an agent that is not
// installed and an invented name do not. The two lists must agree: an agent a
// subflow uses is declared as an agent dependency, and a declared agent
// dependency is used by a subflow.
//
// The proposal is refused with each agent named and the reason; the approval
// asks the same question again before anything is decided. The approval itself
// installs nothing but the new agent (`installPublishedAgentThroughPipeline`
// refuses to install or update any other agent), so a named agent that is not
// installed is never fetched. Dependencies of other kinds keep their behaviour.
// ---------------------------------------------------------------------------

export const PROPOSAL_NAMES_UNAVAILABLE_AGENT = "proposal_names_unavailable_agent" as const;
export const PROPOSAL_AGENT_LISTS_DISAGREE = "proposal_agent_lists_disagree" as const;
export const PROPOSAL_DEPENDENCIES_INVALID = "proposal_dependencies_invalid" as const;

export type NamedAgentRefusal = {
  error: string;
  code:
    | typeof PROPOSAL_NAMES_UNAVAILABLE_AGENT
    | typeof PROPOSAL_AGENT_LISTS_DISAGREE
    | typeof PROPOSAL_DEPENDENCIES_INVALID;
  agents?: Array<{ packageName: string; reason: string }>;
};

type InstalledAgentTrust = import("@/lib/installed-agent-trust").InstalledAgentTrust;

export type NamedAgentDeps = {
  readInstalled: (packageName: string, orgId: string) => Promise<InstalledAgentTrust>;
  /** The organization's agent proposals: the names each is known by (the
   *  proposed name and the name it is published under here) and its state. */
  listProposals: (orgId: string) => Promise<Array<{ names: string[]; status: string }>>;
  parseEdges: (packageJson: unknown) => Promise<Array<{ packageName: string; kind?: string }>>;
};

function collectFlowNames(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectFlowNames(item, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  if (record.component_type === "FlowNode" || record.component_type === "A2AAgent") {
    const cinatra = (record.metadata as { cinatra?: { packageName?: unknown } } | undefined)?.cinatra;
    if (typeof cinatra?.packageName === "string" && cinatra.packageName.trim() !== "") out.add(cinatra.packageName);
  }
  for (const value of Object.values(record)) collectFlowNames(value, out);
}

function cinatraBlockOf(packageJson: unknown): Record<string, unknown> | null {
  const parsed = typeof packageJson === "string" ? safeParse(packageJson) : packageJson;
  const cinatra = (parsed as { cinatra?: unknown } | null | undefined)?.cinatra;
  return cinatra && typeof cinatra === "object" ? (cinatra as Record<string, unknown>) : null;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The agents a proposal names: in its flow (subflows) and in its package.json. */
export async function namedAgentsOf(
  oas: unknown,
  packageJson: unknown,
  parseEdges: NamedAgentDeps["parseEdges"],
): Promise<{ subflows: string[]; dependencies: string[] }> {
  const flow = new Set<string>();
  collectFlowNames(oas, flow);
  const cinatra = cinatraBlockOf(packageJson);
  const declares = cinatra !== null && (cinatra.dependencies !== undefined || cinatra.agentDependencies !== undefined);
  const dependencies = new Set<string>();
  if (declares) {
    const parsed = typeof packageJson === "string" ? safeParse(packageJson) : packageJson;
    const legacy = cinatra!.agentDependencies;
    const legacyNames =
      legacy && typeof legacy === "object" && !Array.isArray(legacy) ? Object.keys(legacy as object) : [];
    for (const edge of await parseEdges(parsed)) {
      if (edge.kind === "agent" || legacyNames.includes(edge.packageName)) dependencies.add(edge.packageName);
    }
  }
  return { subflows: [...flow].sort(), dependencies: [...dependencies].sort() };
}

async function defaultDeps(): Promise<NamedAgentDeps> {
  return {
    readInstalled: async (packageName, orgId) => {
      const { readInstalledAgentTrust } = await import("@/lib/installed-agent-trust");
      const { shippedRowImage } = await import("./shipped-row");
      return readInstalledAgentTrust(packageName, orgId, {
        shippedImage: async (row) => (await shippedRowImage(row, "agent")) !== null,
      });
    },
    listProposals: async (orgId) => {
      const { listAgentCreationRequests } = await import("@/lib/agent-creation-requests-store");
      let vendor: string | null = null;
      try {
        const { resolveInstanceVendorSegment } = await import("./mcp/agent-source-paths");
        vendor = resolveInstanceVendorSegment();
      } catch {
        vendor = null;
      }
      return listAgentCreationRequests({ orgId, status: "all", limit: 1000 }).map((row) => ({
        names: [row.packageName, ...(vendor ? [`@${vendor}/${row.packageSlug}`] : [])],
        status: row.status,
      }));
    },
    parseEdges: async (packageJson) => {
      // Dynamic import: @cinatra-ai/agents -> @cinatra-ai/extensions is a static cycle.
      const { parseManifestDependencyEdges } = await import("@cinatra-ai/extensions/manifest-dependencies");
      return parseManifestDependencyEdges(packageJson).edges;
    },
  };
}

function reasonOf(
  trust: InstalledAgentTrust,
  proposal: { status: string } | undefined,
): string | null {
  if (trust.state === "installed-trusted") return null;
  if (trust.state === "installed-untrusted") return `not approved: ${trust.reason}`;
  if (proposal && (proposal.status === "proposed" || proposal.status === "draft")) {
    return "not approved: it is a proposal that waits for a decision";
  }
  if (proposal && proposal.status === "rejected") return "not approved: its proposal was rejected";
  return "not installed on this instance";
}

/**
 * The refusal of a proposal (or of its approval) that names an agent which is
 * not installed here at an approved version, or whose two lists of agents
 * disagree; null when it names none or all of them are available. Reads
 * nothing when the proposal names no agent.
 */
export async function refuseUnavailableNamedAgents(input: {
  oas: unknown;
  packageJson: unknown;
  orgId: string;
  stage: "proposal" | "approval";
  deps?: NamedAgentDeps;
}): Promise<NamedAgentRefusal | null> {
  const verb = input.stage === "approval" ? "approved" : "proposed";
  const after =
    input.stage === "approval"
      ? " Nothing was decided and nothing was installed."
      : " The proposal was not saved.";
  const flow = new Set<string>();
  collectFlowNames(input.oas, flow);
  const cinatra = cinatraBlockOf(input.packageJson);
  if (flow.size === 0 && (cinatra === null || (cinatra.dependencies === undefined && cinatra.agentDependencies === undefined))) {
    return null;
  }
  const deps = input.deps ?? (await defaultDeps());
  let named: { subflows: string[]; dependencies: string[] };
  try {
    named = await namedAgentsOf(input.oas, input.packageJson, deps.parseEdges);
  } catch (err) {
    return {
      code: PROPOSAL_DEPENDENCIES_INVALID,
      error:
        `This agent cannot be ${verb}: the dependencies in its package.json cannot be read ` +
        `(${err instanceof Error ? err.message : String(err)}).${after}`,
    };
  }
  const all = [...new Set([...named.subflows, ...named.dependencies])].sort();
  if (all.length === 0) return null;

  let proposals: Array<{ names: string[]; status: string }> = [];
  try {
    proposals = await deps.listProposals(input.orgId);
  } catch {
    proposals = [];
  }
  const proposalFor = (name: string) => proposals.find((p) => p.names.includes(name));

  const unavailable: Array<{ packageName: string; reason: string }> = [];
  for (const packageName of all) {
    const reason = reasonOf(await deps.readInstalled(packageName, input.orgId), proposalFor(packageName));
    if (reason) unavailable.push({ packageName, reason });
  }
  if (unavailable.length > 0) {
    return {
      code: PROPOSAL_NAMES_UNAVAILABLE_AGENT,
      agents: unavailable,
      error:
        `This agent cannot be ${verb}: it names ${unavailable.length === 1 ? "an agent" : "agents"} that ` +
        `${unavailable.length === 1 ? "is" : "are"} not available here. A new agent may use only agents that are ` +
        "installed on this instance at an approved version. " +
        unavailable.map((a) => `${a.packageName}: ${a.reason}.`).join(" ") +
        " An administrator has to install or approve it first, or the flow has to do without it." +
        after,
    };
  }

  const declared = new Set(named.dependencies);
  const used = new Set(named.subflows);
  const undeclared = named.subflows.filter((n) => !declared.has(n));
  const unused = named.dependencies.filter((n) => !used.has(n));
  if (undeclared.length > 0 || unused.length > 0) {
    return {
      code: PROPOSAL_AGENT_LISTS_DISAGREE,
      agents: [
        ...undeclared.map((packageName) => ({ packageName, reason: "used in a subflow, not declared as an agent dependency" })),
        ...unused.map((packageName) => ({ packageName, reason: "declared as an agent dependency, used in no subflow" })),
      ],
      error:
        `This agent cannot be ${verb}: the agents its flow uses and the agents its package.json declares must be ` +
        "the same." +
        (undeclared.length > 0
          ? ` Used in a subflow but not declared in cinatra.dependencies with kind "agent": ${undeclared.join(", ")}.`
          : "") +
        (unused.length > 0 ? ` Declared as an agent dependency but used in no subflow: ${unused.join(", ")}.` : "") +
        after,
    };
  }
  return null;
}
