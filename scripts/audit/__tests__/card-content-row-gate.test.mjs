// red-first-expect: the confirmation card row check does not load
//
// Tests for the confirmation card row check (cinatra#7511). Every case reads a made-up
// pack (`@example-org/...`), committed in its own git repository and pinned in a made-up
// lock; the flows are read with the product's own readers. One test runs the check over
// the real pinned tree (the test of record: this file runs in the root suite, so the
// recorded list is held there).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../card-content-row-gate.mjs");
  } catch (err) {
    expect.fail(`the confirmation card row check does not load: ${err?.message ?? err}`);
  }
}

let product;
async function check(root, env = envWithoutBase()) {
  const g = await gate();
  product ??= await g.loadProduct();
  return g.runCheck({ repoRoot: root, env, product });
}

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const LIST = "scripts/audit/card-content-row-gate.recorded.json";
const GATE = "scripts/audit/card-content-row-gate.mjs";
const NAME = "@example-org/notice-agent";
const ITEM = `${NAME}: cinatra/oas.json send body`;
const BESIDE_NAME = "@example-org/other-agent";
const BESIDE_ITEM = `${BESIDE_NAME}: cinatra/oas.json send body`;

const node = (component_type, id, beside = {}) => ({ component_type, id, name: `${id} step`, ...beside });
/** The product takes a step's inputs from plain placeholders only. A step that writes one with a filter names it in a comment too, as the pinned flows do. */
const names = (...inputs) => `{# ${inputs.map((input) => `{{ ${input} }}`).join(" ")} #}`;
/** What a read of one item sends. */
const ONE = { artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}", objectType: "{{ objectType }}" };
/** A passthrough step; `asText` writes its data as the text of the same object. */
const call = (id, tool, input = ONE, asText = false) => {
  const data = { tool, input };
  return node("ApiNode", id, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: asText ? JSON.stringify(data) : data });
};
const readOf = (input, asText) => call("read", "artifact_content_read", input, asText);
/** The read with its data as this text. */
const readText = (data) => ({ ...readOf(), data });
/** The read of one item as a text that is JSON only once it is rendered; a case changes the text of its tool, or adds to its input. */
const TOOL = '"artifact_content_read"';
const ONE_TEXT = `"artifactId": {{ artifactId | tojson }}, "representationRevisionId": {{ revision | tojson }}, "objectType": {{ objectType | tojson }}, "note": "${names("artifactId", "revision", "objectType")}"`;
const textRead = (tool = TOOL, more = "") => `{"tool": ${tool}, "input": {${ONE_TEXT}${more}}}`;
/** Texts of other calls that still name the tool. */
const OTHER_TOOL = textRead('"example_lookup"', `, "about": ${TOOL}`);
const TOOL_FROM_TEMPLATE = textRead("{{ tool | tojson }}", `, "about": ${TOOL}, "from": "${names("tool")}"`);
/** An extract step with these outputs, each by its query. */
const extract = (id, outputs) => node("PluginExtractNode", id, { output_values: outputs });
/** The whole extract steps of the pinned agents that read one approved item. */
const STEPS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "card-content-row-gate.steps.json");
const STEPS = existsSync(STEPS_FILE) ? JSON.parse(readFileSync(STEPS_FILE, "utf8")).steps : [{ query: "", template: "", answer: "answer" }];
const [STEP] = STEPS;
const REVIEWED = STEP.query;
const review = node("InputMessageNode", "review", { message: "?", metadata: { cinatra: { artifactReview: { targetsInput: "targets" } } } });
const question = node("InputMessageNode", "question", { message: "?" });
/** The publishing step; `says` is what it says beside its rows, so a case can leave `publishes` out. */
const send = (publishRows, says = { publishes: true }) => node("ApiNode", "send", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra: { ...says, publishRows } } });
const BODY = [{ label: "Body", input: "body" }];
const TEXTS = [{ kind: "list", label: "Texts", input: "body", columns: [{ label: "Shown", field: "text" }] }];

