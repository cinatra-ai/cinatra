/**
 * Lifecycle D W6 — the fifteen in-scope agents' declarations, as pinned.
 *
 * The adoption gate (`lifecycle-d-w6-adoption-gate.test.ts`) proves the RULE.
 * This file proves the FLEET: what each in-scope agent actually declares at the
 * pin this host carries, read from the synced extension tree — the real
 * manifests and the real service descriptions, never a stub.
 *
 * The border: an agent's declaration lives in that agent's own repository and
 * is changed by a pull request there. Nothing here edits an extension; this is
 * the host's read of the pinned result, so a pin bump that LOSES a declaration
 * reddens here instead of passing quietly.
 *
 * Every case names the acceptance sentence it pins. Several parts of the wave
 * are NOT here as assertions of presence but as pinned ABSENCES carrying their
 * reason — the same shape the previous slice used — the outreach parent's typed
 * produces among them, because
 * landing them under the now-blocking gate would refuse a package at its own
 * publish seam.
 *
 * Run `node scripts/ci/sync-dev-extensions.mjs --pinned` before this suite or
 * its first case fails by design.
 *
 * media-transcript-agent's pin is no longer held: its advanced head declares a
 * preferred model inside the host provider policy allowlist, which the
 * allowlist change that advances the pin admits, and the same head carries the
 * typed text id on its entry, mirror and binding, the dependency edge on the
 * text kind and a gate claim true to its flow, so this file follows that
 * declaration below instead of pinning the gap.
 *
 * The drafting and delivery agents' pins moved to their mains (cinatra#5291):
 * the drafting agent files its bodies mid-run on the review card and the
 * delivery send waits on the publish card, so neither names a step screen of
 * its own any more. The delivery agent keeps its consumer edge on the body
 * kind. This file follows those declarations below.
 *
 * The outreach and test-delivery agents' pins moved to their mains as well
 * (cinatra#3828): the outreach agent now runs its recipient, drafting and send
 * steps as its own generic steps, so only the context selector remains a
 * declared pause, and it carries the typed body id on its manifest; the
 * test-delivery agent reads the reviewed emails instead of asking for a
 * campaign, and carries the consumer edge on the email artifacts, so it is a
 * declaring agent now. This file follows those declarations below.
 *
 * company-discovery-agent's pin is no longer held: its corrected head names
 * the two fields a person supplies in `required`, which is how the host makes
 * a field visible, and this file follows that declaration below.
 *
 * list-curator-agent declares no screens of its own. Core draws both
 * reviews from the flow.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { describe, it, expect } from "vitest";

const extensionsRoot = path.resolve(__dirname, "../../../../extensions/cinatra-ai");


/** The fifteen agents of the wave, by their directory slug. */
const IN_SCOPE = [
  "apollo-prospecting-agent",
  "company-discovery-agent",
  "contact-discovery-agent",
  "email-delivery-agent",
  "email-drafting-agent",
  "email-follow-up-agent",
  "email-outreach-agent",
  "email-recipient-selection-agent",
  "email-test-delivery-agent",
  "lint-policy-agent",
  "list-curator-agent",
  "media-feed-lister-agent",
  "media-transcript-agent",
  "web-research-agent",
  "web-scrape-agent",
] as const;

type Slug = (typeof IN_SCOPE)[number];

type ProducesEntry = { extension: string; objectTypeId?: string };
type ArtifactEdge = { packageName: string; requirement: string; edgeType: string };
type Binding = {
  outputId: string;
  extension: string;
  objectTypeId?: string;
  titleFrom?: string;
  contentFrom?: string;
  membersAreArtifacts?: unknown;
};

