// Tests for the check that core puts nothing into an outside system itself
// (cinatra#7962, first stage). Every fixture case reads a made-up core tree with
// each watched name in the file the check looks for it. One test runs the check
// over the real tree (the test of record: this file runs in the root suite).
// red-first-expect: [core-outward-write]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const gate = await import("../core-outward-write-gate.mjs").catch(() => null);
beforeEach(() => expect(gate, "[core-outward-write] no check holds that core writes nothing outside itself").not.toBeNull());

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

const PATHS = {
  "@/*": ["./src/*"],
  "@cinatra-ai/skills": ["./packages/skills/src/index.ts"],
  "@cinatra-ai/google-oauth-connection": ["./packages/google-oauth-connection/src/index.ts"],
  "@cinatra-ai/webhooks": ["./packages/webhooks/src/index.ts"],
  "@cinatra-ai/webhooks/outbound": ["./packages/webhooks/src/outbound.ts"],
  "@cinatra-ai/sdk-extensions": ["./packages/sdk-extensions/src/index.ts"],
  "@cinatra-ai/sdk-extensions/project-template-contract": ["./packages/sdk-extensions/src/project-template-contract.ts"],
  "@cinatra-ai/sdk-extensions/email-contract": ["./packages/sdk-extensions/src/email-connector-contract.ts"],
};
const PROJECT_TYPES = { "pm-work-store-contract.ts": ["PmWorkItem", "PmWorkStore"], "project-template-contract.ts": ["ApprovalGate", "ProjectTemplate"] };
const PASSES_ON = [
  { file: "packages/webhooks/src/index.ts", imports: ["deliverOutbound"], kind: "agent call", reason: "The package passes its own function on." },
  { file: "packages/skills/src/index.ts", imports: ["getRepositoryClient", "pushSkillStoreToGitHub"], kind: "core function", reason: "The package passes its own functions on." },
];

function coreFiles(extra = {}, list = {}) {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: PATHS } }),
    "packages/webhooks/src/index.ts": `export { deliverOutbound } from "./outbound";\nexport const verifyInbound = 1;\n`,
    "packages/skills/src/index.ts": `export * from "./github";\nexport const skillName = 1;\n`,
    // The package keeps its capability ids to itself; it passes the types on.
    "packages/sdk-extensions/src/index.ts": `export type { PmWorkItem, PmWorkStore } from "./pm-work-store-contract";\nexport type { HostConnectorInstanceInvokerService } from "./connector-instance-invoker-contract";\nexport { lookupCrmProvider } from "./crm-provider-registry-contract";\n`,
  };
  for (const rel of gate.PROJECT_FILES) files[rel] = `${PROJECT_TYPES[rel.split("/").pop()]?.map((name) => `export type ${name} = number;\n`).join("") ?? ""}export const read${rel.length} = 1;\n`;
  for (const [name, rel] of Object.entries({ ...gate.WRITERS, ...gate.CONTRACTS, ...gate.PROJECT_NAMES })) files[rel] = `${files[rel] ?? ""}export const ${name} = (_: unknown) => 1;\nexport type ${name} = number;\n`;
  return { ...files, [gate.LIST_REL]: JSON.stringify({ recorded: [], ...list, allowed: [...PASSES_ON, ...(list.allowed ?? [])] }), ...extra };
}

function tree(extra, list) {
  const at = mkdtempSync(join(tmpdir(), "core-outward-write-"));
  roots.push(at);
  for (const [rel, text] of Object.entries(coreFiles(extra, list))) {
    mkdirSync(dirname(join(at, rel)), { recursive: true });
    writeFileSync(join(at, rel), text);
  }
  for (const args of [["init", "-q"], ["add", "-A"]]) execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: at, stdio: "ignore" });
  return at;
}
const check = (extra, list) => gate.runCheck({ repoRoot: tree(extra, list), env: envWithoutBase() });
/** What the check finds in each of these files, beside what the tree holds anyway. */
const found = (files) => gate.scan(tree(files)).imports.filter((k) => !PASSES_ON.some((e) => k.startsWith(e.file)));
const text = (r) => r.lines.join("\n");
const FILE = "src/lib/example.ts";
const HELPER = `import { sendPlatformEmail } from "@/lib/email-system";\nexport const tell = () => sendPlatformEmail({});\n`;
const KEY = `${FILE} sendPlatformEmail`;
const ALLOWED = { file: FILE, imports: ["sendPlatformEmail"], kind: "account mail", reason: "The mail of an account." };
const RECORDED = { file: FILE, imports: ["sendPlatformEmail"], issue: "cinatra#1" };

