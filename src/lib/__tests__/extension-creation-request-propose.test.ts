// cinatra#6304 — a member proposes an artifact type (with its display
// component) or a skill package (with its scripts) from the chat. The proposal
// carries every file of the package, is checked at propose time against the
// kind's manifest rules (the readers the install road runs), and is stored as a
// proposal only: nothing is written to the live source tree or the registry.
//
// The tools run as the chat reaches them: through the core delegated chat
// surface (the names must be admitted there) and with the actor envelope the
// tool server builds for a delegated chat member. The file check is the real
// one; the store is an in-memory stand-in for the Postgres store.
//
// The modules this issue adds are loaded inside the tests, so this file loads
// on a tree without them and fails there by assertion.

import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { coreDelegatedChatAdmittedNames } from "@cinatra-ai/mcp-server/core-delegated-chat-surface";
import { manifestRuleValues } from "@/lib/extension-kind-role-install-gate";

// The live authoring tools (every `*_source_write` and `*_source_publish`) live
// in this handler map. A proposal must never reach it.
const liveTools = vi.hoisted(() => ({ created: 0 }));
vi.mock("../../../packages/agents/src/mcp/handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => {
    liveTools.created += 1;
    return {};
  },
  createAgentsPrimitiveHandlers: () => ({}),
}));

// The Postgres store's queries are recorded, not run, so their scoping can be read.
// A test may give the rows a query answers (`respond`); otherwise it answers none.
const sql = vi.hoisted(() => ({
  calls: [] as { text: string; values: unknown[] }[],
  respond: null as null | ((text: string, values: unknown[]) => unknown[] | undefined),
}));
vi.mock("@/lib/db/pooled", () => ({
  getPooledDb: () => ({
    query: async (text: string, values: unknown[]) => {
      sql.calls.push({ text, values });
      return { rows: sql.respond?.(text, values) ?? [] };
    },
  }),
}));

