// cinatra#7511, check 1, stage A. Made-up pinned agents except for the test of record.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runCheck } from "../card-content-row-gate.mjs";

const name = "@example-org/notice-agent";
const missing = "@example-org/optional-agent";
const ref = (id) => ({ $component_ref: id });
const node = (id, component_type, extra = {}) => ({ id, component_type, ...extra });
const api = (id, tool) => node(id, "ApiNode", tool ? { data: { tool } } : { url: "/api/llm-bridge" });
const review = node("review", "InputMessageNode", { metadata: { cinatra: { artifactReview: { targetsInput: "targets" } } } });
const person = node("person", "InputMessageNode");
const read = api("read", "artifact_content_read");
const publish = (...publishRows) => ({ ...api("send"), metadata: { cinatra: { publishes: true, publishRows } } });
const edge = (from, to, input, output = "value") => ({
  component_type: "DataFlowEdge", source_node: ref(from), source_output: output, destination_node: ref(to), destination_input: input,
});

function flow(nodes, edges) {
  const all = [node("start", "StartNode"), ...nodes, node("end", "EndNode")];
  return {
    component_type: "Flow",
    nodes: all.map((n) => ref(n.id)),
    $referenced_components: Object.fromEntries(all.map((n) => [n.id, n])),
    data_flow_connections: edges,
  };
}