/** One file per watched name, `src/lib/each/<name>.ts`, and the finding each must give. */
function oneFileEach(names, source) {
  const files = {};
  for (const [name, rel] of Object.entries(names)) files[`src/lib/each/${name}.ts`] = source(name, `../../../${rel.replace(/\.ts$/, "")}`);
  return [files, Object.keys(names).map((name) => `src/lib/each/${name}.ts ${name}`).sort()];
}

it("1 a file imports a writer by value, also under another name or over another file, or passes it on", () => {
  const r = check({ [FILE]: HELPER });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${KEY}`);
  const [each, all] = oneFileEach(gate.WRITERS, (name, from) => `import { ${name} as other } from "${from}";\nexport const f = () => other(1);\n`);
  expect(found(each).sort()).toEqual(all);
  expect(found({
    "src/lib/a.ts": `export { sendPlatformEmail as mail } from "@/lib/email-system";\n`,
    "src/lib/b.ts": `import { mail } from "./a";\nexport const f = () => mail(1);\n`,
    "src/lib/c.ts": `export * from "@cinatra-ai/webhooks/outbound";\n`,
  })).toEqual(["src/lib/a.ts sendPlatformEmail", "src/lib/b.ts sendPlatformEmail", "src/lib/c.ts deliverOutbound"]);
}, 120_000);

it("2 a file takes the file of a writer or a contract as a whole", () => {
  const forms = {
    a: `import * as hooks from "@cinatra-ai/webhooks/outbound";\nexport const f = hooks.deliverOutbound;`,
    b: `export const f = () => import("@cinatra-ai/webhooks/outbound").then((hooks) => hooks.deliverOutbound({}));`,
    b2: `export const f = () => (import("@cinatra-ai/webhooks/outbound") as Promise<typeof import("@/lib/own/none")>).then((hooks) => hooks.deliverOutbound({}));`,
    c: `export const f = async () => { const { ...rest } = await import("@cinatra-ai/webhooks/outbound"); return rest; };`,
    d: `export const f = () => require("@cinatra-ai/webhooks/outbound");`,
    e: `import hooks = require("@cinatra-ai/webhooks/outbound");\nexport const f = hooks;`,
    f: `export * as hooks from "@cinatra-ai/webhooks/outbound";`,
  };
  const files = Object.fromEntries(Object.entries(forms).map(([k, source]) => [`src/lib/${k}.ts`, source]));
  expect(found(files)).toEqual(Object.keys(forms).map((k) => `src/lib/${k}.ts * from packages/webhooks/src/outbound.ts`));
  expect(found({ [FILE]: `import type * as mail from "@cinatra-ai/sdk-extensions/email-contract";\nexport type M = mail.EmailConnector;\n` })).toEqual([`${FILE} * from ${gate.CONTRACTS.EmailConnector}`]);
}, 120_000);

it("2 a file that names what it takes is judged by that, also over a file in between", () => {
  expect(found({
    "src/lib/a.ts": `export const f = async () => { const { deliverOutbound: send } = await import("@cinatra-ai/webhooks/outbound"); await send({}); };`,
    "src/lib/b.ts": `export const f = () => { const { deliverOutbound } = require("@cinatra-ai/webhooks") as { deliverOutbound: () => void }; deliverOutbound(); };`,
    "src/lib/c.ts": `const deliverOutbound = () => 1;\nexport const f = async () => { const { verifyInbound } = await import("@cinatra-ai/webhooks"); return [verifyInbound, deliverOutbound()]; };`,
    "src/lib/d.ts": `import { verifyInbound } from "@cinatra-ai/webhooks";\nconst deliverOutbound = () => 1;\nexport const f = [verifyInbound, deliverOutbound()];`,
    "src/lib/e.ts": `import type * as hooks from "@cinatra-ai/webhooks";\nexport type V = typeof hooks.verifyInbound;`,
    "src/lib/f.ts": `export const f = async () => (await import("@cinatra-ai/skills")).pushSkillStoreToGitHub(1);`,
    "src/lib/g.ts": `export const f = async () => (await import("@/lib/own/mail")).address;`,
    "src/lib/own/mail.ts": `export { sendPlatformEmail } from "@/lib/email-system";\nexport const address = 1;`,
  })).toEqual(["src/lib/a.ts deliverOutbound", "src/lib/b.ts deliverOutbound", "src/lib/f.ts pushSkillStoreToGitHub", "src/lib/own/mail.ts sendPlatformEmail"]);
}, 120_000);

it("2 a name taken in then() or from Promise.all is read, over a file in between and from the file itself", () => {
  expect(found({
    "src/lib/own/other.ts": `export const other = 1;`,
    "src/lib/a.ts": `export const f = () => import("@cinatra-ai/skills").then(({ pushSkillStoreToGitHub: push }) => push(1));`,
    "src/lib/b.ts": `export const f = async () => { const [{ other }, { deliverOutbound }] = await Promise.all([import("./own/other"), import("@cinatra-ai/webhooks")]); return deliverOutbound(other); };`,
    "src/lib/c.ts": `export const f = () => import("@/lib/email-system").then(function ({ sendPlatformEmail }) { return sendPlatformEmail(1); });`,
    // Harmless functions of the same files, and the writer's name at another place of the list.
    "src/lib/d.ts": `export const f = () => import("@cinatra-ai/webhooks/outbound").then(({ describe }) => describe);`,
    "src/lib/e.ts": `export const f = async () => { const [{ describe }, { other }] = await Promise.all([import("@cinatra-ai/webhooks/outbound"), import("./own/other")]); return [describe, other]; };`,
    "src/lib/g.ts": `export const f = async () => { const [{ verifyInbound }, { sendPlatformEmail }] = await Promise.all([import("@cinatra-ai/webhooks"), import("./own/mail")]); return [verifyInbound, sendPlatformEmail]; };`,
    "src/lib/own/mail.ts": `export const sendPlatformEmail = 1;`,
  })).toEqual(["src/lib/a.ts pushSkillStoreToGitHub", "src/lib/b.ts deliverOutbound", "src/lib/c.ts sendPlatformEmail"]);
}, 120_000);

it("2 a file in between that is taken as a whole is not followed (a stated limit)", () => {
  expect(found({
    "src/lib/a.ts": `import * as hooks from "@cinatra-ai/webhooks";\nexport const f = hooks.verifyInbound;`,
    "src/lib/b.ts": `export const f = async () => { const skills = await import("@cinatra-ai/skills"); return skills.skillName; };`,
    "src/lib/c.ts": `export * from "@cinatra-ai/webhooks";\n`,
  })).toEqual([]);
}, 120_000);

it("3 a file imports a contract, as a type or a value, also in a declaration file", () => {
  const r = check({ [FILE]: `import type { PmWorkStore } from "@cinatra-ai/sdk-extensions";\nexport type S = PmWorkStore;\n` });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${FILE} PmWorkStore`);
  for (const word of ["import", "import type"]) {
    const [each, all] = oneFileEach(gate.CONTRACTS, (name, from) => `${word} { ${name} as Other } from "${from}";\nexport type T = Other;\n`);
    expect(found(each).sort()).toEqual(all);
  }
  expect(found({
    "src/types/store.d.ts": `import type { PmWorkStore } from "@cinatra-ai/sdk-extensions";\nexport type S = PmWorkStore;\n`,
    "src/types/mail.ts": `export type M = import("@cinatra-ai/sdk-extensions/email-contract").EmailConnector;\n`,
  })).toEqual(["src/types/mail.ts EmailConnector", "src/types/store.d.ts PmWorkStore"]);
}, 120_000);