// The registry's other registrations (published agents as tools, discovery) are not under test here.
vi.mock("../../../packages/agents/src/mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => {} }));
vi.mock("../../../packages/agents/src/mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => {} }));

type File = { path: string; content: string };
type Row = Record<string, unknown> & { id: string; orgId: string; authorId: string; kind: string; status: string; files: File[] };
type Handler = (req: { primitiveName: string; input: unknown; actor: Record<string, unknown>; mode: string }) => Promise<unknown>;

const NAMES = ["artifact", "skill"].flatMap((k) => ["propose", "edit", "list", "get"].map((v) => `${k}_creation_request_${v}`));

let rows: Row[];
/** Runs in the stand-in store right before a write (another call writing meanwhile). */
let beforeWrite: (() => void) | null;
let handlers: Record<string, Handler>;

/** A delegated chat member, as the tool server's actor envelope carries one. */
const member = (userId = "user-member") => ({ actorType: "model", source: "agent", userId, orgId: "org-example", orgRole: "member", delegatedRestricted: true });

const call = async (name: string, input: unknown, actor: Record<string, unknown> = member()) => {
  const handler = handlers[name];
  expect(handler, `the tool ${name}`).toBeTypeOf("function");
  return (await handler!({ primitiveName: name, input, actor, mode: "agentic" })) as Record<string, unknown>;
};

const proposalDirs = () => readdirSync(tmpdir()).filter((d) => d.startsWith("cinatra-proposal-"));

function artifactFiles(): File[] {
  const ui = {
    abiVersion: manifestRuleValues().artifactUiAbiVersion,
    sdkAbiRange: "^2",
    renderers: { detail: { entry: "./dist/detail.js", propsApiVersion: 1 } },
  };
  return [
    {
      path: "package.json",
      content: JSON.stringify({ name: "@example/made-up-note-artifact", version: "0.1.0", cinatra: { kind: "artifact", artifact: { accepts: { dashboard: true }, ui } } }, null, 2),
    },
    { path: "src/detail.tsx", content: "export default function Detail(props: { title?: string }) {\n  return <article>{props.title}</article>;\n}\n" },
    { path: "dist/detail.js", content: "export default function Detail(props) {\n  return props.title ?? null;\n}\n" },
  ];
}

function skillFiles(): File[] {
  return [
    { path: "package.json", content: JSON.stringify({ name: "@example/made-up-count-skill", version: "0.1.0", cinatra: { kind: "skill" } }, null, 2) },
    {
      path: "skills/made-up-count/SKILL.md",
      content:
        "---\nname: made-up-count\ndescription: Use when the task is to count the words of a text.\n---\n\n" +
        "Run [the counter](scripts/count.py) on the text and report the number.\n",
    },
    { path: "skills/made-up-count/scripts/count.py", content: "import sys\nprint(len(sys.stdin.read().split()))\n" },
  ];
}

async function loadHandlers(): Promise<Record<string, Handler>> {
  type Mod = { createExtensionCreationRequestHandlers?: (deps: unknown) => Record<string, Handler> };
  let mod: Mod | null = null;
  try {
    mod = (await import("../../../packages/agents/src/mcp/extension-creation-request-handlers")) as unknown as Mod;
  } catch {
    mod = null;
  }
  expect(mod?.createExtensionCreationRequestHandlers, "the proposal tools of artifact types and skill packages").toBeTypeOf("function");
  type Limits = { perAuthor: number; perOrganization: number };
  const countOpen = async (q: { orgId: string; kind: string; authorId?: string }) =>
    rows.filter((r) => r.orgId === q.orgId && r.kind === q.kind && r.status === "proposed" && (!q.authorId || r.authorId === q.authorId)).length;
  // As the Postgres store: the write that opens a proposal counts in the same step.
  const underLimits = async (q: { orgId: string; kind: string; authorId: string; limits: Limits }) =>
    (await countOpen(q)) < q.limits.perAuthor && (await countOpen({ orgId: q.orgId, kind: q.kind })) < q.limits.perOrganization;
  const store = {
    create: async (input: Row & { limits: Limits }) => {
      beforeWrite?.();
      if (!(await underLimits(input))) return null;
      const { limits: _limits, ...rest } = input;
      const row = { ...rest, id: `req-${rows.length + 1}`, status: "proposed" } as Row;
      rows.push(row);
      return row;
    },
    countOpen,
    readById: async (id: string, orgId: string, kind: string) => rows.find((r) => r.id === id && r.orgId === orgId && r.kind === kind) ?? null,
    list: async (q: { orgId: string; kind: string; authorId?: string; limit: number; offset: number }) => {
      const all = rows.filter((r) => r.orgId === q.orgId && r.kind === q.kind && (!q.authorId || r.authorId === q.authorId)).reverse();
      return { rows: all.slice(q.offset, q.offset + q.limit), total: all.length };
    },
    editRejected: async (input: Row & { limits: Limits }) => {
      const row = rows.find((r) => r.id === input.id && r.status === "rejected" && r.authorId === input.authorId);
      if (!row || !(await underLimits(input))) return null;
      Object.assign(row, { files: input.files, status: "proposed" });
      return row;
    },
  };
  return mod!.createExtensionCreationRequestHandlers!({ store });
}

beforeEach(() => {
  sql.respond = null;
  beforeWrite = null;
  rows = [];
  handlers = {};
  liveTools.created = 0;
});

describe("cinatra#6304 — proposing an artifact type or a skill package from the chat", () => {
  it("a member proposes an artifact type with a display component and a skill package with a script; both are stored as proposals and nothing is published", async () => {
    const admitted = coreDelegatedChatAdmittedNames();
    expect(NAMES.filter((n) => !admitted.includes(n)), "proposal tools the chat cannot reach").toEqual([]);
    handlers = await loadHandlers();
    const before = proposalDirs();

    const artifact = await call("artifact_creation_request_propose", { files: artifactFiles() });
    const skill = await call("skill_creation_request_propose", { files: skillFiles() });

    expect(artifact.error, JSON.stringify(artifact.refusals)).toBeUndefined();
    expect(skill.error, JSON.stringify(skill.refusals)).toBeUndefined();
    expect(rows.map((r) => [r.kind, r.status, r.authorId, r.packageName, r.packageVersion])).toEqual([
      ["artifact", "proposed", "user-member", "@example/made-up-note-artifact", "0.1.0"],
      ["skill", "proposed", "user-member", "@example/made-up-count-skill", "0.1.0"],
    ]);
    // Every file of each package is stored with the proposal, the code included.
    expect(rows[0]!.files).toEqual(artifactFiles());
    expect(rows[1]!.files).toEqual(skillFiles());
    // Nothing is published: the live authoring tools are never reached, and the
    // folder the rules read the files from is gone again.
    expect(liveTools.created).toBe(0);
    expect(proposalDirs()).toEqual(before);
  });

  it("a proposal with a file the kind does not allow, or an unsafe file set, is refused with the rule named and nothing is stored", async () => {
    handlers = await loadHandlers();
    const refusal = async (name: string, files: File[]) => {
      const answer = await call(name, { files });
      expect(answer.code, JSON.stringify(answer)).toBe("proposal_refused");
      return (answer.refusals as { rule: string }[]).map((r) => r.rule);
    };

    // The kind's manifest rules: a skill package keeps no screen file; an artifact type ships no skill.
    expect(await refusal("skill_creation_request_propose", [...skillFiles(), { path: "src/panel.tsx", content: "export default null;\n" }])).toContain(
      "roles.screen-file-in-skill-or-workflow",
    );
    expect(
      await refusal("artifact_creation_request_propose", [...artifactFiles(), { path: "skills/made-up-note/SKILL.md", content: "---\nname: made-up-note\ndescription: Use when notes are read.\n---\n\nRead.\n" }]),
    ).toContain("skill-packaging.skill-md-in-non-skill-package");
    // The tool's kind and the manifest's kind agree.
    expect(await refusal("artifact_creation_request_propose", skillFiles())).toEqual(["proposal.kind-mismatch"]);

    // The payload rules.
    const one = (path: string, content = "x") => [...skillFiles(), { path, content }];
    expect(await refusal("skill_creation_request_propose", one("../outside.txt"))).toEqual(["proposal.path-traversal"]);
    expect(await refusal("skill_creation_request_propose", one("/etc/made-up"))).toEqual(["proposal.path-absolute"]);
    expect(await refusal("skill_creation_request_propose", one("skills/made-up-count/SKILL.md"))).toEqual(["proposal.path-duplicate"]);
    expect(await refusal("skill_creation_request_propose", one("node_modules/x/index.js"))).toEqual(["proposal.path-invalid"]);
    expect(await refusal("skill_creation_request_propose", one("big.txt", "x".repeat(256 * 1024 + 1)))).toEqual(["proposal.file-size"]);
    const many = Array.from({ length: 100 }, (_, i) => ({ path: `notes/n${i}.txt`, content: "x" }));
    expect(await refusal("skill_creation_request_propose", [...skillFiles(), ...many])).toEqual(["proposal.files-count"]);
    expect(await refusal("skill_creation_request_propose", skillFiles().slice(1))).toEqual(["proposal.package-json-missing"]);

    expect(rows).toEqual([]);
    expect(liveTools.created).toBe(0);
  });

  it("list and get answer a member with their own proposals; only a rejected proposal is edited, by its author", async () => {
    handlers = await loadHandlers();
    await call("skill_creation_request_propose", { files: skillFiles() });
    await call("skill_creation_request_propose", { files: skillFiles() }, member("user-other"));
    const id = rows[0]!.id;

    const mine = await call("skill_creation_request_list", {});
    expect((mine.items as { id: string; filePaths: string[] }[]).map((r) => [r.id, r.filePaths.length])).toEqual([[id, 3]]);
    expect((await call("skill_creation_request_get", { id: rows[1]!.id })).error).toBe("forbidden — not your request");
    expect((await call("artifact_creation_request_get", { id })).error).toMatch(/not found/);

    const edited = [...skillFiles(), { path: "skills/made-up-count/references/notes.md", content: "Notes.\n" }];
    expect((await call("skill_creation_request_edit", { id, files: edited })).error).toMatch(/only a rejected request/);
    rows[0]!.status = "rejected";
    expect((await call("skill_creation_request_edit", { id, files: edited }, member("user-other"))).error).toMatch(/original author/);
    const answer = await call("skill_creation_request_edit", { id, files: edited });
    expect(answer.error).toBeUndefined();
    expect([rows[0]!.status, rows[0]!.files.length]).toEqual(["proposed", 4]);
  });
});

describe("cinatra#6304 — the file set of a proposal is untrusted input (security review of #6383)", () => {
  const refusal = async (name: string, files: File[]) => {
    const answer = await call(name, { files });
    expect(answer.code, JSON.stringify(answer).slice(0, 400)).toBe("proposal_refused");
    return (answer.refusals as { rule: string }[]).map((r) => r.rule);
  };
  const plus = (...more: File[]) => [...skillFiles(), ...more];

  it("refuses an npm or package-manager configuration file at any depth and in any case, before anything is written; .npmignore stays allowed", async () => {
    handlers = await loadHandlers();
    const before = proposalDirs();
    for (const p of [".npmrc", ".NPMRC", "skills/made-up-count/.npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", "pnpm-workspace.yaml", "bunfig.toml"]) {
      expect(await refusal("skill_creation_request_propose", plus({ path: p, content: "registry=https://registry.example.invalid/\n" })), p).toEqual([
        "proposal.package-manager-config",
      ]);
    }
    // The logo case the review names: a declared logo would make the manifest rules run npm in the folder.
    const logo = artifactFiles();
    const pkg = JSON.parse(logo[0]!.content);
    pkg.cinatra.logo = "./logo.svg";
    logo[0] = { path: "package.json", content: JSON.stringify(pkg) };
    expect(
      await refusal("artifact_creation_request_propose", [
        ...logo,
        { path: "logo.svg", content: "<svg xmlns='http://www.w3.org/2000/svg'/>" },
        { path: ".npmrc", content: "registry=https://registry.example.invalid/\n//registry.example.invalid/:_authToken=${SECRET}\n" },
      ]),
    ).toEqual(["proposal.package-manager-config"]);
    expect(proposalDirs()).toEqual(before);
    const ok = await call("skill_creation_request_propose", { files: plus({ path: ".npmignore", content: "*.log\n" }) });
    expect(ok.error, JSON.stringify(ok.refusals)).toBeUndefined();
  });

  it("refuses .git and node_modules segments in any case, a file that is also a folder, a segment over 255 bytes, and unstorable text", async () => {
    handlers = await loadHandlers();
    expect(await refusal("skill_creation_request_propose", plus({ path: ".GIT/config", content: "x" }))).toEqual(["proposal.path-invalid"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "lib/Node_Modules/x.js", content: "x" }))).toEqual(["proposal.path-invalid"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "notes", content: "x" }, { path: "notes/a.md", content: "x" }))).toEqual(["proposal.path-conflict"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: `notes/${"é".repeat(130)}.md`, content: "x" }))).toEqual(["proposal.path-invalid"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "notes/nul.md", content: "a\u0000b" }))).toEqual(["proposal.content-invalid"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "notes/half.md", content: "a\ud800b" }))).toEqual(["proposal.content-invalid"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "notes/tab\tname.md", content: "x" }))).toEqual(["proposal.path-invalid"]);
    // Every control character: DELETE and the C1 controls too.
    for (const c of ["\u007f", "\u0080", "\u0085", "\u009b", "\u009f"]) {
      expect(await refusal("skill_creation_request_propose", plus({ path: `notes/a${c}b.md`, content: "x" })), JSON.stringify(c)).toEqual(["proposal.path-invalid"]);
    }
    expect(rows).toEqual([]);
  });

  it("counts bytes, not characters; bounds the total; folds case for duplicates", async () => {
    handlers = await loadHandlers();
    // 90,000 characters of three bytes each: under the limit in characters, over it in bytes.
    expect(await refusal("skill_creation_request_propose", plus({ path: "notes/wide.md", content: "€".repeat(90_000) }))).toEqual(["proposal.file-size"]);
    const big = Array.from({ length: 9 }, (_, i) => ({ path: `notes/big${i}.md`, content: "x".repeat(250 * 1024) }));
    expect(await refusal("skill_creation_request_propose", plus(...big))).toEqual(["proposal.files-total-size"]);
    expect(await refusal("skill_creation_request_propose", plus({ path: "Package.json", content: "{}" }))).toEqual(["proposal.path-duplicate"]);
  });

  it("returns a bounded list of refusals", async () => {
    handlers = await loadHandlers();
    const bad = Array.from({ length: 60 }, (_, i) => ({ path: `../out${i}.md`, content: "x" }));
    const rules = await refusal("skill_creation_request_propose", plus(...bad));
    expect(rules).toHaveLength(21);
    expect(rules.at(-1)).toBe("proposal.refusals-truncated");
  });

  it("names a code file the rules cannot parse instead of failing", async () => {
    handlers = await loadHandlers();
    const before = proposalDirs();
    expect(await refusal("skill_creation_request_propose", plus({ path: "skills/made-up-count/scripts/count.mjs", content: "export const = ;\n" }))).toEqual([
      "proposal.code-unreadable",
    ]);
    expect(proposalDirs()).toEqual(before);
  });

  it("get and edit find nothing of another organization; edit refuses another author", async () => {
    handlers = await loadHandlers();
    await call("skill_creation_request_propose", { files: skillFiles() });
    const id = rows[0]!.id;
    rows[0]!.status = "rejected";
    const foreign = { ...member(), orgId: "org-other" };
    expect((await call("skill_creation_request_get", { id }, foreign)).error).toMatch(/not found/);
    expect((await call("skill_creation_request_edit", { id, files: skillFiles() }, foreign)).error).toMatch(/not found/);
    expect((await call("skill_creation_request_get", { id }, { ...foreign, platformRole: "platform_admin" })).error).toMatch(/not found/);
    expect((await call("skill_creation_request_edit", { id, files: skillFiles() }, member("user-other"))).error).toMatch(/original author/);
  });

  it("the Postgres store scopes every read and the edit by organization, kind and (for the edit) author and the rejected status", async () => {
    sql.calls = [];
    type Store = Record<string, (...a: unknown[]) => Promise<unknown>>;
    let store: Store | null = null;
    try {
      store = (await import("@/lib/extension-creation-request-store")) as unknown as Store;
    } catch {
      store = null;
    }
    expect(store?.readExtensionCreationRequestById, "the proposal store").toBeTypeOf("function");
    const limits = { perAuthor: 5, perOrganization: 25 };
    await store!.readExtensionCreationRequestById!("req-1", "org-example", "skill");
    await store!.listExtensionCreationRequests!({ orgId: "org-example", kind: "artifact", authorId: "user-member", limit: 20, offset: 40 });
    await store!.editRejectedExtensionCreationRequest!({
      id: "req-1", orgId: "org-example", kind: "skill", authorId: "user-member", packageName: "@example/x", packageVersion: "0.1.0", files: [], limits,
    });
    const [read, list, listCount, edit] = sql.calls;
    expect(read!.text).toMatch(/WHERE id = \$1 AND org_id = \$2 AND kind = \$3$/);
    expect(read!.values).toEqual(["req-1", "org-example", "skill"]);
    expect(list!.text).toMatch(/WHERE org_id = \$1 AND kind = \$2 AND author_id = \$3 /);
    expect(list!.values.slice(0, 3)).toEqual(["org-example", "artifact", "user-member"]);
    // A page and the total, so every row stays reachable.
    expect(list!.text).toMatch(/ORDER BY created_at DESC, id DESC LIMIT \$4 OFFSET \$5$/);
    expect(list!.values.slice(3)).toEqual([20, 40]);
    expect(listCount!.text).toMatch(/^SELECT count\(\*\) AS count FROM .* WHERE org_id = \$1 AND kind = \$2 AND author_id = \$3$/);
    expect(edit!.text).toMatch(/WHERE id = \$1 AND org_id = \$2 AND kind = \$3 AND author_id = \$4 AND status = 'rejected'/);
    expect(edit!.values.slice(0, 4)).toEqual(["req-1", "org-example", "skill", "user-member"]);
    // Reopening counts the open proposals of the author and of the organization in the same statement.
    expect(edit!.text).toMatch(/AND author_id = \$4 AND status = 'proposed'\) < \$10\s+AND \(SELECT count\(\*\) FROM .* WHERE org_id = \$2 AND kind = \$3 AND status = 'proposed'\) < \$11/);
    expect(edit!.values.slice(9)).toEqual([5, 25]);
  });

  it("the Postgres store writes a new proposal only under the open limits, counted in the same statement", async () => {
    sql.calls = [];
    const store = (await import("@/lib/extension-creation-request-store")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    expect(store.countOpenExtensionCreationRequests, "the open count").toBeTypeOf("function");
    const created = await store.createExtensionCreationRequest!({
      orgId: "org-example", authorId: "user-member", kind: "skill", packageName: "@example/x", packageVersion: "0.1.0", files: [],
      limits: { perAuthor: 5, perOrganization: 25 },
    });
    // The recording pool returns no row: the limit held, nothing was written.
    expect(created).toBeNull();
    await store.countOpenExtensionCreationRequests!({ orgId: "org-example", kind: "skill", authorId: "user-member" });
    const [insert, count] = sql.calls;
    expect(insert!.text).toMatch(/^INSERT INTO .*\nSELECT /);
    expect(insert!.text).toMatch(/WHERE org_id = \$2 AND kind = \$4 AND author_id = \$3 AND status = 'proposed'\) < \$10/);
    expect(insert!.text).toMatch(/WHERE org_id = \$2 AND kind = \$4 AND status = 'proposed'\) < \$11/);
    expect(insert!.values.slice(1, 4)).toEqual(["org-example", "user-member", "skill"]);
    expect(insert!.values.slice(9)).toEqual([5, 25]);
    expect(count!.text).toMatch(/WHERE org_id = \$1 AND kind = \$2 AND author_id = \$3 AND status = 'proposed'$/);
    expect(count!.values).toEqual(["org-example", "skill", "user-member"]);
  });
});

