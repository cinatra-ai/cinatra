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
// Loaded here, so that without the module each case fails by itself.
const { llmRequirementsFromFlow } = await import("../../../extensions/check/src/llm-requirements.mjs").catch(() => ({ llmRequirementsFromFlow: undefined as never }));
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
    ["a templated text with a condition and no settings", flow({ ask: model('{"about":"cinatra_llm of it"{% if items %},"items":{{ items | tojson }}{% endif %}}') })],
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

  const SETTINGS = '"cinatra_llm": {"preferredProvider": "openai"}';

  it.each([
    ["values", '"items": {{ items | tojson }}, "n": [{{ a }}, {{ b }}]'],
    ["a value with an object and a brace in a text", '"n": {{ x | default({"a": {"b": "}}"}}) }}'],
    ["a part of a text", '"prompt": "{{ prompt | default("x") }} and {{ b }}"'],
    ["a comment", '{# it\'s "note" } #}"n": 1'],
  ])("settings beside a placeholder for %s are read", (_, rest) => {
    for (const text of [`{${SETTINGS}, ${rest}}`, `{ ${rest}, ${SETTINGS}}`]) expect(llmRequirementsFromFlow(flow({ ask: model(text) })), text).toEqual([OPENAI]);
  });

  it.each([
    ["before the colon", '"cinatra_llm" {# routing #}: {"preferredProvider": "openai"}'],
    ["behind the colon", '"cinatra_llm": {# routing: {{ a }} "x" #} {"preferredProvider": "openai"}'],
    ["inside the settings", '"cinatra_llm": { {# routing\n} #} "preferredProvider": "openai"}'],
  ])("a comment %s is left out", (_, settings) => {
    for (const rest of ["", ', "items": {{ items | tojson }}']) expect(llmRequirementsFromFlow(flow({ ask: model(`{${settings}${rest}}`) })), rest).toEqual([OPENAI]);
  });

  it.each([
    ["a condition around another member", `{${SETTINGS}{% if items %}, "items": 1{% endif %}}`],
    ["a loop in another member", `{"items": [{% for i in items %}{{ i }}{% endfor %}], ${SETTINGS}}`],
    ["a condition in a text of a JSON text", `{"prompt": "{% if a %}x{% endif %}", ${SETTINGS}}`],
    ["a condition around the settings", `{ {% if a %}${SETTINGS},{% endif %} "x": 1}`],
    ["a condition around a pair of braces", `{"x": {% if a %}{ {% endif %}{${SETTINGS}}{% if a %} }{% endif %}}`],
    ["a condition around the whole object", `{% if a %}{${SETTINGS}}{% else %}{"x": 1}{% endif %}`],
    ["a block that keeps the settings", `{% set kept %}{${SETTINGS}}{% endset %}{"x": 1}`],
    ["a statement that writes them", `{% set kept = {"cinatra_llm": {"preferredProvider": "openai"}} %}{{ kept | tojson }}`],
    ["a statement that writes them in other quotes", `{% set kept = {'cinatra_llm': {'preferredProvider': 'openai'}} %}{{ kept | tojson }}`],
    ["a raw block around a comment sign", `{ {% raw %}"a": "{#",{% endraw %} ${SETTINGS}, "b": "#}"}`],
    ["a condition before the colon", '{"cinatra_llm" {% if a %}: {"preferredProvider": "openai"}{% endif %}, "x": 1}'],
    ["a provider that a condition picks", '{"cinatra_llm": {"preferredProvider": {% if a %}"openai"{% else %}"gemini"{% endif %}}}'],
    ["a provider that a condition picks in its text", '{"cinatra_llm": {"preferredProvider": "{% if a %}openai{% else %}gemini{% endif %}"}}'],
    ["a placeholder between the members", `{${SETTINGS} {{ more }}}`],
    ["a placeholder before the members", `{ {{ more }} ${SETTINGS}}`],
    ["a placeholder for the name of a member", `{ {{ name }}: 1, ${SETTINGS}}`],
    ["a placeholder in the name of a member", `{"{{ name }}": 1, ${SETTINGS}}`],
    ["two placeholders for one value", `{"n": {{ a }}{{ b }}, ${SETTINGS}}`],
    ["a placeholder that writes the settings", '{{ {"cinatra_llm": {"preferredProvider": "openai"}} | tojson }}'],
    ["a placeholder that writes them in other quotes", "{{ dict(x, **{'cinatra_llm': {'preferredProvider': 'openai'}}) | tojson }}"],
    ["a placeholder that names them as an argument", '{{ dict(cinatra_llm={"preferredProvider": "openai"}) | tojson }}'],
    ["a raw block with a comment around them", `{% raw %}{# {% endraw %}{${SETTINGS}}{% raw %} #}{% endraw %}`],
    ["a raw block, and a comment in the key", '{ {% raw %}"y": 1{% endraw %}, "cinatra{# note #}_llm": {"preferredProvider": "openai"}}'],
    ["a statement behind a comment", `{# note #}{${SETTINGS}{% if a %}, "x": 1{% endif %}}`],
    ["a statement with a closing sign in a text", `{${SETTINGS}{% if a == "%}" %}, "x": 1{% endif %}}`],
    ["a comment that does not end", `{${SETTINGS}, "n": 1 {# note}`],
    ["a text in a placeholder that does not end", `{${SETTINGS}, "n": {{ "a }}}`],
    ["settings that a placeholder fills in", '{"cinatra_llm": {{ settings }}}'],
    ["a provider that a placeholder fills in", '{"cinatra_llm": {"preferredProvider": "{{ provider }}"}, "items": {{ items }}}'],
    ["a provider that a placeholder ends", '{"cinatra_llm": {"preferredProvider": "gemini{{ suffix }}"}, "items": {{ items }}}'],
    ["a model that a placeholder fills in", '{"cinatra_llm": {"preferredProvider": "gemini", "preferredModel": {{ model }}}, "items": {{ items }}}'],
    ["a placeholder that does not end", `{${SETTINGS}, "items": {{ items`],
    ["text that is no JSON", `{${SETTINGS}, "items": }`],
    ["a name that a placeholder writes", `{"{{ 'cinatra_llm' }}": {"preferredProvider": "openai"}}`],
    ["a whole name that a placeholder writes", `{{{ '"cinatra_llm"' }}: {"preferredProvider": "openai"}}`.replace("{{{", "{ {{")],
    ["a name that a placeholder ends", '{"cinatra_{{ x }}": {"preferredProvider": "openai"}, "n": 1}'],
    ["a name that a placeholder picks, above a value that one fills in", '{"{{ name }}": {{ value }}, "n": 1}'],
    ["a name that a condition picks", '{"{% if a %}x{% else %}cinatra_llm{% endif %}": {"preferredProvider": "openai"}}'],
    ["two names that placeholders write", `{"{{ 'cinatra_llm' }}": {"preferredProvider": "openai"}, "{{ name }}": 1}`],
    ["two whole names that placeholders write", '{ {{ a }}: {"preferredProvider": "openai"}, {{ b }}: 1}'],
    ["a whole name that a placeholder writes, beside text that is no JSON", `{ {{ '"cinatra_llm"' }}: {"preferredProvider": "openai"}, "n": {{ a }}{{ b }}}`],
    ["a name that a condition picks, beside text that is no JSON", '{"{% if a %}x{% else %}cinatra_llm{% endif %}": {"preferredProvider": "openai"}, "n": {{ a }}{{ b }}}'],
    ["a key with an escaped sign beside a name that a placeholder writes", `{"cinatra\\u005fllm": {"preferredProvider": "openai"}, "{{ 'cinatra_llm' }}": "x"}`],
    ["a placeholder that writes them with escaped quotes", '{{ "{\\"cinatra_llm\\": {\\"preferredProvider\\": \\"openai\\"}}" }}'],
    ["a placeholder that adds them with escaped quotes", '{"a": 1{{ ", \\"cinatra_llm\\": {\\"preferredProvider\\": \\"openai\\"}" }}}'],
    ["a statement that writes them with escaped quotes", '{% set s = "{\\"cinatra_llm\\": {\\"preferredProvider\\": \\"openai\\"}}" %}{{ s }}'],
    ["a raw block that shows a comment sign, and a name that a placeholder writes", `{"t": "{% raw %}{#{% endraw %}", "{{ 'cinatra_llm' }}": {"preferredProvider": "openai"}}`],
    ["a raw block that shows a placeholder sign, and a comment in the key", '{"t": "{%- raw %}{{{% endraw %}", "cinatra{# note #}_llm": {"preferredProvider": "openai"}}'],
    ["a condition around a key with an escaped sign", '{ {% if a %}"cinatra\\u005fllm": {"preferredProvider": "openai"},{% endif %} "x": 1}'],
    ["a raw block around all of it", `{% raw %}{${SETTINGS}}{% endraw %}`],
    ["a raw block that takes white space away in the key", '{"cinatra_{% raw -%}  {%- endraw -%}  llm": {"preferredProvider": "openai"}}'],
    ["a raw block that shows several signs, before a name that a placeholder writes", `{"t": "{% raw %}{# {{ {% {#{% endraw %}", "{{ 'cinatra_llm' }}": {"preferredProvider": "openai"}}`],
    ["a raw block that does not end", `{${SETTINGS}, "t": "{% raw %}{{"}`],
    ["a name that a placeholder writes, beside text that is no JSON", `{"{{ 'cinatra_llm' }}": {"preferredProvider": "openai"}, "n": {{ a }}{{ b }}}`],
  ])("the settings in a text with %s are refused", (_, text) => {
    expect(() => llmRequirementsFromFlow(flow({ ask: model(text) })), text).toThrow("$.$referenced_components.ask.data");
  });

  // Ordinary work: each of these texts states its settings for certain, and none is stopped.
  it.each([
    ["a placeholder with a longer name", '"prompt": "{{ cinatra_llm_description }}"'],
    ["a placeholder with that very name", '"prompt": {{ cinatra_llm | tojson }}'],
    ["a placeholder that looks the name up", '"used": {{ inputs["cinatra_llm"] | tojson }}, "also": {{ inputs.cinatra_llm.preferredProvider | tojson }}'],
    ["a placeholder that compares the name", '"used": {{ (cinatra_llm == 1) | tojson }}'],
    ["a placeholder that writes an object with that name for another member", '"example": {{ {"cinatra_llm": {"preferredProvider": "gemini"}} | tojson }}'],
    ["a comment with a statement", '{# {% if debug %} #}"n": 1'],
    ["a comment with a placeholder", '{# {{ debug #}"n": 1'],
    ["a comment with the key", '{# "cinatra_llm": {} #}"n": 1'],
    ["an object in an object in an object", '"items": {{ items | default({"a": {"b": {"c": 1}}}) | tojson }}'],
    ["objects at every depth", `"items": {{ items | default(${'{"a": ['.repeat(30)}${"]}".repeat(30)}) | tojson }}`],
    ["closing signs in a text", `"items": {{ items | default("}} %} #} { [ (") | tojson }}, "more": {{ x | default('it\\'s "}}"') | tojson }}`],
    ["opening signs in a text", '"items": {{ items | default("{# {% {{") | tojson }}'],
    ["white space control", '"items": {{- items | tojson -}}, "n": {#- note -#} 1'],
    ["closing signs in single quotes", '"items": {{ items | default(\'}}\') | tojson }}'],
    ["a name deeper in it that a placeholder writes", '"vars": {"{{ name }}": {"a": 1}}'],
    ["several lines", '"items": {{\n  items\n  | tojson\n}}'],
    ["percent and number signs in its own text", '"rate": "100% of #1 {x} { {", "items": {{ items }}'],
    ["a prompt that speaks of the settings", '"prompt": "Write \\"cinatra_llm\\": {} and {{ b }}"'],
  ])("%s beside the settings is no reason to stop", (_, rest) => {
    for (const text of [`{${SETTINGS}, ${rest}}`, `{ ${rest}, ${SETTINGS}}`]) expect(llmRequirementsFromFlow(flow({ ask: model(text) })), text).toEqual([OPENAI]);
  });

  it.each([
    ["a statement and a comment with the key", '{# "cinatra_llm": {} #}{"n": {% if a %}1{% else %}2{% endif %}}'],
    ["a statement with a longer name", '{"n": {% if cinatra_llm_ready %}1{% else %}2{% endif %}}'],
    ["a statement that looks the name up", '{"n": {% if inputs["cinatra_llm"] %}1{% else %}2{% endif %}}'],
    ["a part that does not end", '{"n": {{ a'],
    ["an empty comment that takes away only the white space before it", '{"cinatra_{#-#} llm": {"preferredProvider": "openai"}}'],
    ["a statement that compares the name", '{"n": {% if cinatra_llm == 1 %}1{% else %}2{% endif %}}'],
    ["a statement that sets a longer name", '{% set my_cinatra_llm = 1 %}{"n": 1}'],
    ["a raw block that shows the signs", '{"prompt": "{% raw %}Write {{ name }}, {# note, {% if a %}{% endraw %}", "n": 1}'],
    ["a name that a placeholder writes above a text, beside text that is no JSON", '{"{{ a }}": "about cinatra_llm", "n": {{ a }}{{ b }}}'],
    ["a name that a placeholder writes above a text", '{"{{ field }}": "{{ value }}", "prompt": "p"}'],
    ["names deeper in it that placeholders write", '{"vars": {"{{ a }}": {"x": 1}, "{{ b }}": {{ b }}}, "n": [{"{{ c }}": {}}]}'],
    ["a name that a placeholder writes beside text that is no JSON", '{"vars": {"{{ a }}": {"x": 1}}, "n": {{ a }}{{ b }}}'],
  ])("a text without settings and with %s states none", (_, text) => {
    expect(llmRequirementsFromFlow(flow({ ask: model(text) }))).toEqual([]);
  });

  it.each([
    ["the key", '"cinatra_llm{# routing #}": {"preferredProvider": "openai"}'],
    ["a name in the settings", '"cinatra_llm": {"preferred{# routing #}Provider": "openai"}'],
    ["the key that takes the white space away", '"cinatra_ {#- routing -#} llm": {"preferredProvider": "openai"}'],
  ])("a comment in %s is left out, as the template language does", (_, settings) => {
    expect(llmRequirementsFromFlow(flow({ ask: model(`{${settings}, "items": {{ items }}}`) }))).toEqual([OPENAI]);
  });

  it("a long text with many statements behind the name is answered at once", () => {
    const more = Array.from({ length: 5000 }, (_, i) => `{% if m${i} %}, "m${i}": 1{% endif %}`).join("");
    const started = performance.now();
    expect(() => llmRequirementsFromFlow(flow({ ask: model(`{"about": "cinatra_llm"${more}}`) }))).toThrow("$.$referenced_components.ask.data");
    expect(llmRequirementsFromFlow(flow({ ask: model(`{"about": "x"${more}}`) }))).toEqual([]);
    for (const open of ["{{ ", "{# ", "{% ", '{{ "', "{{ {"]) expect(() => llmRequirementsFromFlow(flow({ ask: model(`{${SETTINGS}, "n": ${open.repeat(50_000)}`) })), open).toThrow("$.$referenced_components.ask.data");
    // A quoted text and the comments in the settings that do not end are walked once, too.
    for (const data of [`{${SETTINGS}, "n": "${'\\"'.repeat(50_000)}`, { cinatra_llm: { ...OPENAI, note: "{# ".repeat(50_000) } }]) expect(() => llmRequirementsFromFlow(flow({ ask: model(data) }))).toThrow("$.$referenced_components.ask.data");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each(["{{", "{%", "{#"])("a part that begins with %s and does not end is answered at once, wherever it stands", (open) => {
    for (const before of ["", " ", "  ", "{", '{"n": 1, ', "{# note #}", "{{ a }}", "{{ a }} "]) {
      expect(llmRequirementsFromFlow(flow({ ask: model(`${before}${open} unfinished`) })), before).toEqual([]);
      expect(() => llmRequirementsFromFlow(flow({ ask: model(`${before}${open} ${SETTINGS}`) })), before).toThrow("$.$referenced_components.ask.data");
    }
  });

  it("a name that a template fills in is refused in an object beside settings or above an object", () => {
    const read = (data: unknown) => llmRequirementsFromFlow(flow({ ask: model(data) }));
    for (const name of ["{{ 'cinatra_llm' }}", "{{ name }}", "cinatra_{% if a %}llm{% endif %}", "cinatra{# note #}_llm"]) {
      for (const data of [{ [name]: OPENAI }, { [name]: "x", cinatra_llm: OPENAI }]) expect(() => read(data), JSON.stringify(data)).toThrow("Write the name out");
      expect(read({ [name]: "{{ value }}", vars: { [name]: OPENAI } }), name).toEqual([]);
      expect(read({ cinatra_llm: OPENAI, vars: { [name]: OPENAI } }), name).toEqual([OPENAI]);
    }
  });

  it.each(["{#", "{#-", "{#\n"])("a comment sign %j at the very end of a text is a comment", (end) => {
    expect(llmRequirementsFromFlow(flow({ ask: model(`{${SETTINGS}, "n": {{ a }}}${end}`) }))).toEqual([OPENAI]);
    expect(() => llmRequirementsFromFlow(flow({ ask: model(`{"{{ name }}": ${JSON.stringify(OPENAI)}}${end}`) }))).toThrow("Write the name out");
  });

  it.each(["preferred{# note #}Provider", "{{ 'preferredProvider' }}", "preferred{% if a %}Provider{% endif %}", "preferredProvider{#"])("a name inside the settings of an object with a template in it is refused: %s", (name) => {
    for (const settings of [{ [name]: "openai" }, { capabilityRequired: "media_input", [name]: "openai" }]) {
      expect(() => llmRequirementsFromFlow(flow({ ask: model({ cinatra_llm: settings }) }))).toThrow("a template stands in them");
      expect(() => llmRequirementsFromFlow(flow({}, settings))).toThrow("a template stands in them");
    }
  });

  it("the refusal says what to write", () => {
    expect(() => llmRequirementsFromFlow(flow({ ask: model(`{${SETTINGS}{% if a %}, "x": 1{% endif %}}`) }))).toThrow("State the model settings outside the template");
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
    // Beside settings that are written as an object it changes nothing.
    expect(llmRequirementsFromFlow(flow({ ask: model({ cinatra_llm: OPENAI, prompt: preferredModel }) }))).toEqual([OPENAI]);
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