// A writer that is passed on as a type cannot be called by the file that takes it.
const AS_A_TYPE = {
  "import type { a }": { [FILE]: `import type { sendPlatformEmail } from "@/lib/email-system";\nexport type A = typeof sendPlatformEmail;\n` },
  "import { type a }": { [FILE]: `import { type sendPlatformEmail } from "@/lib/email-system";\nexport type A = typeof sendPlatformEmail;\n` },
  "import type * as m": { [FILE]: `import type * as mail from "@/lib/email-system";\nexport type A = typeof mail.sendPlatformEmail;\n` },
  "import(m).a as a type": { [FILE]: `export type A = typeof import("@/lib/email-system").sendPlatformEmail;\n` },
  "export type { a } from": { [FILE]: `export type { sendPlatformEmail as Mail } from "@/lib/email-system";\n` },
  "export { type a } from": { [FILE]: `export { type sendPlatformEmail } from "@/lib/email-system";\n` },
  "export type * from": { [FILE]: `export type * from "@/lib/email-system";\n` },
  "export type * as m from": { [FILE]: `export type * as mail from "@/lib/email-system";\n` },
  "a type export of the writer, and a harmless value beside it, then import *": {
    "src/lib/own/mail.ts": `export type { sendPlatformEmail } from "@/lib/email-system";\nexport const address = 1;\n`,
    [FILE]: `import * as mail from "./own/mail";\nexport const f = mail.address;\n`,
  },
  "a type export of the writer, then import { a }": {
    "src/lib/own/mail.ts": `export type { sendPlatformEmail } from "@/lib/email-system";\n`,
    [FILE]: `import { sendPlatformEmail } from "./own/mail";\nexport type A = typeof sendPlatformEmail;\n`,
  },
  "export type * of the writer's file, then import { a }": {
    "src/lib/own/mail.ts": `export type * from "@/lib/email-system";\n`,
    [FILE]: `import { sendPlatformEmail } from "./own/mail";\nexport type A = typeof sendPlatformEmail;\n`,
  },
  "a type import that is exported": { [FILE]: `import type { sendPlatformEmail } from "@/lib/email-system";\nexport { sendPlatformEmail };\n` },
};

