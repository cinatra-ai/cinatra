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
/** An extract step with these outputs, each by its query. */
const extract = (id, outputs) => node("PluginExtractNode", id, { output_values: outputs });
/** The whole extract steps of the pinned agents that read one approved item. */
const STEPS_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "card-content-row-gate.steps.json");
const STEPS = existsSync(STEPS_FILE) ? JSON.parse(readFileSync(STEPS_FILE, "utf8")).steps : [{ query: "", template: "", answer: "answer" }];
const [STEP] = STEPS;
const REVIEWED = STEP.query;
const review = node("InputMessageNode", "review", { message: "?", metadata: { cinatra: { artifactReview: { targetsInput: "targets" } } } });
const question = node("InputMessageNode", "question", { message: "?" });
const send = (publishRows, publishes = true) => node("ApiNode", "send", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra: { publishes, publishRows } } });
const BODY = [{ label: "Body", input: "body" }];
const TEXTS = [{ kind: "list", label: "Texts", input: "body", columns: [{ label: "Shown", field: "text" }] }];

const ref = (id) => ({ $component_ref: id });
/** What a step has of its own, whether an edge uses it or not: the inputs its texts, its rows and its review name, and the outputs of such a step. */
function ownEnds({ component_type: type, data, template, output_values, metadata }) {
  const texts = JSON.stringify([data, template]);
  const named = [...texts.matchAll(/\{\{\s*(\w+)/g)].map(([, name]) => name);
  const { publishRows, artifactReview } = metadata?.cinatra ?? {};
  const read = texts.includes("references") ? ["contents"] : ["artifactId", "representationRevisionId", "text", "truncated"];
  const outputs = { InputMessageNode: ["answer"], PluginTemplateNode: ["output"], ApiNode: publishRows ? [] : read }[type] ?? [];
  const inputs = [...named, ...(publishRows ?? []).map(({ input }) => input), artifactReview?.targetsInput, type === "PluginExtractNode" ? "text" : undefined];
  return { inputs: inputs.filter(Boolean), outputs: [...outputs, ...Object.keys(output_values ?? {})] };
}
/** A flow of `nodes`; each edge is "from.output > to.input". A step declares what it has of its own and what its edges use. */
function flow(nodes, edges) {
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
const notice = ({ nodes = [], template, query = REVIEWED, outputs = {}, read = readOf(), rows = BODY, publishes = true, edges = [...ADDRESS, SHOWN] } = {}) =>
  flow([review, wrap(template), extract("check", { artifactId: query, ...outputs }), read, ...nodes, send(rows, publishes)], edges);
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
    ["the second row of the step", notice({ rows: [{ label: "To", input: "to" }, ...BODY], edges: [...ADDRESS, "start.to > send.to", SHOWN] })],
    ["an address from an output with a name of its own", notice({ query: OWN_QUERY, outputs: { picked: REVIEWED }, edges: [...TO_CHECK, "check.picked > read.artifactId", SHOWN] })],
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
    ["a step that does not publish", notice({ publishes: false }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that does not say that it publishes", notice({ publishes: null }), { approvedReads: 1, rowsRead: 0 }],
    ["the output of a step that is no request", notice({ read: { ...readOf(), component_type: "PluginTemplateNode" } }), { approvedReads: 0, rowsRead: 1 }],
    ["the answer of another tool", notice({ read: call("read", "example_lookup") }), { approvedReads: 0, rowsRead: 1 }],
    ["the answer of a step that calls another address", notice({ read: { ...readOf(), url: "https://example.invalid/api/agents/passthrough" } }), { approvedReads: 0, rowsRead: 1 }],
    // The tool is the value of the key `tool` at the top of `data`, as the product takes it.
    ["a text that calls another tool and names the read in an argument", notice({ read: readText('{"tool": "example_lookup", "input": {"about": "artifact_content_read", "row": {{ row | tojson }}}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that calls another tool and has a key `tool` in its input", notice({ read: readText('{"tool": "example_lookup", "input": {"tool": "artifact_content_read", "row": {{ row | tojson }}}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with the tool from a template", notice({ read: readText('{"tool": {{ tool | tojson }}, "input": {"about": "artifact_content_read"}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with a part of the tool from a template", notice({ read: readText('{"tool": "artifact_content_read{{ more }}", "input": {{ input | tojson }}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["an object with the tool from a template", notice({ read: call("read", "{{ tool }}") }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that is no JSON with its placeholders filled in", notice({ read: readText('{"tool": "artifact_content_read"{% if input %}, "input": {{ input | tojson }}{% endif %}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["a text with a `}}` inside an expression", notice({ read: readText('{"tool": "artifact_content_read", "input": {{ {"artifactId": id, "at": {"rev": rev}} | tojson }}}') }), { approvedReads: 0, rowsRead: 1 }],
    ["a text that is a single placeholder", notice({ read: readText("{{ payload | tojson }}") }), { approvedReads: 0, rowsRead: 1 }],
    ["a template that mixes the text with a start value", notice({
      nodes: [node("PluginTemplateNode", "mix", { template: "{{ text }} for {{ to }}" })], edges: [...ADDRESS, "read.text > mix.text", "start.destination > mix.to", "mix.output > send.body"],
    }), saw],
  ])("passes: %s", async (_what, oas, seen) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect({ approvedReads: r.counts.approvedReads, rowsRead: r.counts.rowsRead }, text(r)).toEqual(seen);
    expect([...r.found.keys(), ...r.otherForms]).toEqual([]);
  }, 120_000);

  it.each([
    ["with a question that is no review", question],
    ["with a review marker that names no input", { ...question, metadata: { cinatra: { artifactReview: {} } } }],
  ])("passes in an agent without a review of its own, which is not judged: %s", async (_what, asked) => {
    const r = await check(makeRoot({ oas: flow([asked, wrap(), extract("check", { artifactId: REVIEWED }), readOf(), send(BODY)], [...ADDRESS, SHOWN].map((edge) => edge.replace("review.", "question."))) }));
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
    ["an answer to a question that is no review", notice({ nodes: [question], edges: [`question.answer > wrap.${STEP.answer}`, "wrap.output > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["a template with another space", notice({ template: `${STEP.template} ` })],
    ["a template that writes the answer in a way of its own", notice({ template: `{"answer": {{ ${STEP.answer} | tojson }}, "artifactId": {{ ${OTHER} | tojson }}}` })],
    ["a template with a field of its own beside the answer", notice({ template: '{"note{% if artifactId == "draft" %}Draft{% endif %}": 1, ' + STEP.template.slice(1) })],
    ["the query of one step of the list and the template of another", notice({ query: STEPS.at(-1).query })],
    ["the answer in another input that the template names", notice({ edges: [`review.answer > wrap.${OTHER}`, `start.note > wrap.${STEP.answer}`, "wrap.output > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    // The input `text` is filled too, by a start value, so nothing but the input it goes to tells the template from the text of the step.
    ["the answer in another input of the extract step", notice({ edges: [...TO_CHECK.slice(0, -1), "wrap.output > check.other", "start.note > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["the answer without a template", notice({ edges: [...TO_CHECK.slice(0, -1), "wrap.output > check.other", "review.answer > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["another output of the extract step, with a query of its own", notice({ outputs: { other: OWN_QUERY }, edges: [...TO_CHECK, "check.other > read.artifactId", SHOWN] })],
    ["an address that another step gives", notice({ nodes: [node("PluginTemplateNode", "again", { output_values: { artifactId: REVIEWED } })], edges: [...TO_CHECK, "wrap.output > again.text", "again.artifactId > read.artifactId", SHOWN] })],
    ["an address that is written with more than the placeholder", notice({ read: readOf({ artifactId: "{{ artifactId | trim }}" }) })],
    ["an address with a text before the placeholder", notice({ read: readOf({ artifactId: "item-{{ artifactId }}" }) })],
    ["an address with a text behind the placeholder", notice({ read: readOf({ artifactId: "{{ artifactId }}-draft" }) })],
    ["an address that is written out", notice({ read: readOf({ artifactId: "made-up-id" }) })],
    ["data that is written as text", notice({ read: readOf(ONE, true) })],
    ["data that is a text before rendering", notice({ read: { ...readOf(), data: '{"tool": "artifact_content_read", "input": {{ input | tojson }}}' } })],
    ["data that is a text with placeholders inside its texts", notice({ read: readText('{"input": {"artifactId": "{{ row["id"] }}", "note": "a \\"{{ note }}\\"", "rest": {{ rest }}}, "tool": "artifact_content_read"}') })],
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
    for (const data of ['{"tool": "example_lookup", "input": {"about": "artifact_content_read", "row": {{ row | tojson }}}}', '{"tool": {{ tool | tojson }}, "input": {"about": "artifact_content_read"}}']) {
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
    const missing = await check(makeRoot({ oas: notice(), absent: true, required: true }));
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

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const { root, cleanup } = makeFloorRepo({ base: { [LIST]: { note: "base", findings: [] }, [GATE]: "// base\n", ".gitignore": "extensions/\n" }, head: { [LIST]: { note: "head", findings: listed } } });
    try {
      makeRoot({ oas: notice(), list: listed, root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${ITEM} (the base does not hold it)`);
    } finally {
      cleanup();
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