describe("cinatra#6304 — the proposed package.json cannot make npm read outside the folder (second security review of #6383)", () => {
  const refusal = async (name: string, files: File[]) => {
    const answer = await call(name, { files });
    expect(answer.code, JSON.stringify(answer).slice(0, 400)).toBe("proposal_refused");
    return (answer.refusals as { rule: string }[]).map((r) => r.rule);
  };
  /** The skill package with its package.json changed by `edit`. */
  const skillWith = (edit: (pkg: Record<string, unknown>) => void, ...more: File[]) => {
    const files = skillFiles();
    const pkg = JSON.parse(files[0]!.content) as Record<string, unknown>;
    edit(pkg);
    files[0] = { path: "package.json", content: JSON.stringify(pkg) };
    return [...files, ...more];
  };

  it("refuses workspaces, bundleDependencies and bundledDependencies before anything is written", async () => {
    handlers = await loadHandlers();
    const before = proposalDirs();
    for (const [key, value] of [
      ["workspaces", ["../../**"]],
      ["workspaces", { packages: ["packages/*"] }],
      ["bundleDependencies", ["made-up-dep"]],
      ["bundleDependencies", true],
      ["bundledDependencies", ["made-up-dep"]],
    ] as const) {
      expect(await refusal("skill_creation_request_propose", skillWith((p) => { p[key] = value; })), `${key}`).toEqual(["proposal.package-json-field"]);
    }
    expect(proposalDirs()).toEqual(before);
    expect(rows).toEqual([]);
  });

  it("refuses an absolute path or `..` in files, main, browser, bin, man and directories", async () => {
    handlers = await loadHandlers();
    const cases: [string, unknown][] = [
      ["files", ["../../etc"]],
      ["files", ["!../outside"]],
      ["files", ["/srv/x"]],
      ["main", "../index.js"],
      ["browser", "/abs.js"],
      ["bin", { tool: "../../bin/tool" }],
      ["man", ["../man.1"]],
      ["directories", { bin: "../.." }],
      ["files", ["C:/x"]],
    ];
    for (const [key, value] of cases) {
      expect(await refusal("skill_creation_request_propose", skillWith((p) => { p[key] = value; })), `${key} ${JSON.stringify(value)}`).toEqual([
        "proposal.package-json-path",
      ]);
    }
    // Package-relative paths stay allowed.
    const ok = await call("skill_creation_request_propose", { files: skillWith((p) => { p.files = ["skills", "./skills/made-up-count"]; }) });
    expect(ok.error, JSON.stringify(ok.refusals)).toBeUndefined();
  });

  it("validates name and version, a NUL written as a JSON escape included", async () => {
    handlers = await loadHandlers();
    for (const name of ["@example/made-up\u0000skill", "../made-up", "Made-Up", "@example/" + "a".repeat(220)]) {
      expect(await refusal("skill_creation_request_propose", skillWith((p) => { p.name = name; })), name.slice(0, 30)).toContain("proposal.package-name-invalid");
    }
    // The agent road's rule, semver.valid(version) === version: no leading zero, no `v`, no `=`.
    for (const version of ["0.1.0\u0000", "^1.0.0", "latest", "1.0.0-" + "a".repeat(70), "01.0.0", "1.01.0", "1.0.0-01", "v" + "1.0.0", "=1.0.0"]) {
      expect(await refusal("skill_creation_request_propose", skillWith((p) => { p.version = version; })), version.slice(0, 20)).toEqual(["proposal.package-version-invalid"]);
    }
    expect(rows).toEqual([]);
  });

  it("refuses JSON nested deeper than the bound, and lockfiles, with a name", async () => {
    handlers = await loadHandlers();
    const deep = "[".repeat(5000) + "]".repeat(5000);
    expect(await refusal("skill_creation_request_propose", [...skillFiles(), { path: "cinatra/deep.json", content: deep }])).toEqual(["proposal.nesting-too-deep"]);
    const deepPkg = skillWith((p) => { p.made_up = JSON.parse("[".repeat(80) + "]".repeat(80)); });
    expect(await refusal("skill_creation_request_propose", deepPkg)).toEqual(["proposal.nesting-too-deep"]);
    for (const lock of ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb"]) {
      expect(await refusal("skill_creation_request_propose", [...skillFiles(), { path: lock, content: "{}" }]), lock).toEqual(["proposal.package-manager-config"]);
    }
  });

  it("refuses path segments a Windows disk would rewrite", async () => {
    handlers = await loadHandlers();
    for (const p of ["notes/.npmrc.", "notes/x ", "notes/a:b.md"]) {
      expect(await refusal("skill_creation_request_propose", [...skillFiles(), { path: p, content: "x" }]), p).toEqual(["proposal.path-invalid"]);
    }
  });
});