type PinnedAgent = {
  slug: Slug;
  packageName: string;
  /** `cinatra.produces` on the manifest. */
  produces: ProducesEntry[];
  /** `metadata.cinatra.produces` on the service description — the MIRROR. */
  producesMirror: ProducesEntry[];
  /** Install-closure-guaranteed artifact edges: kind artifact, required, not peer. */
  artifactEdges: ArtifactEdge[];
  /** `metadata.cinatra.hitlScreens` — the pauses the manifest declares. */
  declaredPauses: string[];
  /** `cinatra.hasApprovalGates` — the gate claim. */
  gateClaim: boolean | undefined;
  /** Approval nodes the flow actually has. */
  approvalNodes: number;
  /** `metadata.cinatra.required` / `.hidden` on the start node — the host's own
   *  two lists (`packages/agents/src/input-schema-resolver.ts`). */
  requiredInputs: string[];
  hiddenInputs: string[];
  /** Terminal artifact bindings on end-node outputs. */
  bindings: Binding[];
};

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function producesOf(block: unknown): ProducesEntry[] {
  if (!Array.isArray(block)) return [];
  return block
    .map((e) => e as { extension?: unknown; objectTypeId?: unknown })
    .filter((e): e is { extension: string; objectTypeId?: unknown } =>
      typeof e?.extension === "string",
    )
    .map((e) => ({
      extension: e.extension,
      ...(typeof e.objectTypeId === "string" ? { objectTypeId: e.objectTypeId } : {}),
    }));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === "string") : [];
}

function readPinnedAgent(slug: Slug): PinnedAgent {
  const dir = path.join(extensionsRoot, slug);
  const pkg = readJson(path.join(dir, "package.json")) ?? {};
  const oas = readJson(path.join(dir, "cinatra", "oas.json")) ?? {};
  const cinatra = (pkg.cinatra ?? {}) as Record<string, unknown>;
  const meta = (((oas.metadata ?? {}) as Record<string, unknown>).cinatra ?? {}) as Record<
    string,
    unknown
  >;

  const artifactEdges = (Array.isArray(cinatra.dependencies) ? cinatra.dependencies : [])
    .map((d) => d as Record<string, unknown>)
    .filter(
      (d) =>
        d?.kind === "artifact" && d?.requirement === "required" && d?.edgeType !== "peer",
    )
    .map((d) => ({
      packageName: String(d.packageName),
      requirement: String(d.requirement),
      edgeType: String(d.edgeType),
    }));

  const refs = (oas.$referenced_components ?? {}) as Record<string, unknown>;
  const bindings: Binding[] = [];
  let approvalNodes = 0;
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const obj = node as Record<string, unknown>;
    if (obj.component_type === "InputMessageNode") approvalNodes += 1;
    if (obj.component_type === "EndNode" && Array.isArray(obj.outputs)) {
      for (const raw of obj.outputs) {
        const output = raw as Record<string, unknown>;
        const artifact = ((output.cinatra ?? {}) as Record<string, unknown>).artifact as
          | Record<string, unknown>
          | undefined;
        if (!artifact || typeof artifact.extension !== "string") continue;
        bindings.push({
          outputId: String(output.title),
          extension: artifact.extension,
          ...(typeof artifact.objectTypeId === "string"
            ? { objectTypeId: artifact.objectTypeId }
            : {}),
          ...(typeof artifact.titleFrom === "string" ? { titleFrom: artifact.titleFrom } : {}),
          ...(typeof artifact.contentFrom === "string"
            ? { contentFrom: artifact.contentFrom }
            : {}),
          ...(artifact.membersAreArtifacts !== undefined
            ? { membersAreArtifacts: artifact.membersAreArtifacts }
            : {}),
        });
      }
    }
    for (const value of Object.values(obj)) walk(value);
  };
  walk(oas);

  const startRef = ((oas.start_node ?? {}) as { $component_ref?: string }).$component_ref;
  const startNode = (startRef ? refs[startRef] : undefined) as
    | Record<string, unknown>
    | undefined;
  const startMeta = (((startNode?.metadata ?? {}) as Record<string, unknown>).cinatra ??
    {}) as Record<string, unknown>;

  return {
    slug,
    packageName: String(pkg.name ?? `@cinatra-ai/${slug}`),
    produces: producesOf(cinatra.produces),
    producesMirror: producesOf(meta.produces),
    artifactEdges,
    declaredPauses: stringList(meta.hitlScreens),
    gateClaim: typeof cinatra.hasApprovalGates === "boolean" ? cinatra.hasApprovalGates : undefined,
    approvalNodes,
    requiredInputs: stringList(startMeta.required),
    hiddenInputs: stringList(startMeta.hidden),
    bindings,
  };
}

