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

const node = (component_type, id, beside = {}) => ({ component_type, id, name: id, ...beside });
/** What a read of one item sends. */
const ONE = { artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}", objectType: "{{ objectType }}" };
/** A passthrough step; `asText` writes its data as the text of the same object. */
const call = (id, tool, input = ONE, asText = false) => {
  const data = { tool, input };
  return node("ApiNode", id, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: asText ? JSON.stringify(data) : data });
};
const readOf = (input, asText) => call("read", "artifact_content_read", input, asText);
/** An extract step that gives one output by this query. */
const extract = (id, output, query) => node("PluginExtractNode", id, { output_values: { [output]: query } });
/** The whole queries of the pinned agents that read one approved item. */
const QUERIES_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "card-content-row-gate.queries.json");
const QUERIES = existsSync(QUERIES_FILE) ? JSON.parse(readFileSync(QUERIES_FILE, "utf8")).queries : [""];
const REVIEWED = QUERIES[0];
/** The parts of a query, for others that are written like it. */
const ANSWER = 'def answer: [.answer | if type == "string" then (try fromjson catch null) else null end] | .[0];';
const VERDICT = 'def verdict: if answer.approved == true and answer.review.targets[0].artifactId == .artifactId then "approved" else "not-approved" end;';
const LAST = 'if verdict == "approved" then answer.review.targets[0].artifactId else "" end';
const review = node("InputMessageNode", "review", { message: "?", metadata: { cinatra: { artifactReview: { targetsInput: "targets" } } } });
const question = node("InputMessageNode", "question", { message: "?" });
const send = (publishRows, publishes = true) => node("ApiNode", "send", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra: { publishes, publishRows } } });
const BODY = [{ label: "Body", input: "body" }];
const TEXTS = [{ kind: "list", label: "Texts", input: "body", columns: [{ label: "Shown", field: "text" }] }];

const ref = (id) => ({ $component_ref: id });
/** A flow of `nodes`; each edge is "from.output > to.input". */
function flow(nodes, edges) {
  const all = [node("StartNode", "start"), ...nodes, node("EndNode", "end")];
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
/** The template of the pinned agents: the review's answer as the field `answer`, beside a start value. */
const wrap = (template = '{"answer": {{ answer | tojson | replace("`", "\\u0060") }}, "artifactId": {{ artifactId | tojson }}}') => node("PluginTemplateNode", "wrap", { template });
const TO_CHECK = ["review.answer > wrap.answer", "start.artifactId > wrap.artifactId", "wrap.output > check.text"];
const ADDRESS = [...TO_CHECK, "check.artifactId > read.artifactId"];
const SHOWN = "read.text > send.body";
/** review > wrap > check > read > send: the read at the approved address, and what its row shows. */
const notice = ({ nodes = [], template, query = REVIEWED, read = readOf(), rows = BODY, publishes = true, edges = [...ADDRESS, SHOWN] } = {}) =>
  flow([review, wrap(template), extract("check", "artifactId", query), read, ...nodes, send(rows, publishes)], edges);
/** Two items read at once: `references` in place of `artifactId`, and the list of what the read answers. */
const several = (references, extra = []) =>
  notice({ read: readOf({ references, objectType: "@example-org/notice-artifact:notice" }), rows: TEXTS, edges: [...ADDRESS, ...extra, "read.contents > send.body"] });

function makeRoot({ oas, list = [], absent = false, required = false, root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "card-content-row-"));
  if (!root) roots.push(at);
  const base = join(at, "extensions", NAME.slice(1));
  writeFile(join(base, "package.json"), { name: NAME, version: "1.0.0", cinatra: { kind: "agent" } });
  writeFile(join(base, "cinatra", "oas.json"), oas);
  git(base, "init", "-q");
  git(base, "add", "-A");
  git(base, "commit", "-qm", "pin");
  const pin = [{ packageName: NAME, resolvedSha: git(base, "rev-parse", "HEAD") }];
  if (absent) rmSync(base, { recursive: true, force: true });
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: required ? pin : [] });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: required ? [] : pin });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: { [NAME]: "https://example.invalid/x.git" } } });
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const OTHER_FORM = `  ? ${ITEM}`;