describe("cinatra#6304 — the proposals are bounded and the list pages (first review of #6501)", () => {
  /** A stored proposal of `kind`, written straight into the stand-in store. */
  const seed = (n: number, over: Partial<Row>) => {
    for (let i = 0; i < n; i++) {
      rows.push({ id: `seed-${rows.length + 1}`, orgId: "org-example", authorId: "user-member", kind: "skill", status: "proposed", files: skillFiles(), ...over });
    }
  };

  it("an author has at most 5 open proposals of a kind, an administrator included; a decision frees a slot", async () => {
    handlers = await loadHandlers();
    for (let i = 0; i < 5; i++) {
      const ok = await call("skill_creation_request_propose", { files: skillFiles() });
      expect(ok.error, JSON.stringify(ok)).toBeUndefined();
    }
    const over = await call("skill_creation_request_propose", { files: skillFiles() });
    expect([over.code, over.limit, over.max]).toEqual(["extension_creation_limit_reached", "maxOpenProposalsPerAuthor", 5]);
    expect(rows).toHaveLength(5);
    // The other kind is its own count.
    expect((await call("artifact_creation_request_propose", { files: artifactFiles() })).error).toBeUndefined();
    // An administrator is bound the same way.
    seed(5, { authorId: "user-admin" });
    const admin = { ...member("user-admin"), platformRole: "platform_admin" };
    expect((await call("skill_creation_request_propose", { files: skillFiles() }, admin)).limit).toBe("maxOpenProposalsPerAuthor");
    // A decision on an open proposal frees its slot.
    rows[0]!.status = "rejected";
    expect((await call("skill_creation_request_propose", { files: skillFiles() })).error).toBeUndefined();
  });

  it("an organization has at most 25 open proposals of a kind", async () => {
    handlers = await loadHandlers();
    for (let a = 0; a < 5; a++) seed(5, { authorId: `user-${a}` });
    const over = await call("skill_creation_request_propose", { files: skillFiles() });
    expect([over.code, over.limit, over.max]).toEqual(["extension_creation_limit_reached", "maxOpenProposalsPerOrganization", 25]);
    expect(rows).toHaveLength(25);
    // Another organization is not counted.
    expect((await call("skill_creation_request_propose", { files: skillFiles() }, { ...member(), orgId: "org-other" })).error).toBeUndefined();
  });

  it("the edit that reopens a rejected proposal takes a slot, so it is bound too", async () => {
    handlers = await loadHandlers();
    seed(1, { status: "rejected" });
    seed(5, {});
    const answer = await call("skill_creation_request_edit", { id: "seed-1", files: skillFiles() });
    expect([answer.code, answer.limit]).toEqual(["extension_creation_limit_reached", "maxOpenProposalsPerAuthor"]);
    expect(rows[0]!.status).toBe("rejected");
  });

  it("a write that loses the last slot to another call during the file check is refused by name", async () => {
    handlers = await loadHandlers();
    seed(4, {});
    // The count before the file check sees 4; the write then sees 5, as when another call wrote meanwhile.
    beforeWrite = () => {
      beforeWrite = null;
      seed(1, {});
    };
    const answer = await call("skill_creation_request_propose", { files: skillFiles() });
    expect([answer.code, answer.limit]).toEqual(["extension_creation_limit_reached", "maxOpenProposalsPerAuthor"]);
    expect(rows).toHaveLength(5);
  });

  it("the list pages until every proposal was read", async () => {
    handlers = await loadHandlers();
    seed(45, { status: "approved" });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await call("skill_creation_request_list", { limit: 20, ...(cursor ? { cursor } : {}) });
      expect(page.total).toBe(45);
      seen.push(...(page.items as { id: string }[]).map((r) => r.id));
      cursor = page.nextCursor as string | undefined;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(45);
    // Without a limit a page holds 20 and names the next one.
    const first = await call("skill_creation_request_list", {});
    expect([(first.items as unknown[]).length, typeof first.nextCursor]).toEqual([20, "string"]);
    await expect(call("skill_creation_request_list", { limit: 101 })).rejects.toThrow();
  });
});