const FLEET = new Map<Slug, PinnedAgent>();

describe("lifecycle D W6 — the in-scope fleet is read from the pinned tree", () => {
  it("all fifteen in-scope agents are materialized (run the dev-extension sync first)", () => {
    expect(fs.existsSync(extensionsRoot)).toBe(true);
    const missing = IN_SCOPE.filter(
      (slug) => !fs.existsSync(path.join(extensionsRoot, slug, "cinatra", "oas.json")),
    );
    expect(missing).toEqual([]);
    for (const slug of IN_SCOPE) FLEET.set(slug, readPinnedAgent(slug));
    expect(FLEET.size).toBe(15);
  });
});

function agent(slug: Slug): PinnedAgent {
  const found = FLEET.get(slug) ?? readPinnedAgent(slug);
  FLEET.set(slug, found);
  return found;
}

const EMAIL_ARTIFACTS = "@cinatra-ai/email-artifacts";
const EMAIL_BODY_TYPE = "@cinatra-ai/email:body";
const TEXT_ARTIFACT = "@cinatra-ai/text-artifact";
const TEXT_ARTIFACT_TYPE = "@cinatra-ai/text-artifact:artifact";
const JSON_ARTIFACT = "@cinatra-ai/json-artifact";

// ---------------------------------------------------------------------------
// Acceptance item 2 — a fixture per agent asserts its declared state.
// ---------------------------------------------------------------------------

describe("acceptance 2 — the drafting and follow-up agents' typed ids and pauses", () => {
  // The drafting agent files each body mid-run and has it reviewed on the
  // application's review card (email-drafting-agent#61), so its end node binds
  // no artifact and its one pause names no screen of its own.
  it("the drafting agent carries the typed body id on entry and mirror; it binds none at its end", () => {
    const a = agent("email-drafting-agent");
    expect(a.produces).toEqual([
      { extension: EMAIL_ARTIFACTS, objectTypeId: EMAIL_BODY_TYPE },
    ]);
    expect(a.producesMirror).toEqual(a.produces);
    expect(a.bindings).toEqual([]);
    expect(a.artifactEdges.map((e) => e.packageName)).toContain(EMAIL_ARTIFACTS);
  });

  it("the drafting agent's one pause names no screen of its own", () => {
    const a = agent("email-drafting-agent");
    expect(a.declaredPauses).toEqual([]);
    expect(a.approvalNodes).toBe(1);
  });

  it("the follow-up agent carries the typed body id on entry and mirror; it binds none at its end", () => {
    const a = agent("email-follow-up-agent");
    expect(a.produces).toEqual([
      { extension: EMAIL_ARTIFACTS, objectTypeId: EMAIL_BODY_TYPE },
    ]);
    expect(a.producesMirror).toEqual(a.produces);
    expect(a.bindings).toEqual([]);
    expect(a.artifactEdges.map((e) => e.packageName)).toContain(EMAIL_ARTIFACTS);
  });

  it("the follow-up agent's one pause names no screen of its own", () => {
    const a = agent("email-follow-up-agent");
    expect(a.declaredPauses).toEqual([]);
    expect(a.approvalNodes).toBe(1);
    expect(a.gateClaim).toBe(true);
  });
});

describe("acceptance 2 — the delivery agent's consumer edge on the body kind", () => {
  // The consumer edge is written and merged in cinatra-ai/email-delivery-agent,
  // and this host now carries that head: the edge is PRESENT below.
  it("the delivery agent's consumer edge on the body kind is present at this pin", () => {
    const a = agent("email-delivery-agent");
    expect(a.artifactEdges).toEqual([
      {
        packageName: "@cinatra-ai/email-artifacts",
        requirement: "required",
        edgeType: "runtime",
      },
    ]);
    // It reads the kind; it does not file one — that half already holds.
    expect(a.produces).toEqual([]);
    expect(a.producesMirror).toEqual([]);
  });

  // The send waits on the publish card, not on a screen of its own
  // (email-delivery-agent#52, #60): the flow names no screen. Its one pause is
  // the choice of the sending address, asked only when the calling agent hands
  // in no sender and drawn from the choice it declares (cinatra#6461).
  it("the delivery agent declares no send screen, and its one pause is the sender choice", () => {
    const a = agent("email-delivery-agent");
    expect(a.declaredPauses).toEqual([]);
    expect(a.approvalNodes).toBe(1);
  });
});

