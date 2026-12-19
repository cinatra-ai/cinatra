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

type File = { path: string; content: string };
type Row = Record<string, unknown> & { id: string; orgId: string; authorId: string; kind: string; status: string; files: File[] };
type Handler = (req: { primitiveName: string; input: unknown; actor: Record<string, unknown>; mode: string }) => Promise<unknown>;

const NAMES = ["artifact", "skill"].flatMap((k) => ["propose", "edit", "list", "get"].map((v) => `${k}_creation_request_${v}`));

let rows: Row[];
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
  const store = {
    create: async (input: Record<string, unknown>) => {
      const row = { ...input, id: `req-${rows.length + 1}`, status: "proposed" } as Row;
      rows.push(row);
      return row;
    },
    readById: async (id: string, orgId: string, kind: string) => rows.find((r) => r.id === id && r.orgId === orgId && r.kind === kind) ?? null,
    list: async (q: { orgId: string; kind: string; authorId?: string }) =>
      rows.filter((r) => r.orgId === q.orgId && r.kind === q.kind && (!q.authorId || r.authorId === q.authorId)),
    editRejected: async (input: Row) => {
      const row = rows.find((r) => r.id === input.id && r.status === "rejected" && r.authorId === input.authorId);
      if (!row) return null;
      Object.assign(row, { files: input.files, status: "proposed" });
      return row;
    },
  };
  return mod!.createExtensionCreationRequestHandlers!({ store });
}

beforeEach(() => {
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
    expect(((mine.structuredContent as { requests: { id: string; filePaths: string[] }[] }).requests).map((r) => [r.id, r.filePaths.length])).toEqual([[id, 3]]);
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
