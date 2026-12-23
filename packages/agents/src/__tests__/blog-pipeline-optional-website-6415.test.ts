/**
 * cinatra#6415 stage 5 — the blog pipeline's reading of the company's web page.
 *
 * The pipeline declares on its step `website_flow` (a FlowNode to the embedded web
 * reading agent) that the reading may fail without stopping the run
 * (`metadata.cinatra.optional`: could_not_run and reported_failure, the empty list
 * as the default of `items`). This pins the host's side of that: the check of the
 * optional-step rules accepts the declaration with the host's own readings (the
 * embedded copy's model step lists its one tool, the provider's web search, which
 * reads and writes nothing), the full validation is clean, the compile keeps the
 * declaration on the step of the approval policy, and a copy that lists no tool for
 * that model step is refused. The mount-side half, that the loader wraps the step in
 * a catch node for those two failures only, is pinned on the real pack in
 * docker/wayflow/tests/test_repo_agents_load.py.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/blog-pipeline-optional-website-6415.test.ts
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { __resetRegistryCacheForTests, compileOasAgentJson } from "../oas-compiler";
import { validateOasAgentJson } from "../validate-agent-json";
import { checkOptionalSteps, readOptionalStepToolReadingsFor } from "../validate-oas-runtime-invariants";

const DIR = "blog-pipeline-agent";
const SCRAPE_DIR = "web-scrape-agent";
const WEBSITE_STEP = "website_flow";
// The model step of the embedded web reading agent, inside the pipeline's flow.
const EMBEDDED_MODEL_STEP = "web-scrape-agent__extract";

const oasSourcePath = path.resolve(__dirname, "../../../../extensions/cinatra-ai", DIR, "cinatra", "oas.json");
const lockPath = path.resolve(__dirname, "../../../../cinatra-dev-extensions.lock.json");
// The pipeline is a development-universe extension: with only the required extensions present
// (the presence-degraded suites) its folder is absent, and the checks that read its flow do not run.
const pipelinePresent = fs.existsSync(oasSourcePath);
const loadOas = () => JSON.parse(fs.readFileSync(oasSourcePath, "utf8")) as Record<string, unknown>;

type Node = {
  component_type?: string;
  name?: string;
  metadata?: { cinatra?: { optional?: { tolerates?: string[]; defaults?: Record<string, unknown> }; tools?: string[] } };
  $referenced_components?: Record<string, Node>;
};

/** Every component of that id, under any `$referenced_components` of the document. */
function componentsOf(doc: unknown, id: string): Node[] {
  const found: Node[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (value === null || typeof value !== "object") return;
    const refs = (value as Node).$referenced_components;
    if (refs && Object.hasOwn(refs, id)) found.push(refs[id]!);
    Object.values(value).forEach(visit);
  };
  visit(doc);
  return found;
}

beforeEach(() => {
  __resetRegistryCacheForTests();
});

describe("the dev lock pins the blog pipeline (cinatra#6415)", () => {
  it("names the pipeline and the web reading agent it embeds, each by a full commit", () => {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { packages: Array<{ packageName: string; resolvedSha: string }> };
    const pins = lock.packages;
    const shaOf = (name: string) => pins.find((pin) => pin.packageName === name)?.resolvedSha;
    expect(shaOf(`@cinatra-ai/${DIR}`)).toMatch(/^[0-9a-f]{40}$/);
    expect(shaOf(`@cinatra-ai/${SCRAPE_DIR}`)).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe.skipIf(!pipelinePresent)(`${DIR} — the reading of the company's web page is optional (cinatra#6415)`, () => {
  it("declares only that step optional: could_not_run and reported_failure, the empty list as the default", () => {
    const oas = loadOas();
    const refs = oas.$referenced_components as Record<string, Node>;
    const declared = Object.keys(refs).filter((id) => "optional" in (refs[id]!.metadata?.cinatra ?? {}));
    expect(declared).toEqual([WEBSITE_STEP]);
    expect(refs[WEBSITE_STEP]!.component_type).toBe("FlowNode");
    const optional = refs[WEBSITE_STEP]!.metadata!.cinatra!.optional!;
    expect([...optional.tolerates!].sort()).toEqual(["could_not_run", "reported_failure"]);
    expect(optional.defaults).toEqual({ items: [] });
  });

  it("passes the host's check of the optional-step rules, with the model step's tool read as a read", async () => {
    const oas = loadOas();
    const res = checkOptionalSteps(oas, await readOptionalStepToolReadingsFor(oas));
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    expect([...res.steps.keys()]).toEqual([WEBSITE_STEP]);
    expect(res.steps.get(WEBSITE_STEP)).toMatchObject({ defaults: { items: [] } });
  });

  it("validates with the host's readings loaded", async () => {
    const oas = loadOas();
    expect(validateOasAgentJson(oas, { toolReadings: await readOptionalStepToolReadingsFor(oas) })).toEqual([]);
  });

  it("compiles, and keeps the declaration on its step of the approval policy", async () => {
    const res = await compileOasAgentJson({
      packageName: `@cinatra-ai/${DIR}`,
      oasSourcePath,
      registryPath: path.join(path.dirname(oasSourcePath), "no-registry-6415.json"),
    });
    expect(res.ok, res.ok ? "" : res.error).toBe(true);
    if (!res.ok) return;
    const steps = res.value.approvalPolicy.steps as Array<{ name?: string; optional?: { tolerates: string[]; defaults: unknown } }>;
    const withOptional = steps.filter((s) => s.optional !== undefined);
    expect(withOptional.map((s) => s.name)).toEqual(["Website style cues"]);
    expect([...withOptional[0]!.optional!.tolerates].sort()).toEqual(["could_not_run", "reported_failure"]);
    expect(withOptional[0]!.optional!.defaults).toEqual({ items: [] });
  });

  it("is refused when the embedded copy's model step lists no tool", async () => {
    const oas = loadOas();
    const [extract] = componentsOf(oas, EMBEDDED_MODEL_STEP);
    expect(extract?.metadata?.cinatra?.tools).toEqual(["web_search"]);
    delete extract!.metadata!.cinatra!.tools;
    const res = checkOptionalSteps(oas, await readOptionalStepToolReadingsFor(oas));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/^OPTIONAL_/);
  });
});
