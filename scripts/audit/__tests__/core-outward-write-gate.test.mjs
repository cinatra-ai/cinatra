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

// What the check has to watch, written out here once more: a name that is taken
// out of the check itself fails rows 1, 3 and 10.
const SDK = "packages/sdk-extensions/src";
const WRITERS = {
  invokeConnectorInstanceTool: "src/lib/connector-instance-invoker.ts",
  callConnectorInstanceMcpTool: "src/lib/connector-instance-mcp-transport.ts",
  sendPlatformEmail: "src/lib/email-system.ts",
  sendEmailThroughSystem: "src/lib/email-system.ts",
  syncRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  deleteRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  pushSkillStoreToGitHub: "packages/skills/src/github.ts",
  deliverOutbound: "packages/webhooks/src/outbound.ts",
  googleApiFetch: "packages/google-oauth-connection/src/index.ts",
  deliverMentionWebhook: "src/lib/assistant-webhook.ts",
};
const CONTRACTS = {
  EmailConnector: `${SDK}/email-connector-contract.ts`,
  EMAIL_SEND_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveEmailSendProviders: "src/lib/email-send-providers.ts",
  findEmailSendProvider: "src/lib/email-send-providers.ts",
  EmailSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  EMAIL_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  HostWordPressContentService: `${SDK}/host-connector-services-contract.ts`,
  HostLinkedInConnectionService: `${SDK}/host-connector-services-contract.ts`,
  LinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  resolveLinkedInConnectionClient: "src/lib/connector-client-providers.ts",
  SocialMediaSystemProvider: `${SDK}/host-connector-services-contract.ts`,
  SOCIAL_MEDIA_SYSTEM_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  resolveSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  requireSocialMediaSystem: "src/lib/social-media-system-provider.ts",
  SocialMediaConnector: `${SDK}/social-media-connector-contract.ts`,
  SOCIAL_POST_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  SourceRepositoryProvider: `${SDK}/source-repository-contract.ts`,
  defaultConnectorInstanceMcpClientFactory: "src/lib/connector-instance-mcp-transport.ts",
  CrmConnector: `${SDK}/crm-connector-contract.ts`,
  CRM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  lookupCrmProvider: `${SDK}/crm-provider-registry-contract.ts`,
  listCrmProviders: `${SDK}/crm-provider-registry-contract.ts`,
  GitHubConnectionClient: "src/lib/connector-client-providers.ts",
  resolveGitHubConnectionClient: "src/lib/connector-client-providers.ts",
  requireGitHubConnectionClient: "src/lib/connector-client-providers.ts",
  getRepositoryClient: "packages/skills/src/github.ts",
  HostConnectorInstanceInvokerService: `${SDK}/connector-instance-invoker-contract.ts`,
  HostGoogleOAuthService: `${SDK}/host-connector-services-contract.ts`,
};
const PROJECT_NAMES = {
  PM_PROVIDER_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  PM_WORK_STORE_CAPABILITY: `${SDK}/host-connector-services-contract.ts`,
  readRunTriggerPmState: "src/lib/pm-integration-providers.ts",
};
const PROJECT_FILES = [
  `${SDK}/pm-connector-contract.ts`,
  `${SDK}/pm-provider-registry-contract.ts`,
  `${SDK}/pm-work-store-contract.ts`,
  `${SDK}/pm-work-store-registry-contract.ts`,
  `${SDK}/project-template-contract.ts`,
];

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
    // A harmless function beside the writer; the writer itself is added below.
    "packages/webhooks/src/outbound.ts": `export const describe = 1;\n`,
    "packages/skills/src/index.ts": `export * from "./github";\nexport const skillName = 1;\n`,
    // The admin client of a connected site: two of its members change the site.
    [`${SDK}/host-connector-services-contract.ts`]: `type Site = { siteUrl: string };\nexport type HostWordPressMcpService = {\n  readInstanceById(id: string): Site | null;\n  webhookSubscriptions: {\n    list(site: Site): Promise<string[]>;\n    register(site: Site, subscription: { target_url: string }): Promise<string>;\n    remove(site: Site, id: string): Promise<void>;\n  };\n};\n`,
    "src/lib/connector-client-providers.ts": `import type { HostWordPressMcpService } from "@cinatra-ai/sdk-extensions";\ntype Site = { siteUrl: string };\nexport type WordPressInstanceAdminClient = {\n  readInstanceById(id: string): Site | null;\n  saveWordPressInstance(site: Site): Promise<Site>;\n  deleteInstance(id: string): Promise<void>;\n  webhookSubscriptions: HostWordPressMcpService["webhookSubscriptions"];\n};\nexport type DrupalInstanceAdminClient = { saveInstance(site: Site): Promise<Site>; deleteInstance(id: string): Promise<void> };\nexport declare function resolveWordPressInstanceAdmin(): WordPressInstanceAdminClient | null;\nexport declare function requireWordPressInstanceAdmin(): WordPressInstanceAdminClient;\nexport declare function requireDrupalInstanceAdmin(): DrupalInstanceAdminClient;\n`,
    // The package keeps its capability ids to itself; it passes the types on.
    "packages/sdk-extensions/src/index.ts": `export type { HostWordPressMcpService } from "./host-connector-services-contract";\nexport type { PmWorkItem, PmWorkStore } from "./pm-work-store-contract";\nexport type { HostConnectorInstanceInvokerService } from "./connector-instance-invoker-contract";\nexport { lookupCrmProvider } from "./crm-provider-registry-contract";\n`,
  };
  for (const rel of PROJECT_FILES) files[rel] = `${PROJECT_TYPES[rel.split("/").pop()]?.map((name) => `export type ${name} = number;\n`).join("") ?? ""}export const read${rel.length} = 1;\n`;
  for (const [name, rel] of Object.entries({ ...WRITERS, ...CONTRACTS, ...PROJECT_NAMES })) files[rel] = `${files[rel] ?? ""}export const ${name} = (_: unknown) => 1;\nexport type ${name} = number;\n`;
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
  const [each, all] = oneFileEach(WRITERS, (name, from) => `import { ${name} as other } from "${from}";\nexport const f = () => other(1);\n`);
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
    b2: `export const f = () => (import("@cinatra-ai/webhooks/outbound") as Promise<typeof import("@cinatra-ai/webhooks/outbound")>).then((hooks) => hooks.deliverOutbound({}));`,
    c: `export const f = async () => { const { ...rest } = await import("@cinatra-ai/webhooks/outbound"); return rest; };`,
    d: `export const f = () => require("@cinatra-ai/webhooks/outbound");`,
    e: `import hooks = require("@cinatra-ai/webhooks/outbound");\nexport const f = hooks;`,
    f: `export * as hooks from "@cinatra-ai/webhooks/outbound";`,
  };
  const files = Object.fromEntries(Object.entries(forms).map(([k, source]) => [`src/lib/${k}.ts`, source]));
  expect(found(files)).toEqual(Object.keys(forms).map((k) => `src/lib/${k}.ts * from packages/webhooks/src/outbound.ts`));
  expect(found({ [FILE]: `import type * as mail from "@cinatra-ai/sdk-extensions/email-contract";\nexport type M = mail.EmailConnector;\n` })).toEqual([`${FILE} * from ${CONTRACTS.EmailConnector}`]);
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
    "src/lib/g.ts": `export const f = async () => { const [{ verifyInbound }, { deliverOutbound }] = await Promise.all([import("@cinatra-ai/webhooks"), import("./own/hooks")]); return [verifyInbound, deliverOutbound]; };`,
    "src/lib/own/hooks.ts": `export const deliverOutbound = 1;`,
  })).toEqual(["src/lib/a.ts pushSkillStoreToGitHub", "src/lib/b.ts deliverOutbound", "src/lib/c.ts sendPlatformEmail"]);
}, 120_000);