const ref = (id) => ({ $component_ref: id });
/** What a step has of its own, whether an edge uses it or not: the inputs its texts, its rows and its review name, and the outputs of such a step. */
function ownEnds({ component_type: type, data, template, output_values, metadata, own = [] }) {
  const texts = JSON.stringify([data, template]);
  const named = [...texts.matchAll(/\{\{\s*(\w+)/g)].map(([, name]) => name);
  const { publishRows, artifactReview } = metadata?.cinatra ?? {};
  // As the tools answer: the read of one item, the read of several, the record of an item.
  const read = texts.includes("artifacts_get") ? ["artifact"] : texts.includes("references") ? ["contents"] : ["artifactId", "representationRevisionId", "text", "truncated"];
  const outputs = { InputMessageNode: ["answer"], PluginTemplateNode: ["output"], ApiNode: publishRows ? [] : read }[type] ?? [];
  const inputs = [...named.filter((name) => !own.some(({ title }) => title === name)), ...(publishRows ?? []).map(({ input }) => input), artifactReview?.targetsInput, type === "PluginExtractNode" ? "text" : undefined];
  return { inputs: inputs.filter(Boolean), outputs: [...outputs, ...Object.keys(output_values ?? {})] };
}
/**
 * A flow of `nodes`; each edge is "from.output > to.input". A step declares what it has of its own and what its edges use.
 * `own` are inputs that a step declares itself: with a default, or for the product to fill. An input that a step names and no edge of the case fills gets a start value: no case differs by an input that is left empty.
 */
function flow(nodes, given) {
  const filled = new Set(given.map((edge) => edge.split(" > ")[1]));
  const edges = [...given, ...nodes.flatMap((step) => [...new Set(ownEnds(step).inputs)].filter((input) => !filled.has(`${step.id}.${input}`)).map((input) => `start.${input} > ${step.id}.${input}`))];
  const ends = edges.map((edge) => edge.split(" > "));
  const declared = (own, id, side) => [...new Set([...own, ...ends.map((pair) => pair[side].split(".")).filter(([step]) => step === id).map(([, title]) => title)])].map((title) => ({ title, type: isList(id, title) ? "array" : "string" }));
  /** What a list row shows, and what gives a list. An edge joins two ends of one type, and the text of a read is a text. */
  const isList = (id, title) => ["contents", "lines", "references"].includes(title) || !given.includes(`read.text > ${id}.${title}`) && nodes.some((step) => step.id === id && step.metadata?.cinatra?.publishRows?.some((row) => row.kind === "list" && row.input === title));
  const all = [node("StartNode", "start"), ...nodes, node("EndNode", "end")].map((step) => {
    const { inputs, outputs } = ownEnds(step);
    const { own = [], ...rest } = step;
    const takes = declared(inputs, step.id, 1).filter(({ title }) => !own.some((input) => input.title === title));
    // The publishing step sends what it takes.
    const sent = step.metadata?.cinatra?.publishRows ? { data: { user: takes.map(({ title }) => `{{ ${title} }}`).join(" ") } } : {};
    return { ...rest, ...sent, inputs: [...takes, ...own], outputs: declared(outputs, step.id, 0) };
  });
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "f",
    name: "f",
    metadata: { cinatra: { type: "flow" } },
    start_node: ref("start"),
    nodes: all.map((n) => ref(n.id)),
    control_flow_connections: [],
    data_flow_connections: edges.map((edge, n) => {
      const [[from, output], [to, input]] = edge.split(" > ").map((end) => end.split("."));
      return { component_type: "DataFlowEdge", name: `d${n}`, source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input };
    }),
    $referenced_components: Object.fromEntries(all.map((n) => [n.id, n])),
  };
}
/** The same flow as the sub-flow of an outer one. */
const inside = (oas) => {
  // The outer flow hands on what the inner one starts with. The loader takes no id twice, so it has a start and an end of its own.
  const given = oas.$referenced_components.start.outputs.map(({ title }) => `start.${title} > inner.${title}`);
  const outer = JSON.parse(JSON.stringify(flow([node("FlowNode", "inner", { subflow: ref(oas.id) })], given)).replace(/"(start|end)"/g, '"outer_$1"'));
  return { ...outer, id: "outer", name: "outer", $referenced_components: { ...outer.$referenced_components, [oas.id]: oas } };
};
/** The other inputs a listed template names, beside the one for the review's answer. */
const othersOf = ({ template, answer }) => [...template.matchAll(/\{\{ (\w+)/g)].map(([, name]) => name).filter((name) => name !== answer);
const [OTHER] = othersOf(STEP);
/** The step that writes the text of the extract step, with the review's answer and start values as its inputs. */
const wrap = (template = STEP.template) => node("PluginTemplateNode", "wrap", { template });
const toCheck = (step) => [`review.answer > wrap.${step.answer}`, ...othersOf(step).map((name) => `start.${name} > wrap.${name}`), "wrap.output > check.text"];
const TO_CHECK = toCheck(STEP);
const ADDRESS = [...TO_CHECK, "check.artifactId > read.artifactId"];
const SHOWN = "read.text > send.body";
/** A query that is on no list. */
const OWN_QUERY = "(.answer | fromjson) | .review.targets[0].artifactId";
/** review > wrap > check > read > send: the read at the approved address, and what its row shows. */
const notice = ({ asked = review, nodes = [], template, query = REVIEWED, outputs = {}, read = readOf(), rows = BODY, says, edges = [...ADDRESS, SHOWN] } = {}) =>
  flow([asked, wrap(template), extract("check", { artifactId: query, ...outputs }), read, ...nodes, send(rows, says)], edges);
/** The approved read, these steps behind it, and what the row shows of them. */
const passed = (nodes, edges, rows) => notice({ nodes, rows, edges: [...ADDRESS, ...edges] });
/** A template step that writes these inputs. */
const mixing = (...inputs) => node("PluginTemplateNode", "mix", { template: `Text: ${inputs.map((input) => `{{ ${input} }}`).join(" ")}` });
const mix = mixing("text");
/** An extract step reads JSON: the item's own, or what this template writes. */
const json = node("PluginTemplateNode", "json", { template: '{"text": {{ text | tojson }}}' });
const jsonFor = node("PluginTemplateNode", "json", { template: '{"text": {{ text | tojson }}, "to": {{ to | tojson }}}' });
const field = extract("title", { title: ".title" });
const title = extract("title", { title: '.text | split("\\n")[0]' });
const lines = extract("lines", { lines: '[.text | split("\\n")[] | {text: .}]' });
/** A second item with a review, an approved address and a read of its own. */
const second = [node("InputMessageNode", "review2", { message: "?", metadata: review.metadata }), node("PluginTemplateNode", "wrap2", { template: STEP.template }), extract("check2", { artifactId: REVIEWED }), call("read2", "artifact_content_read")];
const SECOND = ["start.secondTargets > review2.targets", ...ADDRESS.map((edge) => edge.replace(/\b(review|wrap|check|read)\./g, (_all, id) => `${id}2.`).replace("start.", "start.second_"))];
/** A row of `length` templates, each of which takes the one before it in two inputs. */
const chain = (length) => Array.from({ length }, (_none, n) => node("PluginTemplateNode", `t${n}`, { template: "{{ a }} {{ b }}" }));
const chained = (length) => Array.from({ length }, (_none, n) => ["a", "b"].map((input) => `${n ? `t${n - 1}.output` : "read.text"} > t${n}.${input}`)).flat();
/** A model step. */
const model = (beside) => node("ApiNode", "model", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: { user: "{{ text }}" }, ...beside });
/** Two items read at once: `references` in place of `artifactId`, and the list of what the read answers. */
const several = (references, extra = [], outputs) =>
  notice({ outputs, read: readOf({ references, objectType: "@example-org/notice-artifact:notice" }), rows: TEXTS, edges: [...TO_CHECK, ...extra, "read.contents > send.body"] });

/** Writes a pack with this flow in a git repository of its own, and gives its pin. */
function writePack(at, name, oas) {
  const base = join(at, "extensions", name.slice(1));
  writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
  writeFile(join(base, "cinatra", "oas.json"), oas);
  git(base, "init", "-q");
  git(base, "add", "-A");
  git(base, "commit", "-qm", "pin");
  return { packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") };
}

/** `beside` is the flow of a second pack, pinned for development and always checked out. */
function makeRoot({ oas, list = [], absent = false, required = false, root, beside }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "card-content-row-"));
  if (!root) roots.push(at);
  const pin = [writePack(at, NAME, oas)];
  const more = beside ? [writePack(at, BESIDE_NAME, beside)] : [];
  if (absent) rmSync(join(at, "extensions", NAME.slice(1)), { recursive: true, force: true });
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: required ? pin : [] });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [...(required ? [] : pin), ...more] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries([...pin, ...more].map(({ packageName }) => [packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const OTHER_FORM = `  ? ${ITEM}`;

describe("a row that repeats the approved item", () => {
  it.each([
    ["the text in a row without a kind", notice()],
    ["the text in a row of kind text", notice({ rows: [{ kind: "text", ...BODY[0] }] })],
    ...STEPS.map((step, n) => [`the step ${n + 1} of the list`, notice({ query: step.query, template: step.template, edges: [...toCheck(step), "check.artifactId > read.artifactId", SHOWN] })]),
    ["the last of two ways into the row", notice({ edges: [...ADDRESS, "start.body > send.body", SHOWN] })],
    ["the first of two ways into the row", notice({ edges: [...ADDRESS, SHOWN, "start.body > send.body"] })],
    ["one of three ways into the address of the read", notice({ edges: [...TO_CHECK, "start.first > read.artifactId", "check.artifactId > read.artifactId", "start.last > read.artifactId", SHOWN] })],
    ["one of three ways into the text of the extract step", notice({ edges: [...TO_CHECK.slice(0, -1), "start.first > check.text", TO_CHECK.at(-1), "start.last > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["one of three ways into the answer in the template", notice({ edges: [`start.first > wrap.${STEP.answer}`, TO_CHECK[0], `start.last > wrap.${STEP.answer}`, ...ADDRESS.slice(1), SHOWN] })],
    ["the steps of a sub-flow", inside(notice())],
    ["the text in a template with words of its own", passed([mix], ["read.text > mix.text", "mix.output > send.body"])],
    ["a value an extract step takes out of the text", passed([field], ["read.text > title.text", "title.title > send.body"])],
    ["the text by a template and an extract step", passed([json, title], ["read.text > json.text", "json.output > title.text", "title.title > send.body"])],
    ["the text by 40 templates in a row, each with two ways", passed(chain(40), [...chained(40), "t39.output > send.body"])],
    ["the text by 40 such templates that the flow lists from the last to the first", passed(chain(40).reverse(), [...chained(40), "t39.output > send.body"])],
    ["the text by 40 such templates in a loop", passed(chain(40), [...chained(40), "t39.output > t0.a", "t39.output > send.body"])],
    ["the text with its own address and revision in one template", passed([mixing("text", "id", "revision")], ["read.text > mix.text", "read.artifactId > mix.id", "read.representationRevisionId > mix.revision", "mix.output > send.body"])],
    ["the text by one template and its own address in the next", passed([json, mixing("text", "id")], ["read.text > json.text", "json.output > mix.text", "read.artifactId > mix.id", "mix.output > send.body"])],
    ["the texts and the addresses of two approved items in one template", passed([...second, mixing("text", "id", "more", "moreId")], [...SECOND, "read.text > mix.text", "read.artifactId > mix.id", "read2.text > mix.more", "read2.artifactId > mix.moreId", "mix.output > send.body"])],
    ["the texts of two approved items in one template", passed([...second, mixing("text", "more")], [...SECOND, "read.text > mix.text", "read2.text > mix.more", "mix.output > send.body"])],
    ["the text or the text of another read in one input of the template", passed([call("again", "artifact_content_read"), mix], ["start.id > again.artifactId", "again.text > mix.text", "read.text > mix.text", "mix.output > send.body"])],
    ["the text of one of two approved items, with the address of one of them", passed([...second, mixing("text", "id")], [...SECOND, "read.text > mix.text", "read2.text > mix.text", "read.artifactId > mix.id", "read2.artifactId > mix.id", "mix.output > send.body"])],
    ["the same by steps that the flow lists from the last to the first", passed([mixing("text", "id"), node("PluginTemplateNode", "either", { template: "{{ text }}" }), json, ...second], [...SECOND, "read2.text > json.text", "read.text > either.text", "json.output > either.text", "either.output > mix.text", "read2.artifactId > mix.id", "mix.output > send.body"])],
    ["the text as one of two ways into the template", passed([mix], ["start.note > mix.text", "read.text > mix.text", "mix.output > send.body"])],
    ["the text in a template with an input that only has a default", passed([{ ...mixing("text", "note"), own: [{ title: "note", type: "string", default: "" }] }], ["read.text > mix.text", "mix.output > send.body"])],
    ["the text by a step that also takes its own answer in the same input", passed([mix], ["read.text > mix.text", "mix.output > mix.text", "mix.output > send.body"])],
    ["a list an extract step makes of the text", passed([json, lines], ["read.text > json.text", "json.output > lines.text", "lines.lines > send.body"], TEXTS)],
    ["the second row of the step", notice({ rows: [{ label: "To", input: "to" }, ...BODY], edges: [...ADDRESS, "start.to > send.to", SHOWN] })],
    ["an address from an output with a name of its own", notice({ query: OWN_QUERY, outputs: { picked: REVIEWED }, edges: [...TO_CHECK, "check.picked > read.artifactId", SHOWN] })],
    ["an address in an input with a name of its own, with other spaces around it", notice({ read: readOf({ ...ONE, artifactId: " {{item}} ", objectType: "{{ artifactId }}" }), edges: [...TO_CHECK, "check.artifactId > read.item", "start.id > read.artifactId", SHOWN] })],
  ])("is refused: %s", async (_what, oas) => {
    const r = await check(makeRoot({ oas }));
    expect([...r.found.keys()], text(r)).toEqual([ITEM]);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`  + ${ITEM}  the row shows the text of the approved item`);
    expect(r.otherForms).toEqual([]);
  }, 120_000);
});

describe("a row that does not repeat it", () => {
  const saw = { approvedReads: 1, rowsRead: 1 };
  it.each([
    ["a start value", notice({ edges: [...ADDRESS, "read.text > send.other", "start.destination > send.body"] }), saw],
    ["the address the read answers beside the text", notice({ edges: [...ADDRESS, "read.artifactId > send.body"] }), saw],
    ["a row of kind artifacts", notice({ rows: [{ kind: "artifacts", label: "Items", input: "body" }] }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that says that it does not publish", notice({ says: { publishes: false } }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that does not say whether it publishes", notice({ says: {} }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that says it with an empty value", notice({ says: { publishes: null } }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that says it with a text", notice({ says: { publishes: "true" } }), { approvedReads: 1, rowsRead: 0 }],
    ["the output of a step that is no request", notice({ read: node("PluginTemplateNode", "read", { template: "{{ artifactId }}" }), edges: [...ADDRESS, "read.output > send.body"] }), { approvedReads: 0, rowsRead: 1 }],
    ["the answer of another tool", notice({ read: call("read", "example_lookup") }), { approvedReads: 0, rowsRead: 1 }],
    ["the answer of a step that calls another address", notice({ read: { ...readOf(), url: "https://example.invalid/api/agents/passthrough" } }), { approvedReads: 0, rowsRead: 1 }],
    // The tool is the value of the key `tool` at the top of `data`, as the product takes it.
    ["a text that calls another tool and names the read in an argument", notice({ read: readText(OTHER_TOOL) }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that calls another tool and has a key `tool` in its input", notice({ read: readText(textRead('"example_lookup"', `, "tool": ${TOOL}`)) }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with the tool from a template", notice({ read: readText(TOOL_FROM_TEMPLATE) }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with a part of the tool from a template", notice({ read: readText(textRead('"artifact_content_read{{ more }}"')) }), { approvedReads: 0, rowsRead: 1 }],
    ["an object with the tool from a template", notice({ read: call("read", "{{ tool }}") }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that is no JSON with its placeholders filled in", notice({ read: readText(`{"tool": ${TOOL}{% if artifactId %}, "input": {${ONE_TEXT}}{% endif %}}`) }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with a `}}` inside an expression", notice({ read: readText(textRead(TOOL, ', "at": {{ {"rev": {"id": revision}} | tojson }}')) }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that is a single placeholder", notice({ read: readText("{{ payload }}"), edges: [...TO_CHECK, SHOWN] }), { approvedReads: 0, rowsRead: 1 }],
    ["a template that mixes the text with a start value", notice({
      nodes: [node("PluginTemplateNode", "mix", { template: "{{ text }} for {{ to }}" })], edges: [...ADDRESS, "read.text > mix.text", "start.destination > mix.to", "mix.output > send.body"],
    }), saw],
    ["an extract step behind such a template", passed([jsonFor, title], ["read.text > json.text", "start.destination > json.to", "json.output > title.text", "title.title > send.body"]), saw],
    ["a template that takes the address of the item and not its text", passed([mix], ["read.artifactId > mix.text", "mix.output > send.body"]), saw],
    ...[["a person", question, "id", "answer"], ["the record of the item", call("record", "artifacts_get", { artifactId: "{{ id }}" }), "id", "artifact"], ["a model step", model(), "text", "answer"]].map(([who, step, input, output]) => [
      `a template that takes the text and what ${who} answers to the address of the item`,
      passed([step, mixing("text", "more")], [`read.artifactId > ${step.id}.${input}`, "read.text > mix.text", `${step.id}.${output} > mix.more`, "mix.output > send.body"]), saw,
    ]),
    ["a template that takes the text and the address of another item", passed([call("again", "artifact_content_read"), mixing("text", "more")], ["start.id > again.artifactId", "read.text > mix.text", "again.artifactId > mix.more", "mix.output > send.body"]), saw],
    ["a template that takes the text of one approved item and the address of another", passed([...second, mixing("text", "id")], [...SECOND, "read.text > mix.text", "read2.artifactId > mix.id", "mix.output > send.body"]), { approvedReads: 2, rowsRead: 1 }],
    ["the same with a template between the text and it", passed([...second, json, mixing("text", "id")], [...SECOND, "read.text > json.text", "json.output > mix.text", "read2.artifactId > mix.id", "mix.output > send.body"]), { approvedReads: 2, rowsRead: 1 }],
    ["a model step that takes the text of one approved item and the address of another", passed([...second, model({ data: { user: "{{ text }} {{ id }}" } })], [...SECOND, "read.text > model.text", "read2.artifactId > model.id", "model.answer > send.body"]), { approvedReads: 2, rowsRead: 1 }],
    ["a template that takes the text, and a start value or the address in one input", passed([mixing("text", "more")], ["read.text > mix.text", "start.note > mix.more", "read.artifactId > mix.more", "mix.output > send.body"]), saw],
    ...["contextSlotBindings", "voiceContextSlotBindings"].flatMap((name) => [{}, { default: "" }].map((beside) => [
      `a template that takes the text and a context pick, ${name} ${JSON.stringify(beside)}`,
      passed([{ ...mixing("text", name), own: [{ title: name, type: "string", ...beside }] }], ["read.text > mix.text", "mix.output > send.body"]), saw,
    ])),
    ["a template that takes the text and its own earlier answer in another input", passed([{ ...mixing("text", "before"), own: [{ title: "before", type: "string", default: "" }] }], ["read.text > mix.text", "mix.output > mix.before", "mix.output > send.body"]), saw],
    ["a template that takes only a start value", passed([mix], ["start.note > mix.text", "mix.output > send.body"]), saw],
    ["a template that takes nothing", passed([node("PluginTemplateNode", "mix", { template: "Draft" })], ["mix.output > send.body"]), saw],
    ["a step that takes only its own answer", passed([{ ...mix, own: [{ title: "text", type: "string", default: "" }] }], ["mix.output > mix.text", "mix.output > send.body"]), saw],
    ["the answer of a model step that takes the text and a start value", passed([model({ data: { user: "{{ text }} {{ language }}" } })], ["read.text > model.text", "start.language > model.language", "model.answer > send.body"]), saw],
    ["what a publishing step answers that takes only the text", passed([model({ metadata: { cinatra: { publishes: true } } })], ["read.text > model.text", "model.address > send.body"]), saw],
  ])("passes: %s", async (_what, oas, seen) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect({ approvedReads: r.counts.approvedReads, rowsRead: r.counts.rowsRead }, text(r)).toEqual(seen);
    expect([...r.found.keys(), ...r.otherForms]).toEqual([]);
  }, 120_000);

  it.each([
    ["with a question that is no review", { ...question, id: review.id, name: review.name }],
    ["with a review marker that names no input", { ...review, metadata: { cinatra: { artifactReview: {} } } }],
  ])("passes in an agent without a review of its own, which is not judged: %s", async (_what, asked) => {
    const r = await check(makeRoot({ oas: notice({ asked }) }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts).toMatchObject({ agentsRead: 1, agentsJudged: 0, rowsRead: 0 });
  }, 120_000);
});

// Each of these may show the approved item or another one. This stage cannot tell, so it
// refuses none of them, and says on the run that it did not read them.
describe("a content read in another form", () => {
  const BESIDE = `${names("other", "revision")}[{"artifactId": {{ other | tojson }}, "representationRevisionId": {{ revision | tojson }}}]`;
  it.each([
    ["an address from a start value", notice({ edges: [...TO_CHECK, "start.id > read.artifactId", SHOWN] })],
    ["an address from a start value, in an input with a name of its own", notice({ read: readOf({ ...ONE, artifactId: "{{ item }}", objectType: "{{ artifactId }}" }), edges: [...ADDRESS, "start.id > read.item", SHOWN] })],
    ["the text of another read beside the approved one", notice({ nodes: [call("again", "artifact_content_read")], edges: [...ADDRESS, "start.id > again.artifactId", "read.text > send.other", "again.text > send.body"] }), 1],
    // The output `revision` has the listed query, so nothing but the input it goes to tells it from the address.
    ["the revision alone from the answer", notice({ outputs: { revision: REVIEWED }, edges: [...TO_CHECK, "start.id > read.artifactId", "check.revision > read.revision", SHOWN] })],
    ["a query with another space", notice({ query: ` ${REVIEWED}` })],
    ["a query that goes on behind the address", notice({ query: `${REVIEWED} | .[0:8]` })],
    ["a query of its own", notice({ query: OWN_QUERY })],
    ["an answer to a question that is no review", notice({ nodes: [question], edges: [`question.answer > wrap.${STEP.answer}`, ...ADDRESS.slice(1), SHOWN] })],
    ["a template with another space", notice({ template: `${STEP.template} ` })],
    ["a template that writes the answer in a way of its own", notice({ template: `{"answer": {{ ${STEP.answer} | tojson }}, "artifactId": {{ ${OTHER} | tojson }}}` })],
    ["a template with a field of its own beside the answer", notice({ template: `{"note{% if ${OTHER} == "draft" %}Draft{% endif %}": 1, ${STEP.template.slice(1)}` })],
    ["the query of one step of the list and the template of another", notice({ query: STEPS.at(-1).query })],
    ["the answer in another input that the template names", notice({ edges: [`review.answer > wrap.${OTHER}`, `start.note > wrap.${STEP.answer}`, ...ADDRESS.slice(-2), SHOWN] })],
    ["the answer without a template", notice({ edges: [...TO_CHECK.slice(0, -1), "review.answer > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["another output of the extract step, with a query of its own", notice({ outputs: { other: OWN_QUERY }, edges: [...TO_CHECK, "check.other > read.artifactId", SHOWN] })],
    ["an address that another step gives", notice({ nodes: [node("PluginTemplateNode", "again", { template: "{{ text }}" })], edges: [...TO_CHECK, "check.artifactId > again.text", "again.output > read.artifactId", SHOWN] })],
    ["an address that is written with more than the placeholder", notice({ read: readOf({ ...ONE, artifactId: `${names("artifactId")}{{ artifactId | trim }}` }) })],
    ["an address with a text before the placeholder", notice({ read: readOf({ ...ONE, artifactId: "item-{{ artifactId }}" }) })],
    ["an address with a text behind the placeholder", notice({ read: readOf({ ...ONE, artifactId: "{{ artifactId }}-draft" }) })],
    ["an address that is written out", notice({ read: readOf({ ...ONE, artifactId: "made-up-id" }), edges: [...TO_CHECK, SHOWN] })],
    ["data that is written as text", notice({ read: readOf(ONE, true) })],
    ["data that is a text before rendering", notice({ read: readText(textRead()) })],
    ["data that is a text whose whole input is a placeholder", notice({ read: readText(`{"tool": ${TOOL}, "input": {{ request | tojson }}, "note": "${names("request")}"}`), edges: [...TO_CHECK, SHOWN] })],
    ["data that is a text with placeholders inside its texts", notice({ read: readText(`{"input": {${ONE_TEXT}, "row": "{{ row["id"] }}", "note": "a \\"{{ note }}\\"", "rest": {{ rest }}, "from": "${names("row")}"}, "tool": ${TOOL}}`) })],
    ["a batch of the reviewed items", several(`${names("references")}{{ references | tojson }}`, ["check.references > read.references"], { references: "(.answer | fromjson) | [.review.targets[]]" })],
    ["a batch in a written list", several([{ artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}" }], ["check.artifactId > read.artifactId"])],
    ["a batch of another item as text, its revision from the answer", several(BESIDE, ["start.id > read.other", "check.revision > read.revision"], { revision: REVIEWED })],
    ["a list row over the text of the approved item", notice({ rows: TEXTS }), 1],
    ["the answer of a model step that takes only the text", passed([model()], ["read.text > model.text", "model.answer > send.body"]), 1],
    ["a template behind such a model step", passed([model(), mix], ["read.text > model.text", "model.answer > mix.text", "mix.output > send.body"]), 1],
    ["a template that takes the approved text and the text of another read", passed([call("again", "artifact_content_read"), mixing("text", "more")], ["start.id > again.artifactId", "read.text > mix.text", "again.text > mix.more", "mix.output > send.body"]), 1],
    ["a template behind a read of an address from a start value", notice({ nodes: [mix], edges: [...TO_CHECK, "start.id > read.artifactId", "read.text > mix.text", "mix.output > send.body"] })],
  ])("is named and not judged: %s", async (_what, oas, approvedReads = 0) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.otherForms, text(r)).toEqual([ITEM]);
    expect(text(r)).toContain("not read in this stage (");
    expect(r.lines).toContain(OTHER_FORM);
    expect(r.counts).toMatchObject({ found: 0, approvedReads, rowsRead: 1 });
  }, 120_000);
});

describe("the list and the packs", () => {
  const listed = [{ item: ITEM, issue: "cinatra#1" }];

  it("a recorded finding passes; a recorded item that is gone fails, and one in a form that is not read stays; an entry without an issue fails", async () => {
    const recorded = await check(makeRoot({ oas: notice(), list: listed }));
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toContain(`= ${ITEM}  `);
    const gone = await check(makeRoot({ oas: notice({ rows: [] }), list: listed }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    const otherForm = await check(makeRoot({ oas: notice({ query: ` ${REVIEWED}` }), list: listed }));
    expect(otherForm.ok, text(otherForm)).toBe(true);
    expect(otherForm.lines).toContain(OTHER_FORM);
    // The read is gone, though its name still stands in an argument, or the tool is not written any more.
    for (const data of [OTHER_TOOL, TOOL_FROM_TEMPLATE]) {
      const named = await check(makeRoot({ oas: notice({ read: readText(data) }), list: listed }));
      expect(named.ok, text(named)).toBe(false);
      expect(text(named)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    }
    const bare = await check(makeRoot({ oas: notice(), list: [{ item: ITEM }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain("names no issue");
  }, 120_000);

  it("a pack pinned only for development that is not checked out is named; a missing required pack is a scanner error", async () => {
    const optional = await check(makeRoot({ oas: notice(), list: listed, absent: true }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(optional.notRead).toEqual([NAME]);
    const missing = await check(makeRoot({ oas: notice(), list: listed, absent: true, required: true }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it.each([
    ["is not checked out", { oas: notice(), absent: true }],
    ["has its row in a form that is not read", { oas: notice({ query: OWN_QUERY }) }],
  ])("a recorded item that is gone fails also while another pack %s", async (_what, first) => {
    const r = await check(makeRoot({ ...first, beside: notice({ rows: [] }), list: [...listed, { item: BESIDE_ITEM, issue: "cinatra#1" }] }));
    expect(r.ok, text(r)).toBe(false);
    expect(r.lines.filter((line) => line.startsWith("  - "))).toEqual([`  - ${BESIDE_ITEM}`]);
  }, 120_000);

  it("on a pull request's run, the change that brings the list in passes, and with a script on the base it does not", async () => {
    for (const [base, ok] of [[{}, true], [{ [GATE]: "// base\n" }, false]]) {
      const { root, cleanup } = makeFloorRepo({ base: { ".gitignore": "extensions/\n", ...base }, head: { [LIST]: { note: "head", findings: listed } } });
      try {
        makeRoot({ oas: notice(), list: listed, root });
        const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
        expect(r.ok, text(r)).toBe(ok);
        expect(text(r).includes("the change that introduces the check"), text(r)).toBe(ok);
      } finally {
        cleanup();
      }
    }
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails, and the same list passes", async () => {
    for (const [findings, ok] of [[[], false], [listed, true]]) {
      const { root, cleanup } = makeFloorRepo({ base: { [LIST]: { note: "base", findings }, [GATE]: "// base\n", ".gitignore": "extensions/\n" }, head: { [LIST]: { note: "head", findings: listed } } });
      try {
        makeRoot({ oas: notice(), list: listed, root });
        const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
        expect(r.ok, text(r)).toBe(ok);
        expect(text(r).includes(`${ITEM} (the base does not hold it)`), text(r)).toBe(!ok);
      } finally {
        cleanup();
      }
    }
  }, 120_000);
});

describe("the real tree", () => {
  it("no pinned agent shows the approved item's text in a row of its own, or it is recorded with its issue", async () => {
    const g = await gate();
    const r = await check(g.REPO_ROOT, process.env);
    const out = text(r);
    console.log(out);
    expect(r.ok, out).toBe(true);
    expect(r.counts.found, out).toBe(r.counts.recorded);
    const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
    expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
    // No finding, no row and no approved read is asked for: an agent may take them out.
    expect(r.counts.agentsRead, out).toBeGreaterThan(0);
  }, 600_000);
});