describe("cinatra#6304 — the proposal tools through the live tool registry (first review of #6501)", () => {
  it("are registered with their outward statement, reach the Postgres store, and wrap their answer once", async () => {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
    const { registerAgentBuilderPrimitives } = await import("../../../packages/agents/src/mcp/registry");
    const tools = new Map<string, { meta: { outward?: unknown; annotations?: unknown }; cb: (input: unknown) => Promise<unknown> }>();
    const server = {
      registerTool: (name: string, meta: { outward?: unknown; annotations?: unknown }, cb: (input: unknown) => Promise<unknown>) => {
        tools.set(name, { meta, cb });
      },
      registerResource: () => undefined,
      registerPrompt: () => undefined,
      registerScreen: () => undefined,
    };
    await registerAgentBuilderPrimitives(server as never);
    for (const name of NAMES) expect(tools.get(name)?.meta.outward, name).toBe("none");
    // The five markings of the MCP standard (cinatra#6423): list and get only read, propose
    // adds a row, edit replaces the files of a rejected one, and none leaves the instance.
    for (const name of NAMES) {
      const reads = /_(list|get)$/.test(name);
      expect(tools.get(name)?.meta.annotations, name).toEqual({
        title: expect.stringMatching(/\S/),
        readOnlyHint: reads,
        destructiveHint: name.endsWith("_edit"),
        idempotentHint: reads,
        openWorldHint: false,
      });
    }

    sql.calls = [];
    sql.respond = (text, values) => {
      if (text.startsWith("SELECT count(*)")) return [{ count: "0" }];
      if (!text.startsWith("INSERT")) return undefined;
      const at = "2026-12-20T00:00:00.000Z";
      return [{
        id: values[0], org_id: values[1], author_id: values[2], kind: values[3], package_name: values[4], package_version: values[5],
        status: "proposed", files: JSON.parse(values[6] as string), snapshot_hash: values[7], review_report: null,
        decided_by: null, decided_at: null, rejection_reason: null, created_at: at, updated_at: at,
      }];
    };
    const frame = { userId: "user-member", orgId: "org-example", orgRole: "member", delegatedRestricted: true };
    const run = (name: string, input: unknown) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        mcpRequestContextStorage.run(frame as never, () => {
          tools.get(name)!.cb(input).then((r) => resolve(r as Record<string, unknown>), reject);
        });
      });

    const result = await run("skill_creation_request_propose", { files: skillFiles() });
    const structured = result.structuredContent as Record<string, unknown>;
    expect(Object.keys(structured)).toEqual(["request"]);
    expect((structured.request as { packageName: string; authorId: string; orgId: string })).toMatchObject({
      packageName: "@example/made-up-count-skill",
      authorId: "user-member",
      orgId: "org-example",
    });
    expect(JSON.parse((result.content as { text: string }[])[0]!.text)).toEqual(structured);
    expect(sql.calls.some((c) => c.text.startsWith("INSERT INTO"))).toBe(true);

    const list = await run("skill_creation_request_list", {});
    expect(list.structuredContent).toEqual({ items: [], total: 0 });
  });
});