describe("a row that repeats the approved item", () => {
  it.each([
    ["the text in a row without a kind", notice()],
    ["the text in a row of kind text", notice({ rows: [{ kind: "text", ...BODY[0] }] })],
    ...QUERIES.map((query, n) => [`the query ${n + 1} of the list`, notice({ query })]),
    ["a template with another field `answer` inside another object", notice({ template: '{"answer": {{ answer | tojson }}, "audit": {"answer": {{ artifactId | tojson }}, "note": "\\"{{ artifactId | default(\'}}\') }}\\" is the \\"answer\\": 1"}}' })],
    ["a template with braces in a filter behind the answer", notice({ template: '{"answer": {{ answer | tojson | default("{}") }}, "artifactId": {{ artifactId | tojson }}}' })],
    ["a template with white space marks", notice({ template: '{"answer": {{- answer | tojson -}} }' })],
    ["a template with the word if in a text of a filter", notice({ template: '{"answer": {{ answer | tojson | replace("if", \'if\') }}}' })],
    ["a template with braces outside of a text in a filter", notice({ template: '{"answer": {{ answer | tojson | made_up({"a": {}}) }}}' })],
    ["a template that writes the field twice, the answer last", notice({ template: '{"answer": {{ artifactId | tojson }}, "answer": {{ answer | tojson }}}' })],
    ["a template that writes the answer behind another field", notice({ template: '{ "artifactId": {{ artifactId | tojson }}, "answer" : {{ answer|tojson }} }' })],
    ["a template with a condition inside the brackets of a filter", notice({ template: '{"answer": {{ answer | tojson(indent=1) | made_up("a" if artifactId else ["b", ("c")]) | replace(")", \'(\') | trim }}}' })],
    ["a template with a field behind the answer whose name begins alike", notice({ template: '{"answer": {{ answer | tojson }}, "answer{{ suffix }}": {{ artifactId | tojson }}}' })],
    ["a template with an escaped NUL in another field", notice({ template: '{"note": "\\u0000", "answer": {{ answer | tojson }}}' })],
    ["one of two ways into the row", notice({ edges: [...ADDRESS, "start.body > send.body", SHOWN] })],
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
    ["the answer of another tool", notice({ read: call("read", "example_lookup") }), { approvedReads: 0, rowsRead: 1 }],
    ["the answer of a step that calls another address", notice({ read: { ...readOf(), url: "https://example.invalid/read" } }), { approvedReads: 0, rowsRead: 1 }],
    ["a template that mixes the text with a start value", notice({
      nodes: [node("PluginTemplateNode", "mix")], edges: [...ADDRESS, "read.text > mix.text", "start.destination > mix.to", "mix.output > send.body"],
    }), saw],
  ])("passes: %s", async (_what, oas, seen) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect({ approvedReads: r.counts.approvedReads, rowsRead: r.counts.rowsRead }, text(r)).toEqual(seen);
    expect([...r.found.keys(), ...r.otherForms]).toEqual([]);
  }, 120_000);

  it("passes in an agent without a review of its own, which is not judged", async () => {
    const r = await check(makeRoot({ oas: flow([question, wrap(), extract("check", "artifactId", REVIEWED), readOf(), send(BODY)], ["question.answer > wrap.answer", "wrap.output > check.text", "check.artifactId > read.artifactId", SHOWN]) }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts).toMatchObject({ agentsRead: 1, agentsJudged: 0, rowsRead: 0 });
  }, 120_000);
});