describe("acceptance 2 — the outreach parent's typed produces and its one declared pause", () => {
  // The recipient, drafting and send steps are the parent's own generic steps
  // at this pin, so the context selector is the only screen it declares.
  it("the outreach parent declares the context selector as its one pause", () => {
    const a = agent("email-outreach-agent");
    expect(a.declaredPauses).toEqual(["@cinatra-ai/context-selection-agent:context-selector"]);
  });

  // The parent files its bodies mid-run, so its manifest names the typed body
  // id while its end node binds no artifact and its service description
  // carries no mirror of the entry.
  it("the outreach parent carries the typed body id on its manifest; it binds none at its end", () => {
    const a = agent("email-outreach-agent");
    expect(a.produces).toEqual([{ extension: EMAIL_ARTIFACTS, objectTypeId: EMAIL_BODY_TYPE }]);
    expect(a.producesMirror).toEqual([]);
    expect(a.bindings).toEqual([]);
    expect(a.artifactEdges.map((e) => e.packageName)).toContain(EMAIL_ARTIFACTS);
  });
});

describe("acceptance 2 — the transcript agent's typed id, binding, dependency edge and gate claim", () => {
  // All four parts are written and merged in cinatra-ai/media-transcript-agent,
  // and its advanced head declares a preferred model inside the host provider
  // policy allowlist, so the pin is no longer held and every part below is a
  // pinned presence: a later pin that loses any one of them reddens here.
  it("the transcript agent carries the typed text id on entry, mirror and binding", () => {
    const a = agent("media-transcript-agent");
    expect(a.produces).toEqual([{ extension: TEXT_ARTIFACT, objectTypeId: TEXT_ARTIFACT_TYPE }]);
    expect(a.producesMirror).toEqual(a.produces);
    const bound = a.bindings.filter((b) => b.extension === TEXT_ARTIFACT);
    expect(bound).toEqual([
      {
        outputId: "transcript",
        extension: TEXT_ARTIFACT,
        objectTypeId: TEXT_ARTIFACT_TYPE,
        titleFrom: "mediaUrl",
        contentFrom: "transcript",
      },
    ]);
  });

  it("the transcript agent names the text kind instead of the retired target and carries its dependency edge", () => {
    const a = agent("media-transcript-agent");
    expect(a.artifactEdges).toEqual([
      { packageName: TEXT_ARTIFACT, requirement: "required", edgeType: "runtime" },
    ]);
    // The retired @cinatra-ai/default-artifact target is gone from the manifest.
    expect(a.produces.map((p) => p.extension)).toEqual([TEXT_ARTIFACT]);
  });

  it("the transcript agent's gate claim is corrected — its flow has no pause", () => {
    const a = agent("media-transcript-agent");
    expect(a.approvalNodes).toBe(0);
    expect(a.declaredPauses).toEqual([]);
    expect(a.gateClaim).toBe(false);
  });
});

describe("acceptance 2 — the feed lister's episode edge, produces entry and fan-out binding", () => {
  // All three parts are on the pinned head: the typed entry, the required
  // edge on the episode kind and ONE member binding over `episodes` that files
  // each listed episode as its own artifact through the host fan-out grammar.
  it("the feed lister declares all three parts at this pin", () => {
    const a = agent("media-feed-lister-agent");
    expect(a.produces).toEqual([
      {
        extension: "@cinatra-ai/podcast-artifacts",
        objectTypeId: "@cinatra-ai/podcast-artifacts:artifact",
      },
    ]);
    expect(a.producesMirror).toEqual([]);
    expect(a.artifactEdges).toEqual([
      {
        packageName: "@cinatra-ai/podcast-artifacts",
        requirement: "required",
        edgeType: "runtime",
      },
    ]);
    expect(a.bindings).toEqual([
      {
        outputId: "episodes",
        extension: "@cinatra-ai/podcast-artifacts",
        contentFrom: "episodes",
      },
    ]);
  });

  it("the `episodes` output a fan-out binding will name is on the pinned flow", () => {
    const dir = path.join(extensionsRoot, "media-feed-lister-agent", "cinatra", "oas.json");
    const raw = fs.readFileSync(dir, "utf8");
    expect(raw).toContain("episodes");
  });
});