async function check(oas, absent) {
  const repoRoot = mkdtempSync(join(tmpdir(), "card-content-row-"));
  try {
    const dir = join(repoRoot, "extensions", name.slice(1));
    mkdirSync(join(dir, "cinatra"), { recursive: true });
    const write = (base, file, value) => writeFileSync(join(base, file), JSON.stringify(value));
    write(dir, "package.json", { name, version: "1.0.0", cinatra: { kind: "agent" } });
    write(dir, "cinatra/oas.json", oas);
    const git = (...args) => execFileSync("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
      "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args,
    ], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "pin");
    const required = [{ packageName: name, resolvedSha: git("rev-parse", "HEAD") }];
    const dev = [];
    if (absent) (absent === "required" ? required : dev).push({ packageName: missing, resolvedSha: "a".repeat(40) });
    write(repoRoot, "cinatra-required-extensions.lock.json", { packages: required });
    write(repoRoot, "cinatra-dev-extensions.lock.json", { packages: dev });
    write(repoRoot, "package.json", { cinatra: { devExtensions: Object.fromEntries([...required, ...dev].map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
    return await runCheck({ repoRoot });
  } finally {
    rmSync(repoRoot, { recursive: true, force: true });
  }
}

const text = (result) => result.lines.join("\n");
async function expectRows(oas, expected, absent) {
  const result = await check(oas, absent);
  const out = text(result);
  const rows = Object.entries(expected).map(([key, value]) => ({ item: `${name}: cinatra/oas.json ${key}`, value }));
  const findings = rows.filter((row) => row.value === "CONTENT").map((row) => row.item);
  expect(result.judged, out).toEqual([name]);
  expect(result.rows, out).toEqual(rows);
  expect([...result.found.keys()], out).toEqual(findings);
  expect(result.ok, out).toBe(findings.length === 0);
  expect(out).toContain(`agents judged (1): ${name}`);
  for (const { item, value } of rows) expect(out).toContain(`${item} — ${value}`);
  for (const item of findings) expect(out).toContain(`FAIL — ${item}`);
}

describe("the agent's own confirmation rows", () => {
  it("refuses text from an artifact read and accepts a start value", async () => {
    for (const [source, value] of [["read", "CONTENT"], ["start", "NEUTRAL"]]) {
      await expectRows(flow([review, read, publish({ input: "body" })], [edge(source, "send", "body")]), { "send body": value });
    }
  }, 120_000);

  it("refuses a list of artifact fields and accepts a list typed by a person", async () => {
    for (const [source, value] of [["record", "CONTENT"], ["person", "OTHER"]]) {
      await expectRows(flow([review, api("record", "artifacts_get"), person, publish({ kind: "list", input: "fields" })],
        [edge(source, "send", "fields")]), { "send fields": value });
    }
  });

  it("marks every output of the producer that supplies the file step, except start and input steps", async () => {
    const nodes = [review, person, api("prepare"), api("file", "artifact_materialize"), publish({ input: "title" })];
    const sources = { prepare: "CONTENT", start: "NEUTRAL", person: "OTHER", review: "NEUTRAL" };
    const filing = Object.keys(sources).map((id) => edge(id, "file", id, "document"));
    for (const [id, value] of Object.entries(sources)) {
      await expectRows(flow(nodes, [...filing, edge(id, "send", "title", "heading")]), { "send title": value });
    }
  });

  it("keeps a producer inside a subflow distinct from a step with the same id outside", async () => {
    const child = flow([api("make"), api("file", "artifact_materialize")], [
      edge("make", "file", "document"), edge("make", "end", "fields"),
    ]);
    const nodes = [review, api("make"), node("child", "FlowNode", { subflow: child }), publish({ input: "inner" }, { input: "outer" })];
    await expectRows(flow(nodes, [edge("child", "send", "inner", "fields"), edge("make", "send", "outer")]),
      { "send inner": "CONTENT", "send outer": "OTHER" });
  });

  it("follows a model's inputs and stops at a publishing answer, a tool or an inputless model", async () => {
    const earlier = { ...publish(), id: "earlier" };
    const nodes = [review, read, earlier, api("lookup", "example_lookup"), api("write"), publish({ kind: "text", input: "html" })];
    for (const source of ["read", "earlier", "lookup", null]) {
      const edges = [edge("read", "earlier", "body"), edge("read", "lookup", "body"), edge("write", "send", "html")];
      if (source) edges.push(edge(source, "write", "body"));
      await expectRows(flow(nodes, edges), { "send html": source === "read" ? "CONTENT" : "OTHER" });
    }
  });

  it("follows named ports through reshaping and a referenced subflow with the only review", async () => {
    const child = flow([review, person, node("wrap", "PluginTemplateNode"), node("extract", "PluginExtractNode")], [
      edge("start", "wrap", "text", "raw"), edge("review", "wrap", "answer"), edge("wrap", "extract", "text"),
      edge("extract", "end", "title"), edge("person", "end", "choice"),
    ]);
    for (const port of ["title", "choice"]) {
      const outer = flow([read, node("child", "FlowNode", { subflow: "inner" }), publish({ input: "caption" })],
        [edge("read", "child", "raw"), edge("child", "send", "caption", port)]);
      outer.$referenced_components.inner = child;
      await expectRows(outer, { "send caption": port === "title" ? "CONTENT" : "OTHER" });
    }
  });

  it("takes alternatives across parallel ends and reads publishing rows inside a catch flow", async () => {
    const child = (source) => flow([person, read], [edge(source, "end", "result")]);
    for (const source of ["read", "person"]) {
      const parallel = node("both", "ParallelFlowNode", { subflows: [child("person"), child(source)] });
      const inner = flow([parallel, publish({ input: "body" })], [edge("both", "send", "body", "result")]);
      await expectRows(flow([review, node("guard", "PluginCatchExceptionNode", { flow: inner })], []),
        { "guard/send body": source === "read" ? "CONTENT" : "OTHER" });
    }
  });

  it("ignores artifacts rows and rows on steps that do not publish", async () => {
    const idle = node("idle", "ApiNode", { metadata: { cinatra: { publishes: false, publishRows: [{ input: "body" }] } } });
    await expectRows(flow([review, read, idle, publish({ kind: "artifacts", input: "body" })],
      [edge("read", "send", "body"), edge("read", "idle", "body")]), {});
  });

  it("distinguishes alternatives on one input from mixed inputs, ignoring a cycle", async () => {
    const nodes = [review, read, person, node("wrap", "PluginTemplateNode"), publish({ input: "body" })];
    for (const [port, value] of [["first", "CONTENT"], ["second", "MIXED"]]) {
      await expectRows(flow(nodes, [edge("person", "wrap", "first"), edge("read", "wrap", port),
        edge("wrap", "wrap", "loop"), edge("wrap", "send", "body")]), { "send body": value });
    }
    await expectRows(flow(nodes, [edge("person", "send", "body"), edge("start", "send", "body")]), { "send body": "OTHER" });
  });
});

describe("coverage at the pins", () => {
  const unreviewed = flow([person, read, publish({ input: "body" })], [edge("read", "send", "body")]);

  it("skips an agent without a review and fails if every pack is present and none was judged", async () => {
    const r = await check(unreviewed);
    expect(r.judged).toEqual([]);
    expect(r.rows).toEqual([]);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("no agent was judged");
  });

  it("names absent development packs and allows no reviews, but still refuses content in a present pack", async () => {
    const r = await check(unreviewed, "dev");
    expect(r.ok, text(r)).toBe(true);
    expect(r.notRead).toEqual([missing]);
    expect(text(r)).toContain(missing);
    await expectRows(flow([review, read, publish({ input: "body" })], [edge("read", "send", "body")]), { "send body": "CONTENT" }, "dev");
  });

  it("fails for a missing required pack", async () => {
    const r = await check(unreviewed, "required");
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  });
});

it("no pinned agent with its own review repeats artifact content in a confirmation row", async () => {
  const r = await runCheck();
  const out = text(r);
  console.log(out);
  expect(r.ok, out).toBe(true);
  expect(r.counts.found, out).toBe(0);
  if (!r.notRead.length) expect(r.counts.agentsJudged, out).toBeGreaterThan(0);
}, 600_000);
