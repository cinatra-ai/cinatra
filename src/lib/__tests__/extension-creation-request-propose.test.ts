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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  calls: [] as { text: string; values: unknown[]; by: "pool" | "transaction" }[],
  respond: null as null | ((text: string, values: unknown[]) => unknown[] | undefined),
  query: (by: "pool" | "transaction") => async (text: string, values: unknown[] = []) => {
    sql.calls.push({ text, values, by });
    // Nothing waits for a decision unless a test says so.
    return { rows: sql.respond?.(text, values) ?? (text.includes("AS open_submissions") ? [{ own: 0, everyone: 0 }] : []) };
  },
}));
vi.mock("@/lib/db/pooled", () => ({
  getPooledDb: () => ({
    query: sql.query("pool"),
    connect: async () => ({ query: sql.query("transaction"), release: () => {} }),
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
/** The checks counted (cinatra#8895); `refuse` stands for a limit reached at the start of a check, `full` for one reached at the write. */
const limits = vi.hoisted(() => ({ checks: [] as unknown[], wrong: [] as unknown[], fileChecks: 0, allowed: 0, refuse: null as null | Record<string, unknown>, full: null as null | Record<string, unknown> }));
vi.mock("@/lib/extension-submission-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/extension-submission-limits")>()),
  startSubmissionCheck: async (input: unknown) => {
    limits.checks.push(input);
    if (!limits.refuse) limits.allowed++;
    return limits.refuse;
  },
}));
/** The real file check, counted. */
vi.mock("@/lib/extension-creation-request-files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-creation-request-files")>();
  const checkProposedFiles: typeof actual.checkProposedFiles = (...input) => {
    limits.fileChecks++;
    return actual.checkProposedFiles(...input);
  };
  return { ...actual, checkProposedFiles };
});
let handlers: Record<string, Handler>;

/** A delegated chat member, as the tool server's actor envelope carries one. */
const member = (userId = "user-member") => ({ actorType: "model", source: "agent", userId, orgId: "org-example", orgRole: "member", delegatedRestricted: true });

const call = async (name: string, input: unknown, actor: Record<string, unknown> = member()) => {
  const handler = handlers[name];
  expect(handler, `the tool ${name}`).toBeTypeOf("function");
  const before = [limits.checks.length, limits.fileChecks];
  let answer: Record<string, unknown> = { error: "thrown" };
  try {
    return (answer = (await handler!({ primitiveName: name, input, actor, mode: "agentic" })) as Record<string, unknown>);
  } finally {
    const cost = [limits.checks.length - before[0]!, limits.fileChecks - before[1]!];
    // cinatra#8895 — only a proposal or an edit that reaches the file check counts one; every other call and refusal is free.
    const checked = /_(propose|edit)$/.test(name) && (!answer.error || answer.code === "proposal_refused" || /changed meanwhile/.test(String(answer.error)));
    const due = answer.limit ? [1, limits.refuse ? 0 : 1] : checked ? [1, 1] : [0, 0];
    if (cost.join() !== due.join()) limits.wrong.push({ name, answer: answer.error ?? "no refusal", cost, due });
  }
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
  const store = {
    create: async (input: Row) => {
      if (limits.full) return limits.full;
      const row = { ...input, id: `req-${rows.length + 1}`, status: "proposed" } as Row;
      rows.push(row);
      return row;
    },
    readById: async (id: string, orgId: string, kind: string) => rows.find((r) => r.id === id && r.orgId === orgId && r.kind === kind) ?? null,
    list: async (q: { orgId: string; kind: string; authorId?: string; limit: number; offset: number }) => {
      const all = rows.filter((r) => r.orgId === q.orgId && r.kind === q.kind && (!q.authorId || r.authorId === q.authorId)).reverse();
      return { rows: all.slice(q.offset, q.offset + q.limit), total: all.length };
    },
    editRejected: async (input: Row) => {
      if (limits.full) return limits.full;
      const row = rows.find((r) => r.id === input.id && r.status === "rejected" && r.authorId === input.authorId);
      if (!row) return null;
      Object.assign(row, { files: input.files, status: "proposed" });
      return row;
    },
  };
  return mod!.createExtensionCreationRequestHandlers!({ store });
}