describe("acceptance 2 — the research agent's and the scraper's consumer edges", () => {
  it("the research agent declares the rows kind it reads", () => {
    const a = agent("web-research-agent");
    expect(a.artifactEdges).toEqual([
      { packageName: JSON_ARTIFACT, requirement: "required", edgeType: "runtime" },
    ]);
    expect(a.produces).toEqual([]);
  });

  it("the scraper declares the schema kind it reads", () => {
    const a = agent("web-scrape-agent");
    expect(a.artifactEdges).toEqual([
      { packageName: JSON_ARTIFACT, requirement: "required", edgeType: "runtime" },
    ]);
    expect(a.produces).toEqual([]);
  });

  it("the scraper's gate claim is corrected — its flow has no pause", () => {
    const a = agent("web-scrape-agent");
    expect(a.approvalNodes).toBe(0);
    expect(a.declaredPauses).toEqual([]);
    expect(a.gateClaim).toBe(false);
  });
});

describe("acceptance 2 — inputs: no required-and-hidden, and the visible picks", () => {
  it("the drafting agent lists no input as required AND hidden", () => {
    const a = agent("email-drafting-agent");
    expect(a.requiredInputs.filter((n) => a.hiddenInputs.includes(n))).toEqual([]);
  });

  it("the recipient-selection agent lists no input as required AND hidden", () => {
    const a = agent("email-recipient-selection-agent");
    expect(a.requiredInputs.filter((n) => a.hiddenInputs.includes(n))).toEqual([]);
  });

  it("the follow-up agent shows the campaign as a visible pick", () => {
    const a = agent("email-follow-up-agent");
    expect(a.requiredInputs).toContain("campaignId");
    expect(a.hiddenInputs).not.toContain("campaignId");
  });

  // The test-delivery agent reads the reviewed emails of its run instead of
  // asking a person for a campaign, so it requires no start input at all.
  it("the test-delivery agent asks for no campaign and lists no input as required AND hidden", () => {
    const a = agent("email-test-delivery-agent");
    expect(a.requiredInputs).toEqual([]);
    expect(a.hiddenInputs).not.toContain("campaignId");
  });

  // The corrected head names the two fields a person supplies — the company
  // name and the domain — in `required`, and leaves only the derived lookup
  // flag and the run id in `hidden`. The host has two lists and no third, so
  // naming the field in `required` is how it is shown AND prompted.
  it("company discovery shows the name and the domain as the fields a person sets", () => {
    const a = agent("company-discovery-agent");
    expect(a.requiredInputs).toEqual(["companyName", "domain"]);
    expect(a.hiddenInputs).toEqual(["apolloLookup", "cinatra_run_id"]);
    expect(a.requiredInputs.filter((n) => a.hiddenInputs.includes(n))).toEqual([]);
  });
});

describe("acceptance 2 — the curator's two approval steps", () => {
  it("the curator declares no screen of its own because core draws both reviews", () => {
    const a = agent("list-curator-agent");
    expect(a.declaredPauses).toEqual([]);
    expect(a.declaredPauses).not.toContain("@cinatra-ai/list-curator-agent:scrape-schema-review");
    expect(a.declaredPauses).not.toContain("@cinatra-ai/list-curator-agent:final-list-review");
  });

  it("the curator claims a gate and lists exactly two reachable reviews, schema_gate and list_gate", () => {
    const a = agent("list-curator-agent");
    expect(a.gateClaim).toBe(true);

    type Ref = { $component_ref: string };
    const flow = readJson(path.join(extensionsRoot, a.slug, "cinatra", "oas.json")) as {
      start_node: Ref;
      nodes: Ref[];
      control_flow_connections: { from_node: Ref; to_node: Ref }[];
      $referenced_components: Record<string, unknown>;
    };
    const listed = flow.nodes.map((node) => node.$component_ref);
    const reachable = new Set([flow.start_node.$component_ref]);
    // Set iteration visits newly added nodes once, even in cycles.
    for (const key of reachable) {
      for (const { from_node, to_node } of flow.control_flow_connections) {
        if (from_node.$component_ref === key) reachable.add(to_node.$component_ref);
      }
    }

    const reviews = ["schema_gate", "list_gate"];
    expect(a.approvalNodes).toBe(reviews.length);
    for (const id of reviews) {
      expect(flow.$referenced_components[id]).toMatchObject({ component_type: "InputMessageNode", id });
      expect(listed).toContain(id);
      expect(reachable).toContain(id);
    }
  });
});

