// red-first-expect: the confirmation card row check does not load
//
// Tests for the confirmation card row check (cinatra#7511). Every case reads a made-up
// pack (`@example-org/...`), committed in its own git repository and pinned in a made-up
// lock; the flows are read with the product's own readers. One test runs the check over
// the real pinned tree (the test of record: this file runs in the root suite, so the
// recorded list is held there).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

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
/** A passthrough step; `asText` writes its data as the text of the same object. */
const call = (id, tool, asText = false, input = { artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}", objectType: "{{ objectType }}" }) => {
  const data = { tool, input };
  return node("ApiNode", id, { url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", http_method: "POST", data: asText ? JSON.stringify(data) : data });
};
/** The read of several items: `references` in place of `artifactId`, with the type they are read as. */
const batch = (references = "{{ references | tojson }}") => call("read", "artifact_content_read", false, { references, objectType: "@example-org/notice-artifact:notice" });
/** An extract step that gives one output by this query. */
const extract = (id, output, query) => node("PluginExtractNode", id, { output_values: { [output]: query } });
const DEFS = 'def answer: [.answer | if type == "string" then (try fromjson catch null) else null end] | .[0]; def ok: answer.approved == true and answer.review.targets[0].artifactId == .artifactId; ';
/** The query the agents write: the reviewed item when the answer approves it. */
const REVIEWED = `${DEFS}if ok then answer.review.targets[0].artifactId else "" end`;
const review = node("InputMessageNode", "review", { message: "?", metadata: { cinatra: { artifactReview: { targetsInput: "targets" } } } });
const question = node("InputMessageNode", "question", { message: "?" });
const model = node("ApiNode", "write", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {} });
const send = (publishRows, publishes = true) => node("ApiNode", "send", { url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: {}, metadata: { cinatra: { publishes, publishRows } } });
const BODY = [{ label: "Body", input: "body" }];
const texts = (field) => [{ kind: "list", label: "Texts", input: "body", columns: [{ label: "Shown", field }] }];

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
/** The review's answer and a start value in one template, the reviewed item's address taken out of it. */
const wrap = node("PluginTemplateNode", "wrap");
const TO_CHECK = ["review.answer > wrap.answer", "start.artifactId > wrap.artifactId", "wrap.output > check.text"];
const ADDRESS = [...TO_CHECK, "check.artifactId > read.artifactId"];
const SHOWN = "read.text > send.body";
/** review > wrap > check > read > send: the read at the approved address, and what its row shows. */
const notice = ({ nodes = [], query = REVIEWED, output = "artifactId", read = call("read", "artifact_content_read"), rows = BODY, publishes = true, edges = [...ADDRESS, SHOWN] } = {}) =>
  flow([review, wrap, extract("check", output, query), read, ...nodes, send(rows, publishes)], edges);
/** The same for a batch: the references of the reviewed items, and a list row of what the read answers. */
const REFERENCES = "answer.review.targets | map({ artifactId, representationRevisionId })";
const several = ({ query = `${DEFS}if ok then ${REFERENCES} else [] end`, read = batch(), field = "text" } = {}) =>
  notice({ output: "references", query, read, rows: texts(field), edges: [...TO_CHECK, "check.references > read.references", "read.contents > send.body"] });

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
async function expectFinding(oas) {
  const r = await check(makeRoot({ oas }));
  expect([...r.found.keys()], text(r)).toEqual([ITEM]);
  expect(r.ok).toBe(false);
  expect(text(r)).toContain(`  + ${ITEM}  the row shows the text of the approved item`);
}
/** A clean flow with this many reads of an approved item and rows: the check saw them and let them pass. */
async function expectClean(oas, { approvedReads, rowsRead }) {
  const r = await check(makeRoot({ oas }));
  expect(r.ok, text(r)).toBe(true);
  expect(r.found.size).toBe(0);
  expect({ approvedReads: r.counts.approvedReads, rowsRead: r.counts.rowsRead }, text(r)).toEqual({ approvedReads, rowsRead });
}

describe("a row that repeats the approved item", () => {
  it.each([
    ["the text in a row without a kind", notice()],
    ["the text in a row of kind text", notice({ rows: [{ kind: "text", ...BODY[0] }] })],
    ["a read whose data is written as text", notice({ read: call("read", "artifact_content_read", true) })],
    ["an extract step that takes the answer itself", notice({ edges: ["review.answer > check.text", "check.artifactId > read.artifactId", SHOWN] })],
    ["a query without a condition", notice({ query: ".answer | fromjson | .review.targets[0].artifactId" })],
    ["a query with a value for no answer", notice({ query: `${DEFS}(answer.review.targets[0].artifactId) // ""` })],
    ["a query that parses the answer in brackets", notice({ query: "(.answer | fromjson).review.targets[0].artifactId" })],
    ["a query that names the parsed answer", notice({ query: "(.answer | fromjson) as $a | $a.review.targets[0].artifactId" })],
    ["a query that names the parsed answer when it is a text", notice({ query: '(if (.answer | type) == "string" then (.answer | try fromjson catch null) else null end) as $a | ($a.review.targets[0].artifactId // "")' })],
    ["a query that parses the answer in a list", notice({ query: '[.answer | if type == "string" then (try fromjson catch null) else null end] | .[0] | .review.targets[0].artifactId' })],
    ["a query over the decided items", notice({ query: `${DEFS}if ok then "" else first(answer.review.artifacts[] | select(.decision == "approved") | .artifactId) end` })],
    ["one of two ways into the row", notice({ edges: [...ADDRESS, "start.body > send.body", SHOWN] })],
    ["the texts of several items in a list row", several()],
    ["the texts of several items that are named one by one", several({ query: `${DEFS}[answer.review.targets[] | { artifactId }]` })],
    ["the texts of items in a written list", notice({
      read: batch([{ artifactId: "{{ artifactId }}", representationRevisionId: "{{ revision }}" }]), rows: texts("text"), edges: [...ADDRESS, "read.contents > send.body"],
    })],
    ["the texts of items in a list written as text", notice({
      read: batch('[{"artifactId": "{{ artifactId }}", "representationRevisionId": "{{ revision }}"}]'), rows: texts("text"), edges: [...ADDRESS, "read.contents > send.body"],
    })],
  ])("is refused: %s", async (_what, oas) => {
    await expectFinding(oas);
  }, 120_000);
});

describe("a row that does not repeat it", () => {
  const saw = { approvedReads: 1, rowsRead: 1 };
  const other = { approvedReads: 0, rowsRead: 1 };
  it.each([
    ["a start value", notice({ edges: [...ADDRESS, "read.text > send.other", "start.destination > send.body"] }), saw],
    ["the address the read answers beside the text", notice({ edges: [...ADDRESS, "read.artifactId > send.body"] }), saw],
    ["a list row without the text", several({ field: "artifactId" }), saw],
    ["a list row over another answer of the read", notice({ rows: texts("text"), edges: [...ADDRESS, "read.notes > send.body"] }), saw],
    ["a row of kind artifacts", notice({ rows: [{ kind: "artifacts", label: "Items", input: "body" }] }), { approvedReads: 1, rowsRead: 0 }],
    ["a step that does not publish", notice({ publishes: false }), { approvedReads: 1, rowsRead: 0 }],
    ["the text of another item, named by a start value", notice({ edges: ["start.id > read.artifactId", SHOWN] }), other],
    ["the text of another item, its type taken from the answer", notice({ edges: [...TO_CHECK, "start.id > read.artifactId", "check.artifactId > read.objectType", SHOWN] }), other],
    ["the text of another item, its revision taken from the answer", notice({ edges: [...TO_CHECK, "start.id > read.artifactId", "check.artifactId > read.revision", SHOWN] }), other],
    ["the texts of other items in a written list, the revision taken from the answer", notice({
      read: batch([{ artifactId: "{{ id }}", representationRevisionId: "{{ revision }}" }]), rows: texts("text"), edges: [...TO_CHECK, "start.id > read.id", "check.artifactId > read.revision", "read.contents > send.body"],
    }), other],
    ["the texts of other items in a list written as text, the revision taken from the answer", notice({
      read: batch('[{"artifactId": "{{ id }}", "representationRevisionId": "{{ revision }}"}]'), rows: texts("text"), edges: [...TO_CHECK, "start.id > read.id", "check.artifactId > read.revision", "read.contents > send.body"],
    }), other],
    ["the text of another item, handed on after the approval", notice({ query: `${DEFS}if ok then .otherId else "" end` }), other],
    ["the text of another item, handed on when the answer names an item", notice({ query: `${DEFS}if answer.review.targets[0].artifactId != "" then .otherId elif answer.review.targets then .artifactId else "" end` }), other],
    ["the text of another item, looked up by the reviewed one", notice({ query: `${DEFS}.posts[] | select(.source == answer.review.targets[0].artifactId) | .artifactId` }), other],
    ["the text of another item, looked up by a name for the reviewed one", notice({ query: `${DEFS}answer.review.targets[0].artifactId as $id | .posts[$id]` }), other],
    ["the text of another item, looked up behind the reviewed one", notice({ query: `${DEFS}. as $in | answer.review.targets[0].artifactId | $in.posts[.]` }), other],
    ["the text of another item, found in a list with the reviewed one", notice({ query: `${DEFS}.posts[] | select(.source | IN(answer.review.targets[].artifactId)) | .artifactId` }), other],
    ["the text of another item, taken at the reviewed one's place", notice({ query: `${DEFS}.posts[answer.review.targets[0].artifactId]` }), other],
    ["the text of another item, named by a person's other answer", notice({ nodes: [question], edges: ["question.answer > check.text", "check.artifactId > read.artifactId", SHOWN] }), other],
    ["the text of an item a model step names", notice({ nodes: [model], edges: ["review.answer > write.answer", "write.id > read.artifactId", SHOWN] }), other],
    ["the answer of another tool", notice({ read: call("read", "example_lookup") }), other],
    ["the answer of a step that calls another address", notice({ read: { ...call("read", "artifact_content_read"), url: "https://example.invalid/read" } }), other],
    ["a template that mixes the text with a start value", notice({
      nodes: [node("PluginTemplateNode", "mix")], edges: [...ADDRESS, "read.text > mix.text", "start.destination > mix.to", "mix.output > send.body"],
    }), saw],
    ["the title a step files with the item", notice({
      nodes: [model, call("file", "artifact_materialize")], edges: [...ADDRESS, "write.title > file.title", "write.title > send.body"],
    }), saw],
  ])("passes: %s", async (_what, oas, seen) => {
    await expectClean(oas, seen);
  }, 120_000);

  it("passes in a reviewed flow that writes no list of data edges, which has none", async () => {
    const oas = notice();
    delete oas.data_flow_connections;
    await expectClean(oas, { approvedReads: 0, rowsRead: 1 });
  }, 120_000);

  it("passes in an agent without a review of its own, which is not judged", async () => {
    const r = await check(makeRoot({ oas: flow([question, extract("check", "artifactId", REVIEWED), call("read", "artifact_content_read"), send(BODY)], ["question.answer > check.text", "check.artifactId > read.artifactId", SHOWN]) }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts).toMatchObject({ agentsRead: 1, agentsJudged: 0, rowsRead: 0 });
  }, 120_000);
});

describe("the list and the packs", () => {
  const listed = [{ item: ITEM, issue: "cinatra#1" }];

  it("a recorded finding passes; a recorded item that is gone fails; an entry without an issue fails", async () => {
    const recorded = await check(makeRoot({ oas: notice(), list: listed }));
    expect(recorded.ok, text(recorded)).toBe(true);
    expect(text(recorded)).toContain(`= ${ITEM}  `);
    const gone = await check(makeRoot({ oas: notice({ rows: [] }), list: listed }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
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
    // Every pinned pack is read (the full tree): reviewed agents, their rows and their reads are there, so a reader that finds none fails.
    if (r.notRead.length === 0) {
      expect(r.counts.agentsJudged, out).toBeGreaterThan(0);
      expect(r.counts.rowsRead, out).toBeGreaterThan(0);
      expect(r.counts.approvedReads, out).toBeGreaterThan(0);
    }
  }, 600_000);
});
