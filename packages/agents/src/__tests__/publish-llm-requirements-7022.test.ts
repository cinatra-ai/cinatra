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
import { llmRequirementsFromFlow } from "../../../extensions/check/src/llm-requirements.mjs";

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
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "publish-need-7022-"));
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

  const step = (cinatra_llm: unknown) => ({ component_type: "ApiNode", id: "ask", url: "/api/llm-bridge", data: { cinatra_llm } });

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
});

describe("the need that a flow states (cinatra#7022)", () => {
  const OPENAI = { preferredProvider: "openai" };
  const model = (data: unknown, url = "/api/llm-bridge") => ({ component_type: "ApiNode", url, data });
  const flow = (components: Record<string, unknown>, llm?: unknown) => ({ component_type: "Flow", ...(llm === undefined ? {} : { metadata: { cinatra: { llm } } }), $referenced_components: components });

  it("one item for each different need of the root and the steps, sorted, without the model", () => {
    const steps = { b: model({ cinatra_llm: { ...NEED, preferredModel: "m" } }), a: model({ cinatra_llm: { capabilityRequired: "function_tools" } }), c: model({ cinatra_llm: { capabilityRequired: "media_input", preferredProvider: "gemini" } }) };
    expect(llmRequirementsFromFlow(flow(steps, { ...OPENAI, preferredModel: "n" }))).toEqual([{ capabilityRequired: "function_tools" }, NEED, OPENAI]);
  });

  const nested = flow({ ask: model({ cinatra_llm: NEED }) });
  it.each([
    ["with a query in its address", { ask: model({ cinatra_llm: NEED }, "{{CINATRA_BASE_URL}}/api/llm-bridge?x=1") }],
    ["with a slash at the end of its address", { ask: model({ cinatra_llm: NEED }, "/api/llm-bridge/") }],
    ["whose data is a JSON text", { ask: model(JSON.stringify({ cinatra_llm: NEED })) }],
    ["in a subflow beside its node", { sub: nested }],
    ["in an inline subflow", { sub: { component_type: "FlowNode", subflow: nested } }],
    ["in a parallel node", { sub: { component_type: "ParallelFlowNode", subflows: [nested] } }],
    ["twenty levels down", { sub: Array.from({ length: 20 }).reduce<Record<string, unknown>>((inner) => flow({ inner }), nested) }],
  ])("a model step %s is read", (_, components) => {
    expect(llmRequirementsFromFlow(flow(components))).toEqual([NEED]);
  });

  it.each([
    ["a flow without model settings", flow({ ask: model({ prompt: "p" }) })],
    ["only a model name", flow({ ask: model({ cinatra_llm: { preferredModel: "m" } }) }, { preferredModel: "m" })],
    ["a step that calls no model", flow({ ask: model({ cinatra_llm: NEED }, "/api/llm-bridge/status") })],
    ["an example in a schema", flow({ start: { component_type: "StartNode", inputs: [{ title: "x", default: model({ cinatra_llm: NEED }) }] } })],
    ["data as a text with a template", flow({ ask: model('{"items": {{ items | tojson }}}') })],
    ["a templated text that names the settings in a prompt", flow({ ask: model('{"prompt":"Explain cinatra_llm","items":{{ items | tojson }}}') })],
    ["a templated text with the key quoted in a prompt", flow({ ask: model('{"prompt":"Write \\"cinatra_llm\\": {}","items":{{ items | tojson }}}') })],
    ["a templated text with the key deeper in it", flow({ ask: model('{"example":{"cinatra_llm":{"preferredProvider":"openai"}},"items":{{ items | tojson }}}') })],
    ["a templated text with a condition and no settings", flow({ ask: model('{"about":"cinatra_llm"{% if items %},"items":{{ items | tojson }}{% endif %}}') })],
    ["a templated text with a loop and the key deeper in it", flow({ ask: model('{"example":{"cinatra_llm":{"preferredProvider":"openai"}},"items":[{% for i in items %}{{ i }}{% if not loop.last %},{% endif %}{% endfor %}]}') })],
    ["no object", null],
  ])("%s states none", (_, document) => {
    expect(llmRequirementsFromFlow(document)).toEqual([]);
  });

  it.each([
    ["a provider that a placeholder fills in", { preferredProvider: "{{ provider }}" }],
    ["a provider that a condition fills in", { preferredProvider: "{% if big %}gemini{% else %}openai{% endif %}" }],
    ["an unknown capability", { capabilityRequired: "other" }],
    ["a provider that is no text", { preferredProvider: 1 }],
    ["settings that are no object", "openai"],
  ])("%s is refused, never left out", (_, settings) => {
    expect(() => llmRequirementsFromFlow(flow({ ask: model({ cinatra_llm: settings }) }))).toThrow("$.$referenced_components.ask.data.cinatra_llm");
    expect(() => llmRequirementsFromFlow(flow({}, settings))).toThrow("$.metadata.cinatra.llm");
  });

  it("settings that are written out in a templated text are read", () => {
    const text = `{"cinatra_llm": ${JSON.stringify(NEED)}, "prompt": "{{ prompt | default("x") }}", "items": {{ items | tojson }}{% if more %}, "more": {{ more }}{% endif %}}`;
    expect(llmRequirementsFromFlow(flow({ ask: model(text) }))).toEqual([NEED]);
  });

  it.each([
    ["a loop", '"items": [{% for i in items %}{{ i | tojson }}{% if not loop.last %},{% endif %}{% endfor %}]'],
    ["a condition that picks another value", '"lang": {% if de %}"de"{% else %}"en"{% endif %}'],
    ["two places side by side", '"n": {{ a }}{{ b }}'],
    ["an object in a place", '"n": {{ x | default({"a": {"b": 1}}) }}'],
    ["a brace in a text in a place", '"n": {{ x | default("}}") }}'],
    ["a comment", '{# it\'s {{ a }} "note" #}"n": 1'],
  ])("settings beside %s are read", (_, rest) => {
    for (const text of [`{"cinatra_llm": ${JSON.stringify(NEED)}, ${rest}}`, `{${rest}, "cinatra_llm": ${JSON.stringify({ ...NEED, preferredModel: "m" })}}`]) {
      expect(llmRequirementsFromFlow(flow({ ask: model(text) })), text).toEqual([NEED]);
    }
  });

  it.each([
    ["before the colon", '"cinatra_llm" {# routing #}: {"preferredProvider": "openai"}'],
    ["behind the colon", '"cinatra_llm": {# routing: {{ a }} "x" #} {"preferredProvider": "openai"}'],
    ["inside the settings", '"cinatra_llm": { {# routing\n} #} "preferredProvider": "openai"}'],
    ["behind the settings", '"cinatra_llm": {"preferredProvider": "openai"} {# routing } #}'],
  ])("a comment %s is white space", (_, settings) => {
    for (const rest of ["", ', "items": {{ items | tojson }}']) expect(llmRequirementsFromFlow(flow({ ask: model(`{${settings}${rest}}`) })), rest).toEqual([OPENAI]);
  });

  it.each([
    ["a condition", "{% if big %}large{% else %}small{% endif %}"],
    ["a placeholder", "{{ model }}"],
  ])("%s for the model is refused in every form of the settings", (_, preferredModel) => {
    const settings = { ...OPENAI, preferredModel };
    const text = JSON.stringify({ cinatra_llm: settings, x: 1 });
    for (const data of [{ cinatra_llm: settings }, { cinatra_llm: { ...OPENAI, more: [{ preferredModel }] } }, text, text.replace('"x":1', '"x":{{ x }}')]) {
      expect(() => llmRequirementsFromFlow(flow({ ask: model(data) })), JSON.stringify(data)).toThrow("$.$referenced_components.ask.data");
    }
    expect(() => llmRequirementsFromFlow(flow({}, settings))).toThrow("$.metadata.cinatra.llm");
    expect(llmRequirementsFromFlow(flow({}, { ...OPENAI, preferredModel: `m{# not ${preferredModel} #}` }))).toEqual([OPENAI]);
    // The same outside the settings changes nothing.
    expect(llmRequirementsFromFlow(flow({ ask: model(JSON.stringify({ cinatra_llm: OPENAI, x: preferredModel })) }))).toEqual([OPENAI]);
  });

  it.each([
    ["a condition before the colon", '{"cinatra_llm" {% if a %}: {"preferredProvider": "openai"}{% endif %}, "x": 1}'],
    ["settings that a template fills in", '{"cinatra_llm": {{ settings }}}'],
    ["a provider that a template fills in", '{"cinatra_llm": {"preferredProvider": "{{ provider }}"}, "items": {{ items }}}'],
    ["a provider that a template ends", '{"cinatra_llm": {"preferredProvider": "gemini{{ suffix }}"}, "items": {{ items }}}'],
    ["a provider that a condition picks in its text", '{"cinatra_llm": {"preferredProvider": "{% if a %}openai{% else %}gemini{% endif %}"}}'],
    ["a provider that a condition picks", '{"cinatra_llm": {"preferredProvider": {% if a %}"openai"{% else %}"gemini"{% endif %}}}'],
    ["settings that a condition picks", '{ {% if a %}"cinatra_llm": {"preferredProvider": "openai"},{% else %}"cinatra_llm": {"preferredProvider": "gemini"},{% endif %} "x": 1}'],
    ["a provider of two that a condition picks", '{"cinatra_llm": { {% if a %}"preferredProvider": "openai",{% else %}"preferredProvider": "gemini",{% endif %}"preferredModel": "m"}, "x": 1}'],
    ["a capability under a condition", '{"cinatra_llm": {"preferredProvider": "gemini"{% if pdf %}, "capabilityRequired": "media_input"{% endif %}}, "x": {{ x }}}'],
    ["a text whose objects do not end", '{"items": {% if a %}{ {% endif %}{"cinatra_llm": {"preferredProvider": "openai"}'],
  ])("%s in a templated text are refused", (_, text) => {
    expect(() => llmRequirementsFromFlow(flow({ ask: model(text) }))).toThrow("$.$referenced_components.ask.data");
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
    for (const preferredProvider of ["Bad Provider", "{{ provider }}", "-gemini", "a".repeat(65)]) expect(parse([{ preferredProvider }]), preferredProvider).toBeUndefined();
    expect(parse([{ preferredProvider: "a".repeat(64) }])).toHaveLength(1);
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