// Each of these may show the approved item or another one. This stage cannot tell, so it
// refuses none of them, and says on the run that it did not read them.
describe("a content read in another form", () => {
  const BESIDE = '[{"artifactId": {{ other | tojson }}, "representationRevisionId": {{ revision | tojson }}}]';
  it.each([
    ["an address from a start value", notice({ edges: ["start.id > read.artifactId", SHOWN] })],
    ["the revision alone from the answer", notice({ edges: [...TO_CHECK, "start.id > read.artifactId", "check.artifactId > read.revision", SHOWN] })],
    ["a query that ends in another value", notice({ query: `${ANSWER} ${VERDICT} if verdict == "approved" then .otherId else "" end` })],
    ["a query with a verdict of its own", notice({ query: `${ANSWER} ${VERDICT} ${LAST}` })],
    ["a query with a condition of its own", notice({ query: `${ANSWER} if answer.approved then answer.review.targets[0].artifactId else "" end` })],
    ["a query that parses the answer with another catch", notice({ query: "(.answer | try fromjson catch {}) | .review.targets[0].artifactId" })],
    ["a query with another definition of the answer", notice({ query: `def answer: .answer | fromjson; ${VERDICT} ${LAST}` })],
    ["a query that defines the answer again with a space", notice({ query: REVIEWED.replace("def verdict:", "def answer : .other; def verdict:") })],
    ["a query with another space", notice({ query: ` ${REVIEWED}` })],
    ["a query that defines the answer again", notice({ query: `${ANSWER} def answer: .other; ${VERDICT} ${LAST}` })],
    ["a query that goes on behind the address", notice({ query: `${REVIEWED} | .[0:8]` })],
    ["a query whose last statement is another one", notice({ query: `${ANSWER} ${VERDICT} def id: ${LAST}; .posts[id]` })],
    ["an answer to a question that is no review", notice({ nodes: [question], edges: ["question.answer > wrap.answer", "wrap.output > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["a template that writes another input as the answer", notice({ template: '{"answer": {{ artifactId | tojson }}, "review": {{ answer | tojson }}}' })],
    ["a template that writes the field twice, another input last", notice({ template: '{"answer": {{ answer | tojson }}, "answer": {{ artifactId | tojson }}}' })],
    ["a template that writes the answer inside another object alone", notice({ template: '{"given": {"answer": {{ answer | tojson }}}}' })],
    ["a template that writes the answer in a text", notice({ template: '{"answer": "{{ answer | tojson }}"}' })],
    ["a template that chooses what it writes as the answer", notice({ template: '{"answer": {{ answer | tojson if artifactId else artifactId }}}' })],
    ["a template that chooses behind a filter what it writes as the answer", notice({ template: '{"answer": {{ answer | tojson | trim if artifactId else artifactId | tojson }}}' })],
    ["a template that writes the answer in a field whose name begins alike", notice({ template: '{"answer{{ suffix }}": {{ answer | tojson }}}' })],
    ["a template that writes the answer in a field whose name ends alike", notice({ template: '{"{{ prefix }}answer": {{ answer | tojson }}}' })],
    ...["and artifactId | tojson", "or artifactId | tojson", "~ artifactId", "== artifactId | tojson", "is defined", "[0]", ".made_up", "()[0]", "()()", "| 1"].map((more) =>
      [`a template that writes more than filters behind the answer: ${more}`, notice({ template: `{"answer": {{ answer | tojson | trim${more.startsWith("(") || more.startsWith("[") || more.startsWith(".") ? "" : " "}${more} }}}` })]),
    ["a template that filters the answer before it is written as JSON", notice({ template: '{"answer": {{ answer | made_up | tojson }}}' })],
    ["a template with an escaped NUL and a number as the answer", notice({ template: '{"answer": "\\u00000", "review": {{ answer | tojson }}}' })],
    ["a template with an escaped NUL and a number that no placeholder has", notice({ template: '{"answer": "\\u00007", "review": {{ answer | tojson }}}' })],
    ["a template with a number behind a placeholder in a text as the answer", notice({ template: '{"answer": "{{ answer | tojson }}0"}' })],
    ["a template that writes no JSON", notice({ template: '{% if answer %}{"answer": {{ answer | tojson }}}{% endif %}' })],
    ["a template that writes a list", notice({ template: '[{{ answer | tojson }}]' })],
    ["a template that does not end", notice({ template: '{"answer": {{ answer | tojson' })],
    ["the answer in another input of the extract step", notice({ edges: [...TO_CHECK.slice(0, 2), "wrap.output > check.other", "check.artifactId > read.artifactId", SHOWN] })],
    ["the answer without a template", notice({ edges: ["review.answer > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["another output of the extract step", notice({ edges: [...TO_CHECK, "check.other > read.artifactId", SHOWN] })],
    ["an address that another step gives", notice({ nodes: [node("PluginTemplateNode", "again", { output_values: { artifactId: REVIEWED } })], edges: [...TO_CHECK, "wrap.output > again.text", "again.artifactId > read.artifactId", SHOWN] })],
    ["an address that is written with more than the placeholder", notice({ read: readOf({ artifactId: "{{ artifactId | trim }}" }) })],
    ["an address that is written out", notice({ read: readOf({ artifactId: "made-up-id" }) })],
    ["data that is written as text", notice({ read: readOf(ONE, true) })],
    ["data that is a text before rendering", notice({ read: { ...readOf(), data: '{"tool": "artifact_content_read", "input": {{ input | tojson }}}' } })],
    ["a batch of the reviewed items", several("{{ artifactId | tojson }}")],
    ["a batch in a written list", several([{ artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}" }])],
    ["a batch of another item as text, its revision from the answer", several(BESIDE, ["start.id > read.other", "check.artifactId > read.revision"])],
    ["a batch beside an address", notice({ read: readOf({ ...ONE, references: "{{ references }}" }) })],
    ["a list row over the text of the approved item", notice({ rows: TEXTS }), 1],
  ])("is named and not judged: %s", async (_what, oas, approvedReads = 0) => {
    const r = await check(makeRoot({ oas }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.otherForms, text(r)).toEqual([ITEM]);
    expect(text(r)).toContain("not read in this stage (");
    expect(r.lines).toContain(OTHER_FORM);
    expect(r.counts).toMatchObject({ found: 0, approvedReads, rowsRead: 1 });
  }, 120_000);
});

it("reads a long chain of filters on lines of their own, with a choice behind it, at once", async () => {
  const root = makeRoot({ oas: notice({ template: `{"answer": {{ answer | tojson${"\n        | trim".repeat(9)} if artifactId else artifactId }}}` }) });
  await check(root); // loads the product's readers
  const start = Date.now();
  expect((await check(root)).otherForms).toEqual([ITEM]);
  expect(Date.now() - start).toBeLessThan(10_000);
}, 600_000);

describe("the list and the packs", () => {
  const listed = [{ item: ITEM, issue: "cinatra#1" }];

  it("a recorded finding passes; a recorded item that is gone fails, and one in a form that is not read stays; an entry without an issue fails", async () => {
    const recorded = await check(makeRoot({ oas: notice(), list: listed }));
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toContain(`= ${ITEM}  `);
    const gone = await check(makeRoot({ oas: notice({ rows: [] }), list: listed }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    const otherForm = await check(makeRoot({ oas: notice({ query: `${ANSWER} ${VERDICT} ${LAST}` }), list: listed }));
    expect(otherForm.ok, text(otherForm)).toBe(true);
    expect(otherForm.lines).toContain(OTHER_FORM);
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
    // Every pinned pack is read (the full tree): reviewed agents and their rows are there, so a reader that finds none fails.
    // No number of approved reads is asked for: an agent may change its query, and is then only named.
    if (r.notRead.length === 0) {
      expect(r.counts.agentsJudged, out).toBeGreaterThan(0);
      expect(r.counts.rowsRead, out).toBeGreaterThan(0);
    }
  }, 600_000);
});