// cinatra#8895 — in every test here: a file check that ran was counted, and one that was counted ran once.
// A call that cost something else is read here, so a test that expects the call to fail cannot take it for that failure.
afterEach(() => {
  expect(limits.wrong.splice(0), "calls that did not run and count what they should").toEqual([]);
  expect(limits.fileChecks, "file checks that ran, against those that were counted").toBe(limits.allowed);
});
beforeEach(() => {
  sql.respond = null;
  limits.checks.length = 0;
  limits.fileChecks = 0;
  limits.allowed = 0;
  limits.refuse = null;
  limits.full = null;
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

  it("a call without a person or an active organization is refused, and runs no file check", async () => {
    handlers = await loadHandlers();
    await call("skill_creation_request_propose", { files: skillFiles() });
    rows[0]!.status = "rejected";
    for (const [actor, error] of [
      [{ ...member(), userId: undefined }, "authenticated user required"],
      [{ ...member(), orgId: undefined }, "active organization required"],
    ] as const) {
      expect((await call("skill_creation_request_propose", { files: skillFiles() }, actor)).error).toBe(error);
      expect((await call("skill_creation_request_edit", { id: rows[0]!.id, files: skillFiles() }, actor)).error).toBe(error);
    }
    expect(limits.checks).toHaveLength(1);
  });

  it("a proposal and an edit whose input cannot be read fail, and run no file check", async () => {
    handlers = await loadHandlers();
    await expect(call("skill_creation_request_propose", { files: "none" })).rejects.toThrow(/files/);
    await expect(call("skill_creation_request_edit", { id: "req-1", files: "none" })).rejects.toThrow(/files/);
    expect(limits.checks).toEqual([]);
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
    await store!.readExtensionCreationRequestById!("req-1", "org-example", "skill");
    await store!.listExtensionCreationRequests!({ orgId: "org-example", kind: "artifact", authorId: "user-member", limit: 20, offset: 40 });
    await store!.editRejectedExtensionCreationRequest!({
      id: "req-1", orgId: "org-example", kind: "skill", authorId: "user-member", packageName: "@example/x", packageVersion: "0.1.0", files: [],
    });
    const [read, list, listCount, ...write] = sql.calls;
    const edit = write.at(-2);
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
    // Reopening is counted in the transaction that writes, under the lock of the organization.
    expect(write.map((c) => c.text)).toEqual([
      expect.stringMatching(/^BEGIN/), expect.stringContaining("pg_advisory_xact_lock"), expect.stringContaining('"metadata"'),
      expect.stringContaining("AS open_submissions"), edit!.text, "COMMIT",
    ]);
    expect(write.map((c) => c.by)).toEqual(Array(6).fill("transaction"));
    expect(write[1]!.values).toEqual(["org-example"]);
  });

  it("the Postgres store writes a new proposal in the transaction that counted, and not at all over a limit", async () => {
    const store = (await import("@/lib/extension-creation-request-store")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const create = () => {
      sql.calls = [];
      return store.createExtensionCreationRequest!({
        orgId: "org-example", authorId: "user-member", kind: "skill", packageName: "@example/x", packageVersion: "0.1.0", files: [],
      });
    };
    sql.respond = (text, values) => (text.startsWith("INSERT INTO") ? [{ id: values[0], org_id: values[1], status: "proposed" }] : undefined);
    expect(await create()).toMatchObject({ orgId: "org-example", status: "proposed" });
    expect(sql.calls.map((c) => c.text)).toEqual([
      expect.stringMatching(/^BEGIN/), expect.stringContaining("pg_advisory_xact_lock"), expect.stringContaining('"metadata"'),
      expect.stringContaining("AS open_submissions"), expect.stringMatching(/^INSERT INTO /), "COMMIT",
    ]);
    expect(sql.calls.map((c) => c.by)).toEqual(Array(6).fill("transaction"));
    expect(sql.calls[4]!.values.slice(1, 4)).toEqual(["org-example", "user-member", "skill"]);

    sql.respond = (text) =>
      text.includes('"metadata"') ? [{ value: '{"openPerPerson":2}' }] : text.includes("AS open_submissions") ? [{ own: 2, everyone: 2 }] : undefined;
    expect(await create()).toMatchObject({ code: "extension_submission_limit_reached", limit: "openPerPerson", max: 2 });
    expect(sql.calls.some((c) => c.text.startsWith("INSERT INTO"))).toBe(false);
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

describe("cinatra#6304 — each proposal counts its check (cinatra#8895) and the list pages (first review of #6501)", () => {
  /** A stored proposal of `kind`, written straight into the stand-in store. */
  const seed = (n: number, over: Partial<Row>) => {
    for (let i = 0; i < n; i++) {
      rows.push({ id: `seed-${rows.length + 1}`, orgId: "org-example", authorId: "user-member", kind: "skill", status: "proposed", files: skillFiles(), ...over });
    }
  };

  it("propose and edit count one check of their kind each", async () => {
    handlers = await loadHandlers();
    await call("skill_creation_request_propose", { files: skillFiles() });
    await call("artifact_creation_request_propose", { files: artifactFiles() });
    rows[0]!.status = "rejected";
    await call("skill_creation_request_edit", { id: rows[0]!.id, files: skillFiles() });
    expect(limits.checks).toEqual(["skill", "artifact", "skill"].map((kind) => ({ orgId: "org-example", authorId: "user-member", kind })));
    expect(limits.fileChecks).toBe(3);
    expect(rows.map((r) => r.status)).toEqual(["proposed", "proposed"]);
  });

  it("a reached limit refuses both, an administrator's too, before the file check and any write", async () => {
    handlers = await loadHandlers();
    seed(1, { status: "rejected" });
    limits.refuse = { code: "extension_submission_limit_reached", limit: "openPerPerson", max: 5, error: "reached" };
    const admin = { ...member(), platformRole: "platform_admin" };
    // No package at all: the file check would refuse it with its own code.
    const proposed = await call("skill_creation_request_propose", { files: [] }, admin).catch(String);
    const edited = await call("skill_creation_request_edit", { id: "seed-1", files: [] }).catch(String);
    expect([proposed, edited]).toEqual([limits.refuse, limits.refuse]);
    expect(limits.fileChecks).toBe(0);
    expect(rows.map((r) => r.status)).toEqual(["rejected"]);
  });

  it("a limit reached while the file check ran is the answer of the write, and a request that changed meanwhile is told", async () => {
    handlers = await loadHandlers();
    seed(1, { status: "rejected" });
    limits.full = { code: "extension_submission_limit_reached", limit: "openInOrganization", max: 5, error: "reached" };
    const proposed = await call("skill_creation_request_propose", { files: skillFiles() }).catch(String);
    const edited = await call("skill_creation_request_edit", { id: "seed-1", files: skillFiles() }).catch(String);
    expect([proposed, edited]).toEqual([limits.full, limits.full]);
    expect(limits.checks).toHaveLength(2);
    limits.full = null;
    const find = vi.spyOn(rows, "find").mockReturnValueOnce(rows[0]).mockReturnValueOnce(undefined);
    const changed = await call("skill_creation_request_edit", { id: "seed-1", files: skillFiles() });
    find.mockRestore();
    expect(changed).toEqual({ error: "Nothing was saved: the request changed meanwhile. Read it again, then send it again." });
    expect(rows.map((r) => r.status)).toEqual(["rejected"]);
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
      if (!text.includes("INSERT INTO")) return undefined;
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
    // cinatra#8895 — one check, counted once, and one row for one proposal; the list adds none.
    const cost = () => [limits.checks.length, limits.fileChecks, sql.calls.filter((c) => c.text.includes("INSERT INTO")).length];
    expect(cost()).toEqual([1, 1, 1]);

    const list = await run("skill_creation_request_list", {});
    expect(list.structuredContent).toEqual({ items: [], total: 0 });
    expect(cost()).toEqual([1, 1, 1]);
  });
});