it.each(Object.entries(AS_A_TYPE))("4 a type-only use of a writer passes: %s", (_form, files) => {
  expect(found(files)).toEqual([]);
}, 120_000);

it("4 another function of the same name, a test, and what a package keeps to itself pass", () => {
  const r = check({
    "src/lib/d.ts": `function sendPlatformEmail() {}\nexport const d = () => sendPlatformEmail();\n`,
    "src/lib/own/mail.ts": `export const sendPlatformEmail = () => 1;\n`,
    "src/lib/e.ts": `import { sendPlatformEmail } from "./own/mail";\nexport const e = sendPlatformEmail();\n`,
    "src/lib/f.ts": `export * from "@cinatra-ai/sdk-extensions";\n`,
    "src/lib/__tests__/example.test.ts": HELPER,
  });
  expect(r.ok, text(r)).toBe(true);
}, 120_000);

it("5 a listed import passes; one that is gone, and an entry without its issue or reason, fail", () => {
  for (const list of [{ allowed: [ALLOWED] }, { recorded: [RECORDED] }]) {
    const listed = check({ [FILE]: HELPER }, list);
    expect(listed.ok, text(listed)).toBe(true);
    const gone = check({}, list);
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`- ${KEY}`);
  }
  for (const list of [{ allowed: [{ ...ALLOWED, reason: "" }] }, { allowed: [{ ...ALLOWED, kind: "other" }] }, { recorded: [{ ...RECORDED, issue: undefined }] }, { allowed: [ALLOWED], recorded: [RECORDED] }]) {
    const r = check({ [FILE]: HELPER }, list);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("is not well formed");
  }
}, 120_000);

