// red-first-expect: to deeply equal [ Array(1) ]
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
/** A fixture writes one or two forms of the list, so it does not ask that every entry is matched; `more` says else. */
async function check(root, env = envWithoutBase(), more = { everyEntry: false }) {
  const g = await gate();
  product ??= await g.loadProduct();
  return g.runCheck({ repoRoot: root, env, product, ...more });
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
const THROUGH_LIST = "scripts/audit/card-content-row-gate.recorded-through-steps.json";
const GATE = "scripts/audit/card-content-row-gate.mjs";
const NAME = "@example-org/notice-agent";
const ITEM = `${NAME}: cinatra/oas.json send body`;
const BESIDE_NAME = "@example-org/other-agent";
const BESIDE_ITEM = `${BESIDE_NAME}: cinatra/oas.json send body`;

const node = (component_type, id, beside = {}) => ({ component_type, id, name: `${id} step`, ...beside });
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
const ONE_TEXT = '"artifactId": {{ artifactId | tojson }}, "representationRevisionId": {{ revision | tojson }}, "objectType": {{ objectType | tojson }}';
const textRead = (tool = TOOL, more = "") => `{"tool": ${tool}, "input": {${ONE_TEXT}${more}}}`;
/** Texts of other calls that still name the tool. */
const OTHER_TOOL = textRead('"example_lookup"', `, "about": ${TOOL}`);
const TOOL_FROM_TEMPLATE = textRead("{{ tool | tojson }}", `, "about": ${TOOL}`);
/** An extract step with these outputs, each by its query. */
const extract = (id, outputs) => node("PluginExtractNode", id, { output_values: outputs });
/** The whole extract steps of the pinned agents that read one approved item. */
const STEPS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "card-content-row-gate.steps.json");
const LISTED = existsSync(STEPS_FILE) ? JSON.parse(readFileSync(STEPS_FILE, "utf8")) : {};
const STEPS = LISTED.steps ?? [{ query: "", template: "", answer: "answer" }];
/** The steps of the list that make the title. */
const TITLES = LISTED.titles ?? [{ text: "text", title: "recordTitle", template: "", titleQuery: "", query: "" }];
const [TITLE] = TITLES;
/** The model steps of the list that write the text as HTML. */
const WRITERS = LISTED.html ?? [{ text: "postText", output: "postHtml", system: "", user: "{{ postText }}" }];
const [WRITER] = WRITERS;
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
function ownEnds({ component_type: type, url, data, template, output_values, metadata }) {
  const texts = JSON.stringify([data, template]);
  const named = [...texts.matchAll(/\{\{\s*(\w+)/g)].map(([, name]) => name);
  const { publishRows, artifactReview } = metadata?.cinatra ?? {};
  const read = texts.includes("references") ? ["contents"] : ["artifactId", "representationRevisionId", "text", "truncated"];
  const outputs = { InputMessageNode: ["answer"], PluginTemplateNode: ["output"], ApiNode: publishRows || url?.endsWith("/api/llm-bridge") ? [] : read }[type] ?? [];
  const inputs = [...named, ...(publishRows ?? []).map(({ input }) => input), artifactReview?.targetsInput, type === "PluginExtractNode" ? "text" : undefined];
  return { inputs: inputs.filter(Boolean), outputs: [...outputs, ...Object.keys(output_values ?? {})] };
}
/**
 * A flow of `nodes`; each edge is "from.output > to.input". A step declares what it has of its own and what its edges use.
 * An input that a step names and no edge of the case fills gets a start value: no case differs by an input that is left empty.
 */
function flow(nodes, given) {
  const filled = new Set(given.map((edge) => edge.split(" > ")[1]));
  const edges = [...given, ...nodes.flatMap((step) => [...new Set(ownEnds(step).inputs)].filter((input) => !filled.has(`${step.id}.${input}`)).map((input) => `start.${input} > ${step.id}.${input}`))];
  const ends = edges.map((edge) => edge.split(" > "));
  const declared = (own, id, side) => [...new Set([...own, ...ends.map((pair) => pair[side].split(".")).filter(([step]) => step === id).map(([, title]) => title)])].map((title) => ({ title, type: "string" }));
  const all = [node("StartNode", "start"), ...nodes, node("EndNode", "end")].map((step) => {
    const { inputs, outputs } = ownEnds(step);
    return { ...step, inputs: declared(inputs, step.id, 1), outputs: declared(outputs, step.id, 0) };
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
  const outer = flow([node("FlowNode", "inner", { subflow: ref(oas.id) })], []);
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
/** Two items read at once: `references` in place of `artifactId`, and the list of what the read answers. */
const several = (references, extra = [], outputs) =>
  notice({ outputs, read: readOf({ references, objectType: "@example-org/notice-artifact:notice" }), rows: TEXTS, edges: [...ADDRESS, ...extra, "read.contents > send.body"] });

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
function makeRoot({ oas, list = [], through = [], absent = false, required = false, root, beside }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "card-content-row-"));
  if (!root) roots.push(at);
  const pin = [writePack(at, NAME, oas)];
  const more = beside ? [writePack(at, BESIDE_NAME, beside)] : [];
  if (absent) rmSync(join(at, "extensions", NAME.slice(1)), { recursive: true, force: true });
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: required ? pin : [] });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [...(required ? [] : pin), ...more] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries([...pin, ...more].map(({ packageName }) => [packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  writeFile(join(at, THROUGH_LIST), { note: "fixture", findings: through });
  return at;
}

const text = (r) => r.lines.join("\n");
const OTHER_FORM = `  ? ${ITEM}`;

/** A template step between a read and the row. */
const template = (text, id = "between") => node("PluginTemplateNode", id, { template: text });
/** The way of the text through the step `between`, and what else fills that step. */
const through = (...more) => [...ADDRESS, "read.text > between.text", ...more, "between.output > send.body"];
/** The text of a second approved item, read by steps of its own. */
const SECOND = {
  nodes: [node("PluginTemplateNode", "wrap2", { template: STEP.template }), extract("check2", { artifactId: REVIEWED }), { ...readOf(), id: "read2" }],
  edges: [`review.answer > wrap2.${STEP.answer}`, "wrap2.output > check2.text", "check2.artifactId > read2.artifactId"],
};

const LAST = STEPS.at(-1);
const LAST_ADDRESS = [...toCheck(LAST), "check.artifactId > read.artifactId"];
/** The two sources of the title into the template step, that step into the extract step, and its title into the row. */
const [TITLE_TEXT, TITLE_NAME, TITLE_ASKED, TITLE_SHOWN] = [`read.text > sources.${TITLE.text}`, `check.recordTitle > sources.${TITLE.title}`, "sources.output > title.text", "title.title > send.body"];
/** The title the pinned agents make: of the title of the item's record, or of the heading of its text. */
const titled = ({ way = TITLE, asked = {}, nodes = [], pick = extract("title", { title: way.query }), edges = [...LAST_ADDRESS, TITLE_TEXT, TITLE_NAME, TITLE_ASKED, TITLE_SHOWN], ...more } = {}) =>
  notice({ query: LAST.query, template: LAST.template, outputs: { recordTitle: way.titleQuery, ...asked }, nodes: [node("PluginTemplateNode", "sources", { template: way.template }), pick, ...nodes], edges, ...more });
/** The model step of the list that writes the text as HTML; a case changes its data or what stands beside it. */
const writer = (data = {}, beside = {}) =>
  node("ApiNode", "html", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: { agent_id: "notice-agent", system: WRITER.system, user: WRITER.user, toolbox_ids: [], ...data }, ...beside });
const HTML_EDGES = [`read.text > html.${WRITER.text}`, `html.${WRITER.output} > send.body`];
const written = ({ step = writer(), nodes = [], edges = [...ADDRESS, ...HTML_EDGES], ...more } = {}) => notice({ nodes: [step, ...nodes], edges, ...more });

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
    ["straight, and through a step as a second way", notice({ nodes: [template("{{ text }}")], edges: [...through(), SHOWN] })],
    ["the second row of the step", notice({ rows: [{ label: "To", input: "to" }, ...BODY], edges: [...ADDRESS, "start.to > send.to", SHOWN] })],
    ["an address from an output with a name of its own", notice({ query: OWN_QUERY, outputs: { picked: REVIEWED }, edges: [...TO_CHECK, "check.picked > read.artifactId", SHOWN] })],
    ...TITLES.map((way, n) => [`its title, by the steps ${n + 1} of the list`, titled({ way })]),
    ...WRITERS.map(({ system, user, text: input, output }, n) => [`its text as HTML, by the model step ${n + 1} of the list`, written({ step: writer({ system, user }), edges: [...ADDRESS, `read.text > html.${input}`, `html.${output} > send.body`] })]),
    ["its text as HTML, by a model step with its data as text", written({ step: writer({}, { data: JSON.stringify(writer().data) }) })],
    ["an address in an input with a name of its own, with other spaces around it", notice({ read: readOf({ ...ONE, artifactId: " {{item}} " }), edges: [...TO_CHECK, "check.artifactId > read.item", "start.id > read.artifactId", SHOWN] })],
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
    ["the output of a step that is no request", notice({ read: { ...readOf(), component_type: "PluginTemplateNode" } }), { approvedReads: 0, rowsRead: 1 }],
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
    ["a text that is a single placeholder", notice({ read: readText("{{ payload | tojson }}") }), { approvedReads: 0, rowsRead: 1 }],
    ["a template over the address that the read answers", notice({ nodes: [template("{{ id }}")], edges: [...ADDRESS, "read.artifactId > between.id", "between.output > send.body"] }), saw],
    ["a step beside the row that takes the text", notice({ nodes: [template("{{ text }}")], edges: [...ADDRESS, "read.text > between.text", "start.destination > send.body"] }), saw],
    ["a person's answer to a question that shows the text", notice({ nodes: [{ ...question, message: "{{ text }}" }], edges: [...ADDRESS, "read.text > question.text", "question.answer > send.body"] }), saw],
    ["what an earlier publishing step answers", notice({
      nodes: [{ ...send(BODY), id: "draft", metadata: { cinatra: { publishes: true } } }], edges: [...ADDRESS, "read.text > draft.body", "draft.address > send.body"],
    }), saw],
    ["the title of the item's record alone", titled({ edges: [...LAST_ADDRESS, "check.recordTitle > send.body"] }), saw],
    ["what a publishing model step answers, under the name of the HTML", written({ step: writer({}, { metadata: { cinatra: { publishes: true } } }) }), saw],
    ["the address of a read that takes a text", notice({ nodes: [call("again", "artifact_content_read")], edges: [...ADDRESS, "read.text > again.artifactId", "again.artifactId > send.body"] }), saw],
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
  const BESIDE = '[{"artifactId": {{ other | tojson }}, "representationRevisionId": {{ revision | tojson }}}]';
  it.each([
    ["an address from a start value", notice({ edges: [...TO_CHECK, "start.id > read.artifactId", SHOWN] })],
    ["an address from a start value, in an input with a name of its own", notice({ read: readOf({ ...ONE, artifactId: "{{ item }}" }), edges: [...ADDRESS, "start.id > read.item", SHOWN] })],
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
    // The input `text` is filled too, by a start value, so nothing but the input it goes to tells the template from the text of the step.
    ["the answer in another input of the extract step", notice({ edges: [...TO_CHECK.slice(0, -1), "wrap.output > check.other", "start.note > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["the answer without a template", notice({ edges: [...TO_CHECK.slice(0, -1), "wrap.output > check.other", "review.answer > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["another output of the extract step, with a query of its own", notice({ outputs: { other: OWN_QUERY }, edges: [...TO_CHECK, "check.other > read.artifactId", SHOWN] })],
    ["an address that another step gives", notice({ nodes: [node("PluginTemplateNode", "again", { output_values: { artifactId: REVIEWED } })], edges: [...TO_CHECK, "wrap.output > again.text", "again.artifactId > read.artifactId", SHOWN] })],
    ["an address that is written with more than the placeholder", notice({ read: readOf({ ...ONE, artifactId: "{{ artifactId | trim }}" }) })],
    ["an address with a text before the placeholder", notice({ read: readOf({ ...ONE, artifactId: "item-{{ artifactId }}" }) })],
    ["an address with a text behind the placeholder", notice({ read: readOf({ ...ONE, artifactId: "{{ artifactId }}-draft" }) })],
    ["an address that is written out", notice({ read: readOf({ ...ONE, artifactId: "made-up-id" }) })],
    ["data that is written as text", notice({ read: readOf(ONE, true) })],
    ["data that is a text before rendering", notice({ read: readText(textRead()) })],
    ["data that is a text whose whole input is a placeholder", notice({ read: readText(`{"tool": ${TOOL}, "input": {{ artifactId | tojson }}}`) })],
    ["data that is a text with placeholders inside its texts", notice({ read: readText(`{"input": {${ONE_TEXT}, "row": "{{ row["id"] }}", "note": "a \\"{{ note }}\\"", "rest": {{ rest }}}, "tool": ${TOOL}}`) })],
    ["a batch of the reviewed items", several("{{ artifactId | tojson }}")],
    ["a batch in a written list", several([{ artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}" }])],
    ["a batch of another item as text, its revision from the answer", several(BESIDE, ["start.id > read.other", "check.revision > read.revision"], { revision: REVIEWED })],
    ["a batch beside an address", notice({ read: readOf({ ...ONE, references: "{{ references }}" }) })],
    ["a list row over the text of the approved item", notice({ rows: TEXTS }), 1],
    ["a text row over the output `contents` of the approved read", notice({ edges: [...ADDRESS, "read.contents > send.body"] }), 1],
  ])("is named and not judged: %s", async (_what, oas, approvedReads = 0) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.otherForms, text(r)).toEqual([ITEM]);
    expect(text(r)).toContain("not read in this stage (");
    expect(r.lines).toContain(OTHER_FORM);
    expect(r.counts).toMatchObject({ found: 0, approvedReads, rowsRead: 1 });
  }, 120_000);
});

// What a step in between makes of the text is not read, so such a row is named and never refused.
describe("a text that goes through steps on its way to the row", () => {
  it.each([
    ["a template", notice({ nodes: [template("{{ text }}")], edges: through() })],
    ["a template that mixes it with a start value", notice({ nodes: [template("{{ text }} for {{ to }}")], edges: through("start.destination > between.to") })],
    ["a template that mixes it with its address", notice({ nodes: [template("{{ text }} {{ id }}")], edges: through("read.artifactId > between.id") })],
    ["a template that puts the address of a second approved item beside it", notice({ nodes: [...SECOND.nodes, template("{{ text }} {{ id }}")], edges: [...SECOND.edges, ...through("read2.artifactId > between.id")] }), 2],
    ["one input that also takes what a model made of a second approved item, beside that item's address", notice({
      nodes: [...SECOND.nodes, node("PluginLlmNode", "model", { prompt_template: "{{ text }}" }), template("{{ text }} {{ id }}")],
      edges: [...SECOND.edges, "read2.text > model.text", ...through("model.output > between.text", "read2.artifactId > between.id")],
    }), 2],
    ["an extract step", notice({ nodes: [extract("pick", { title: ".title" })], edges: [...ADDRESS, "read.text > pick.text", "pick.title > send.body"] })],
    ["an extract step into a list row", notice({ rows: TEXTS, nodes: [extract("pick", { rows: ".rows" })], edges: [...ADDRESS, "read.text > pick.text", "pick.rows > send.body"] })],
    ["a model step", notice({ nodes: [node("PluginLlmNode", "model", { prompt_template: "{{ text }}" })], edges: [...ADDRESS, "read.text > model.text", "model.output > send.body"] })],
    ["the tool of a call", notice({ nodes: [call("save", "example_save", { body: "{{ text }}" })], edges: [...ADDRESS, "read.text > save.text", "save.artifactId > send.body"] })],
    ["a sub-flow", notice({ nodes: [node("FlowNode", "part", { subflow: flow([], []) })], edges: [...ADDRESS, "read.text > part.text", "part.shown > send.body"] })],
    ["three steps, the last one first in the flow", notice({
      nodes: [template("{{ text }}", "third"), template("{{ text }}", "second"), template("{{ text }}")],
      edges: [...ADDRESS, "third.output > send.body", "second.output > third.text", "between.output > second.text", "read.text > between.text"],
    })],
    // The title of the list with one thing changed.
    ["the title by a template with another space", titled({ way: { ...TITLE, template: `${TITLE.template} ` } })],
    ["the title by a query with another space", titled({ way: { ...TITLE, query: ` ${TITLE.query}` } })],
    ["the title with a record's title by a query of its own", titled({ way: { ...TITLE, titleQuery: ".record.title" } })],
    ["the title with a name a person typed in place of the record's title", titled({ edges: [...LAST_ADDRESS, TITLE_TEXT, `start.name > sources.${TITLE.title}`, TITLE_ASKED, TITLE_SHOWN] })],
    ["the title with a name a person typed as a second way beside the record's title", titled({ edges: [...LAST_ADDRESS, TITLE_TEXT, TITLE_NAME, `start.name > sources.${TITLE.title}`, TITLE_ASKED, TITLE_SHOWN] })],
    ["the title with the record's title of a second approved item", titled({
      nodes: [{ ...review, id: "review2" }, node("PluginTemplateNode", "wrap2", { template: LAST.template }), extract("check2", { artifactId: LAST.query, recordTitle: TITLE.titleQuery }), SECOND.nodes[2]],
      edges: [...LAST_ADDRESS, "start.otherTargets > review2.targets", `review2.answer > wrap2.${LAST.answer}`, ...othersOf(LAST).map((name) => `start.other_${name} > wrap2.${name}`), ...SECOND.edges.slice(1), TITLE_TEXT, `check2.recordTitle > sources.${TITLE.title}`, TITLE_ASKED, TITLE_SHOWN],
    }), 2],
    ["the title with a start value as a second way into the extract step", titled({ edges: [...LAST_ADDRESS, TITLE_TEXT, TITLE_NAME, TITLE_ASKED, "start.name > title.text", TITLE_SHOWN] })],
    ["the title from a step that is no extract step", titled({ pick: node("PluginTemplateNode", "title", { template: "{{ text }}", output_values: { title: TITLE.query } }) })],
    ["the title from sources that are no template step", titled({ nodes: [node("PluginLlmNode", "model", { template: TITLE.template })], edges: [...LAST_ADDRESS, "read.text > model.text", "check.recordTitle > model.recordTitle", "model.output > title.text", TITLE_SHOWN] })],
    ["the title through one more step", titled({ nodes: [template("{{ text }}")], edges: [...LAST_ADDRESS, TITLE_TEXT, TITLE_NAME, TITLE_ASKED, "title.title > between.text", "between.output > send.body"] })],
    ["the title of a text from a read in another form", titled({ edges: [...toCheck(LAST), "start.id > read.artifactId", TITLE_TEXT, TITLE_NAME, TITLE_ASKED, TITLE_SHOWN] }), 0],
    ["the title of the output `contents` of the approved read", titled({ edges: [...LAST_ADDRESS, `read.contents > sources.${TITLE.text}`, TITLE_NAME, TITLE_ASKED, TITLE_SHOWN] })],
    ["the title in a list row", titled({ rows: TEXTS })],
    // The HTML of a model step with one thing changed.
    ["another output of the model step", written({ edges: [...ADDRESS, HTML_EDGES[0], "html.notes > send.body"] })],
    ["the HTML of a model step that takes a start value too", written({ step: writer({ agent_run_id: "{{ cinatra_run_id }}" }), edges: [...ADDRESS, ...HTML_EDGES, "start.cinatra_run_id > html.cinatra_run_id"] })],
    ["what a model step with other instructions writes, a translation for example", written({ step: writer({ system: "Translate the post and return a single JSON object {postHtml}." }) })],
    ["the HTML of a model step with another text around the post", written({ step: writer({ user: `${WRITER.user} In short.` }) })],
    ["the HTML of a model step with an id in `toolbox_ids`", written({ step: writer({ toolbox_ids: ["example-tools"] }) })],
    ["the HTML of a model step without `toolbox_ids`", written({ step: writer({ toolbox_ids: undefined }) })],
    ["the output of that name from a step that calls another address", written({ step: writer({}, { url: "https://example.invalid/api/convert" }) })],
    ["the HTML of a text that went through a step before", written({ nodes: [template("{{ text }}")], edges: [...ADDRESS, "read.text > between.text", `between.output > html.${WRITER.text}`, HTML_EDGES[1]] })],
    ["the HTML of a text from a read in another form", written({ query: OWN_QUERY }), 0],
    ["the HTML in a list row", written({ rows: TEXTS })],
    ["a step on a loop", notice({ nodes: [template("{{ text }} {{ last }}"), template("{{ text }}", "again")], edges: through("again.output > between.last", "between.output > again.text") })],
    ["the text of a read in another form", notice({ query: OWN_QUERY, nodes: [template("{{ text }}")], edges: through() }), 0],
  ])("is named and not judged: %s", async (_what, oas, approvedReads = 1) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.otherForms, text(r)).toEqual([ITEM]);
    expect(r.lines).toContain(OTHER_FORM);
    expect(r.counts).toMatchObject({ found: 0, approvedReads, rowsRead: 1 });
  }, 120_000);

  it("keeps a recorded item whose text now goes through a step", async () => {
    const r = await check(makeRoot({ oas: notice({ nodes: [template("{{ text }}")], edges: through() }), list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.lines).toContain(OTHER_FORM);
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
        expect(text(r).includes(`does not hold ${LIST},`), text(r)).toBe(ok);
      } finally {
        cleanup();
      }
    }
  }, 120_000);

  it("a finding is recorded in either list, and one that is gone is named with the list it stands on", async () => {
    const recorded = await check(makeRoot({ oas: written(), through: listed }));
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toContain(`= ${ITEM}  `);
    const gone = await check(makeRoot({ oas: notice({ rows: [] }), through: listed }));
    expect(gone.ok, text(gone)).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${THROUGH_LIST}):\n  - ${ITEM}`);
  }, 120_000);

  it("on a pull request's run, the second list passes when the check on the base does not name it yet; else it may not be missing there or grow", async () => {
    const names = { [GATE]: `// ${THROUGH_LIST}\n` };
    const held = (findings) => ({ [THROUGH_LIST]: { note: "base", findings } });
    for (const [base, ok, line] of [
      [{ [GATE]: "// base\n" }, true, `does not hold ${THROUGH_LIST},`],
      [names, false, `${THROUGH_LIST} is not on the base`],
      [{ ...names, ...held([]) }, false, `${ITEM} (the base does not hold it)`],
      [{ ...names, ...held(listed) }, true, `${THROUGH_LIST} does not grow`],
    ]) {
      const { root, cleanup } = makeFloorRepo({ base: { [LIST]: { note: "base", findings: [] }, ".gitignore": "extensions/\n", ...base }, head: { [THROUGH_LIST]: { note: "head", findings: listed } } });
      try {
        makeRoot({ oas: written(), through: listed, root });
        const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
        expect(r.ok, text(r)).toBe(ok);
        expect(text(r)).toContain(line);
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

// An agent that changes the words of a listed step leaves its entry behind: the check would stop reading that way.
describe("every entry of the list is matched by a pinned step", () => {
  const [REVIEWED_ENTRY, HTML_ENTRY, TITLE_ENTRY] = ["answer reviewApproval", "text postText, output postHtml", "text text, title recordTitle"];
  /** No row takes the HTML or the title: the step is there all the same. */
  const unshown = (output) => [`${output} > send.other`, "start.destination > send.body"];
  const htmlUnshown = () => written({ edges: [...ADDRESS, `read.text > html.${WRITER.text}`, ...unshown(`html.${WRITER.output}`)] });
  const titleUnshown = () => titled({ edges: [...LAST_ADDRESS, TITLE_TEXT, TITLE_NAME, TITLE_ASKED, ...unshown("title.title")] });
  const other = { ...STEP, query: OWN_QUERY };

  it("passes the list as it stands where the flows write its steps, also when no row takes what they give", async () => {
    const r = await check(makeRoot({ oas: htmlUnshown(), beside: titleUnshown() }), envWithoutBase(), {});
    expect(r.ok, text(r)).toBe(true);
    expect(r.unmatched, text(r)).toEqual([]);
  }, 120_000);

  it("fails each entry that no step matches, whatever its kind", async () => {
    const list = {
      note: "fixture",
      steps: [STEP, other],
      titles: [{ ...TITLE, template: `${TITLE.template} ` }],
      html: [{ ...WRITER, system: `${WRITER.system} ` }],
      batches: [{ answer: "reviewApproval" }],
    };
    const r = await check(makeRoot({ oas: htmlUnshown(), beside: titleUnshown() }), envWithoutBase(), { list });
    expect(r.ok, text(r)).toBe(false);
    expect(r.unmatched, text(r)).toEqual([`steps 2 (${REVIEWED_ENTRY})`, `titles 1 (${TITLE_ENTRY})`, `html 1 (${HTML_ENTRY})`, `batches 1 (${REVIEWED_ENTRY})`]);
    expect(text(r)).toContain(`that no step of a pinned agent matches`);
    expect(text(r)).toContain(`  - html 1 (${HTML_ENTRY})`);
  }, 120_000);

  it("takes no step of an agent without a review for a match", async () => {
    const asked = { ...question, id: review.id, name: review.name };
    const r = await check(makeRoot({ oas: notice({ asked }) }), envWithoutBase(), { list: { steps: [STEP] } });
    expect(r.ok, text(r)).toBe(false);
    expect(r.unmatched, text(r)).toEqual([`steps 1 (${REVIEWED_ENTRY})`]);
  }, 120_000);

  it("passes an unmatched entry that is given as unused with a reason, and no other mark", async () => {
    const named = await check(makeRoot({ oas: notice({ rows: [] }) }), envWithoutBase(), { list: { steps: [STEP, { ...other, unused: "no agent writes it yet" }] } });
    expect(named.ok, text(named)).toBe(true);
    expect(text(named)).toContain(`  ~ steps 2 (${REVIEWED_ENTRY})  no agent writes it yet`);
    for (const unused of ["", "  ", true]) {
      const bare = await check(makeRoot({ oas: notice({ rows: [] }) }), envWithoutBase(), { list: { steps: [STEP, { ...other, unused }] } });
      expect(bare.ok, String(unused)).toBe(false);
      expect(bare.unmatched).toEqual([`steps 2 (${REVIEWED_ENTRY})`]);
    }
  }, 120_000);

  it("fails an entry that is given as unused while a step matches it", async () => {
    const r = await check(makeRoot({ oas: notice({ rows: [] }) }), envWithoutBase(), { list: { steps: [{ ...STEP, unused: "no agent writes it yet" }] } });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain("that a step of a pinned agent matches");
    expect(text(r)).toContain(`  - steps 1 (${REVIEWED_ENTRY})`);
  }, 120_000);

  it("names an unmatched entry and does not judge it while a pinned pack is not checked out", async () => {
    const r = await check(makeRoot({ oas: notice(), absent: true, beside: notice({ rows: [] }) }), envWithoutBase(), { list: { steps: [STEP, other] } });
    expect(r.ok, text(r)).toBe(true);
    expect(r.unmatched).toEqual([]);
    expect(text(r)).toContain(`not judged while a pinned pack is not checked out: steps 2 (${REVIEWED_ENTRY})`);
  }, 120_000);
});

describe("the real tree", () => {
  it("no pinned agent shows the approved item's text in a row of its own, or it is recorded with its issue, and each listed step is pinned", async () => {
    const g = await gate();
    const r = await check(g.REPO_ROOT, process.env, {});
    const out = text(r);
    console.log(out);
    expect(r.ok, out).toBe(true);
    expect(r.unmatched, out).toEqual([]);
    expect(r.counts.found, out).toBe(r.counts.recorded);
    const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
    expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
    // No finding, no row and no approved read is asked for: an agent may take them out.
    expect(r.counts.agentsRead, out).toBeGreaterThan(0);
  }, 600_000);
});