it("2 a name taken by an assignment is read", () => {
  expect(found({
    "src/lib/a.ts": `export const f = async () => { let push; ({ pushSkillStoreToGitHub: push } = await import("@cinatra-ai/skills")); return push(1); };`,
    "src/lib/b.ts": `export const f = async () => { let deliverOutbound; ({ deliverOutbound } = await import("@cinatra-ai/webhooks")); return deliverOutbound(1); };`,
    "src/lib/c.ts": `export const f = async () => { let describe; ({ describe } = await import("@cinatra-ai/webhooks/outbound")); return describe; };`,
    "src/lib/d.ts": `export const f = async () => { let rest; ({ ...rest } = await import("@cinatra-ai/webhooks/outbound")); return rest; };`,
  })).toEqual(["src/lib/a.ts pushSkillStoreToGitHub", "src/lib/b.ts deliverOutbound", "src/lib/d.ts * from packages/webhooks/src/outbound.ts"]);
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
    const [each, all] = oneFileEach(CONTRACTS, (name, from) => `${word} { ${name} as Other } from "${from}";\nexport type T = Other;\n`);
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
  "import type m = require": { [FILE]: `import type mail = require("@/lib/email-system");\nexport type A = typeof mail.sendPlatformEmail;\n` },
  "a type import that is exported": { [FILE]: `import type { sendPlatformEmail } from "@/lib/email-system";\nexport { sendPlatformEmail };\n` },
};

it.each(Object.entries(AS_A_TYPE))("4 a type-only use of a writer passes: %s", (_form, files) => {
  expect(found(files)).toEqual([]);
}, 120_000);

it("4 another function of the same name and a test pass", () => {
  const r = check({
    "src/lib/d.ts": `function sendPlatformEmail() {}\nexport const d = () => sendPlatformEmail();\n`,
    "src/lib/own/mail.ts": `export const sendPlatformEmail = () => 1;\n`,
    "src/lib/e.ts": `import { sendPlatformEmail } from "./own/mail";\nexport const e = sendPlatformEmail();\n`,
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

it("7 a tracked source file that is missing from the working tree fails by name", () => {
  const at = tree({ [FILE]: HELPER });
  rmSync(join(at, FILE));
  const r = gate.runCheck({ repoRoot: at, env: envWithoutBase() });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`missing from the working tree: ${FILE}`);
}, 120_000);

// What the check was built for, written out: a person approves a text, and core
// puts it into an outside system by itself. An agent's step has to do that.
const PUBLISHES_ITSELF = {
  "a tool of the website": [
    "invokeConnectorInstanceTool",
    `import { invokeConnectorInstanceTool, type ConnectorInstanceInvokerDeps, type InvokerTrustedActor } from "@/lib/connector-instance-invoker";

export async function publishApprovedText(approved: { connectorKey: string; instanceId: string; postId: number; html: string }, actor: InvokerTrustedActor, deps: ConnectorInstanceInvokerDeps) {
  await invokeConnectorInstanceTool(
    { connectorKey: approved.connectorKey, instanceId: approved.instanceId, toolName: "update-post", args: { id: approved.postId, content: approved.html, status: "publish" }, actor },
    deps,
  );
}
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

it("10 every contract file of project tools and templates is watched, and the three names from elsewhere", () => {
  const names = { ...PROJECT_NAMES, ...Object.fromEntries(PROJECT_FILES.map((rel) => [`read${rel.length}`, rel])) };
  const [each, all] = oneFileEach(names, (name, from) => `import type { ${name} as Other } from "${from}";\nexport type T = typeof Other;\n`);
  expect(found(each).sort()).toEqual(all);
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

it("12 the id of a project tool's capability, written out, counts like its constant", () => {
  expect(found({
    "src/lib/own/registry.ts": `export const resolveCapabilityProviders = (id: string) => [id];`,
    "src/lib/a.ts": `import { resolveCapabilityProviders } from "./own/registry";\nexport const f = () => resolveCapabilityProviders("pm-work-store");`,
    "src/lib/b.ts": "export const ID = `pm-provider`;",
    // Other ids that only hold these words, and a comment.
    "src/lib/c.ts": `// "pm-provider"\nexport const f = ["pm-schedule-reconcile", "pm-work-store-selection"];`,
  })).toEqual([`src/lib/a.ts "pm-work-store"`, `src/lib/b.ts "pm-provider"`]);
  const source = `export const ID = "pm-work-store";\n`;
  const recorded = check({ [FILE]: source }, { recorded: [{ ...RECORDED, imports: ['"pm-work-store"'] }] });
  expect(recorded.ok, text(recorded)).toBe(true);
  const allowed = check({ [FILE]: source }, { allowed: [{ ...ALLOWED, imports: ['"pm-work-store"'] }] });
  expect(allowed.ok).toBe(false);
  expect(text(allowed)).toContain("can only be recorded");
}, 120_000);

const table = (name) => `import { pgSchema } from "drizzle-orm/pg-core";\nconst s = pgSchema("c");\nexport const t = s.table("${name}", {});\n`;
const TABLE = { file: FILE, imports: ["table project_leases"], issue: "cinatra#1" };

it("13 a table of core's own for a project tool can only be recorded, with its issue", () => {
  for (const name of ["agent_run_pm_links", "project_instances", "project_leases", "project_dispatch_attempts"]) {
    const unlisted = check({ [FILE]: table(name) });
    expect(unlisted.ok, text(unlisted)).toBe(false);
    expect(text(unlisted)).toContain(`+ ${FILE} table ${name}`);
  }
  const other = check({ [FILE]: table("project_settings") });
  expect(other.ok, text(other)).toBe(true);
  const recorded = check({ [FILE]: table("project_leases") }, { recorded: [TABLE] });
  expect(recorded.ok, text(recorded)).toBe(true);
  const allowed = check({ [FILE]: table("project_leases") }, { allowed: [{ ...ALLOWED, imports: TABLE.imports }] });
  expect(allowed.ok).toBe(false);
  expect(text(allowed)).toContain("can only be recorded");
  const gone = check({}, { recorded: [TABLE] });
  expect(gone.ok).toBe(false);
  expect(text(gone)).toContain(`- ${FILE} table project_leases`);
}, 120_000);

it("14 against the base branch a table record passes only for a declaration the base holds", () => {
  const run = (baseFiles) => {
    const f = makeFloorRepo({ base: { ...coreFiles(baseFiles), [gate.GATE_REL]: "// the check\n" }, head: coreFiles({ [FILE]: table("project_leases") }, { recorded: [TABLE] }) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  const held = run({ [FILE]: table("project_leases") });
  expect(held.ok, text(held)).toBe(true);
  for (const base of [{}, { [FILE]: table("project_settings") }]) {
    const added = run(base);
    expect(added.ok, text(added)).toBe(false);
    expect(text(added)).toContain("GREW");
  }
}, 120_000);

const twice = `${table("project_leases")}export const u = s.table("project_leases", {});\n`;
const BOTH = { ...TABLE, imports: ["table project_leases", "table project_leases #2"] };

it("15 each declaration of a table in a file is counted, and the count only shrinks", () => {
  const second = check({ [FILE]: twice }, { recorded: [TABLE] });
  expect(second.ok, text(second)).toBe(false);
  expect(text(second)).toContain(`+ ${FILE} table project_leases #2`);
  const one = check({ [FILE]: table("project_leases") }, { recorded: [BOTH] });
  expect(one.ok, text(one)).toBe(false);
  expect(text(one)).toContain(`- ${FILE} table project_leases #2`);
  const run = (before) => {
    const f = makeFloorRepo({ base: { ...coreFiles({ [FILE]: before }, { recorded: [TABLE] }), [gate.GATE_REL]: "// the check\n" }, head: coreFiles({ [FILE]: twice }, { recorded: [BOTH] }) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  const held = run(twice);
  expect(held.ok, text(held)).toBe(true);
  const added = run(table("project_leases"));
  expect(added.ok, text(added)).toBe(false);
  expect(text(added)).toContain("GREW");
}, 120_000);

it("16 a record on the base whose declaration the base no longer has does not count", () => {
  const f = makeFloorRepo({ base: { ...coreFiles({ [FILE]: table("project_settings") }, { recorded: [TABLE] }), [gate.GATE_REL]: "// the check\n" }, head: coreFiles({ [FILE]: table("project_leases") }, { recorded: [TABLE] }) });
  roots.push(f.root);
  const back = gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  expect(back.ok, text(back)).toBe(false);
  expect(text(back)).toContain("GREW");
}, 120_000);

const ADMIN = `import { requireWordPressInstanceAdmin, resolveWordPressInstanceAdmin } from "@/lib/connector-client-providers";\n`;
const SITE = `{ siteUrl: "https://example.com" }`;
const REGISTER = "webhookSubscriptions.register";
const REMOVE = "webhookSubscriptions.remove";
// Core decides by itself that a connected site gets or loses a webhook.
const CHANGES_THE_SITE = {
  "a call on the client": [`${ADMIN}export const f = () => requireWordPressInstanceAdmin().webhookSubscriptions.register(${SITE}, { target_url: "x" });\n`, REGISTER],
  "the removal, on the client that may be absent": [`${ADMIN}export const f = () => resolveWordPressInstanceAdmin()?.webhookSubscriptions.remove(${SITE}, "1");\n`, REMOVE],
  "a client kept in a variable": [`${ADMIN}export async function f() {\n  const { webhookSubscriptions: hooks } = requireWordPressInstanceAdmin();\n  await hooks.register(${SITE}, { target_url: "x" });\n}\n`, REGISTER],
  "the member taken out of the client": [`${ADMIN}export async function f() {\n  const { webhookSubscriptions: { remove: drop } } = requireWordPressInstanceAdmin();\n  await drop(${SITE}, "1");\n}\n`, REMOVE],
  "the member by its written-out name": [`${ADMIN}export const f = () => requireWordPressInstanceAdmin().webhookSubscriptions["register"](${SITE}, { target_url: "x" });\n`, REGISTER],
  "its written-out name on the client that may be absent": [`${ADMIN}export const f = () => resolveWordPressInstanceAdmin()?.webhookSubscriptions["register"](${SITE}, { target_url: "x" });\n`, REGISTER],
  "its written-out name on a variable that may be absent": [`${ADMIN}export async function f() {\n  const hooks = resolveWordPressInstanceAdmin()?.webhookSubscriptions;\n  await hooks?.["remove"](${SITE}, "1");\n}\n`, REMOVE],
  "the member taken in a parameter": [`import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\nexport const f = ({ register: add }: WordPressInstanceAdminClient["webhookSubscriptions"]) => add(${SITE}, { target_url: "x" });\n`, REGISTER],
  "the member taken in a parameter that may be absent": [`${ADMIN}import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\nexport const f = ({ remove }: WordPressInstanceAdminClient["webhookSubscriptions"] | undefined = requireWordPressInstanceAdmin().webhookSubscriptions) => remove(${SITE}, "1");\n`, REMOVE],
  "the member taken by a computed text name": [`${ADMIN}export async function f() {\n  const { ["register"]: add } = requireWordPressInstanceAdmin().webhookSubscriptions;\n  await add(${SITE}, { target_url: "x" });\n}\n`, REGISTER],
  "the member taken by a computed text name in backticks, in a parameter": [`import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\nexport const f = ({ [\`remove\`]: drop }: WordPressInstanceAdminClient["webhookSubscriptions"]) => drop(${SITE}, "1");\n`, REMOVE],
  "the member given to another function": [`${ADMIN}export const f = (each: (send: unknown) => void) => each(requireWordPressInstanceAdmin().webhookSubscriptions.register);\n`, REGISTER],
  "a client that another file hands over": [`import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\nexport const f = (client: WordPressInstanceAdminClient) => client.webhookSubscriptions.remove(${SITE}, "1");\n`, REMOVE],
  "the service core offers to connectors": [`import type { HostWordPressMcpService } from "@cinatra-ai/sdk-extensions";\nexport const f = (site: Pick<HostWordPressMcpService, "webhookSubscriptions">) => site.webhookSubscriptions.register(${SITE}, { target_url: "x" });\n`, REGISTER],
};

it.each(Object.entries(CHANGES_THE_SITE))("17 core changes the webhooks of a connected site by itself: %s", (_form, [source, name]) => {
  const r = check({ [FILE]: source });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${FILE} ${name}`);
}, 120_000);

it("18 what manages the connection passes, and so does a function of core's own with the same name", () => {
  expect(found({
    "src/lib/a.ts": `${ADMIN}export async function f() {\n  const admin = requireWordPressInstanceAdmin();\n  await admin.webhookSubscriptions.list(${SITE});\n  await admin.saveWordPressInstance(${SITE});\n  await admin.deleteInstance("1");\n  return resolveWordPressInstanceAdmin()?.readInstanceById("1");\n}\n`,
    "src/lib/b.ts": `import { requireDrupalInstanceAdmin } from "@/lib/connector-client-providers";\nexport async function f() {\n  await requireDrupalInstanceAdmin().saveInstance(${SITE});\n  await requireDrupalInstanceAdmin().deleteInstance("1");\n}\n`,
    "src/lib/c.ts": `const own = { webhookSubscriptions: { register: (id: string) => id, remove: (id: string) => id } };\nconst { register } = own.webhookSubscriptions;\nexport const f = () => [register("1"), own.webhookSubscriptions.remove("1")];\n`,
    "src/lib/d.ts": `import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\nexport type Register = WordPressInstanceAdminClient["webhookSubscriptions"]["register"];\n`,
  })).toEqual([]);
}, 120_000);

const HOOKS = `${ADMIN}import type { WordPressInstanceAdminClient } from "@/lib/connector-client-providers";\ntype Hooks = WordPressInstanceAdminClient["webhookSubscriptions"];\n`;

it("18 another member taken by a computed text name passes, and so does the member of an object of core's own", () => {
  expect(found({
    "src/lib/a.ts": `${HOOKS}export async function f() {\n  const { ["list"]: all } = requireWordPressInstanceAdmin().webhookSubscriptions;\n  return all(${SITE});\n}\n`,
    "src/lib/b.ts": `const own = { register: (id: string) => id };\nconst { ["register"]: add } = own;\nexport const f = () => add("1");\n`,
  })).toEqual([]);
}, 120_000);

it("18 a parameter taken apart in a type or in a declaration without a body is no use", () => {
  const r = check({
    "src/lib/a.ts": `${HOOKS}export type Send = ({ register }: Hooks) => void;\nexport type Make = new ({ remove: drop }: Hooks) => object;\n`,
    "src/lib/b.ts": `${HOOKS}export interface Sender {\n  run({ ["register"]: add }: Hooks): void;\n  each: ({ webhookSubscriptions: { remove } }: WordPressInstanceAdminClient) => void;\n}\n`,
    "src/lib/c.ts": `${HOOKS}export declare function send({ register }: Hooks): void;\nexport abstract class Sender {\n  abstract run({ remove }: Hooks): void;\n}\n`,
  });
  expect(r.ok, text(r)).toBe(true);
}, 120_000);

it("17 beside such a type, the function that takes the parameter apart counts once", () => {
  const r = check({ [FILE]: `${HOOKS}type Send = ({ register }: Hooks) => unknown;\nexport const f: Send = ({ register }) => register(${SITE}, { target_url: "x" });\n` });
  expect(r.ok, text(r)).toBe(false);
  expect(r.lines.filter((l) => l.startsWith("  + "))).toEqual([`  + ${FILE} ${REGISTER}`]);
}, 120_000);

// As core does it for the connector: the service it offers calls the client with what the connector gave.
const PASSES_ON_CALL = `${ADMIN}import type { HostWordPressMcpService } from "@cinatra-ai/sdk-extensions";
export const service = {
  readInstanceById: (id) => requireWordPressInstanceAdmin().readInstanceById(id),
  webhookSubscriptions: {
    list: (site) => requireWordPressInstanceAdmin().webhookSubscriptions.list(site),
    register: (site, subscription) => requireWordPressInstanceAdmin().webhookSubscriptions.register(site, subscription),
    remove: (site, id) => requireWordPressInstanceAdmin().webhookSubscriptions.remove(site, id),
  },
} satisfies HostWordPressMcpService;
`;
const WEBHOOKS = { file: FILE, imports: [REGISTER, REMOVE], kind: "hands out a client", reason: "Passes the connector's own call on." };

it("19 the file that passes the connector's call on is listed; a further use in it fails, and so does a listed use that is gone", () => {
  const passed = check({ [FILE]: PASSES_ON_CALL }, { allowed: [WEBHOOKS] });
  expect(passed.ok, text(passed)).toBe(true);
  const further = check({ [FILE]: `${PASSES_ON_CALL}export const start = () => requireWordPressInstanceAdmin().webhookSubscriptions.register(${SITE}, { target_url: "x" });\n` }, { allowed: [WEBHOOKS] });
  expect(further.ok, text(further)).toBe(false);
  expect(text(further)).toContain(`+ ${FILE} ${REGISTER} #2`);
  const gone = check({ [FILE]: `export const f = 1;\n` }, { allowed: [WEBHOOKS] });
  expect(gone.ok, text(gone)).toBe(false);
  expect(text(gone)).toContain(`- ${FILE} ${REMOVE}`);
}, 120_000);

it("20 a contract that no longer declares a watched member fails", () => {
  const r = check({ "src/lib/connector-client-providers.ts": `${Object.entries(CONTRACTS).filter(([, rel]) => rel === "src/lib/connector-client-providers.ts").map(([name]) => `export const ${name} = 1;\n`).join("")}export type WordPressInstanceAdminClient = { listInstances(): string[] };\n` });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain("no longer declares `WordPressInstanceAdminClient.webhookSubscriptions.register`");
}, 120_000);

// A type for the tasks of a project tool, and a table for them, as code is normally written here (cinatra#8001).
const TASK_TYPE = `export interface ProjectTask {\n  id: string;\n  title: string;\n  dueDate?: string | null;\n}\n`;
const columns = (body) => `import { pgSchema, text } from "drizzle-orm/pg-core";\nconst s = pgSchema("c");\nexport const t = s.table("project_tasks", ${body});\n`;
const TASK_TABLE = columns(`{ id: text("id").primaryKey(), title: text("title").notNull(), dueDate: text("due_date") }`);
const FAILS = "core declares a type, a table or an operation for tasks";

it("21 a type and a table for the tasks of a project tool fail", () => {
  const r = check({ [FILE]: TASK_TYPE, "packages/agents/src/project-tasks.ts": TASK_TABLE });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(FAILS);
  expect(text(r)).toContain(`+ ${FILE} task fields ProjectTask`);
  expect(text(r)).toContain("+ packages/agents/src/project-tasks.ts task fields project_tasks");
  expect(text(r)).toContain("name it to the maintainers");
}, 120_000);

it("22 each written form of such a type and table is read", () => {
  const forms = {
    "type A = { name: string; assignee: string };": ["task fields A"],
    "class B { title = \"\"; dueAt = null; }": ["task fields B"],
    "class F { constructor(readonly title: string, private dueDate: string) {} }": ["task fields F"],
    "class G { name = \"\"; constructor(public assignee: string) {} }": ["task fields G"],
    "class H { #title = \"\"; #dueDate = null; }": ["task fields H"],
    "interface I { get title(): string; set deadline(value: string) }": ["task fields I"],
    "type J = { [\"title\"]: string; [\"dueDate\"]: string };": ["task fields J"],
    "export const c = (task: { title: string; deadline: string }) => task;": ["task fields task"],
    "type D = { \"title\": string; due_date: string };": ["task fields D"],
    "type E = { name: string; parts: { title: string; dependsOn: string[] }[] };": ["task fields parts"],
    [columns(`{ label: text("title"), due: text("due_date") }`)]: ["task fields project_tasks"],
    [columns(`{ label: text("title").notNull(), due: text("due_date").default("a").notNull() }`)]: ["task fields project_tasks"],
    [columns(`(c) => { return { title: c.text(), dueAt: c.text() }; }`)]: ["task fields project_tasks"],
    "export const k = (input: any) => (input as { title: string; dueDate: string }).title;": ["task fields k"],
    [columns(`(c) => ({ title: c.text(), assigneeId: c.text() })`)]: ["task fields project_tasks"],
    [`import { pgTable, text } from "drizzle-orm/pg-core";\nexport const t = pgTable("tasks", { name: text("name"), startDate: text() });`]: ["task fields tasks"],
  };
  const field = ["dueOn", "assignees", "assigneeIds"].map((f) => `type T_${f} = { title: string; ${f}: string };`);
  const files = [...Object.keys(forms), ...field];
  const wanted = [...Object.values(forms), ["task fields T_dueOn"], ["task fields T_assignees"], ["task fields T_assigneeIds"]];
  const all = found(Object.fromEntries(files.map((source, i) => [`src/lib/form-${i}.ts`, `${source}\nexport {};\n`])));
  expect(files.map((_, i) => all.filter((k) => k.startsWith(`src/lib/form-${i}.ts `)).map((k) => k.slice(k.indexOf(" ") + 1)))).toEqual(wanted);
}, 120_000);

it("23 a type with a name and no planning field passes, and one with a planning field and no name", () => {
  const right = `export interface Team { id: string; name: string; title: string; status: string }
export type Window = { startDate: string; dueDate: string };
export const window = { title: "Review", dueDate: "2027-01-01" };
export type Label = { nameOfTask: string; dueDates: string[]; assigneeName: string };
export class Report { constructor(title: string, dueDate: string) { void [title, dueDate]; } }
const title = "a", dueDate = "b";
export type Keys = { [title]: string; [dueDate]: string };
`;
  const both = found({ [FILE]: right, "src/lib/wrong.ts": TASK_TYPE });
  expect(both).toEqual(["src/lib/wrong.ts task fields ProjectTask"]);
  // The name of a column is a text; a variable that is given to the column is no name.
  expect(found({ [FILE]: columns(`{ label: text(title), due: text(dueDate) }`), "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task fields project_tasks"]);
}, 120_000);

const OPERATIONS = ["createWorkItem", "updateWorkItem", "closeWorkItem", "getWorkItem", "getWorkItemByKey", "listWorkItems", "upsertTriggerTask", "readTriggerTask", "deleteTriggerTask"];

it("24 each operation on tasks that core declares itself counts, in each written form", () => {
  const each = found(Object.fromEntries(OPERATIONS.map((name) => [`src/lib/${name}.ts`, `export async function ${name}() {}\n`])));
  expect(each).toEqual(OPERATIONS.map((name) => `src/lib/${name}.ts operation ${name}`).sort());
  const forms = ["export type T = { readTriggerTask: () => void };", "export interface T { readTriggerTask(): void }", "export class T { readTriggerTask() {} }", "export class T { readTriggerTask = () => null; }", "export const t = { readTriggerTask: () => null };", "export const t = { readTriggerTask() {} };", "export class T { constructor(readonly readTriggerTask: () => Promise<void>) {} }", "export class T { #readTriggerTask() {} }", "export const t = { [\"readTriggerTask\"]: () => null };", "export const t = { get readTriggerTask() { return null; } };", "export class T { set readTriggerTask(value: any) {} }", "export const f = function readTriggerTask() {};"];
  const all = found(Object.fromEntries(forms.map((source, i) => [`src/lib/form-${i}.ts`, source])));
  expect(all).toEqual(forms.map((_, i) => `src/lib/form-${i}.ts operation readTriggerTask`).sort());
}, 120_000);

it("25 each place that takes an operation out of an object counts; another name or a text does not", () => {
  const forms = ["export const a = (s: any) => s.createWorkItem({});", "export const a = (s: any) => s?.createWorkItem;", "export const a = (s: any) => s[\"createWorkItem\"]({});", "export const a = (s: any) => { const { createWorkItem: make } = s; return make; };", "export const a = ({ createWorkItem }: any) => createWorkItem;", "export const a = (s: any) => { const { [\"createWorkItem\"]: make } = s; return make; };"];
  // A binding of any other kind is no operation: the failure lists each form that is wrongly read.
  const right = [
    `// createWorkItem\nexport const createWorkItems = (s: any) => [s.createItem, "createWorkItem"];`,
    "export const f = (rows: string[], createWorkItem: number) => rows[createWorkItem];",
    "export const f = (rows: string[]) => { const createWorkItem = 0; return rows[createWorkItem]; };",
    "export const f = (rows: any[]) => { const createWorkItem = rows.find((r) => r.id); return createWorkItem; };",
    "export const f = async (load: any) => { const createWorkItem = await load(() => 1); return createWorkItem; };",
    "export const f = () => { let createWorkItem: string | undefined; return createWorkItem; };",
    "export const f = (input: any) => { const { id, ...createWorkItem } = input; return [id, createWorkItem]; };",
    "export const f = ({ id, ...createWorkItem }: any) => [id, createWorkItem];",
    "export const f = (input: any) => { let id, createWorkItem; ({ id, ...createWorkItem } = input); return [id, createWorkItem]; };",
    "export const f = (input: any) => { const { id: createWorkItem = 1 } = input; return createWorkItem; };",
    "export const f = (input: any) => { const { a: { id: createWorkItem } } = input; return createWorkItem; };",
    "export const f = (input: any) => { let createWorkItem; ({ id: createWorkItem } = input); return createWorkItem; };",
    "export const f = (input: any) => { const [createWorkItem, ...getWorkItem] = input; return [createWorkItem, getWorkItem]; };",
    "export const f = (createWorkItem = 1, ...getWorkItem: any[]) => [createWorkItem, getWorkItem];",
    "export const f = () => { try { return 1; } catch (createWorkItem) { return createWorkItem; } };",
    "export const f = (rows: any) => { for (const createWorkItem of rows) void createWorkItem; for (const getWorkItem in rows) void getWorkItem; for (let i = 0, listWorkItems = 1; i < listWorkItems; i++) void i; };",
    "export const f = (rows: any, createWorkItem: string) => { const { [createWorkItem]: row } = rows; return { [createWorkItem]: row }; };",
    "export class T { constructor(createWorkItem: number) { void createWorkItem; } }",
    `import createWorkItem, { getWorkItem, b as listWorkItems } from "./names";\nexport const all = [createWorkItem, getWorkItem, listWorkItems];`,
    `import * as createWorkItem from "./names";\nexport const all = [createWorkItem];`,
    // A parameter taken apart in a type or in a declaration without a body takes nothing.
    "export type F = ({ createWorkItem }: any) => void;",
    "export declare function f({ createWorkItem }: any): void;",
    // Not read yet: a variable, also when it holds a function.
    "export const createWorkItem = async () => null;",
    "export const f = (opts: any) => { const createWorkItem = opts.create ?? (async () => null); return createWorkItem(); };",
  ];
  const names = "const a = 1;\nexport const b = 2;\nexport default a;\n";
  expect(right.filter((source) => found({ "src/lib/names.ts": names, "src/lib/right.ts": `${source}\n` }).length)).toEqual([]);
  const all = found(Object.fromEntries(forms.map((source, i) => [`src/lib/form-${i}.ts`, source])));
  expect(all).toEqual(forms.map((_, i) => `src/lib/form-${i}.ts operation createWorkItem`));
}, 120_000);

it("26 such a place can only be recorded, with its issue, and a record whose place is gone fails", () => {
  const source = `${TASK_TYPE}export function createWorkItem() {}\nexport const o = { createWorkItem };\n`;
  const imports = ["task fields ProjectTask", "operation createWorkItem", "operation createWorkItem #2"];
  const entry = { file: FILE, imports, issue: "cinatra#1" };
  const recorded = check({ [FILE]: source }, { recorded: [entry] });
  expect(recorded.ok, text(recorded)).toBe(true);
  for (const issue of [undefined, "", "later"]) {
    const none = check({ [FILE]: source }, { recorded: [{ ...entry, issue }] });
    expect(none.ok, text(none)).toBe(false);
    expect(text(none)).toContain("names no issue");
  }
  for (const name of imports) {
    const allowed = check({ [FILE]: source }, { allowed: [{ ...ALLOWED, imports: [name] }], recorded: [{ ...entry, imports: imports.filter((i) => i !== name) }] });
    expect(allowed.ok, text(allowed)).toBe(false);
    expect(text(allowed)).toContain("can only be recorded");
    expect(text(allowed)).toContain(`  ${FILE} ${name}`);
  }
  const gone = check({ [FILE]: TASK_TYPE }, { recorded: [entry] });
  expect(gone.ok, text(gone)).toBe(false);
  expect(text(gone)).toContain(`- ${FILE} operation createWorkItem #2`);
}, 120_000);

const OPERATION = "export const o = { createWorkItem: () => null };\n";

it.each([
  ["task fields ProjectTask", TASK_TYPE, TASK_TYPE.replace("dueDate", "created")],
  ["task fields project_tasks", TASK_TABLE, TASK_TABLE.replace("dueDate", "created").replace("due_date", "created")],
  ["operation createWorkItem", OPERATION, OPERATION.replace("createWorkItem", "createItem")],
])("27 against the base branch the count of `%s` only shrinks", (name, once, none) => {
  const again = `${once}export namespace again {\n${once.replace(/^import .*\nconst .*\n/, "")}}\n`;
  const run = (before, after, times) => {
    const names = [name, `${name} #2`].slice(0, times);
    const record = (imports) => ({ recorded: imports.length ? [{ file: FILE, imports, issue: "cinatra#1" }] : [] });
    // The base's list names every place of the change: only the base's source says what is new.
    const f = makeFloorRepo({ base: { ...coreFiles(before === null ? {} : { [FILE]: before }, record(names)), [gate.GATE_REL]: "// the check\n" }, head: coreFiles({ [FILE]: after }, record(names)) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  for (const [before, after, times] of [[once, once, 1], [again, again, 2], [again, once, 1]]) {
    const held = run(before, after, times);
    expect(held.ok, text(held)).toBe(true);
  }
  for (const [before, after, times, grown] of [[null, once, 1, name], [none, once, 1, name], [once, again, 2, `${name} #2`]]) {
    const added = run(before, after, times);
    expect(added.ok, text(added)).toBe(false);
    expect(text(added)).toContain("GREW");
    expect(text(added)).toContain(`${FILE} ${grown}`);
  }
}, 120_000);

// The same name twice in one file is ordinary code: the schema of a table here, a parameter or another value there.
const DRIZZLE = 'import { pgSchema, pgTable, text } from "drizzle-orm/pg-core";\n';
const TASK_COLUMNS = "{ title: text(), dueDate: text() }";

it.each([
  ["a parameter", "export function without(schema: unknown, pgTable: unknown, pgSchema: unknown) { return [schema, pgTable, pgSchema]; }"],
  ["a const of another function", "export function other() { const schema = {}, pgTable = 1, pgSchema = 2; return [schema, pgTable, pgSchema]; }"],
  ["a name taken out of a value", "export const other = ({ schema, pgTable, pgSchema }: any) => [schema, pgTable, pgSchema];"],
])("28 a table is read beside %s of the same name", (_, elsewhere) => {
  const files = {
    "src/lib/a.ts": `${DRIZZLE}${elsewhere}
export function tables(name: string) {
  const schema = pgSchema(name);
  return { tasks: schema.table("tasks", ${TASK_COLUMNS}), leases: schema.table("project_leases", {}) };
}
`,
    "src/lib/b.ts": `${DRIZZLE}${elsewhere}
export const tasks = pgTable("tasks", ${TASK_COLUMNS});
export const leases = pgSchema("c").table("project_leases", {});
`,
  };
  expect(found(files).sort()).toEqual(["src/lib/a.ts table project_leases", "src/lib/a.ts task fields tasks", "src/lib/b.ts table project_leases", "src/lib/b.ts task fields tasks"]);
}, 120_000);

it("29 a name that stands for something else in its own scope declares no table", () => {
  const right = `${DRIZZLE}const schema = pgSchema("c");
export const notes = schema.table("notes", { title: text() });
export function page(schema: any) { return [schema.table("tasks", ${TASK_COLUMNS}), schema.table("project_leases", {})]; }
export function draw(pgTable: any) { return [pgTable("tasks", ${TASK_COLUMNS}), pgTable("project_leases", {})]; }
`;
  expect(found({ [FILE]: right, "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task fields project_tasks"]);
}, 120_000);

it("30 a file with a table that does not parse fails, never passes", () => {
  const r = check({ [FILE]: `${DRIZZLE}export const t = pgTable("notes", {);\n` });
  expect(r.ok).toBe(false);
  expect(text(r)).toContain(`${FILE} does not parse`);
}, 120_000);

// A member that is no field of the object: it does something, stands on the class itself, or may not be there.
it.each([
  ["a method of an interface", "export interface Module { name: string; dependsOn(other: Module): boolean }"],
  ["an optional method of a type", "export type Row = { title: string; assignee?(id: string): void };"],
  ["a method of a class", "export class Task { title = \"\"; dueDate() { return null; } }"],
  ["a method without a body", "export abstract class Plan { name = \"\"; abstract deadline(): string; }"],
  ["a method as the name", "export interface Named { title(): string; dueDate: string }"],
  ["a function type", "export type Column = { name: string; assignee: (id: string) => void };"],
  ["an optional function type", "export type Cell = { name: string; dueDate?: ((id: string) => string) | null };"],
  ["a field that holds a function", "export class View { title = \"\"; deadline = () => null; startDate = function () {}; }"],
  ["a function given to the constructor", "export class Rule { constructor(readonly name: string, readonly dependsOn: (id: string) => boolean) {} }"],
  ["a static member", "export class Report { static title = \"Report\"; dueDate = null; }"],
  ["a field that may not be there", "export type Plain = { title: string; dueDate?: never };"],
  ["a field that is never set", "export type Notice = { title: string; dueDate?: undefined };"],
  ["a function type with a name", "type Matches = (id: string) => boolean;\nexport type ByName = { name: string; dependsOn?: Matches };"],
  ["a function type of another file", "import type { Matches } from \"./matches\";\nexport type ByImport = { name: string; dependsOn: Matches | null };"],
  ["the type of a function", "export function ids() { return []; }\nexport type ByFunction = { name: string; dependsOn: typeof ids };"],
  ["an interface that is called", "interface Reads { (id: string): string }\nexport interface ByCall { title: string; deadline: Reads }"],
  ["a function the constructor falls back to", "export class Clock { constructor(readonly name: string, private readonly deadline = () => Date.now()) {} }"],
])("31 %s is no field", (_, source) => {
  expect(found({ [FILE]: `${source}\n`, "src/lib/matches.ts": "export type Matches = (id: string) => boolean;\n", "src/lib/wrong.ts": TASK_TYPE })).toEqual(["src/lib/wrong.ts task fields ProjectTask"]);
}, 120_000);

it("32 a field counts beside a method, a function or a static member", () => {
  const beside = {
    "src/lib/a.ts": "export interface A { title: string; dueDate: string; dependsOn(other: A): boolean; assignee: () => string }\n",
    "src/lib/b.ts": "export class B { static create() { return new B(); } name = \"\"; dueAt = null; title() { return this.name; } }\n",
    "src/lib/c.ts": "export class C { get title() { return \"\"; } get dueDate() { return null; } }\n",
    "src/lib/d.ts": "export class D { constructor(readonly title: string, readonly dueDate: string | null, readonly done: () => void) {} }\n",
    "src/lib/e.ts": "export type E = { title: string | (() => string); dueDate: string | null };\n",
    "src/lib/f.ts": "import type { Day } from \"./day\";\nimport type { Unknown } from \"some-package\";\ntype Name = string | undefined;\nexport type F = { name: Name; dueDate?: Day; assignee: Unknown };\n",
    "src/lib/day.ts": "export type Day = Date | null;\n",
  };
  expect(found(beside).sort()).toEqual(["src/lib/a.ts task fields A", "src/lib/b.ts task fields B", "src/lib/c.ts task fields C", "src/lib/d.ts task fields D", "src/lib/e.ts task fields E", "src/lib/f.ts task fields F"]);
}, 120_000);