it("6 against the base branch a new recorded import fails, a removed one passes", () => {
  const run = (baseList, headList, extra) => {
    const f = makeFloorRepo({ base: { ...coreFiles({}, baseList), [gate.GATE_REL]: "// the check\n" }, head: coreFiles(extra, headList) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  const grown = run({}, { recorded: [RECORDED] }, { [FILE]: HELPER });
  expect(grown.ok, text(grown)).toBe(false);
  expect(gate.recordedGrowth({ recorded: [] }, { recorded: [RECORDED] })).toEqual([KEY]);
  const removed = run({ recorded: [RECORDED] }, {}, {});
  expect(removed.ok, text(removed)).toBe(true);
}, 120_000);

it("7 a watched name that is no longer in its file fails", () => {
  const r = check({ "packages/webhooks/src/outbound.ts": "export const x = 1;\n" });
  expect(r.ok).toBe(false);
  expect(text(r)).toContain("no longer declares `deliverOutbound`");
  const template = check({ "packages/sdk-extensions/src/project-template-contract.ts": "const x = 1;\n" });
  expect(template.ok).toBe(false);
  expect(text(template)).toContain("no longer declares a contract");
}, 120_000);

it("8 the check passes over core (the test of record)", () => {
  const r = gate.runCheck({ repoRoot: gate.REPO_ROOT, env: process.env });
  expect(r.ok, text(r)).toBe(true);
  expect(Number(/files read (\d+)/.exec(text(r))[1])).toBeGreaterThan(1000);
}, 300_000);

// What the check was built for, written out: a person approves a text, and core
// puts it into an outside system by itself. An agent's step has to do that.
const PUBLISHES_ITSELF = {
  "a connector's client": [
    "requireWordPressContentClient",
    `import { requireWordPressContentClient, type WordPressInstanceRow } from "@/lib/connector-client-providers";

export async function publishApprovedText(approved: { site: WordPressInstanceRow; postId: number; title: string; html: string }) {
  await requireWordPressContentClient().updatePost({
    instance: approved.site,
    wordpressPostId: approved.postId,
    fields: { title: approved.title, content: approved.html, status: "publish" },
  });
}
`,
  ],
  "a tool of the website": [
    "invokeConnectorInstanceTool",
    `import { invokeConnectorInstanceTool, type ConnectorInstanceInvokerDeps } from "@/lib/connector-instance-invoker";

export async function publishApprovedText(approved: { instanceId: string; postId: number; html: string }, deps: ConnectorInstanceInvokerDeps) {
  await invokeConnectorInstanceTool(
    { instanceId: approved.instanceId, toolName: "update-post", args: { id: approved.postId, content: approved.html, status: "publish" } },
    deps,
  );
}
`,
  ],
  "a publishing function core has already": [
    "publishBlogPostDraftToWordPress",
    `import { publishBlogPostDraftToWordPress } from "@/lib/blog/wordpress";

export const publishApprovedText = (approved: Parameters<typeof publishBlogPostDraftToWordPress>[0]) => publishBlogPostDraftToWordPress(approved);
`,
  ],
  "the service core offers to connectors": [
    "HostConnectorInstanceInvokerService",
    `import type { HostConnectorInstanceInvokerService } from "@cinatra-ai/sdk-extensions";

export async function publishApprovedText(site: HostConnectorInstanceInvokerService, approved: { instanceId: string; postId: number; html: string }) {
  await site.invokeSiteTool({ instanceId: approved.instanceId, toolName: "update-post", args: { id: approved.postId, content: approved.html, status: "publish" } });
}
`,
  ],
  "the client of a repository": [
    "getRepositoryClient",
    `import { getRepositoryClient } from "@cinatra-ai/skills";

export async function publishApprovedText(approved: { owner: string; repo: string; text: string }) {
  const { client } = await getRepositoryClient();
  await client.rest.git.createBlob({ owner: approved.owner, repo: approved.repo, content: approved.text, encoding: "utf-8" });
}
`,
  ],
  "a request to Google": [
    "googleApiFetch",
    `import { googleApiFetch } from "@cinatra-ai/google-oauth-connection";

export async function publishApprovedText(approved: { url: string; title: string; html: string }) {
  await googleApiFetch({ url: approved.url, method: "POST", body: { title: approved.title, content: approved.html } });
}
`,
  ],
};

it.each(Object.entries(PUBLISHES_ITSELF))("9 core puts an approved text into an outside system by itself, through %s", (_road, [name, source]) => {
  const file = "src/lib/artifacts/publish-approved-text.ts";
  const r = check({ [file]: source });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${file} ${name}`);
}, 120_000);

it("10 a file imports a contract of a project tool or of a project template", () => {
  expect(found({
    "src/lib/a.ts": `import type { PmWorkItem } from "@cinatra-ai/sdk-extensions";\nexport async function closeTask(item: PmWorkItem) { return item; }\n`,
    "src/lib/b.ts": `import type { PmWorkStore as Store } from "@cinatra-ai/sdk-extensions";\nexport const f = (tasks: Store) => tasks;\n`,
    "src/lib/c.ts": `import * as template from "@cinatra-ai/sdk-extensions/project-template-contract";\nexport type T = template.ProjectTemplate;\n`,
    "src/lib/d.ts": `import { readRunTriggerPmState } from "@/lib/pm-integration-providers";\nexport const f = () => readRunTriggerPmState(1);\n`,
    // Core's own approval, and another export of the package.
    "src/lib/own/approval.ts": `export type ApprovalGate = string;\n`,
    "src/lib/e.ts": `import type { ApprovalGate } from "./own/approval";\nexport type E = ApprovalGate;\n`,
  })).toEqual([
    "src/lib/a.ts PmWorkItem",
    "src/lib/b.ts PmWorkStore",
    "src/lib/c.ts * from packages/sdk-extensions/src/project-template-contract.ts",
    "src/lib/d.ts readRunTriggerPmState",
  ]);
}, 120_000);

it("11 a contract of a project tool can be recorded with its issue, and is never allowed", () => {
  for (const [source, name] of [
    [`import type { PmWorkStore } from "@cinatra-ai/sdk-extensions";\nexport type S = PmWorkStore;\n`, "PmWorkStore"],
    [`import type * as template from "@cinatra-ai/sdk-extensions/project-template-contract";\nexport type T = template.ProjectTemplate;\n`, "* from packages/sdk-extensions/src/project-template-contract.ts"],
    [`import * as tasks from "@/lib/pm-integration-providers";\nexport const f = () => tasks.readRunTriggerPmState(1);\n`, "* from src/lib/pm-integration-providers.ts"],
  ]) {
    const recorded = check({ [FILE]: source }, { recorded: [{ ...RECORDED, imports: [name] }] });
    expect(recorded.ok, text(recorded)).toBe(true);
    const allowed = check({ [FILE]: source }, { allowed: [{ ...ALLOWED, imports: [name] }] });
    expect(allowed.ok).toBe(false);
    expect(text(allowed)).toContain("can only be recorded");
  }
}, 120_000);
