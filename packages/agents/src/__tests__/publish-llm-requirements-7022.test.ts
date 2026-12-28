// cinatra#7022: the packaging steps write `cinatra.llmRequirements` from the flow.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { x as tarExtract } from "tar";

vi.mock("pacote", () => {
  const notFound = async () => {
    throw Object.assign(new Error("not found"), { code: "E404", statusCode: 404 });
  };
  return { packument: vi.fn(notFound), tarball: vi.fn(notFound), extract: vi.fn(notFound) };
});

// cinatra#4264: the publisher refuses a failed compile, so the mock compiles.
vi.mock("../oas-compiler", () => ({
  compileOasAgentJson: vi.fn(async () => ({ ok: true, value: {} })),
}));

import { publishAgentPackageFromGitDir } from "../verdaccio/client";
import { parseAgentPackageManifest } from "../verdaccio/package-contract";

const PACKAGE_NAME = "@cinatra-fixtures/tools-agent";
const PACKAGE_VERSION = "0.1.5";
const CONFIG = {
  registryUrl: "http://registry.test/",
  packageScope: "@cinatra-fixtures",
  token: null,
  uiUrl: null,
} as unknown as Parameters<typeof publishAgentPackageFromGitDir>[1];

type PutCall = { url: string; method: string | undefined; body: Record<string, unknown> };

let tmpRoot: string;
let puts: PutCall[];

beforeEach(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "publish-run-decl-3924-"));
  puts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL | string, init?: RequestInit) => {
      puts.push({
        url: String(url),
        method: init?.method,
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
});

const NEED = { preferredProvider: "gemini", capabilityRequired: "media_input" };

async function writeAgentDir(cinatra: Record<string, unknown>, llm?: Record<string, unknown>, components?: Record<string, unknown>) {
  const agentDir = path.join(tmpRoot, "agent");
  const pkg = { name: PACKAGE_NAME, version: PACKAGE_VERSION, cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", ...cinatra } };
  const flow = { component_type: "Flow", name: "Pdf agent", ...(llm ? { metadata: { cinatra: { llm } } } : {}), ...(components ? { $referenced_components: components } : {}) };
  await fs.mkdir(path.join(agentDir, "cinatra"), { recursive: true });
  await fs.writeFile(path.join(agentDir, "package.json"), JSON.stringify(pkg), "utf8");
  await fs.writeFile(path.join(agentDir, "cinatra", "oas.json"), JSON.stringify(flow), "utf8");
  return agentDir;
}

async function publish(cinatra: Record<string, unknown>, llm?: Record<string, unknown>, components?: Record<string, unknown>) {
  await publishAgentPackageFromGitDir({ agentDir: await writeAgentDir(cinatra, llm, components) }, CONFIG);
  const { packument, tarball } = await publishedManifests();
  return [packument, tarball].map((m) => (m.cinatra as Record<string, unknown>).llmRequirements);
}

describe("publishAgentPackageFromGitDir writes cinatra.llmRequirements (cinatra#7022)", () => {
  it("writes the flow's need over another entry of the source, without the model", async () => {
    const written = await publish(
      { llmRequirements: [{ preferredProvider: "openai" }] },
      { ...NEED, preferredModel: "some-model" },
    );
    expect(written).toEqual([[NEED], [NEED]]);
  });

  it("writes no entry for a flow without a need, also when the source holds one", async () => {
    expect(await publish({ llmRequirements: [NEED] })).toEqual([undefined, undefined]);
  });

  const step = (cinatra_llm: unknown) => ({ component_type: "ApiNode", id: "ask", url: "/api/llm-bridge?x=1", data: { cinatra_llm } });

  it("writes the need of a model step in an inline subflow", async () => {
    const sub = { component_type: "FlowNode", id: "sub", subflow: { component_type: "Flow", $referenced_components: { ask: step(NEED) } } };
    expect(await publish({}, undefined, { sub })).toEqual([[NEED], [NEED]]);
  });

  it("publishes nothing when a need cannot be read, and names its place", async () => {
    await expect(publish({}, undefined, { ask: step({ capabilityRequired: "other" }) })).rejects.toThrow(
      "$.$referenced_components.ask.data.cinatra_llm.capabilityRequired",
    );
    expect(puts).toEqual([]);
  });

  it("finds the model steps with the run's own reading", async () => {
    const runtime = await import("../validate-oas-runtime-invariants");
    const shared = await import("../../../extensions/check/src/run-steps.mjs");
    expect(runtime.forEachRunStep).toBe(shared.forEachRunStep);
    expect(runtime.isModelBridgeApiNode).toBe(shared.isModelBridgeApiNode);
  });
});

describe("the manifest schema and cinatra.llmRequirements (cinatra#7022)", () => {
  const parse = (llmRequirements: unknown) =>
    parseAgentPackageManifest({
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      cinatra: {
        packageType: "agent", manifestVersion: 1, sourceTemplateId: "t", sourceVersionId: "v",
        sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null,
        llmRequirements,
      },
    }).cinatra.llmRequirements;

  it("keeps a well formed entry and reads a badly formed one as absent", () => {
    expect(parse([NEED])).toEqual([NEED]);
    expect(parse([{ capabilityRequired: "other" }])).toBeUndefined();
    expect(parse([])).toBeUndefined();
    expect(parse([{}])).toBeUndefined();
  });
});
/** The one registry write: the packument version manifest and the tarball's own package.json. */
async function publishedManifests(): Promise<{
  packument: Record<string, unknown>;
  tarball: Record<string, unknown>;
}> {
  expect(puts).toHaveLength(1);
  expect(puts[0].method).toBe("PUT");
  const body = puts[0].body as {
    versions: Record<string, Record<string, unknown>>;
    _attachments: Record<string, { data: string }>;
  };
  const packument = body.versions[PACKAGE_VERSION];
  const [attachment] = Object.values(body._attachments);
  const tgz = path.join(tmpRoot, "published.tgz");
  await fs.writeFile(tgz, Buffer.from(attachment.data, "base64"));
  const out = path.join(tmpRoot, "extracted");
  await fs.mkdir(out, { recursive: true });
  await tarExtract({ file: tgz, cwd: out });
  const tarball = JSON.parse(
    await fs.readFile(path.join(out, "package", "package.json"), "utf8"),
  ) as Record<string, unknown>;
  return { packument, tarball };
}