describe("acceptance 2 — nothing declared by the five data agents and the lint agent", () => {
  const DECLARE_NOTHING: Slug[] = [
    "apollo-prospecting-agent",
    "company-discovery-agent",
    "contact-discovery-agent",
    "email-recipient-selection-agent",
    "list-curator-agent",
    "lint-policy-agent",
  ];

  it("the six declare no artifact kind at all", () => {
    const declaring = DECLARE_NOTHING.map((slug) => agent(slug)).filter(
      (a) => a.produces.length > 0 || a.artifactEdges.length > 0 || a.bindings.length > 0,
    );
    expect(declaring.map((a) => a.packageName)).toEqual([]);
    expect(DECLARE_NOTHING).toHaveLength(6);
  });
});

// ---------------------------------------------------------------------------
// 6d, fleet-wide — a manifest never claims a gate its flow lacks.
// ---------------------------------------------------------------------------

describe("acceptance 2 — a manifest never claims a gate its flow lacks", () => {
  it("every in-scope agent claiming an approval gate really has one", () => {
    const lying = IN_SCOPE.map((slug) => agent(slug))
      .filter((a) => a.gateClaim === true && a.approvalNodes === 0)
      .map((a) => a.packageName);
    // The scraper's claim is corrected at its advanced pin, and so is the
    // transcript agent's now that its pin is no longer held: no in-scope agent
    // claims a gate its flow lacks.
    expect(lying).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Acceptance item 5 — the wave's eight agents carry a declaration, and so does
// the test-delivery agent at its pin (its consumer edge on the email
// artifacts); the six others declare nothing.
// ---------------------------------------------------------------------------

describe("acceptance 5 — the declaring count at this pin", () => {
  /** Carrying a declaration = an artifact-class statement: a `produces` entry,
   *  or a required artifact-kind dependency edge (the consumer edge). */
  const carriesADeclaration = (a: PinnedAgent): boolean =>
    a.produces.length > 0 || a.artifactEdges.length > 0;

  /** The eight the wave's row names, and the test-delivery agent. */
  const THE_EIGHT: Slug[] = [
    "email-delivery-agent",
    "email-drafting-agent",
    "email-follow-up-agent",
    "email-outreach-agent",
    "email-test-delivery-agent",
    "media-feed-lister-agent",
    "media-transcript-agent",
    "web-research-agent",
    "web-scrape-agent",
  ];

  /** No pin keeps one of the eight short of the row at this pin. */
  const HELD: Slug[] = [];

  it("all nine carry a declaration at this pin", () => {
    const declaring = IN_SCOPE.map((slug) => agent(slug))
      .filter(carriesADeclaration)
      .map((a) => a.slug)
      .sort();
    expect(declaring).toEqual(THE_EIGHT.filter((s) => !HELD.includes(s)).sort());
    expect(declaring).toHaveLength(9);
  });

  it("none of the nine is short of its declaration", () => {
    const declaring = new Set(
      IN_SCOPE.map((slug) => agent(slug))
        .filter(carriesADeclaration)
        .map((a) => a.slug),
    );
    expect(THE_EIGHT.filter((slug) => !declaring.has(slug))).toEqual(HELD);
  });

  it("the remaining six of the fifteen declare nothing", () => {
    const silent = IN_SCOPE.map((slug) => agent(slug))
      .filter((a) => !carriesADeclaration(a))
      .map((a) => a.slug);
    expect(silent).toHaveLength(6);
    expect(silent).not.toContain("media-feed-lister-agent");
    expect(silent).not.toContain("email-delivery-agent");
  });
});
