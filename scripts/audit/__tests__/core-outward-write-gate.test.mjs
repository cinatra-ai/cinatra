// Tests for the check that core puts nothing into an outside system itself
// (cinatra#7962, first stage). Every fixture case reads a made-up core tree with
// each watched name in the file the check looks for it. One test runs the check
// over the real tree (the test of record: this file runs in the root suite).
// red-first-expect: [core-outward-write]

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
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
  syncRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  deleteRunTriggerPmTask: "src/lib/pm-integration-providers.ts",
  pushSkillStoreToGitHub: "packages/skills/src/github.ts",
  googleApiFetch: "packages/google-oauth-connection/src/index.ts",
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
  "@cinatra-ai/sdk-extensions": ["./packages/sdk-extensions/src/index.ts"],
  "@cinatra-ai/sdk-extensions/project-template-contract": ["./packages/sdk-extensions/src/project-template-contract.ts"],
  "@cinatra-ai/sdk-extensions/email-contract": ["./packages/sdk-extensions/src/email-connector-contract.ts"],
};
/** The options TypeScript reads core with: the product's own, which the check takes from the tree it reads. */
const OPTIONS = ts.parseConfigFileTextToJson("tsconfig.json", readFileSync(new URL("../../../tsconfig.json", import.meta.url), "utf8")).config.compilerOptions;
const PROJECT_TYPES = { "pm-work-store-contract.ts": ["PmWorkItem", "PmWorkStore"], "project-template-contract.ts": ["ApprovalGate", "ProjectTemplate"] };
const PASSES_ON = [
  { file: "packages/skills/src/index.ts", imports: ["getRepositoryClient", "pushSkillStoreToGitHub"], kind: "core function", reason: "The package passes its own functions on." },
];

function coreFiles(extra = {}, list = {}) {
  const files = {
    "tsconfig.json": JSON.stringify({ compilerOptions: { ...OPTIONS, paths: PATHS } }),
    // A harmless function beside the writer; the writer itself is added below.
    "packages/google-oauth-connection/src/index.ts": `export const describe = 1;\n`,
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
    "src/lib/c.ts": `export * from "@cinatra-ai/google-oauth-connection";\n`,
  })).toEqual(["src/lib/a.ts sendPlatformEmail", "src/lib/b.ts sendPlatformEmail", "src/lib/c.ts googleApiFetch"]);
}, 120_000);

it("2 a file takes the file of a writer or a contract as a whole", () => {
  const forms = {
    a: `import * as hooks from "@cinatra-ai/google-oauth-connection";\nexport const f = hooks.googleApiFetch;`,
    b: `export const f = () => import("@cinatra-ai/google-oauth-connection").then((hooks) => hooks.googleApiFetch({}));`,
    b2: `export const f = () => (import("@cinatra-ai/google-oauth-connection") as Promise<typeof import("@cinatra-ai/google-oauth-connection")>).then((hooks) => hooks.googleApiFetch({}));`,
    c: `export const f = async () => { const { ...rest } = await import("@cinatra-ai/google-oauth-connection"); return rest; };`,
    d: `export const f = () => require("@cinatra-ai/google-oauth-connection");`,
    e: `import hooks = require("@cinatra-ai/google-oauth-connection");\nexport const f = hooks;`,
    f: `export * as hooks from "@cinatra-ai/google-oauth-connection";`,
  };
  const files = Object.fromEntries(Object.entries(forms).map(([k, source]) => [`src/lib/${k}.ts`, source]));
  expect(found(files)).toEqual(Object.keys(forms).map((k) => `src/lib/${k}.ts * from packages/google-oauth-connection/src/index.ts`));
  expect(found({ [FILE]: `import type * as mail from "@cinatra-ai/sdk-extensions/email-contract";\nexport type M = mail.EmailConnector;\n` })).toEqual([`${FILE} * from ${CONTRACTS.EmailConnector}`]);
}, 120_000);

it("2 a file that names what it takes is judged by that, also over a file in between", () => {
  expect(found({
    "src/lib/a.ts": `export const f = async () => { const { googleApiFetch: send } = await import("@cinatra-ai/google-oauth-connection"); await send({}); };`,
    "src/lib/b.ts": `export const f = () => { const { pushSkillStoreToGitHub } = require("@cinatra-ai/skills") as { pushSkillStoreToGitHub: () => void }; pushSkillStoreToGitHub(); };`,
    "src/lib/c.ts": `const pushSkillStoreToGitHub = () => 1;\nexport const f = async () => { const { skillName } = await import("@cinatra-ai/skills"); return [skillName, pushSkillStoreToGitHub()]; };`,
    "src/lib/d.ts": `import { skillName } from "@cinatra-ai/skills";\nconst pushSkillStoreToGitHub = () => 1;\nexport const f = [skillName, pushSkillStoreToGitHub()];`,
    "src/lib/f.ts": `export const f = async () => (await import("@cinatra-ai/skills")).pushSkillStoreToGitHub(1);`,
    "src/lib/g.ts": `export const f = async () => (await import("@/lib/own/mail")).address;`,
    "src/lib/own/mail.ts": `export { sendPlatformEmail } from "@/lib/email-system";\nexport const address = 1;`,
  })).toEqual(["src/lib/a.ts googleApiFetch", "src/lib/b.ts pushSkillStoreToGitHub", "src/lib/f.ts pushSkillStoreToGitHub", "src/lib/own/mail.ts sendPlatformEmail"]);
}, 120_000);

it("2 a name taken in then() or from Promise.all is read, over a file in between and from the file itself", () => {
  expect(found({
    "src/lib/own/other.ts": `export const other = 1;`,
    "src/lib/a.ts": `export const f = () => import("@cinatra-ai/skills").then(({ pushSkillStoreToGitHub: push }) => push(1));`,
    "src/lib/b.ts": `export const f = async () => { const [{ other }, { pushSkillStoreToGitHub }] = await Promise.all([import("./own/other"), import("@cinatra-ai/skills")]); return pushSkillStoreToGitHub(other); };`,
    "src/lib/c.ts": `export const f = () => import("@/lib/email-system").then(function ({ sendPlatformEmail }) { return sendPlatformEmail(1); });`,
    // Harmless functions of the same files, and the writer's name at another place of the list.
    "src/lib/d.ts": `export const f = () => import("@cinatra-ai/google-oauth-connection").then(({ describe }) => describe);`,
    "src/lib/e.ts": `export const f = async () => { const [{ describe }, { other }] = await Promise.all([import("@cinatra-ai/google-oauth-connection"), import("./own/other")]); return [describe, other]; };`,
    "src/lib/g.ts": `export const f = async () => { const [{ skillName }, { pushSkillStoreToGitHub }] = await Promise.all([import("@cinatra-ai/skills"), import("./own/hooks")]); return [skillName, pushSkillStoreToGitHub]; };`,
    "src/lib/own/hooks.ts": `export const pushSkillStoreToGitHub = 1;`,
  })).toEqual(["src/lib/a.ts pushSkillStoreToGitHub", "src/lib/b.ts pushSkillStoreToGitHub", "src/lib/c.ts sendPlatformEmail"]);
}, 120_000);

it("2 a name taken by an assignment is read", () => {
  expect(found({
    "src/lib/a.ts": `export const f = async () => { let push; ({ pushSkillStoreToGitHub: push } = await import("@cinatra-ai/skills")); return push(1); };`,
    "src/lib/b.ts": `export const f = async () => { let pushSkillStoreToGitHub; ({ pushSkillStoreToGitHub } = await import("@cinatra-ai/skills")); return pushSkillStoreToGitHub(1); };`,
    "src/lib/c.ts": `export const f = async () => { let describe; ({ describe } = await import("@cinatra-ai/google-oauth-connection")); return describe; };`,
    "src/lib/d.ts": `export const f = async () => { let rest; ({ ...rest } = await import("@cinatra-ai/google-oauth-connection")); return rest; };`,
  })).toEqual(["src/lib/a.ts pushSkillStoreToGitHub", "src/lib/b.ts pushSkillStoreToGitHub", "src/lib/d.ts * from packages/google-oauth-connection/src/index.ts"]);
}, 120_000);

// A file in between passes the writer on; each other file takes that one as a whole.
const PASS_ON = {
  "export { a } from": { of: `export { sendPlatformEmail } from "@/lib/email-system";` },
  "export { a as b } from": { of: `export { sendPlatformEmail as tell } from "@/lib/email-system";` },
  "import { a }, then export { a }": { of: `import { sendPlatformEmail } from "@/lib/email-system";\nexport { sendPlatformEmail };` },
  "export { a as default } from": { of: `export { sendPlatformEmail as default } from "@/lib/email-system";`, isDefault: true },
  "export * from": { of: `export * from "@/lib/email-system";` },
  "export { a } from, over two files": { of: `export { sendPlatformEmail } from "./FURTHER";`, further: `export { sendPlatformEmail } from "@/lib/email-system";` },
  "export * from, over two files": { of: `export * from "./FURTHER";`, further: `export * from "@/lib/email-system";` },
  "export * from a file with export { a } from": { of: `export * from "./FURTHER";`, further: `export { sendPlatformEmail } from "@/lib/email-system";` },
  "export { a } from a file with export * from": { of: `export { sendPlatformEmail } from "./FURTHER";`, further: `export * from "@/lib/email-system";` },
  // As a type, or another function: the file that takes it cannot call the writer.
  "export type { a } from": { of: `export type { sendPlatformEmail } from "@/lib/email-system";`, isHarmless: true },
  "export type * from": { of: `export type * from "@/lib/email-system";`, isHarmless: true },
  "export * from a file with export type * from": { of: `export * from "./FURTHER";`, further: `export type * from "@/lib/email-system";`, isHarmless: true },
  "export type * from a file with export { a } from": { of: `export type * from "./FURTHER";`, further: `export { sendPlatformEmail } from "@/lib/email-system";`, isHarmless: true },
  "export * from a file that only exports others": { of: `export * from "./FURTHER";`, further: `export { describe } from "@cinatra-ai/google-oauth-connection";`, isHarmless: true },
};
const TAKE_WHOLE = {
  "import * as m": (from) => `import * as mail from "${from}";\nexport const f = mail;`,
  "const m = await import()": (from) => `export const f = async () => { const mail = await import("${from}"); return mail; };`,
  "import().then((m) => ...)": (from) => `export const f = () => import("${from}").then((mail) => mail);`,
  "const { ...rest } = await import()": (from) => `export const f = async () => { const { ...rest } = await import("${from}"); return rest; };`,
  "require()": (from) => `export const f = () => require("${from}");`,
  "import m = require()": (from) => `import mail = require("${from}");\nexport const f = mail;`,
  "export * as m from": (from) => `export * as mail from "${from}";`,
  "export * from": (from) => `export * from "${from}";`,
};
const WHOLE_ROWS = Object.entries(PASS_ON).flatMap(([passed, how], i) => Object.entries(TAKE_WHOLE).map(([taken, source], k) => {
  const [between, further, file] = [`src/lib/own/pass-${i}`, `further-${i}`, `src/lib/each/take-${i}-${k}.ts`];
  const isStar = taken === "export * from"; // It names each writer, and it leaves a default export out.
  const what = how.isHarmless || (isStar && how.isDefault) ? [] : [`${file} ${isStar ? "sendPlatformEmail" : `* from ${between}.ts`}`];
  return { taken, passed, what, result: what.length ? "found" : "not found", file, files: {
    [`${between}.ts`]: how.of.replace("FURTHER", further),
    ...(how.further ? { [`src/lib/own/${further}.ts`]: how.further } : {}),
    [file]: source(`../own/pass-${i}`),
  } };
}));
let wholeFound;
it.each(WHOLE_ROWS)("2 a file in between is taken as a whole: $taken over $passed is $result", ({ file, what }) => {
  wholeFound ??= found(Object.assign({}, ...WHOLE_ROWS.map((row) => row.files)));
  expect(wholeFound.filter((k) => k.startsWith(`${file} `))).toEqual(what);
}, 120_000);

it("2 a package that passes a writer on is taken as a whole, and files that pass each other on end", () => {
  expect(found({
    "src/lib/a.ts": `export const f = async () => { const skills = await import("@cinatra-ai/skills"); await skills.pushSkillStoreToGitHub(1); };`,
    "src/lib/b.ts": `export * from "@cinatra-ai/skills";\n`,
    "src/lib/c.ts": `import * as own from "./own/one";\nexport const f = own.one;`,
    "src/lib/d.ts": `export const f = async () => { const { skillName, ...rest } = await import("@cinatra-ai/skills"); return [skillName, rest]; };`,
    "src/lib/own/one.ts": `export * from "./two";\nexport const one = 1;\n`,
    "src/lib/own/two.ts": `export * from "./one";\nexport type * from "@/lib/email-system";\n`,
  })).toEqual(["src/lib/a.ts * from packages/skills/src/index.ts", "src/lib/b.ts getRepositoryClient", "src/lib/b.ts pushSkillStoreToGitHub", "src/lib/d.ts * from packages/skills/src/index.ts"]);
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

it("4 a file that takes a file in between as a whole, as a type, passes", () => {
  expect(found({
    "src/lib/own/mail.ts": `export * from "@/lib/email-system";\n`,
    [FILE]: `import type * as mail from "./own/mail";\nexport type A = typeof mail.sendPlatformEmail;\n`,
  })).toEqual(["src/lib/own/mail.ts sendPlatformEmail"]);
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
  expect(text(grown)).toContain("GREW");
  expect(gate.recordedGrowth({ recorded: [] }, { recorded: [RECORDED] })).toEqual([KEY]);
  const removed = run({ recorded: [RECORDED] }, {}, {});
  expect(removed.ok, text(removed)).toBe(true);
}, 120_000);

it("7 a watched name that is no longer in its file fails", () => {
  const r = check({ "packages/google-oauth-connection/src/index.ts": "export const x = 1;\n" });
  expect(r.ok).toBe(false);
  expect(text(r)).toContain("no longer declares `googleApiFetch`");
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
    "src/lib/a.ts": `${HOOKS}export type Send = ({ register }: Hooks) => void;\nexport type Make = new ({ remove: drop }: Hooks) => { used: typeof drop };\n`,
    "src/lib/b.ts": `${HOOKS}export interface Sender {\n  run({ ["register"]: add }: Hooks): typeof add;\n  each: ({ webhookSubscriptions: { remove } }: WordPressInstanceAdminClient) => void;\n}\n`,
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

// A table for the tasks of a project tool, as code is normally written here (cinatra#8001).
const columns = (body) => `import { pgSchema, text } from "drizzle-orm/pg-core";\nconst s = pgSchema("c");\nexport const t = s.table("project_tasks", ${body});\n`;
const TASK_TABLE = columns(`{ id: text("id").primaryKey(), title: text("title").notNull(), dueDate: text("due_date") }`);
const FAILS = "core declares a table or an operation for tasks";

it("21 a table for the tasks of a project tool fails", () => {
  const r = check({ [FILE]: TASK_TABLE });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(FAILS);
  expect(text(r)).toContain(`+ ${FILE} task table project_tasks`);
  expect(text(r)).toContain("name it to the maintainers");
}, 120_000);

it("22 each written form of such a table is read", () => {
  const forms = {
    [columns(`{ label: text("title"), due: text("due_date") }`)]: ["task table project_tasks"],
    [columns(`{ label: text("title").notNull(), due: text("due_date").default("a").notNull() }`)]: ["task table project_tasks"],
    [columns(`(c) => { return { title: c.text(), dueAt: c.text() }; }`)]: ["task table project_tasks"],
    [columns(`(c) => ({ title: c.text(), assigneeId: c.text() })`)]: ["task table project_tasks"],
    // Given by an ordinary function expression.
    [columns(`function (c) { return { title: c.text(), dueAt: c.text() }; }`)]: ["task table project_tasks"],
    [columns(`function build(c) { const due = c.text("due_date"); return ({ label: c.text("title"), due: due, dueDate: due }); }`)]: ["task table project_tasks"],
    // With a type behind the columns, behind what a function returns, or behind the function.
    [columns(`{ title: text("title"), dueDate: text("due_date") } as const`)]: ["task table project_tasks"],
    [columns(`{ title: text("title"), dueDate: text("due_date") } satisfies Record<string, unknown>`)]: ["task table project_tasks"],
    [columns(`({ title: text("title"), dueDate: text("due_date") } as const) satisfies Record<string, unknown>`)]: ["task table project_tasks"],
    [columns(`(c) => ({ title: c.text(), dueDate: c.text() } as const)`)]: ["task table project_tasks"],
    [columns(`(c) => { return { title: c.text(), dueDate: c.text() } satisfies Record<string, unknown>; }`)]: ["task table project_tasks"],
    [columns(`function (c) { return { title: c.text(), dueDate: c.text() } as const; }`)]: ["task table project_tasks"],
    [columns(`((c) => ({ title: c.text(), dueDate: c.text() })) satisfies (c: any) => unknown`)]: ["task table project_tasks"],
    [columns(`(function (c) { return { title: c.text(), dueDate: c.text() }; }) as any`)]: ["task table project_tasks"],
    [`import { pgTable, text } from "drizzle-orm/pg-core";\nexport const t = pgTable("tasks", { name: text("name"), startDate: text() });`]: ["task table tasks"],
    [`import { pgTable, text } from "drizzle-orm/pg-core";\nexport const t = pgTable("tasks" as const, { name: text("name"), startDate: text() });`]: ["task table tasks"],
    [`import { pgSchema } from "drizzle-orm/pg-core";\nexport const t = pgSchema("c").table("project_leases" as const, {});`]: ["table project_leases"],
  };
  const fields = ["dueDate", "dueAt", "dueOn", "deadline", "startDate", "assignee", "assignees", "assigneeId", "assigneeIds", "dependsOn"].map((f) => columns(`{ title: text(), ${f}: text() }`));
  const files = [...Object.keys(forms), ...fields];
  const wanted = [...Object.values(forms), ...fields.map(() => ["task table project_tasks"])];
  const all = found(Object.fromEntries(files.map((source, i) => [`src/lib/form-${i}.ts`, `${source}\nexport {};\n`])));
  expect(files.map((_, i) => all.filter((k) => k.startsWith(`src/lib/form-${i}.ts `)).map((k) => k.slice(k.indexOf(" ") + 1)))).toEqual(wanted);
}, 120_000);

it("23 a table without a planning field passes, one without a title or a name, and a value", () => {
  const right = `import { pgSchema, text } from "drizzle-orm/pg-core";
const s = pgSchema("c");
export const teams = s.table("teams", { id: text("id"), name: text("name"), title: text("title"), status: text("status") });
export const windows = s.table("windows", { startDate: text("start_date"), dueDate: text("due_date") });
export const labels = s.table("labels", { nameOfTask: text("name_of_task"), dueDates: text("due_dates"), assigneeName: text("assignee_name") });
export const window = { title: "Review", dueDate: "2027-01-01" };
export const teams2 = s.table("teams2", { id: text("id"), title: text("title") } as const);
export const teams3 = s.table("teams3", { id: text("id"), title: text("title") } satisfies Record<string, unknown>);
export const teams4 = s.table("teams4", function (c) { const window = { title: "", dueDate: "" }; return { id: c.text(), title: c.text(), note: c.text(window.title) }; });
export const teams5 = s.table("teams5", function (c) { return { id: c.text(), dueDate: c.text() }; }, () => [{ title: "", dueDate: "" }]);
`;
  expect(found({ [FILE]: right, "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task table project_tasks"]);
  // A declaration file makes no table, by drizzle or by SQL text.
  const declared = { "src/types/drizzle.d.ts": TASK_TABLE, "src/types/sql.d.ts": "export declare const sql = `CREATE TABLE tasks (title text, due_date date)`;\n" };
  expect(found({ ...declared, "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task table project_tasks"]);
  // The name of a column is a text; a variable that is given to the column is no name.
  expect(found({ [FILE]: columns(`{ label: text(title), due: text(dueDate) }`), "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task table project_tasks"]);
}, 120_000);

const OPERATIONS = ["createWorkItem", "updateWorkItem", "closeWorkItem", "getWorkItem", "getWorkItemByKey", "listWorkItems", "upsertTriggerTask", "readTriggerTask", "deleteTriggerTask"];

/** Each form written with each of the nine operations, one file each, and the place each must give. */
const crossed = (forms) => {
  const files = OPERATIONS.flatMap((name) => forms.map((form, i) => ({ file: `src/lib/form-${i}-${name}.ts`, source: `${form(name)}\nexport {};\n`, name })));
  return { files: Object.fromEntries(files.map(({ file, source }) => [file, source])), places: files.map(({ file, name }) => `${file} operation ${name}`).sort() };
};

it("24 each operation on tasks that core declares itself counts, in each written form", () => {
  const { files, places } = crossed([
    (name) => `export async function ${name}() {}`,
    (name) => `export const f = function ${name}() {};`,
    (name) => `export type T = { ${name}: () => void };`,
    (name) => `export interface T { ${name}(): void }`,
    (name) => `export class T { ${name}() {} }`,
    (name) => `export class T { ${name} = () => null; }`,
    (name) => `export class T { #${name}() {} }`,
    (name) => `export class T { set ${name}(value: any) {} }`,
    (name) => `export class T { constructor(readonly ${name}: () => Promise<void>) {} }`,
    (name) => `export const t = { ${name}: () => null };`,
    (name) => `export const t = { ${name}() {} };`,
    (name) => `export const t = { ["${name}"]: () => null };`,
    (name) => `export const t = { get ${name}() { return null; } };`,
    (name) => `export const t = (${name}: any) => ({ ${name} });`,
    // A variable that holds a function.
    (name) => `export const ${name} = async () => null;`,
    (name) => `export const ${name} = function () { return null; };`,
    (name) => `export let ${name}: (id: string) => null = () => null;`,
    (name) => `export function f() { const ${name} = () => null; return ${name}(); }`,
    (name) => `export const ${name} = (() => null) satisfies () => null;`,
    (name) => `export function f() { for (let ${name} = () => null; ; ) return ${name}(); }`,
    // One behind a fallback or a choice, on either side.
    (name) => `export const f = (o: any) => { const ${name} = o.create ?? (async () => null); return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = o.create || function () { return null; }; return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = (() => null) ?? o.create; return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = (() => null) || o.create; return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = o.on && (() => null); return ${name}; };`,
    (name) => `export const f = (o: any) => { const ${name} = (o.seen(), () => null); return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = o.on ? () => null : o.create; return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = o.on ? o.create : () => null; return ${name}(); };`,
    (name) => `export const f = (o: any) => { const ${name} = o.a ? o.create : (o.b ?? (() => null)) as any; return ${name}(); };`,
    // One that is assigned later.
    (name) => `export const f = () => { let ${name}; ${name} = () => null; return ${name}(); };`,
    (name) => `export const f = (o: any) => { let ${name} = o.create; ${name} ??= async () => null; return ${name}(); };`,
    (name) => `export const f = (o: any) => { let ${name} = o.create; ${name} ||= () => null; return ${name}(); };`,
    (name) => `export const f = (o: any) => { let ${name} = o.create; ${name} &&= () => null; return ${name}(); };`,
    (name) => `export const f = (o: any) => { let ${name}: any; (${name} as any) = o.on ? () => null : o.create; return ${name}(); };`,
    (name) => `export const f = () => { let ${name}: any, other: any; ${name} = other = () => null; return [${name}, other]; };`,
  ]);
  expect(places).toHaveLength(9 * 35);
  expect(found(files).sort()).toEqual(places);
}, 120_000);

it("25 each place that takes an operation out of an object counts; another name or a text does not", () => {
  const { files, places } = crossed([
    (name) => `export const a = (s: any) => s.${name}({});`,
    (name) => `export const a = (s: any) => s?.${name};`,
    (name) => `export const a = (s: any) => s["${name}"]({});`,
    (name) => `export const a = (s: any) => { const { ${name}: make } = s; return make; };`,
    (name) => `export const a = ({ ${name} }: any) => ${name};`,
    (name) => `export const a = (s: any) => { const { ["${name}"]: make } = s; return make; };`,
  ]);
  expect(places).toHaveLength(9 * 6);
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
    // A variable that holds no function, or holds one only inside something else.
    "export const createWorkItem = null, getWorkItem = { make: () => null }, listWorkItems = [() => null];",
    "export declare const createWorkItem: () => Promise<void>;",
    "export const f = (createWorkItem = () => null, { make: getWorkItem = () => null }: any = {}) => [createWorkItem, getWorkItem];",
    "export const createItem = async () => null;",
    // A function that only decides, or that the variable never gets.
    "export const f = (o: any) => { const createWorkItem = (() => null) && o.list; return createWorkItem; };",
    "export const f = (o: any) => { const createWorkItem = (() => null) ? o.a : o.b; return createWorkItem; };",
    "export const f = (o: any) => { const createWorkItem = ((() => null), o.list); return createWorkItem; };",
    "export const f = (o: any) => { const createWorkItem = o.a === (() => null); return createWorkItem; };",
    // One assigned later that holds no function, and a comparison.
    "export const f = (o: any) => { let createWorkItem; createWorkItem = o.a ?? null; createWorkItem = { make: () => null }; return createWorkItem; };",
    "export const f = (o: any, createWorkItem: any) => createWorkItem === (() => null) || createWorkItem !== o.a;",
    "export const f = (o: any) => { let createItem; createItem = () => o; return createItem; };",
    // Not read yet: a function that a call makes.
    "export const f = (wrap: any) => { const createWorkItem = wrap(async () => null); return createWorkItem(); };",
  ];
  const names = "const a = 1;\nexport const b = 2;\nexport default a;\n";
  expect(right.filter((source) => found({ "src/lib/names.ts": names, "src/lib/right.ts": `${source}\n` }).length)).toEqual([]);
  expect(found(files).sort()).toEqual(places);
}, 120_000);

it("26 such a place can only be recorded, with its issue, and a record whose place is gone fails", () => {
  const source = `${TASK_TABLE}export function createWorkItem() {}\nexport const o = { createWorkItem };\n`;
  const imports = ["task table project_tasks", "operation createWorkItem", "operation createWorkItem #2"];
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
  const gone = check({ [FILE]: TASK_TABLE }, { recorded: [entry] });
  expect(gone.ok, text(gone)).toBe(false);
  expect(text(gone)).toContain(`- ${FILE} operation createWorkItem #2`);
}, 120_000);

const OPERATION = "export const o = { createWorkItem: () => null };\n";

it.each([
  ["task table project_tasks", TASK_TABLE, TASK_TABLE.replace("dueDate", "created").replace("due_date", "created")],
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
  expect(found(files).sort()).toEqual(["src/lib/a.ts table project_leases", "src/lib/a.ts task table tasks", "src/lib/b.ts table project_leases", "src/lib/b.ts task table tasks"]);
}, 120_000);

it("29 a name that stands for something else in its own scope declares no table", () => {
  const right = `${DRIZZLE}const schema = pgSchema("c");
export const notes = schema.table("notes", { title: text() });
export function page(schema: any) { return [schema.table("tasks", ${TASK_COLUMNS}), schema.table("project_leases", {})]; }
export function draw(pgTable: any) { return [pgTable("tasks", ${TASK_COLUMNS}), pgTable("project_leases", {})]; }
`;
  expect(found({ [FILE]: right, "src/lib/wrong.ts": TASK_TABLE })).toEqual(["src/lib/wrong.ts task table project_tasks"]);
}, 120_000);

it("30 a file with a table that does not parse fails, never passes", () => {
  const r = check({ [FILE]: `${DRIZZLE}export const t = pgTable("notes", {);\n` });
  expect(r.ok).toBe(false);
  expect(text(r)).toContain(`${FILE} does not parse`);
}, 120_000);

// A table made by SQL text, as the schema files of core write it (cinatra#8001).
const ddl = (statement, before = "") => `${before}export function queries(schemaName: string) {\n  const q = schemaName.replaceAll('"', '""');\n  return [{ text: \`${statement}\` }];\n}\n`;
const LEASES = 'CREATE TABLE IF NOT EXISTS "${q}"."project_leases" (\n    org_id text NOT NULL,\n    holder_id text NOT NULL\n  )';
const TASKS = 'CREATE TABLE IF NOT EXISTS "${q}"."project_tasks" (\n    id text PRIMARY KEY,\n    title text NOT NULL,\n    due_date timestamptz\n  )';
/** What each source gives, one file each, in their order. */
const placesOf = (sources) => {
  const all = found(Object.fromEntries(sources.map((source, i) => [`src/lib/text-${i}.ts`, `${source}\nexport {};\n`])));
  return sources.map((_, i) => all.filter((k) => k.startsWith(`src/lib/text-${i}.ts `)).map((k) => k.slice(k.indexOf(" ") + 1)));
};

it("31 a table of a project tool, or one for tasks, that core makes by SQL text fails", () => {
  for (const name of ["agent_run_pm_links", "project_instances", "project_leases", "project_dispatch_attempts"]) {
    const r = check({ [FILE]: ddl(LEASES.replace("project_leases", name)) });
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain(`+ ${FILE} table ${name}`);
  }
  const tasks = check({ [FILE]: ddl(TASKS) });
  expect(tasks.ok, text(tasks)).toBe(false);
  expect(text(tasks)).toContain(FAILS);
  expect(text(tasks)).toContain(`+ ${FILE} task table project_tasks`);
}, 120_000);

it("32 each written form of such a text is read", () => {
  const statements = {
    // The name: with and without a schema, in quotes and not, held by a constant of the file.
    'CREATE TABLE project_leases (id text)': ["table project_leases"],
    'create table Project_Leases (id text)': ["table project_leases"],
    'CREATE UNLOGGED TABLE "project_leases" (id text)': ["table project_leases"],
    'CREATE TEMP TABLE IF NOT EXISTS ${q}.project_leases(id text)': ["table project_leases"],
    'CREATE TABLE cinatra."project_leases"\n(id text)': ["table project_leases"],
    'CREATE TABLE "${schemaName.replaceAll(\'"\', \'""\')}"."project_leases" (id text)': ["table project_leases"],
    'CREATE TABLE "${q}"."${LEASES}" (id text)': ["table project_leases"],
    'CREATE TABLE "${q}".${LEASES} (id text)': ["table project_leases"],
    'CREATE TABLE /* one row each */ "${q}" . "project_leases" -- the lease\n (id text)': ["table project_leases"],
    '/* off /* old */ still off */ CREATE TABLE project_leases (id text) /* the lease */': ["table project_leases"],
    'DO $$ BEGIN\n  IF true THEN CREATE TABLE project_leases (id text); END IF;\nEND $$': ["table project_leases"],
    'CREATE TABLE notes (id text); CREATE TABLE project_leases (id text); CREATE TABLE project_leases (id text)': ["table project_leases", "table project_leases #2"],
    // The columns.
    'CREATE TABLE tasks (name text, "dueDate" date)': ["task table tasks"],
    'CREATE TABLE tasks (name text, dueDate date)': ["task table tasks"],
    'CREATE TABLE tasks (id text, price numeric(10, 2) DEFAULT 1,\n -- who does it\n "assignee_id" text, CHECK (id IN (\'a\', \'b\')), "title" text)': ["task table tasks"],
    'CREATE TABLE tasks (note text DEFAULT \'it\'\'s (open\', title text, due_at timestamptz)': ["task table tasks"],
    'CREATE TABLE tasks (note text DEFAULT E\'it\\\\\'s (open\', title text, due_at timestamptz)': ["task table tasks"],
    'CREATE TABLE tasks (${COLUMNS})': ["task table tasks"],
    'CREATE TABLE "${q}"."${tableName(1)}" (title text, deadline date)': ["task table ${tableName(1)}"],
  };
  const before = 'const LEASES = "project_leases";\nconst COLUMNS = "id text, title text, start_date date" as const;\ndeclare function tableName(n: number): string;\n';
  expect(placesOf(Object.keys(statements).map((statement) => ddl(statement, before)))).toEqual(Object.values(statements));
  const fields = ["due_date", "due_at", "due_on", "deadline", "start_date", "assignee", "assignees", "assignee_id", "assignee_ids", "depends_on"];
  expect(placesOf(fields.map((f) => ddl(`CREATE TABLE tasks (title text, ${f} text)`)))).toEqual(fields.map(() => ["task table tasks"]));
  // The text itself: in quotes, a plain template, a tagged one, and one given to a call.
  const written = ['export const a = "CREATE TABLE project_leases (id text)";', "export const a = 'CREATE TABLE project_leases (id text)';", "export const a = `CREATE TABLE project_leases (id text)`;", "export const a = (sql: any) => sql`CREATE TABLE ${sql.raw(1)}.project_leases (id text)`;", "export const a = (db: any, s: string) => db.query(`CREATE TABLE ${s}.project_leases (id text)`);", 'export const a = "CREATE\\n\\tTABLE project_leases (id text)";'];
  expect(placesOf(written)).toEqual(written.map(() => ["table project_leases"]));
}, 120_000);

it("33 other SQL text and other tables pass", () => {
  const right = [
    "CREATE TABLE teams (id text, name text, title text, status text)",
    "CREATE TABLE windows (start_date date, due_date date)",
    "CREATE TABLE labels (name_of_task text, due_dates text, assignee_name text)",
    "CREATE TABLE project_settings (id text)",
    'CREATE TABLE "Project_Leases" (id text)',
    "CREATE TABLE notes (id text REFERENCES project_leases (title, due_date), CONSTRAINT title CHECK (due_date > 1))",
    "CREATE TABLE notes (title text, kind text CHECK (kind IN ('name', 'due_date')), day date DEFAULT date(1, due_date))",
    "CREATE TABLE notes (title text /* , due_date date */)\n -- CREATE TABLE project_leases (id text)",
    "/* off /* old */ CREATE TABLE project_leases (id text) */ SELECT 1",
    "CREATE TABLE notes (title text /* /* a */ /* b */ , due_date date */)",
    "CREATE TABLE notes (title text); SELECT count(id, due_date)",
    "-- the CREATE TABLE of project_leases (above) stays\nALTER TABLE project_leases ADD COLUMN IF NOT EXISTS title text",
    'CREATE INDEX IF NOT EXISTS leases_idx ON "${q}"."project_leases" (title, due_date)',
    "DROP TABLE IF EXISTS project_leases; INSERT INTO project_leases (title, due_date) VALUES (1, 2)",
    "INSERT INTO notes (body) VALUES ('CREATE TABLE project_leases (id text)')",
    'CREATE TABLE "${q}"."${LEASES}" (id text)',
  ];
  // The constant of another function is not the one this text names.
  const before = 'export function other() { const LEASES = "project_leases"; return LEASES; }\ndeclare const LEASES: string;\n';
  expect(placesOf([...right.map((statement) => ddl(statement, before)), "// CREATE TABLE project_leases (id text)\n/** CREATE TABLE project_leases (id text) */", 'throw new Error("the store did not create table project_leases");', ddl(TASKS)])).toEqual([...right, 1, 2].map(() => []).concat([["task table project_tasks"]]));
}, 120_000);

it("34 a table made by SQL text can only be recorded, and against the base branch its count only shrinks", () => {
  const both = `${ddl(LEASES)}${ddl(TASKS).replace("queries", "more")}`;
  const imports = ["table project_leases", "task table project_tasks"];
  const entry = { file: FILE, imports, issue: "cinatra#1" };
  const recorded = check({ [FILE]: both }, { recorded: [entry] });
  expect(recorded.ok, text(recorded)).toBe(true);
  const allowed = check({ [FILE]: both }, { allowed: [{ ...ALLOWED, imports }] });
  expect(allowed.ok).toBe(false);
  expect(text(allowed)).toContain("can only be recorded");
  // A table declared through drizzle and by text in one file is two places.
  const twoWays = check({ [FILE]: `${table("project_leases")}${ddl(LEASES)}` }, { recorded: [TABLE] });
  expect(text(twoWays)).toContain(`+ ${FILE} table project_leases #2`);
  const run = (before, after, names) => {
    const record = { recorded: [{ ...entry, imports: names }] };
    const f = makeFloorRepo({ base: { ...coreFiles({ [FILE]: before }, record), [gate.GATE_REL]: "// the check\n" }, head: coreFiles({ [FILE]: after }, record) });
    roots.push(f.root);
    return gate.runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  };
  for (const [before, after, names] of [[both, both, imports], [both, ddl(LEASES), [imports[0]]]]) {
    const held = run(before, after, names);
    expect(held.ok, text(held)).toBe(true);
  }
  for (const [before, grown] of [[ddl(LEASES), imports[1]], [ddl(TASKS), imports[0]]]) {
    const added = run(before, both, imports);
    expect(added.ok, text(added)).toBe(false);
    expect(text(added)).toContain("GREW");
    expect(text(added)).toContain(`${FILE} ${grown}`);
  }
}, 120_000);

// A type for the tasks of a project tool, as code is normally written here (cinatra#8001).
const TASK_TYPE = `export interface ProjectTask { id: string; title: string; dueDate: string | null }\n`;
const REACT = fileURLToPath(new URL("../../../node_modules/@types/react/index.d.ts", import.meta.url));
/**
 * What TypeScript reports in these files: a form with a name that nothing declares would not be read for a reason that is not meant.
 * The check itself does not find the package `react`; here it is there, with its real types.
 */
const errorsIn = (files) => {
  const root = "/made-up/";
  const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, skipLibCheck: true, types: [], paths: { react: [REACT] } };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists, readFile } = host;
  const own = (file) => (file.startsWith(root) ? files[file.slice(root.length)] : undefined);
  host.getSourceFile = (file, version) => (own(file) === undefined ? getSourceFile(file, version) : ts.createSourceFile(file, own(file), version, true));
  host.fileExists = (file) => own(file) !== undefined || (!file.startsWith(root) && fileExists(file));
  host.readFile = (file) => own(file) ?? readFile(file);
  host.directoryExists = undefined; // the made-up folders are not on disk
  const program = ts.createProgram(Object.keys(files).map((file) => root + file), options, host);
  return Object.keys(files).flatMap((file) => [...program.getSyntacticDiagnostics(program.getSourceFile(root + file)), ...program.getSemanticDiagnostics(program.getSourceFile(root + file))])
    .map((d) => `${d.file.fileName.slice(root.length)}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
};
/** The types for tasks the check finds in these files. */
const allTypesIn = (files) => {
  expect(errorsIn(files)).toEqual([]);
  return gate.scan(tree(files)).taskTypes?.sort();
};
/** Those with a name. The ones without a name are read in the tests 44 and 45. */
const typesIn = (files) => allTypesIn(files).filter((found) => !found.includes(" type without a name "));
/** Each source in a file of its own, `src/lib/form-<n>.ts`, beside a file with types and values to take from. */
const PARTS = `import * as React from "react";
export type Due = { dueDate: string };
export type Both = { id: string; title: string; dueDate: string };
export const makeTask = () => ({ title: "", dueDate: "" });
export type DueProps = React.AriaAttributes & Due;
export interface Dated extends React.AriaAttributes { dueDate: string }
export interface Later extends Dated { id: string }
export declare function get(): Dated;
export declare const dated: Dated;
export declare const due: Due;
export declare function getDue(): Due;
export interface Page<X> { title: string; body: X }
export interface PageOfText { title: string; body: string }
export interface Card extends React.AriaAttributes { task: Due & { title: string }; of: Due; icon: React.ReactNode }
`;
const TAKES = 'import * as React from "react"; import type { Both, Dated, Due, DueProps, Later, Page, PageOfText } from "./parts"; import { dated, due, get, getDue, makeTask } from "./parts";';
const inFiles = (forms) => ({ ...Object.fromEntries(forms.map((source, i) => [`src/lib/form-${i}.ts`, `${TAKES}\n${source}\nexport {};\n`])), "src/lib/parts.ts": PARTS });

it("35 a type for the tasks of a project tool fails, and no list lets it pass", () => {
  expect(typesIn({ [FILE]: TASK_TYPE })).toEqual([`${FILE} type ProjectTask`]);
  const entry = { file: FILE, imports: ["type ProjectTask"] };
  for (const list of [{}, { recorded: [{ ...entry, issue: "cinatra#1" }] }, { allowed: [{ ...ALLOWED, ...entry }] }]) {
    const r = check({ [FILE]: TASK_TYPE }, list);
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain("core declares a type for tasks");
    expect(text(r)).toContain(`+ ${FILE} type ProjectTask`);
    expect(text(r)).toContain("name it to the maintainers");
  }
}, 120_000);

it("36 each written form of such a type is read", () => {
  const forms = [
    "export type T = { name: string; due_date?: string };",
    "type T = { readonly title: string; readonly 'dueDate': Date };",
    "export class T { title = ''; dueDate?: Date; }",
    "export class T { constructor(readonly title: string, private dueDate: Date) {} }",
    "export class T { get title() { return ''; } dueDate = 1; }",
    "export class T extends Error { name = 'late'; constructor(readonly deadline: Date) { super('late'); } }",
    "export class T implements React.AriaAttributes { title = ''; dueDate = ''; 'aria-label' = ''; }",
    "export function f() { interface T { title: string; dueDate: string } return {} as T; }",
    // The members can come from another type of core, also from one of another file.
    "export interface T extends Due { title: string }",
    "export type T = Due & { title: string };",
    "export type T = Pick<Both, 'title' | 'dueDate'>;",
    "export type T = Partial<Omit<Both, 'id'>>;",
    "export type T = Record<'title' | 'dueDate', string>;",
    "export type T = { kind: 'note'; text: string } | (Due & { kind: 'task'; title: string });",
    "export type T = { [K in keyof Both]: Both[K] };",
    "export type T = Due extends object ? Both : never;",
    "export type T = Awaited<Promise<Both>>;",
    // A text with a gap in it is a type of its own, and so is `Uppercase` of a text.
    "export type T = Omit<Both, `x-${string}`>;",
    "export type T = Both & Record<Uppercase<'a'>, string>;",
    // What another member holds is no part of the type.
    "export type T = Both & { icon: React.ReactNode; more: Record<string, any>; from: Dated; made: typeof dated };",
    "export type T = Record<string, any> & Both;",
    "export type T = Partial<Both & { icon: React.ReactNode }>;",
    // Of a member that is taken out by its written name, only that one counts, not those beside it.
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = Props['row'];",
    "interface Props { row: Due & { title: string }; icon: React.ReactNode; made: typeof dated } export type T = Partial<Props>['row'];",
    "class Props { row!: Due & { title: string }; icon: React.ReactNode; } export type T = Props['row'];",
    "type Props = { row: Due & { title: string }; note: Due; icon: React.ReactNode }; export type T = Props['row' | 'note'];",
    "type Props = { list: { row: Due & { title: string }; icon: React.ReactNode }; icon: React.ReactNode }; export type T = Props['list']['row'];",
    "type Props = { row: Due & { icon: React.ReactNode } }; export type T = Props['row'] & { title: string };",
    "interface Props extends React.HTMLAttributes<HTMLElement> { row: Due & { title: string } } export type T = Props['row'];",
    "class Props extends React.Component { row!: Due & { title: string }; } export type T = Props['row'];",
    "type Props = Record<'row', Due & { title: string }>; export type T = Props['row'];",
    "export type T = import('./parts').Card['task'];",
    "type Props = { card: import('./parts').Card }; export type T = Props['card']['task'];",
    "type Props = { cards: import('./parts').Card[] }; export type T = Props['cards'][number]['task'];",
    "type Props = Record<'row', Due & { title: string; icon: React.ReactNode }>; export type T = Props['row'];",
    "type Props = { [K in 'row' | 'note']: { task: Due & { title: string }; icon: React.ReactNode } }; export type T = Props['row']['task'];",
    "declare function Button(props: { id: string }): React.ReactNode; interface Props extends React.ComponentProps<typeof Button> { row: Due & { title: string } } export type T = Props['row'];",
    "type Made = ReturnType<typeof get>; interface Props extends Made { rows: (Due & { title: string })[] } export type T = Props['rows'][number];",
    "interface Props extends Pick<import('./parts').Page<string>, 'title'> { row: Due & { title: string } } export type T = Props['row'];",
    "type Props = Record<string, Due & { title: string; icon: React.ReactNode }>; export type T = Props['row'];",
    "type Props = { rows: Record<string, Due & { title: string; icon: React.ReactNode }> }; export type T = Props['rows'][string];",
    "class Props { get row(): Due & { title: string } { return {} as Both; } set row(to) {} } export type T = Props['row'];",
    "class Props extends React.Component { constructor(readonly row: Due & { title: string }) { super({}); } } export type T = Props['row'];",
    // A mapped type is read with the key that is taken out of it, not with each key it has.
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = { [K in keyof Props]: Props[K] }['row'];",
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; type Same = { [K in keyof Props]?: Props[K] }; export type T = Same['row'];",
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = { [K in 'row' | 'icon']: Props[K] }['row'];",
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = Record<'all', { [K in keyof Props]: Props[K] }>['all']['row'];",
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = Record<string, { [K in keyof Props]: Props[K] }>[string]['row'];",
    "type Props = { row: Due & { title: string }; icon: React.ReactNode }; export type T = { [K in keyof Props]: Props[K] }[][number]['row'];",
    "type Props = Due & { icon: React.ReactNode }; export type T = { [K in keyof Props]: Props[K] } & { title: string };",
    "type Props = { row: (Due & { title: string; icon: React.ReactNode })[]; note: string[] }; export type T = { [K in keyof Props]: Props[K][number] }['row'];",
    // What the mapped type gives counts, not what the type it maps over holds.
    "type Props = { row: React.ReactNode }; export type T = { [K in keyof Props]: Both }['row'];",
    // With a computed key each member counts, not what it holds.
    "type Props = { row: Due & { title: string; icon: React.ReactNode } }; export type T = Props[keyof Props];",
    "export type T = { [K in 'row' | 'note']: Due & { title: string; icon: React.ReactNode } }['row' | 'note'];",
    "interface Props { [name: string]: Due & { title: string; icon: React.ReactNode } } export type T = Props['row'];",
    "type Kind = 'row' | 'note'; export type T = { [K in Kind]: Due & { kind: K; title: string; icon: React.ReactNode } }[Kind];",
    "type Kind = 'row' | 'note'; type Props = Record<Kind, Due & { title: string; icon: React.ReactNode }>; export type T = Props[keyof Props];",
    // One that is an argument of its own base.
    "export interface T extends Array<T> { title: string; dueDate: string }",
    // An element is taken as a whole.
    "type Row = Due & { icon: React.ReactNode }; export type T = [Row, Row & { id: string }][0 | 1] & { title: string };",
    "type Row = Due & { icon: React.ReactNode }; interface Rows extends Array<Row> { more: string } export type T = Rows[number] & { title: string };",
    "type Row = Due & { icon: React.ReactNode }; type Rows = Row[] | (Row & { id: string })[]; export type T = Rows[number] & { title: string };",
    "type Props = { rows: (Due & { title: string; icon: React.ReactNode })[] }; export type T = Props['rows'][number];",
    "type Props = { rows: { task: Due & { title: string }; icon: React.ReactNode }[] }; export type T = Props['rows'][number]['task'];",
    "export type T = Parameters<(from: { task: Due & { title: string }; icon: React.ReactNode }) => void>[0]['task'];",
    // One that has type parameters is no part where only a member holds it.
    "export type T = Both & { page: import('./parts').Page<string>; pages: import('./parts').Page<Dated>[] };",
    // The same holds for a type that is handed on as a whole.
    "export type T = Awaited<Promise<Due & { title: string; icon: React.ReactNode }>>;",
    "export type T = ReturnType<() => Due & { title: string; icon: React.ReactNode }>;",
    "export type T = Due extends object ? Due & { title: string; icon: React.ReactNode } : never;",
    "type Part = Due & { icon: React.ReactNode }; export type T = Part extends object ? Part & { title: string } : never;",
    // TypeScript's own types are known: those of the browser too, by the product's options.
    "export type T = HTMLElement & Both;",
    // An empty list and a class without a name, which TypeScript does not write out by default.
    "export interface T { title: string; assignees: [] | [string] }",
    "export type T = { title: string; dueDate: { kind: 'none'; args: [] } };",
    "export class T { title = ''; dueDate = new (class { at = 1; })(); }",
    // A text or a function: the member can hold a value.
    "export type T = { title: string | (() => string); dueDate: string };",
    ...["dueDate", "dueAt", "dueOn", "deadline", "startDate", "assignee", "assignees", "assigneeId", "assigneeIds", "dependsOn"].map((f) => `export interface T { title: string; ${f}: string }`),
  ];
  // `Both` is one for tasks itself.
  expect(typesIn(inFiles(forms))).toEqual([...forms.map((_, i) => `src/lib/form-${i}.ts type T`), "src/lib/parts.ts type Both"].sort());
}, 120_000);

it("37 other types pass, and so does one whose field is never there, only a function, or not known", () => {
  const right = `import * as React from "react";
import type { Change, Never } from "./parts";
import type { Task } from "./wrong";
export type Team = { id: string; name: string; title: string; status: string };
export interface Window { startDate: string; dueDate: string }
export type Label = { nameOfTask: string; dueDates: string[]; assigneeName: string };
export type Methods = { title: string; dueDate(): string };
export type Functions = { title: string; assignee: (id: string) => void; dueDate?: Change };
export interface Reads { name: () => string; deadline: number }
export type Neither = { title: string; dueDate?: never; dueAt?: undefined; deadline: Never };
export type Without = Task & { dueDate?: never };
export type Empty = { title: string; dueDate: null };
export class Clock { static deadline = 1; name = "clock"; startDate() { return 1; } }
export class Marks { static title = "marks"; static deadline = 1; }
export type MarksClass = typeof Marks;
export type Either = { title: string } | { dueDate: string };
export type Chosen = ({ kind: "a"; title: string } | { kind: "b" }) & { kind: "b"; dueDate: string };
export type Names = "title" | "dueDate";
export type List = Task[];
export type Slots = { title: string; assignee: React.ComponentType };
// The name is a member of TypeScript's own type.
export class Late extends Error { constructor(readonly deadline: Date) { super("late"); } }
export type Upload = Pick<File, "name"> & { dueDate: string };
export type Circle = { title: string; up: Circle | null };
export const value = { title: "Review", dueDate: "2027-01-01" };
`;
  expect(typesIn({
    [FILE]: right,
    "src/lib/parts.ts": "export type Change = (at: Date) => void;\nexport type Never = never;\n",
    "src/lib/wrong.ts": "export type Task = { title: string; dueDate: string };\n",
    "src/lib/__tests__/example.test.ts": TASK_TYPE,
    "packages/sdk-extensions/src/task.ts": TASK_TYPE,
  })).toEqual(["src/lib/wrong.ts type Task"]);
}, 120_000);

/** What the forms take from the package, as a file of core without type parameters: `React` is then core's own. Only the import changes. */
const UI = `export interface AriaAttributes { "aria-label"?: string }
export type ReactNode = string | null;
export type Key = string;
export class Component { state = ""; }
`;
const withUi = (files) => ({ ...Object.fromEntries(Object.entries(files).map(([file, source]) => [file, source.replace(/(["'])react\1/g, '"./ui"')])), "src/lib/ui.ts": UI });

it("38 a type that takes in a part from an outside package is not read (a stated limit), and the same one with a part of core fails", () => {
  const forms = [
    "export interface T extends Dated { title: string }",
    "class Held extends React.Component { dueDate = ''; } export class T extends Held { title = ''; }",
    // Through a name, an interface or a generic type.
    "export type T = Dated & { title: string };",
    "export interface T extends Later { title: string }",
    "export type T = (Dated | { kind: 'note' }) & { title: string };",
    "export type T = Partial<Dated> & { title: string };",
    "export type T = { [K in keyof Dated]: Dated[K] } & { title: string };",
    "export type T = { all: Dated }['all'] & { title: string };",
    "export type T = Omit<Dated, 'id'> & { title: string };",
    "export type T = Pick<Dated, 'dueDate'> & { title: string };",
    "export type T = (Dated extends { dueDate: string } ? Dated : never) & { title: string };",
    "export type T = ReturnType<() => Dated> & { title: string };",
    "export type T = Awaited<Promise<Dated>> & { title: string };",
    "export type T = Both & Record<`x-${React.Key}`, string>;",
    "export type T = Pick<React.AriaAttributes, 'aria-label'> & { title: string; dueDate: string };",
    // Taken out of a member of another type.
    "interface Held { of: Dated } export type T = Held['of'] & { title: string };",
    "type Props = { row: Due & { title: string }; more: Dated }; export type T = Props[keyof Props];",
    "type Props = { row: Dated; icon: string }; export type T = Props['row'] & { title: string };",
    "interface Get { (): Dated } export type T = ReturnType<Get> & { title: string };",
    "type Props = { rows: Dated[] }; export type T = Props['rows'][number] & { title: string };",
    "interface Rows { [at: number]: Dated } export type T = Rows[number] & { title: string };",
    "type Props = Record<'row', { of: Dated }>; export type T = Props['row']['of'] & { title: string };",
    "type Props = Record<'row', Dated>; export type T = Props['row'] & { title: string };",
    "interface Props { [name: string]: Dated } export type T = Props['row'] & { title: string };",
    "interface Props { [name: string]: Dated } export type T = Props[number] & { title: string };",
    "interface Props { [name: string]: Dated } export type T = Props[string] & { title: string };",
    "type Props = Record<string, Dated>; export type T = Props[string] & { title: string };",
    "type Props = { 0: Dated }; export type T = Props[0] & { title: string };",
    "type Kind = 'row' | 'note'; export type T = { [K in Kind]: Dated }[Kind] & { title: string };",
    "type Kind = 'row' | 'note'; export type T = Record<Kind, Dated>[Kind] & { title: string };",
    "type Props = { row: Dated; id: Due }; export type T = { [K in keyof Props]: Props[K] }[keyof Props] & { title: string };",
    "type Props = { row: Dated; id: Due }; export type T = { [K in keyof Props]: Props[K] }['row'] & { title: string };",
    "type Props = { row: Dated; id: Due }; type Same = { [K in 'row' | 'id']: Props[K] }; export type T = Same['id' | 'row'] & { title: string };",
    "export type T = { [K in string]: Dated }[string] & { title: string };",
    "export type T = { [K in string]: Dated }['row'] & { title: string };",
    "type Rows = Readonly<{ [id: string]: Dated }>; export type T = Rows[string] & { title: string };",
    "type Rows = Partial<{ [id: string]: Dated }>; export type T = NonNullable<Rows['row']> & { title: string };",
    "type Kind = 'row' | 'note'; export type T = Record<Kind, { [J in 'of']: Dated }>[Kind]['of'] & { title: string };",
    "export type T = Record<string, { [J in 'of']: Dated }>['row']['of'] & { title: string };",
    "export type T = Pick<import('react').AriaAttributes, 'aria-label'> & { title: string; dueDate: string };",
    "export type T = Record<'all', { [K in 'row']: Dated }>['all']['row'] & { title: string };",
    "export type T = { [K in 'row']: { [J in 'of']: Dated } }['row']['of'] & { title: string };",
    "interface Saves { save(task: Dated): void } export type T = Parameters<Saves['save']>[0] & { title: string };",
    "export type T = (Due extends object ? Dated : never) & { title: string };",
    // Here TypeScript itself does not know the type or its fields, so the check has nothing to leave out.
    "export type T = React.AriaAttributes & { title: string; dueDate: string };",
    "export type T = import('react').AriaAttributes & { title: string; dueDate: string };",
    "export type T = DueProps & { title: string };",
    "export type T = Record<'title' | 'dueDate', React.ReactNode>;",
  ];
  const files = inFiles([...forms, "export type T = Both;"]);
  expect(typesIn(files)).toEqual([`src/lib/form-${forms.length}.ts type T`, "src/lib/parts.ts type Both"]);
  expect(typesIn(withUi(files))).toEqual([...[...forms, ""].map((_, i) => `src/lib/form-${i}.ts type T`), "src/lib/parts.ts type Both"].sort());
}, 120_000);

it("38 a type of an outside package that is given types is not read either, and one of TypeScript's own in its place is", () => {
  const forms = (outside) => inFiles([`interface Held extends ${outside}<Due> { dueDate: string } export interface T extends Held { title: string }`, `export type T = Pick<${outside}<{ id: string }>, 'id'> & Both;`]);
  const both = "src/lib/parts.ts type Both";
  expect(typesIn(forms("React.PropsWithChildren"))).toEqual([both]);
  expect(typesIn(forms("Partial"))).toEqual([0, 1].map((i) => `src/lib/form-${i}.ts type T`).concat(both));
}, 120_000);

it("39 a type that takes in the type of a value that is not written out is not read (a stated limit), and the same one written down as a type fails", () => {
  // The value, the type that is made of it, and the same one with the type of the value written down. The fourth is the declaration that then takes the place of the first.
  const forms = [
    // What is left of a value, what a call or a choice gives, a function with a body in braces, a class, a module, an enum.
    ["const { ...rest } = due;", "typeof rest & { title: string }", "Due & { title: string }"],
    ["const { row } = { row: due };", "typeof row & { title: string }", "Due & { title: string }"],
    // A dictionary put beside the member with `&` can give the key too.
    ["declare const held: { [id: string]: { dueDate: string } & Partial<Later> } & { row: Due };", "typeof held.row & { title: string }", "{ row: Due }['row'] & { title: string }"],
    ["const own = getDue();", "typeof own & { title: string }", "Due & { title: string }"],
    // The function that a class gives has a part from outside in what is taken.
    ["class Held { get run(): (row: typeof dated) => void { return () => {}; } }", "Parameters<Held['run']>[0] & { title: string }", "Parameters<(row: Due) => void>[0] & { title: string }"],
    // A key from outside: the check does not know which member it names.
    ["declare const held: { [id: string]: Due; other: Due & { id: string } }; declare const key: NonNullable<React.AriaAttributes['aria-sort']>; const own = held[key];", "typeof own & { title: string }", "typeof own & { title: string }", "declare const held: { [id: string]: Due; other: Due & { id: string } }; declare const key: 'none' | 'other'; const own = held[key];"],
    // A `freeze` that is not TypeScript's own gives back what it likes.
    ["declare const box: { freeze(row: Due): Dated }; const own = box.freeze(due);", "typeof own & { title: string }", "Due & { title: string }"],
    // A value that gets its type later, a static field, a member of a function.
    ["const list = []; list.push(due); const own = list[0];", "typeof own & { title: string }", "Due & { title: string }"],
    ["let own; own = due;", "typeof own & { title: string }", "Due & { title: string }"],
    ["class Held { static row = due; } const own = Held.row;", "typeof own & { title: string }", "Due & { title: string }"],
    ["function make() {} make.row = due; const own = make.row;", "typeof own & { title: string }", "Due & { title: string }"],
    ["function pick(a: string): Due; function pick(a: number): Due; function pick(a: any) { return { ...due, a }; }", "ReturnType<typeof pick> & { title: string }", "Due & { title: string }"],
    ["const own = Object.assign({ title: '' }, due);", "typeof own", "Due & { title: string }"],
    ["const own = Math.random() > 1 ? due : { dueDate: '' };", "typeof own & { title: string }", "Due & { title: string }"],
    ["const load = async () => makeTask();", "Awaited<ReturnType<typeof load>>", "Awaited<ReturnType<() => Promise<{ title: string; dueDate: string }>>>"],
    ["const make = () => { return { title: '', dueDate: '' }; };", "ReturnType<typeof make>", "ReturnType<() => { title: string; dueDate: string }>"],
    ["class Made { dueDate = ''; }", "InstanceType<typeof Made> & { title: string }", "Made & { title: string }"],
    ["", "(typeof import('./parts'))['due'] & { title: string }", "import('./parts').Due & { title: string }"],
    ["enum Kind { Row = 'row' }", "{ [K in keyof typeof Kind]: string } & Both", "{ [K in 'Row']: string } & Both"],
  ].map(([value, made, written, then = value]) => [`${value} export type T = ${made};`, `${then} export type T = ${written};`]);
  forms.push(
    // A loop, a condition or the place where a function is given to says what the name is.
    ["for (const row of [due]) { type T = typeof row & { title: string }; void ({} as T); }", "for (const row of [due]) { type T = Due & { title: string }; void ({} as [T, typeof row]); }"],
    ["declare function isDated(x: unknown): x is Dated; export const f = (x: unknown) => { if (!isDated(x)) return; type T = typeof x & { title: string }; void ({} as T); };", "export const f = (x: unknown) => { type T = Due & { title: string }; void ({} as [T, typeof x]); };"],
    ["declare function isDated(x: unknown): x is Dated; export const f = (x: any) => { if (!isDated(x)) return; type T = typeof x & { title: string }; void ({} as T); };", "export const f = (x: any) => { type T = Due & { title: string }; void ({} as [T, typeof x]); };"],
    ["declare function isDated(x: unknown): x is Dated; export const f = (x: { row: unknown }) => { if (!isDated(x.row)) return; type T = typeof x.row & { title: string }; void ({} as T); };", "export const f = (x: { row: unknown }) => { type T = Due & { title: string }; void ({} as [T, typeof x.row]); };"],
    ["declare function isDated(x: unknown): x is Dated; export const f = (x: { row: unknown }) => { if (!isDated(x['row'])) return; const row = x['row']; type T = typeof row & { title: string }; void ({} as T); };", "export const f = (x: { row: unknown }) => { const row = x['row']; type T = Due & { title: string }; void ({} as [T, typeof row]); };"],
    ["declare function hasDate(x: unknown): x is { id?: string } & Partial<Dated>; export const f = (x: { id?: string }) => { if (!hasDate(x)) return; type T = typeof x & { title: string }; void ({} as T); };", "export const f = (x: { id?: string }) => { type T = { id?: string } & Partial<Due> & { title: string }; void ({} as [T, typeof x]); };"],
    ["declare function each(run: (row: Dated) => void): void; each((row) => { type T = typeof row & { title: string }; void ({} as T); });", "declare function each(run: (row: Dated) => void): void; each((row) => { type T = Due & { title: string }; void ({} as [T, typeof row]); });"],
    ["declare function each(run: (row: Dated) => void): void; each((row = due) => { type T = typeof row & { title: string }; void ({} as T); });", "declare function each(run: (row: Dated) => void): void; each((row = due) => { type T = Due & { title: string }; void ({} as [T, typeof row]); });"],
    // The base of a class.
    ["const make = () => class { dueDate = ''; }; export class T extends make() { title = ''; }", "class Made { dueDate = ''; } export class T extends Made { title = ''; }"],
    ["class Part { dueDate = ''; } const Base = Part; export class T extends Base { title = ''; }", "class Part { dueDate = ''; } export class T extends Part { title = ''; }"],
  );
  const both = "src/lib/parts.ts type Both";
  expect(typesIn(inFiles(forms.map(([made]) => made)))).toEqual([both]);
  expect(typesIn(inFiles(forms.map(([, written]) => written)))).toEqual([...forms.map((_, i) => `src/lib/form-${i}.ts type T`), both].sort());
}, 120_000);

it("48 a type that takes in the type of a value that is written out, or that is declared with a type, is read and fails", () => {
  const forms = [
    // An object, a list, and what stands in them.
    ["const own = { title: '', dueDate: '' };", "typeof own"],
    ["let own = ({ title: '', dueDate: '' });", "typeof own"],
    ["const own = { title: `a ${1}`, dueDate: null as string | null, done: false, at: -1, more: undefined } as const;", "typeof own"],
    ["const more = { ...due, title: '' };", "typeof more"],
    ["const own = { title: '', dueDate: get().dueDate, ['made']: get() };", "typeof own"],
    ["const own = { title: '', dueDate: '' } as const satisfies Due & { title: string };", "typeof own"],
    ["const own = {} as Both;", "typeof own"],
    ["const own = Object.freeze({ title: '', dueDate: '' });", "typeof own"],
    ["const LIST = [{ title: '', dueDate: '' }];", "(typeof LIST)[number]"],
    ["const LIST = Object.freeze([{ title: '', dueDate: '' }] as const);", "(typeof LIST)[number]"],
    ["const FIRST = [{ title: '', dueDate: '' }]; const LIST = [...FIRST, { title: '', dueDate: '', id: 1 }];", "(typeof LIST)[number]"],
    ["const row = { title: '', dueDate: '' }; const LIST = [row] as const;", "(typeof LIST)[0]"],
    // A member of a value.
    ["const LIST = [{ kind: 'a', of: { title: '', dueDate: '' } }] as const;", "(typeof LIST)[number]['of']"],
    ["const held = { of: { title: '', dueDate: '' }, more: dated };", "typeof held.of"],
    ["const held = { of: { title: '', dueDate: '' }, more: dated };", "(typeof held)['of']"],
    ["const held = { of: { title: '', dueDate: '' } };", "(typeof held)[keyof typeof held]"],
    ["declare const list: [{ row: Due }, { row: Dated }]; const taken = list[0].row;", "typeof taken & { title: string }"],
    ["declare const list: [{ row: Dated }, { row: Due }]; const taken = list[1].row;", "typeof taken & { title: string }"],
    ["const held = { due };", "typeof held.due & { title: string }"],
    ["declare const card: import('./parts').Card;", "(typeof card)['of'] & { title: string }"],
    ["declare const card: import('./parts').Card;", "typeof card.task"],
    ["class Held { of = { title: '', dueDate: '' }; more = dated; }", "Held['of']"],
    // A value or a function with a written type, in this file or in another one.
    ["", "typeof due & { title: string }"],
    ["import * as parts from './parts';", "typeof parts.due & { title: string }"],
    ["", "Omit<ReturnType<typeof getDue>, 'id'> & { title: string }"],
    ["declare function rows(): { row: Due }[];", "ReturnType<typeof rows>[number]['row'] & { title: string }"],
    ["async function load(id: string): Promise<Both> { return { id, title: '', dueDate: '' }; }", "Awaited<ReturnType<typeof load>>"],
    ["declare function save(task: Both): void;", "Parameters<typeof save>[0]"],
    ["interface Saves { save(task: typeof due): void }", "Parameters<Saves['save']>[0] & { title: string }"],
    ["class Held { get run(): (row: Both) => typeof dated { return {} as never; } }", "Parameters<Held['run']>[0]"],
    ["class Held { get run(): (row: typeof dated) => Both { return {} as never; } }", "ReturnType<Held['run']>"],
    ["const make = function (id: string): Both { return { id, title: '', dueDate: '' }; };", "ReturnType<typeof make>"],
    // A function that gives such a value without a body in braces.
    ["", "ReturnType<typeof makeTask>"],
    // Only the names of the members, or the texts of a list, are taken.
    ["const KEYS = { row: 1 };", "{ row: Due }[keyof typeof KEYS] & { title: string }"],
    ["const NAMES = ['title', 'dueDate'] as const;", "Record<(typeof NAMES)[number], string>"],
    // A type with the name of the value.
    ["const Kind = { A: 'a' } as const; type Kind = (typeof Kind)[keyof typeof Kind];", "Record<Kind, string> & Both"],
  ].map(([value, made]) => `${value} export type T = ${made};`);
  forms.push(
    "export function f(row: Due) { type T = typeof row & { title: string }; return {} as T; }",
    // Of the choices a name is declared with, one is left.
    "const own: { title: string; dueDate: string } | null = { title: '', dueDate: '' }; export type T = NonNullable<typeof own>;",
    "export function f(row: Due | string) { if (typeof row === 'string') return; type T = typeof row & { title: string }; return {} as T; }",
    "type Own = ReturnType<typeof getDue>; export interface T extends Own { title: string }",
  );
  expect(typesIn(inFiles(forms))).toEqual([...forms.map((_, i) => `src/lib/form-${i}.ts type T`), "src/lib/parts.ts type Both"].sort());
}, 120_000);

it("55 each written form of a value is read: beside a type for tasks in a list, none hides it", () => {
  const parts = "const KEY = 'at'; const none = undefined; const held = { at: 1, none: undefined };";
  const values = [
    // Texts, numbers and words.
    "'a'", "`a`", "`a${1}`", "1", "1n", "/a/", "-1", "!held", "true", "false", "null", "undefined",
    // What stands around a value.
    "(1)", "1 as const", "1 as number", "<number>1", "1 as const satisfies number", "held!",
    // Lists, objects and functions.
    "{ ['a']: 1 }", "{ [KEY]: 1 }", "`a${KEY}` as const", "`a${Math.random()}`",
    "[1]", "[...[1]]", "...[1]", "{ id: 1 }", "{ ...held }", "() => 1", "() => undefined", "function (id: string): number { return id.length; }",
    "Object.freeze([1])", "Object.freeze<number[]>([1])",
    // Names and members.
    "KEY", "none", "due", "makeTask", "held.at", "held?.at", "held['at']", "held[KEY]", "held.none", "[1][0]",
  ];
  const forms = values.map((value) => `${parts} const LIST = [{ title: '', dueDate: '' }, ${value}]; export type T = (typeof LIST)[number];`);
  forms.push(
    "const LIST = [{ title: '', dueDate: '' }, undefined]; export type T = NonNullable<(typeof LIST)[number]>;",
    "const none = undefined; export type T = Both | typeof none;",
    "const none = () => undefined; export type T = Both | ReturnType<typeof none>;",
    "const held = { none: undefined }; export type T = Both | typeof held.none;",
  );
  const found = new Set(typesIn(inFiles(forms)));
  expect(forms.filter((_, i) => found.has(`src/lib/form-${i}.ts type T`) === false)).toEqual([]);
}, 120_000);

/**
 * Each construction twice: with a part that has an outside base (`Dated`, `dated`), which passes, and the very same one with a
 * part of core in its place, which fails. Only that part differs, so the second shows that the construction itself is read.
 */
const expectReadByPart = (forms) => {
  const ofCore = (source) => source.replace(/\bDated\b/g, "Due").replace(/\bdated\b/g, "due").replace(/\bget\b/g, "getDue");
  const named = (files) => typesIn(files).filter((found) => found.endsWith(" type T"));
  const sourceOf = (found) => forms[Number(/form-(\d+)/.exec(found)[1])];
  expect(named(inFiles(forms)).map(sourceOf)).toEqual([]);
  const read = new Set(named(inFiles(forms.map(ofCore))).map(sourceOf));
  expect(forms.filter((form) => !read.has(form))).toEqual([]);
};
const LATER = "export type T = typeof taken & { title: string };";

it("50 a value with a part from an outside package passes, and the same one with a part of core fails, for each way a value gets its type", () => {
  expectReadByPart([
    "const taken = dated;",
    "const taken = (dated);",
    "const taken = dated!;",
    "const taken = { ...dated };",
    "const taken = {} as Dated;",
    "const taken = <Dated>{};",
    "declare const taken: Dated;",
    "declare const taken: Readonly<Dated>;",
    "const taken = Object.freeze(dated);",
    "const taken = Object.freeze({ ...dated });",
    "const taken = Object.freeze<Dated>({ dueDate: '' });",
    "const taken = Object.freeze({ dueDate: '' } as Dated);",
    "const taken: Dated = { dueDate: '' };",
    "interface Held extends Dated { id: string } declare const taken: Held;",
    "declare const taken: Dated & { id: string };",
  ].map((value) => `${value} ${LATER}`).concat([
    "export type T = ReturnType<typeof get> & { title: string };",
    "const make = () => dated; export type T = ReturnType<typeof make> & { title: string };",
    "declare function save(row: Dated): void; export type T = Parameters<typeof save>[0] & { title: string };",
    "class Held { of = dated; } export type T = Held['of'] & { title: string };",
    "const held = { row: { title: '', dueDate: '' }, ...dated }; export type T = (typeof held)['row'];",
    "declare function make<X>(): Dated; export type T = ReturnType<typeof make<string>> & { title: string };",
    // A function that names itself.
    "declare function make(again: typeof make): Dated; export type T = ReturnType<typeof make> & { title: string };",
    // A value and a type with one name.
    "const Row = dated; type Row = typeof Row & { title: string }; export type T = Row;",
  ]));
}, 120_000);

/** How a value with the member `row` gets its type. `more` stands beside the member and has an outside part in both. */
const HOLDERS = [
  "const held = { row: dated };",
  "const held = { row: dated, more: {} as Later };",
  "const held = { row: dated } as const;",
  "const row = dated; const held = { row };",
  "const held = { row: { dueDate: '' } as Dated };",
  "const held = { row: { ...dated } };",
  "const held = { row: dated } as const satisfies { row: { dueDate: string } };",
  "const held = ({ row: dated } as const) satisfies Record<'row', { dueDate: string }>;",
  "const held = { row: dated } as { row: Dated };",
  "const held = Object.freeze({ row: dated });",
  "const held = Object.freeze<{ row: Dated }>({ row: { dueDate: '' } });",
  "const held = Object.freeze<Record<'row', Dated>>({ row: { dueDate: '' } });",
  "declare const held: { row: Dated };",
  "declare const held: { row: Dated; more: Later };",
  "declare const held: { row: Dated } | undefined;",
  "interface Held { row: Dated } declare const held: Held;",
  "declare const held: Readonly<{ row: Dated }>;",
  "declare const held: { id: string } & { row: Dated };",
  "declare const held: Record<'row', Dated>;",
  "declare const held: Record<'row' | 'other', Dated>;",
  "type Kind = 'row' | 'other'; declare const held: Record<Kind, Dated>;",
  "declare const held: { [K in 'row']: Dated };",
  "declare const held: Record<string, Dated>;",
  "declare const held: { [id: string]: Dated };",
];
it("51 a member that is taken out of a value is read, for each way to take it and each way the value gets its type", () => {
  const ways = [
    "const taken = held!.row;",
    "const taken = held!['row'];",
    "const taken = held![`row`];",
    "const KEY = 'row'; const taken = held![KEY];",
    "const KEYS = { row: 'row' } as const; const taken = held![KEYS.row];",
    "const taken = (held!).row;",
    "const taken = held?.row!;",
    "const taken = held?.['row']!;",
    "const outer = { held }; const taken = outer.held!.row;",
    "const outer = { held }; const taken = outer['held']!['row'];",
    // In the type itself.
    "type Of = NonNullable<typeof held>['row']; declare const taken: Of;",
  ];
  expectReadByPart(HOLDERS.flatMap((holder) => ways.map((way) => `${holder} ${way} ${LATER}`)));
  // `typeof held.row` is written for a value that is always there.
  expectReadByPart(HOLDERS.filter((holder) => !holder.includes("undefined")).flatMap((holder) => ["typeof held.row", "(typeof held)['row']"].map((of) => `${holder} export type T = ${of} & { title: string };`)));
}, 240_000);

it("52 a member taken with a key that is not known, or out of a class field or a module, is read by all that the key can name", () => {
  expectReadByPart([
    "const held = { row: dated, other: dated }; declare const key: keyof typeof held; const taken = held[key];",
    "const held = { row: dated, other: due }; declare const key: 'row' | 'other'; const taken = held[key];",
    "declare const held: Record<string, Dated>; declare const key: string; const taken = held[key];",
    "interface Rows extends Array<{ id: string }> { row: Dated } declare const list: Rows; const taken = list['row'];",
    "class Held { row = dated; } declare const held: Held; const taken = held.row;",
    "class Held { row = dated; } declare const held: Held; const taken = held['row'];",
    "import * as parts from './parts'; const taken = parts.dated;",
    "import * as parts from './parts'; const taken = parts['dated'];",
  ].map((value) => `${value} ${LATER}`));
  // A key with an outside part on a module names one of the values that TypeScript does not know here.
  const fields = { "src/lib/fields.ts": "export const role = { text: '' }; export const deadline = { dueDate: '' };" };
  const byKey = (key) => typesIn({ ...inFiles([`import * as fields from "./fields"; declare const key: ${key}; const taken = fields[key]; ${LATER}`]), ...fields });
  expect(byKey("keyof React.HTMLAttributes<HTMLElement> & ('role' | 'deadline')")).toEqual(["src/lib/parts.ts type Both"]);
  expect(byKey("'role' | 'deadline'")).toEqual(["src/lib/form-0.ts type T", "src/lib/parts.ts type Both"]);
}, 120_000);

it("54 a member is read by what gives its key: a declared member, an index signature, or a dictionary in another one", () => {
  // How `held` gives the key `row`, and the key that is not known, when it gives that one too.
  const beside = "[id: string]: Dated; other: Later";
  const holders = [
    ["{ row: Dated; other: Later }", false],
    ["{ [id: string]: { dueDate: string }; row: Dated }", false],
    ["{ [id: string]: Dated }", true],
    [`{ ${beside} }`, true],
    [`Readonly<{ ${beside} }>`, true],
    ["{ [id: string]: Dated; [at: number]: Later; other: Later }", true],
    ["Record<string, Dated>", true],
    ["Partial<Record<string, Dated>>", true],
    ["Readonly<Record<string, Dated>>", true],
    ["{ [K in string]: Dated }", true],
    ["Record<string, Dated> & { id: string }", true],
  ];
  // The dictionary itself, or in another one: one and two deep, in a declared member, and with a declared member between.
  const nests = [
    [(type) => type, "held"],
    [(type) => `Record<string, ${type}>`, "held['group']"],
    [(type) => `Record<string, ${type}>`, "held.group"],
    [(type) => `Record<string, ${type}>`, "held[key]"],
    [(type) => `{ [id: string]: ${type}; more: ${type} & Later }`, "held['group']"],
    [(type) => `{ [id: string]: ${type}; more: ${type} & Later }`, "held[key]"],
    [(type) => `Record<string, Record<string, ${type}>>`, "held['group']['inner']"],
    [(type) => `Record<string, Record<string, ${type}>>`, "held[key][key]"],
    [(type) => `{ group: ${type}; more: Later }`, "held.group"],
    [(type) => `{ group: Record<string, ${type}>; more: Later }`, "held.group[key]"],
    [(type) => `Record<string, { group: ${type}; more: Later }>`, "held[key].group"],
    [(type) => `Record<number, ${type}>`, "held[1]"],
    [(type) => `Record<number, ${type}>`, "held[at]"],
    [(type) => `(${type})[]`, "held[0]"],
  ];
  const declared = "declare const key: string; declare const at: number;";
  const values = holders.flatMap(([type, isOpen]) => nests.flatMap(([nest, group]) => [".row", "['row']", ...(isOpen ? ["[key]"] : [])].map((end) => `${declared} declare const held: ${nest(type)}; const taken = ${group}${end}!; ${LATER}`)));
  // The same keys in a type.
  const inType = (path) => path.replace(/\.(\w+)/g, "['$1']").replace(/\[key\]/g, "[string]").replace(/\[at\]/g, "[number]").replace("held", "(typeof held)");
  const types = holders.flatMap(([type, isOpen]) => nests.flatMap(([nest, group]) => ["['row']", ...(isOpen ? ["[string]"] : [])].map((end) => `declare const held: ${nest(type)}; export type T = NonNullable<${inType(group)}${end}> & { title: string };`)));
  expectReadByPart([...values, ...types]);
}, 240_000);

it("54 an interface, a class and an object with a key that is put together give a key in the same way", () => {
  expectReadByPart([
    "interface Held { [id: string]: Dated | Later | string; row: Dated } declare const held: Held; const taken = held.row;",
    "interface Held { [id: string]: Dated } declare const held: Held; const taken = held['row'];",
    "interface Held { [id: string]: Dated; other: Later } declare const held: Record<string, Held>; const taken = held['group']['row'];",
    "class Held { [id: string]: Dated; } declare const held: Held; const taken = held['row'];",
    "declare const key: string; const held = { [key]: dated }; const taken = held['row'];",
    "declare const key: string; const held = { group: { [key]: dated }, more: {} as Later }; const taken = held.group[key];",
    "declare const key: string; const held = { [key]: due, other: dated }; const taken = held['row'];",
    "declare const held: { row: Dated; other: Later } | { [id: string]: Dated }; const taken = held['row'];",
    // The index signature is the only outside part.
    "declare const held: { row: Due } | { [id: string]: Dated }; const taken = held['row'];",
    "declare const held: Readonly<{ [id: string]: Dated }>; const taken = held['row'];",
    // With `keyof` the names of a dictionary are all given by its index signature.
    "declare const held: { [id: string]: Dated; other: Later }; declare const taken: (typeof held)[keyof typeof held & number];",
    "declare const held: Record<string, Dated>; declare const taken: (typeof held)[keyof typeof held];",
    // The base gives the member above the one that is taken.
    "interface Base extends Dated { group: { row: Due } } interface Held extends Base {} declare const held: Held; const taken = held.group.row;",
    // A key whose type is a text that is written out.
    ...["keyof typeof keys", "typeof KEY", "Kind", "Which.Row"].map((key) => `const keys = { row: 1 }; const KEY = 'row'; type Kind = 'row'; enum Which { Row = 'row' } const held = { row: dated, other: {} as Later }; declare const taken: (typeof held)[${key}];`),
    // `Omit` takes the declared member away: the index signature gives the key.
    "interface Held { row: Due; [id: string]: Dated } declare const held: Omit<Held, 'row'>; const taken = held['row'];",
    "declare const held: Omit<{ row: Due; [id: string]: Dated }, 'more'>; const taken = held.row;",
    // `Pick` makes a member of it again, which no source writes.
    "declare const held: Pick<Omit<{ row: Due; [id: string]: Dated }, 'more'>, 'row'>; const taken = held.row;",
    "declare const held: Record<string, Pick<Omit<{ row: Due; [id: string]: Dated }, 'row'>, 'row'>>; const taken = held['group']['row'];",
    "declare const held: Record<string, Omit<{ row: Due; [id: string]: Dated }, 'more'>>; const taken = held['group']['row'];",
    "declare const held: Omit<{ row: Due; [id: string]: Dated }, 'more'> | { row: Due }; const taken = held.row;",
    "declare const key: string; const all = { [key]: dated, row: due }; declare const held: Omit<typeof all, 'row'>; const taken = held['row'];",
  ].map((value) => `${value} ${LATER}`));
}, 120_000);

it("54 a member that an interface writes in its own body is read below a dictionary too, whatever the base of the interface is", () => {
  const held = "interface Held extends Dated { of: Due }";
  const forms = [
    `${held} export type T = { [id: string]: Held }['a']['of'] & { title: string };`,
    `${held} export type T = Record<string, Held>['a']['of'] & { title: string };`,
    `${held} export type T = Record<string, Record<string, Held>>[string]['a']['of'] & { title: string };`,
    `${held} declare const all: Record<string, Held>; export type T = (typeof all)[string]['of'] & { title: string };`,
    `${held} declare const all: { [id: string]: Held; more: Held & Later }; const taken = all['a'].of; ${LATER}`,
    `${held} declare const key: string; const all = { [key]: {} as Held }; const taken = all['a'].of; ${LATER}`,
  ];
  const found = typesIn(inFiles(forms)).filter((name) => name.endsWith(" type T"));
  expect(forms.filter((_, i) => !found.some((name) => name.includes(`form-${i}.`)))).toEqual([]);
}, 120_000);

it("56 each of several values that TypeScript gives one type is read, whichever stands first", () => {
  const pairs = [["due", "dated"], ["dated", "due"]];
  const lists = pairs.flatMap(([a, b]) => [
    `const list = [{ row: ${a} }, { row: ${b} }]; const taken = list[1].row;`,
    `const list = [{ row: ${a} }, { row: ${b} }]; const taken = list[0]['row'];`,
    `const list = [{ of: { row: ${a} } }, { of: { row: ${b} } }]; const taken = list[0].of.row;`,
    `const list = [[{ row: ${a} }], [{ row: ${b} }]]; const taken = list[0][0].row;`,
    `const list = [{ rows: [{ row: ${a} }] }, { rows: [{ row: ${b} }] }]; const taken = list[0].rows[0].row;`,
    // Of a written tuple with members TypeScript knows which element is taken.
    `declare const list: [{ row: Dated }, { row: Later }]; const taken = list[0].row;`,
    `declare const list: [{ row: Later }, { row: Dated }]; const taken = list[1].row;`,
    // `at` is a member of a list too.
    `const list = [[{ at: ${a} }], [{ at: ${b} }]]; const taken = list[0][0].at;`,
    `const list = [{ at: [${a}] }, { at: [${b}] }]; const taken = list[0].at[0];`,
    `const one = { row: ${a} }; const two = { row: ${b} }; const list = [one, two]; const taken = list[0].row;`,
    `declare const key: string; const held = { [key]: { row: ${a} }, other: { row: ${b} } }; const taken = held[key].row;`,
    `declare const key: string; const held = { [key]: { of: { row: ${a} } }, other: { of: { row: ${b} } } }; const taken = held['x'].of.row;`,
  ]);
  const types = [["Due", "Dated"], ["Dated", "Due"]].flatMap(([a, b]) => [
    `declare const one: { row: ${a} }[]; declare const two: { row: ${b} }[]; const list = [...one, ...two]; const taken = list[0].row;`,
    `declare const one: { row: ${a} }[]; declare const two: { row: ${b} }[]; const list = [one, two]; const taken = list[0][0].row;`,
    `declare const one: { of: { row: ${a} }[] }[]; declare const two: { of: { row: ${b} }[] }[]; const list = [...one, ...two]; const taken = list[0].of[0].row;`,
    `declare const one: { [id: string]: { row: ${a} } }; declare const two: { [id: string]: { row: ${b} } }; const list = [one, two]; const taken = list[0].id.row;`,
    `declare const one: Record<string, { row: ${a} }>; declare const two: Record<string, { row: ${b} }>; const list = [one, two]; const taken = list[0].id.row;`,
    `declare const one: { [K in 'id']: { row: ${a} } }; declare const two: { [K in 'id']: { row: ${b} } }; const list = [one, two]; const taken = list[0].id.row;`,
    `declare const one: { row: ${a} }; declare const two: { row: ${b} }; const list = [one, two]; const taken = list[0].row;`,
    `interface One { row: ${a} } interface Two { row: ${b} } declare const one: One; declare const two: Two; const list = [one, two]; const taken = list[0].row;`,
    `interface One { row: ${a} } interface Two extends One { row: ${b} } const list = [{} as One, {} as Two]; const taken = list[0].row;`,
  ]);
  expectReadByPart([...lists, ...types].map((value) => `${value} ${LATER}`));
}, 120_000);

it("57 a key that is a number is read by all that can give it", () => {
  expectReadByPart([
    ...["held[at]", "held[1]", "held['1']"].flatMap((taken) => [
      `declare const held: { [at: number]: Dated; row: Later }; const taken = ${taken};`,
      `declare const held: { [id: string]: Dated; [at: number]: Due }; const taken = ${taken};`,
      `declare const held: { [id: string]: { dueDate: string } & Partial<Dated>; [at: number]: Due }; const taken = ${taken};`,
      `const held = { [at]: dated, other: due }; const taken = ${taken};`,
      `const held = { [at]: due, ['1']: dated }; const taken = ${taken};`,
    ]),
    "declare const held: { [at: number]: Dated; [-1]: Due }; const taken = held[at];",
    "declare const held: { [id: string]: Dated; [at: number]: Later }; const taken = held['row'];",
    "declare const held: { [id: string]: Dated; [at: number]: Due } | { [id: string]: Due }; const taken = held[at];",
  ].map((value) => `declare const at: number; ${value} ${LATER}`).concat([
    "declare const held: { [at: number]: Dated; row: Later }; export type T = (typeof held)[number] & { title: string };",
    "declare const held: { 1: Dated; 2: Later }; export type T = (typeof held)[1] & { title: string };",
  ]));
}, 120_000);

it("58 `Parameters` reads only the parameters of a function, and `ReturnType` only its result", () => {
  const forms = [
    ["declare function run(row: ROW): GIVES;", "typeof run"],
    ["const run = (row: ROW): GIVES => ({}) as never;", "typeof run"],
    ["const run = function (row: ROW): GIVES { return {} as never; };", "typeof run"],
    ["type Run = (row: ROW) => GIVES; declare const run: Run;", "typeof run"],
    ["interface Run { (row: ROW): GIVES }", "Run"],
    ["interface Held { run(row: ROW): GIVES }", "Held['run']"],
    ["const held = { run: (row: ROW): GIVES => ({}) as never };", "typeof held.run"],
    ["", "(row: ROW) => GIVES"],
  ];
  const made = (row, gives, taken) => forms.map(([value, run]) => `${value} export type T = ${taken.replace("RUN", run)} & { title: string };`.replace(/ROW/g, row).replace(/GIVES/g, gives));
  expectReadByPart([
    ...made("Dated", "Later", "Parameters<RUN>[0]"),
    ...made("Later", "Dated", "ReturnType<RUN>"),
    // One in the other.
    "declare function make(id: Later): (row: Later) => Dated; export type T = ReturnType<ReturnType<typeof make>> & { title: string };",
    "declare function make(id: Later): (row: Dated) => Later; export type T = Parameters<ReturnType<typeof make>>[0] & { title: string };",
    "declare function each(run: (row: Dated) => Later): Later; export type T = Parameters<Parameters<typeof each>[0]>[0] & { title: string };",
    "declare function each(run: (row: Later) => Dated): Later; export type T = ReturnType<Parameters<typeof each>[0]> & { title: string };",
  ]);
}, 120_000);

it("53 an element that is taken out of a list is read, for each way to take it and each way the list gets its type", () => {
  const lists = [
    "const list = [dated];",
    "const list = [dated] as const;",
    "const list = [...[dated]];",
    // What a member of an element holds does not count.
    "const list = [{ ...dated, more: {} as Later }];",
    "declare const list: { dueDate: Dated['dueDate']; more: Later; of: Dated }['of'][];",
    "const list = [dated] as const satisfies readonly { dueDate: string }[];",
    "const list = [{ dueDate: '' }] as Dated[];",
    "const list = Object.freeze([dated]);",
    "const list = Object.freeze<Dated[]>([{ dueDate: '' }]);",
    "declare const list: Dated[];",
    "declare const list: readonly Dated[];",
    "declare const list: [Dated];",
    "declare const list: Readonly<Dated[]>;",
    "declare const list: Dated[] & { id: string };",
    "interface Rows extends Array<Dated> { id: string } declare const list: Rows;",
    "declare const list: Record<number, Dated>;",
  ];
  const ways = ["const taken = list[0];", "const AT = 0; const taken = list[AT];", "declare const at: number; const taken = list[at];", "type Of = (typeof list)[number]; declare const taken: Of;", "type Of = (typeof list)[0]; declare const taken: Of;"];
  expectReadByPart(lists.flatMap((list) => ways.filter((way) => !(list.includes(": [") && way.includes("at: number"))).map((way) => `${list} ${way} ${LATER}`)));
}, 240_000);

it("60 what chooses a function counts for `Parameters` and `ReturnType`, also when they do not take that part of it", () => {
  const byEvent = (e) => `declare function mouse(e: ${e("React.MouseEvent", "'a'")}): { text: string }; declare function keys(e: ${e("React.KeyboardEvent", "'b'")}): { deadline: number };`;
  const byResult = (e) => `declare function mouse(e: { text: string }): ${e("React.MouseEvent", "'a'")}; declare function keys(e: { deadline: number }): ${e("React.KeyboardEvent", "'b'")};`;
  const forms = (e) => [
    `${byEvent(e)} export type T = ReturnType<Extract<typeof mouse | typeof keys, (e: ${e("React.MouseEvent", "'a'")}) => unknown>> & { title: string };`,
    `${byEvent(e)} type Of<F> = F extends (e: ${e("React.MouseEvent", "'a'")}) => unknown ? F : never; export type T = ReturnType<Of<typeof mouse | typeof keys>> & { title: string };`,
    `${byEvent(e)} export type T = ReturnType<typeof mouse extends (e: ${e("React.KeyboardEvent", "'b'")}) => unknown ? typeof keys : typeof mouse> & { title: string };`,
    `${byResult(e)} export type T = Parameters<Extract<typeof mouse | typeof keys, (...e: never[]) => ${e("React.MouseEvent", "'a'")}>>[0] & { title: string };`,
  ];
  expect(typesIn(inFiles(forms((outside) => outside)))).toEqual(["src/lib/parts.ts type Both"]);
  // With types of core there it is known which function is chosen, and `NonNullable` chooses none. A type that is made of its own type parameter is not read in either case.
  const chosen = forms((_, own) => own).filter((form) => !form.includes("type Of<F>")).map((form) => form.replace("{ text: string }", "{ dueDate: string }"));
  chosen.push("declare const make: ((e: React.MouseEvent) => { dueDate: string }) | undefined; export type T = ReturnType<NonNullable<typeof make>> & { title: string };");
  expect(typesIn(inFiles(chosen))).toEqual(["src/lib/parts.ts type Both", ...chosen.map((_, i) => ["src/lib/form-", i, ".ts type T"].join(""))].sort());
}, 240_000);

it("61 a member of an enum and a static field of a class that is a text are known, as a name and as a key", () => {
  const names = "enum Field { Due = 'dueDate', Row = 'row' } class Names { static readonly due = 'dueDate'; static readonly row = 'row'; }";
  const held = "declare const held: { row: { dueDate: string } }; ";
  const forms = [
    ...["Field.Due", "Names.due"].flatMap((name) => [
      `export interface T { title: string; [${name}]: string }`,
      `export type T = { title: string; [${name}]: string };`,
      `interface Row { [${name}]: string } export type T = Row & { title: string };`,
      `const row = { title: '', [${name}]: '' }; export type T = typeof row;`,
    ]),
    ...["Field.Row", "Field['Row']", "Names.row"].map((key) => `${held} const taken = held[${key}]; ${LATER}`),
  ];
  expect(typesIn(inFiles(forms.map((form) => `${names} ${form}`)))).toEqual(["src/lib/parts.ts type Both", ...forms.map((_, i) => ["src/lib/form-", i, ".ts type T"].join(""))].sort());
  // A field of an instance is known only as far as the instance is.
  const picked = (key) => typesIn(inFiles([`class Role { readonly key = 'role' } class Deadline { readonly key = 'deadline' } declare const by: { role: Role; deadline: Deadline }; declare const key: ${key}; const one = by[key]; export type T = Record<typeof one.key | 'title', string>;`]));
  expect(picked("('role' | 'deadline') & keyof React.HTMLAttributes<HTMLElement>")).toEqual(["src/lib/parts.ts type Both"]);
}, 240_000);

it("62 the first value of a variable counts beside its written type when that one gives a choice", () => {
  const field = "declare const field: ('role' | 'deadline') & keyof React.HTMLAttributes<HTMLElement>;";
  const by = "class Role { readonly key = 'role' } class Deadline { readonly key = 'deadline' } declare const by: { role: Role; deadline: Deadline };";
  expect(typesIn(inFiles([
    `${field} const key: 'role' | 'deadline' = field; export type T = Record<typeof key | 'title', string>;`,
    `${field} ${by} const key: keyof typeof by = field; const one = by[key]; export type T = Record<typeof one.key | 'title', string>;`,
    "declare const kept: React.CSSProperties; const row: { text: string } | { dueDate: string } | React.CSSProperties = kept; export type T = typeof row & { title: string };",
  ]))).toEqual(["src/lib/parts.ts type Both"]);
  const own = [
    "declare const field: 'role' | 'deadline'; const key: 'role' | 'deadline' = field; export type T = Record<typeof key | 'title', string>;",
    "declare const load: () => Promise<Due>; export const run = async () => { const row: Due | null = await load(); type T = typeof row & { title: string }; return row as T; };",
    "declare const key: 'role' | 'deadline'; export type T = Record<typeof key | 'title', string>;",
  ];
  expect(typesIn(inFiles(own))).toEqual(["src/lib/parts.ts type Both", ...own.map((_, i) => ["src/lib/form-", i, ".ts type T"].join(""))].sort());
}, 240_000);

it("59 a value with `satisfies` is not read, unless `as const` stands before it, and a text that is put together counts by its parts", () => {
  const button = "React.ButtonHTMLAttributes<HTMLButtonElement>['type']";
  const at = `const at = { row: 'button', deep: { row: 'button' } } satisfies { row: ${button}; deep: { row: ${button} } };`;
  const held = "declare const held: { [key: string]: { text: string } | { dueDate: string }; button: { text: string }; butbutton: { text: string }; butsubmit: { text: string }; butreset: { text: string } };";
  const taken = "export type T = typeof taken & { title: string };";
  const fields = "type Fields = { button: string; dueDate: string };";
  const outside = [
    `${at} ${held} const taken = held[at.row]; ${taken}`,
    `${at} ${held} const taken = held[at.deep.row]; ${taken}`,
    `${at} ${held} const AT = at.row; const taken = held[AT]; ${taken}`,
    `${at} ${held} export type T = (typeof held)[typeof at.row] & { title: string };`,
    `${at} ${held} const AT = \`\${at.row}\` as const; const taken = held[AT]; ${taken}`,
    `${at} ${held} const AT = \`but\${at.row}\` as const; const taken = held[AT]; ${taken}`,
    `${held} declare const kind: NonNullable<${button}>; const AT = \`but\${kind}\` as const; const taken = held[AT]; ${taken}`,
    `${held} declare const kind: NonNullable<${button}>; const taken = held[\`but\${kind}\`]; ${taken}`,
    `${held} declare const kind: NonNullable<${button}>; const taken = held[(\`but\${kind}\`)]; ${taken}`,
    `${held} declare const kind: NonNullable<${button}>; const frozen = Object.freeze({ key: \`but\${kind}\` }); const taken = held[frozen.key]; ${taken}`,
    `${at} ${fields} export type T = Pick<Fields, keyof Fields & typeof at.row> & { title: string };`,
    `${at} ${fields} type Kind = typeof at.row; export type T = Omit<Fields, Exclude<keyof Fields, Kind>> & { title: string };`,
    `const at = { one: 1 } satisfies { one: React.AriaAttributes['aria-colindex'] }; declare const held: [{ text: string }, { dueDate: string }]; const taken = held[at.one]; ${taken}`,
    `${at} declare const by: { [key: string]: { text: string; dueDate?: string }; button: { text: string } }; export type T = Record<keyof (typeof by)[typeof at.row], string> & { title: string };`,
    `${at} ${fields} export type T = Record<keyof Pick<Fields, keyof Fields & typeof at.row>, string> & { title: string };`,
    // What a function or a call gives is not fixed by the `as const` around it.
    "const own = { args: () => [{ text: '' }, { dueDate: '' }] } as const satisfies { args: () => Parameters<React.Reducer<{ text: string }, { dueDate: string }>> }; export type T = ReturnType<typeof own.args>[0] & { title: string };",
    "const own = { args: Object.freeze([{ text: '' }, { dueDate: '' }]) } as const satisfies { args: Readonly<Parameters<React.Reducer<{ text: string }, { dueDate: string }>>> }; const taken = own.args[0]; export type T = typeof taken & { title: string };",
    // A number that is not known, as the key of a dictionary.
    `const at = { one: 1 } satisfies { one: React.AriaAttributes['aria-colindex'] }; declare const held: Record<number, { dueDate: string }>; const taken = held[at.one]; ${taken}`,
    // The places of a list.
    `const args = [{ text: '' }, { dueDate: '' }] satisfies Parameters<React.Reducer<{ text: string }, { dueDate: string }>>; const taken = args[0]; ${taken}`,
    "const args = [{ text: '' }, { dueDate: '' }] satisfies Parameters<React.Reducer<{ text: string }, { dueDate: string }>>; export type T = (typeof args)[0] & { title: string };",
    "const args = [{ text: '' }, { dueDate: '' }] satisfies Parameters<React.Reducer<{ text: string }, { dueDate: string }>>; export type T = Record<keyof (typeof args)[0], string> & { title: string };",
    "const args = [{ text: '' }, { dueDate: '' }] satisfies Parameters<React.Reducer<{ text: string }, { dueDate: string }>>; export type T = ('0' extends keyof typeof args ? { text: string } : { dueDate: string }) & { title: string };",
  ];
  expect(typesIn(inFiles(outside))).toEqual(["src/lib/parts.ts type Both"]);
  const own = [
    // Each part of the text is known.
    `declare const by: { button: { dueDate: string } }; const END = 'ton'; const AT = \`but\${END}\` as const; const taken = by[AT]; ${taken}`,
    `declare const by: { button: { dueDate: string } }; const END = 'ton'; const frozen = Object.freeze({ key: \`but\${END}\` } as const); const taken = by[frozen.key]; ${taken}`,
    `declare const by: Record<string, { dueDate: string }>, id: string; const taken = by[\`row-\${id}\`]; ${taken}`,
    `declare const by: Record<string, { dueDate: string }>; const row = { key: \`row-\${Math.random()}\` }; const taken = by[row.key]; ${taken}`,
    // A number that is not written out takes an element of a list all the same, and a symbol names no field of a task.
    `declare const list: { dueDate: string }[]; const taken = list[list.length - 1]; ${taken}`,
    "const KEY = Symbol.for('key'); interface Row { [KEY]?: string; dueDate: string } export type T = Row & { title: string };",
    `const at = { row: 'other' } as const satisfies { row: string }; ${held} const taken = held[at.row]; ${taken}`,
    "const KEYS = ['title', 'dueDate'] as const satisfies readonly string[]; export type T = { [K in (typeof KEYS)[number]]: string };",
    "const names = { title: '', dueDate: '' } as const satisfies Record<string, React.ReactNode>; export type T = Record<keyof typeof names, string>;",
    `const own = { of: { dueDate: '' } } as const satisfies { of: { dueDate: React.ReactNode } }; const taken = own.of; ${taken}`,
  ];
  expect(typesIn(inFiles(own))).toEqual(["src/lib/parts.ts type Both", ...own.map((_, i) => ["src/lib/form-", i, ".ts type T"].join(""))].sort());
}, 240_000);

it("49 other types of such values pass", () => {
  const forms = [
    "const KINDS = ['title', 'dueDate'] as const; export type T = (typeof KINDS)[number];",
    "const LABELS = { title: 'Title', dueDate: 'Due date' } as const; export type T = keyof typeof LABELS;",
    "const TABS = [{ name: 'a', id: 1 }, { name: 'b', id: 2 }] as const; export type T = (typeof TABS)[number];",
    "const LIST = [{ title: '', dueDate: '' }]; export type T = typeof LIST;",
    "const held = { title: '', at: due }; export type T = typeof held;",
    "const own = { title: '', assignee: () => '' }; export type T = typeof own;",
    "const own = { title: '', dueDate: undefined }; export type T = typeof own;",
    // Of two choices each is read by itself.
    "const LIST = [{ title: '' }, { dueDate: '' }] as const; export type T = (typeof LIST)[number];",
    "declare const row: { title: string } | { dueDate: string }; export type T = typeof row;",
    // The function, not what it gives, and fields whose type is a type parameter.
    "export type T = typeof makeTask;",
    "export function make<X>(title: X, dueDate: X) { const own = { title, dueDate }; type T = typeof own; return own as T; }",
  ];
  expect(typesIn(inFiles(forms))).toEqual(["src/lib/parts.ts type Both"]);
}, 120_000);

it("40 a type with type parameters, and one that takes in such a type of core, is read by its members and fails", () => {
  const forms = [
    "export interface T<X> { title: string; dueDate: string; body: X }",
    "export type T<X extends React.ElementType = 'li'> = { title: string; dueDate: string; as?: X };",
    "export class T<X> { title = ''; dueDate = ''; more?: X; }",
    "export type T<X> = Both & { more: X };",
    "export type T<X> = { [K in 'title' | 'dueDate']: string } & { more: X };",
    // The keys of a `Record` are written down, and only what one of them holds depends on `X`.
    "export type T<X> = Record<'body', X> & { title: string; dueDate: string };",
    "export type T<X> = Record<'title' | 'dueDate', string> & Record<'body' | 'more', X[]>;",
    "export type T = Both & Record<'icon', React.ReactNode>;",
    "export type T = Record<string, React.ReactNode> & Both;",
    "export type T<X> = Record<string, X | string> & Both;",
    "export type T = { [K in string]: React.ReactNode } & Both;",
    "export type T<X> = { [K in 'a' as `x${K}`]: X } & Both;",
    // Through a name, a base, an argument, a key. What is given can be a type parameter again, or an outside part.
    "export type T = Page<string> & Due;",
    "export type T = Page<Both> & Due;",
    "export type T = Page<React.ReactNode> & Due;",
    "export type T<X> = Page<X> & Due;",
    "export type T = import('./parts').Page<string> & Due;",
    "export interface T extends Page<string> { dueDate: string }",
    "export interface T<X> extends Page<X> { dueDate: string }",
    "class Base<X> { title = ''; more?: X; } export class T extends Base<string> { dueDate = ''; }",
    "export type T = Partial<Page<string>> & Due;",
    "interface Named<X> { title: X } export type T = Named<string> & Due;",
    "interface Named<X> { title: keyof X } export type T = Named<Both> & Due;",
    "interface Props<X> { row: Both; more: X } export type T = Props<string>['row'];",
    "interface Props<X> { row: Both; more: X } export type T<X> = Props<X>['row'];",
    "interface Props<X> extends React.HTMLAttributes<HTMLElement> { row: { title: string; dueDate: string; extra: X } } export type T = Props<string>['row'];",
    "interface Props<X> { row: Both; more: X } type Held = { props: Props<string> }; export type T = Held['props']['row'];",
    // The part beside it does not hold the key that is taken out.
    "type Box<X> = Record<'meta', X> & { row: Both }; export type T = Box<string>['row'];",
    "type Box<X> = { row: Both } & Partial<Record<'meta' | 0, X[]>>; export type T = Box<string>['row'];",
    "type Box<X> = { [K in 'meta']: X } & { row: Both }; export type T = Box<string>['row'];",
    "type Box<X> = Record<keyof Due, X> & { row: Both }; type Held = { box: Box<string> }; export type T = Held['box']['row'];",
    "type Box = Record<'meta', React.ReactNode> & { row: Both }; export type T = Box['row'];",
    "type Box<X> = Record<'meta', X> & Record<'row', Both>; export type T = Box<string>['row'];",
    "type Box<X> = Record<never, X> & { row: Both }; export type T = Box<string>['row'];",
    "type Box<X> = { [K in never]: X } & { row: Both }; export type T = Box<string>['row'];",
    "type Box<X> = Record<number, X> & { row: Both }; export type T = Box<string>['row'];",
    "type Box<X> = Record<`${string}-id`, X> & { row: Both }; export type T = Box<string>['row'];",
    // Below the key that is taken out, a `Record` with that key again is a member.
    "type Box<X> = Record<'row', Record<'row', X> & Both>; export type T = Box<string>['row'];",
    // A type parameter that the field declares itself is no open one.
    "export type T<X> = { title: string; dueDate: { at<Y>(y: Y): Y }; more: X };",
    // One that is given to itself.
    "export interface T<X> { title: string; dueDate: string; next: T<X[]>; of: X }",
  ];
  expect(typesIn(inFiles(forms))).toEqual([...forms.map((_, i) => `src/lib/form-${i}.ts type T`), "src/lib/parts.ts type Both"].sort());
}, 120_000);

it("40 other types with type parameters pass", () => {
  expect(typesIn(inFiles([
    // The task is what a member holds.
    "export type Row = Page<Both>;",
    "export type Row<X> = Record<'task', Both> & { more: X };",
    // The field can only be a function, or is never there.
    "export interface T<X> { title: string; assignee: (row: string) => void; more: X }",
    "export interface T<X> { title: string; dueDate?: never; more: X }",
    "export type T<X> = { title: string; dueDate?: string; more: X } & { dueDate?: never };",
    "interface Slots<X> { title: string; assignee: X } export type T = Slots<() => void>;",
  ]))).toEqual(["src/lib/parts.ts type Both"]);
}, 120_000);

it("42 a title or a planning field whose own type depends on a type parameter does not count, and the same one written down does", () => {
  const forms = [
    "X", "X | null", "NonNullable<X>", "Id<X>", "X[]", "readonly [X, string]", "{ of: X }", "Page<X>",
    "keyof X", "X[keyof X]", "X['id']", "X extends true ? string : number", "X extends { id: infer Y } ? Y : never",
    "{ [K in keyof X]: string }", "Partial<X>", "Record<S, string>", "Pick<X, 'id'>", "Awaited<X>", "Extract<S, string>",
    // The parameter in the part of a long type that is left out when it is shortened, and one beside another of the same name that the type declares itself.
    `{ ${Array.from({ length: 60 }, (_, i) => `member${i}: "a text of some length ${i}"`).join("; ")}; of: X; next: string; last: string }`, "{ at<X>(row: X): X; of: X }",
    "Ref<X>[]", "S", "`due-${S}`", "Uppercase<S>", "S extends string ? S : never",
  ];
  const parts = "type Id<A> = A | string; interface Ref<A> { id: string } ";
  const made = (field) => inFiles(forms.flatMap((form) => ["title", "dueDate"].map((name) => {
    const other = name === "title" ? "dueDate" : "title";
    return `${parts}export interface T<X extends { id: string }, S extends string> { ${name}: ${field(form)}; ${other}: string; more: [X, S] }`;
  })));
  const both = "src/lib/parts.ts type Both";
  expect(typesIn(made((form) => form))).toEqual([both]);
  // The same form with the type parameters given.
  const given = (form) => form.replace(/\bX\b/g, "Both").replace(/\bS\b/g, "'a'");
  expect(typesIn(made(given))).toEqual([...forms.flatMap((_, i) => [2 * i, 2 * i + 1]).map((i) => `src/lib/form-${i}.ts type T`), both].sort());
  // Also in a function with type parameters, behind a name of its own.
  const local = (type) => inFiles([`export function f<X>() { type Title = ${type} | string; interface T { title: Title; dueDate: string; more: X } return {} as T; }`]);
  expect(typesIn(local("X"))).toEqual([both]);
  expect(typesIn(local("number"))).toEqual(["src/lib/form-0.ts type T", both]);
}, 120_000);

it("43 a type that is itself made of a type parameter is not read (a stated limit), and the same one with that part written down fails", () => {
  const forms = [
    ["export type T<X> = X & Both;", "export type T<X> = { more: X } & Both;"],
    ["export type T<X extends Both> = X;", "export type T<X extends Both> = Both;"],
    ["export function f<X>() { type T = X & Both; return {} as T; }", "export function f<X>() { type T = { more: X } & Both; return {} as T; }"],
    ["export type T<X> = { title: string; dueDate: string; (row: X): void };", "export type T<X> = { title: string; dueDate: string; (row: string): void; more: X };"],
    ["export interface T<X> extends Due { title: string; new (row: X): object }", "export interface T<X> extends Due { title: string; new (row: string): object; more: X }"],
    ["type Id<X> = X; export type T = Id<Both>;", "type Id<X> = Both; export type T = Id<Both>;"],
    ["type Keys<X extends string> = { [K in X]: string }; export type T = Keys<'title' | 'dueDate'>;", "type Keys<X extends string> = { [K in 'title' | 'dueDate']: string }; export type T = Keys<'title' | 'dueDate'>;"],
    ["export type T<X extends string> = Record<X, string> & Both;", "export type T<X extends string> = Record<'a', string> & Both;"],
    ["type Same<X> = { [K in keyof X]: X[K] }; export type T = Same<Both>;", "type Same<X> = { [K in keyof Both]: Both[K] }; export type T = Same<Both>;"],
    ["type Fixed<X> = Readonly<X>; export type T = Fixed<Both>;", "type Fixed<X> = Readonly<Both>; export type T = Fixed<Both>;"],
    ["type Of<X extends { of: Both }> = X['of']; export type T = Of<{ of: Both }>;", "type Of<X extends { of: Both }> = { of: Both }['of']; export type T = Of<{ of: Both }>;"],
    ["interface Box<X> { data: X } export type T = Box<Both>['data'];", "interface Box<X> { data: Both; more: X } export type T = Box<Both>['data'];"],
    ["type Rec<X> = Record<'row', X>; export type T = Rec<Both>['row'];", "type Rec<X> = Record<'row', Both> & { more: X }; export type T = Rec<Both>['row'];"],
    ["type Result<X> = X extends true ? { title: string; dueDate: string } : { error: string }; export type T = Result<true>;", "type Result<X> = true extends true ? { title: string; dueDate: string } : { error: string }; export type T = Result<true>;"],
    // The part beside it holds the key too, or its keys are not known.
    ["type Box<X> = Record<'row' | 'meta', X> & { row: Both }; export type T = Box<{ of: string }>['row'];", "type Box<X> = Record<'more' | 'meta', X> & { row: Both }; export type T = Box<{ of: string }>['row'];"],
    ["type Box<X> = Record<string, X> & { row: Both }; export type T = Box<{ of: string }>['row'];", "type Box<X> = Record<'more', X> & { row: Both }; export type T = Box<{ of: string }>['row'];"],
    ["enum Key { Row = 'row' } type Box<X> = Record<Key, X> & { row: Both }; export type T = Box<{ of: string }>['row'];", "enum Key { Row = 'more' } type Box<X> = Record<Key, X> & { row: Both }; export type T = Box<{ of: string }>['row'];"],
    ["type Box<X> = Record<number, X> & { 2: Both }; export type T = Box<{ of: string }>['2'];", "type Box<X> = Record<3, X> & { 2: Both }; export type T = Box<{ of: string }>['2'];"],
    ["type Box<X> = { [K in 'row']: X } & { row: Both }; export type T = Box<{ of: string }>['row'];", "type Box<X> = { [K in 'more']: X } & { row: Both }; export type T = Box<{ of: string }>['row'];"],
    ["type Box<X> = { [K in 'more' as `${K}s`]: X } & { row: Both }; export type T = Box<{ of: string }>['row'];", "type Box<X> = { [K in 'more']: X } & { row: Both }; export type T = Box<{ of: string }>['row'];"],
    ["type Box<X, S extends string> = Record<S, X> & { row: Both }; export type T = Box<string, 'more'>['row'];", "type Box<X, S extends string> = Record<'more', X | S> & { row: Both }; export type T = Box<string, 'more'>['row'];"],
    ["type Fn<X> = () => X; export type T = ReturnType<Fn<Both>>;", "type Fn<X> = () => Both & { more: X }; export type T = ReturnType<Fn<Both>>;"],
    ["export type T<X> = X extends true ? Both : never;", "export type T<X> = true extends true ? Both : never;"],
    ["type Of<X> = X extends { of: infer Y } ? Y : never; export type T = Of<{ of: Both }>;", "type Of<X> = { of: Both } extends { of: object } ? Both : never; export type T = Of<{ of: Both }>;"],
    ["type Held = { of: Both }; export type T = Held extends { of: infer X } ? X : never;", "type Held = { of: Both }; export type T = Held extends { of: object } ? Held['of'] : never;"],
    // A part from an outside package counts as in any other type.
    ["class Base<X> extends React.Component { more?: X; dueDate = ''; } export class T extends Base<string> { title = ''; }", "class Base<X> { more?: X; dueDate = ''; } export class T extends Base<string> { title = ''; }"],
    ["export type T<X> = Dated & { title: string; more: X };", "export type T<X> = Due & { title: string; more: X };"],
  ];
  const both = "src/lib/parts.ts type Both";
  expect(typesIn(inFiles(forms.map(([open]) => open)))).toEqual([both]);
  // The first type of a row then holds a task itself in some of them.
  expect(typesIn(inFiles(forms.map(([, written]) => written))).filter((found) => found.endsWith(" type T"))).toEqual(forms.map((_, i) => `src/lib/form-${i}.ts type T`).sort());
}, 120_000);

it("41 a member taken out with one computed key after another, out of what a `Record` or a mapped type holds, or out of a class, is read as with a written key", () => {
  const forms = [
    ["type Props = { row: { of: Dated } };", "Props[keyof Props]", "keyof Props['row']"],
    ["type Props = Record<'row', { of: Dated }>;", "Props['row']", "keyof Props['row']"],
    ["type Row = { of: Dated };", "Record<string, Row>[string]", "keyof Row"],
    ["type Row = { of: Dated };", "Record<string, Row>['row']", "keyof Row"],
    ["type Props = { row: string }; type Row = { of: Dated };", "{ [K in keyof Props]: Row }['row']", "keyof Row"],
    ["class Held { of: Dated = dated; }", "Held", "keyof Held"],
  ].flatMap(([part, from, computed]) => [computed, "'of'"].map((key) => `${part} export type T = ${from}[${key}] & { title: string };`));
  // The key of a mapped type names one member of what it maps over, and a key can have a part from outside itself.
  forms.push("type Props = { row: { of: Dated }; other: { of: Later } }; export type T = { [K in keyof Props]: Props[K] }['row']['of'] & { title: string };");
  forms.push("export type T = { dueDate: Due }[keyof Dated & 'dueDate'] & { title: string };");
  forms.push(`const held = { dueDate: due }; declare const key: keyof Dated & 'dueDate'; const taken = held[key]; ${LATER}`);
  forms.push(`interface Slots extends Dated { 0: string; 1: string } declare const list: Due[]; declare const key: keyof Slots & number; const taken = list[key]; ${LATER}`);
  // The name of a member, and a text that is put together.
  const field = "declare const field: keyof Dated & 'dueDate';";
  forms.push(
    `${field} declare const row: { title: string; [field]: string }; export type T = typeof row;`,
    `${field} export type T = { [field]: string } & { title: string };`,
    `${field} export interface T { title: string; [field]: string }`,
    `${field} interface Row { [field]: string } export type T = Row & { title: string };`,
    `${field} export class T { title = ''; [field] = ''; }`,
    `${field} class Row { [field] = ''; } export type T = Row & { title: string };`,
    `${field} declare const row: { [field]: string }; export type T = Record<keyof typeof row | 'title', string>;`,
    `${field} interface Row { [field]: string } export type T = Record<keyof Row | 'title', string>;`,
  );
  forms.push("declare const field: keyof Dated & 'dueDate'; const row = { title: '', [field]: '' }; export type T = typeof row;");
  forms.push(
    `${field} const row = { [field]: '' }; export type T = Record<keyof typeof row | 'title', string>;`,
    "export type T = Record<keyof Dated & 'dueDate', Due>['dueDate'] & { title: string };",
  );
  // Each member that the key names counts.
  forms.push("type Props = { row: { of: Due; more: Dated } }; export type T = Props['row'][keyof Props['row']] & { title: string };");
  expectReadByPart(forms);
}, 120_000);

it("44 a type for tasks without a name of its own fails, at each place, once", () => {
  const forms = [
    "export type Props = { id: string; tasks: { title: string; dueDate: string }[] };",
    "export interface Props { task?: { title: string; dueDate: string } | null }",
    "export function List({ tasks }: { tasks: { title: string; dueDate: string }[] }) { return tasks.length; }",
    "export const save = async (task: { title: string; dueDate: string }) => task.title;",
    "export async function load(): Promise<{ name: string; assignee: string }[]> { return []; }",
    "export const tasks: { title: string; due_date?: string }[] = [];",
    "export const read = (row: unknown) => (row as { title: string; dueDate: string }).title;",
    "declare function useState<S>(first: S): [S, (next: S) => void]; export function View() { return useState<{ title: string; dueDate: string }[]>([]); }",
    "export const byId = new Map<string, { title: string; dueDate: string }>();",
    "export class Store { private rows: { title: string; dueDate: string }[] = []; count() { return this.rows.length; } }",
    "export type Rows = Page<{ title: string; dueDate: string }>;",
    "export function first<X>(row: { title: string; dueDate: string; more: X }) { return row.more; }",
    // Put together from types of core.
    "export const save = (task: Due & { title: string }) => task.title;",
    "export const save = (task: { title: string } & { dueDate: string }) => task.title;",
    "export const save = (task: ({ kind: 'note' } | { kind: 'task'; title: string }) & Due) => task.kind;",
    "export const save = (task: { [K in 'title' | 'dueDate']: string }) => task.title;",
    "export function save<X extends boolean>(task: X extends true ? { title: string; dueDate: string } : { note: string }) { return task; }",
    // Each condition that names a type parameter, whatever stands in the other branch or around it.
    "export type Result<X> = X extends true ? { title: string; dueDate: string } : { error: string };",
    "export type Result<X> = (X extends true ? { title: string; dueDate: string } : never) & { id: string };",
    "export type Result<X> = X extends 1 ? { error: string } : X extends 2 ? { id: string } : { title: string; dueDate: string };",
    // One in another counts once.
    "export type Props = { task: { title: string; dueDate: string; parent: { title: string; dueDate: string } } };",
    // Beside a part that is not read, what stands in the braces counts by itself.
    "export function Row(props: React.HTMLAttributes<HTMLElement> & { title: string; dueDate: string }) { return props.title; }",
    "export type Row = React.HTMLAttributes<HTMLElement> & { title: string; dueDate: string };",
    "export type Row<X extends { of: unknown }> = X['of'] & { title: string; dueDate: string };",
    // A class without a name.
    "export const Task = class { title = ''; dueDate = ''; };",
    "export default class { title = ''; dueDate = ''; }",
    "class Base { title = ''; } export const Task = class extends Base { dueDate = ''; };",
  ];
  const expected = forms.map((_, i) => `src/lib/form-${i}.ts type without a name in line 2`);
  expect(allTypesIn(inFiles(forms)).filter((found) => !found.startsWith("src/lib/parts.ts"))).toEqual(expected.sort());
  const r = check({ [FILE]: `\n${forms[2]}\n` });
  expect(r.ok, text(r)).toBe(false);
  expect(text(r)).toContain(`+ ${FILE} type without a name in line 2`);
}, 120_000);

it("45 other types without a name pass, and these forms are not read (stated limits)", () => {
  const other = [
    "export const save = (team: { id: string; name: string; status: string }) => team.name;",
    "export const save = (at: { startDate: string; dueDate: string }) => at.dueDate;",
    "export const save = (row: { title: string; dueDate?: never; assignee: (id: string) => void }) => row.title;",
    "export const save = (row: { title: string } | { dueDate: string }) => row;",
    "export const save = (row: { title: string; at: Due }) => row.title;",
    // The whole says which members there are, not one part.
    "export type Row = Due extends string ? { title: string; dueDate: string } : { id: string };",
    "export const save = (row: { title: string; dueDate?: string } & { dueDate?: never }) => row.title;",
    "export const save = (row: ({ title: string; dueDate?: string } | { title: string; id: string }) & { dueDate?: never }) => row.title;",
    "export function save<X extends { dueDate?: string }>(row: X & { title: string; dueDate?: never }) { return row.title; }",
    "export function save<X extends () => void>(row: { title: string; assignee: X }) { return row.title; }",
    "export const Clock = class { static deadline = 1; name = 'clock'; };",
  ];
  const found = (files) => allTypesIn(files).filter((one) => !one.startsWith("src/lib/parts.ts"));
  expect(found(inFiles(other))).toEqual([]);
  // A condition that is decided counts as a whole: the first is no type for tasks, the second is one, with the same parts.
  const decided = [
    ["export const save = (row: Due extends string ? Due & { title: string } : { id: string }) => row;", "export const save = (row: Due extends object ? Due & { title: string } : { id: string }) => row;"],
    ["export const save = (row: Due extends string ? { title: string; dueDate: string } : { id: string }) => row;", "export const save = (row: Due extends object ? { title: string; dueDate: string } : { id: string }) => row;"],
    ["export const rows: (Due extends object ? { title: string; dueDate?: string } & { dueDate?: never } : never)[] = [];", "export const rows: (Due extends object ? { title: string; dueDate?: string } & { id?: never } : never)[] = [];"],
    ["export const save = (row: (Due extends object ? { title: string; dueDate?: string } : never) & { dueDate?: never }) => row;", "export const save = (row: (Due extends object ? { title: string; dueDate?: string } : never) & { id?: never }) => row;"],
  ];
  expect(found(inFiles(decided.map(([other]) => other)))).toEqual([]);
  expect(found(inFiles(decided.map(([, task]) => task)))).toEqual(decided.map((_, i) => `src/lib/form-${i}.ts type without a name in line 2`));
  // The form that is not read, and the same one with that part written so that it is.
  const limits = [
    // Neither braces, `&` nor a condition.
    ["export const save = (row: Record<'title' | 'dueDate', string>) => row.title;", "export const save = (row: Record<'title' | 'dueDate', string> & { id: string }) => row.title;"],
    ["export const save = (row: Omit<import('./parts').Card['task'], 'id'>) => row.title;", "export const save = (row: Omit<import('./parts').Card['task'], 'id'> & { id: string }) => row.title;"],
    // The braces hold no type for tasks by themselves, and the part beside them is not read.
    ["export const save = (row: Dated & { title: string }) => row.title;", "export const save = (row: Due & { title: string }) => row.title;"],
    ["export const save = (row: typeof dated & { title: string }) => row.title;", "export const save = (row: typeof due & { title: string }) => row.title;"],
    ["class Held extends React.Component { dueDate = ''; } export const Task = class extends Held { title = ''; };", "class Held { dueDate = ''; } export const Task = class extends Held { title = ''; };"],
    // The type that TypeScript finds for a value.
    ["export const value = { title: 'Review', dueDate: '2027-01-01' };", "export const value: { title: string; dueDate: string } = { title: 'Review', dueDate: '2027-01-01' };"],
  ];
  expect(found(inFiles(limits.map(([form]) => form)))).toEqual([]);
  expect(found(inFiles(limits.map(([, read]) => read)))).toEqual(limits.map((_, i) => `src/lib/form-${i}.ts type without a name in line 2`));
}, 120_000);

it("46 an interface or a class whose own body writes a title and a planning field fails, whatever its base or its type parameters are", () => {
  const named = [
    "export interface T extends React.ComponentProps<'li'> { title: string; assignee: string }",
    "export interface T extends Omit<React.HTMLAttributes<HTMLElement>, 'title'> { title: string; due_date?: string }",
    "export interface T extends Dated { name: string; dueDate: string }",
    "export interface T<X> extends React.DOMAttributes<X> { title: string; dueDate: string; body: X }",
    "export interface T<X> { title: string; dueDate: string; new (row: X): object }",
    "export class T extends React.Component { title = ''; dueDate = ''; }",
    "export class T extends React.Component { constructor(readonly title: string, readonly dueDate: string) { super({}); } }",
    "class Base<X> extends React.Component { more?: X; } export class T extends Base<string> { title = ''; dueDate = ''; }",
    // The base is the type of a value.
    "type Own = typeof due; export interface T extends Own { title: string; dueDate: string }",
    "const make = () => class { id = ''; }; export class T extends make() { title = ''; dueDate = ''; }",
  ];
  const unnamed = [
    "export const Task = class extends React.Component { title = ''; dueDate = ''; };",
    "export default class extends React.Component { title = ''; dueDate = ''; }",
  ];
  const expected = [...named.map((_, i) => `src/lib/form-${i}.ts type T`), ...unnamed.map((_, i) => `src/lib/form-${named.length + i}.ts type without a name in line 2`)];
  expect(allTypesIn(inFiles([...named, ...unnamed])).filter((found) => !found.startsWith("src/lib/parts.ts"))).toEqual(expected.sort());
}, 120_000);

it("46 a class without a name whose base is a parameter of the function around it is read by its own body", () => {
  const files = inFiles([
    "type Made = new (...given: any[]) => object; export const mix = <B extends Made>(Base: B) => class extends Base { title = ''; dueDate = ''; };",
    "type Made = new (...given: any[]) => { dueDate: string }; export const mix = <B extends Made>(Base: B) => class extends Base { title = ''; };",
  ]);
  expect(() => gate.scan(tree(files))).not.toThrow();
  expect(allTypesIn(files).filter((found) => !found.startsWith("src/lib/parts.ts"))).toEqual(["src/lib/form-0.ts type without a name in line 2"]);
}, 120_000);

it("47 beside such a base, a body that does not write both as a value passes", () => {
  const forms = [
    "export interface T extends React.AriaAttributes { title: string; status: string }",
    "export interface T extends React.AriaAttributes { startDate: string; dueDate: string }",
    // The base has the planning field: it is not added to what the body writes (a stated limit).
    "export interface T extends Later { title: string }",
    "class Held extends React.Component { title = ''; } export class T extends Held { dueDate = ''; }",
    // The field is not known, never there, a function, static, made of a type parameter, or stands in what a member holds.
    "export interface T extends React.AriaAttributes { title: React.ReactNode; dueDate: string }",
    "interface Named extends React.AriaAttributes { name: string } export interface T extends Named { title: React.ReactNode; dueDate: string }",
    "export interface T extends React.AriaAttributes { title: string; dueDate?: never }",
    "export interface T extends React.AriaAttributes { title: string; assignee(id: string): void }",
    "export interface T extends React.AriaAttributes { title: string; assignee: (id: string) => void }",
    "export class T extends React.Component { static deadline = 1; title = ''; }",
    "export interface T<X> extends React.DOMAttributes<X> { title: string; dueDate: X }",
    "export interface T extends React.AriaAttributes { title: string; at: Due }",
  ];
  expect(allTypesIn(inFiles(forms)).filter((found) => !found.startsWith("src/lib/parts.ts"))).toEqual([]);
}, 120_000);

// The fields that a zod schema lists (cinatra#8772).
const FIELDS = `import { z } from "zod";
import { OUTSIDE } from "outside";
export const TASK_FIELDS = { title: z.string(), dueDate: z.string() };
export const DUE_FIELD = { dueDate: z.string() };
export const FROZEN_FIELDS = Object.freeze({ title: z.string(), dueDate: z.string() });
export const OTHER_FIELDS = { title: z.string(), status: z.string() };
export const FIELDS = { due: { dueDate: z.string() } satisfies z.ZodRawShape };
export const MIXED_FIELDS = { ...OUTSIDE, title: z.string(), dueDate: z.string() };
export const DUE = "dueDate";
export const makeFields = () => ({ title: z.string(), dueDate: z.string() });
export {};
`;
const ZOD_IMPORT = 'import { z } from "zod"; import { DUE, DUE_FIELD, FIELDS, FROZEN_FIELDS, makeFields, MIXED_FIELDS, OTHER_FIELDS, TASK_FIELDS } from "./fields"; import { OUTSIDE } from "outside";';
/** The check finds no outside package. Only for the look at the types of the forms themselves each of them is declared. */
const PACKAGES = { "src/lib/packages.d.ts": `declare module "zod" { export namespace z { type infer<T> = any; type ZodTypeAny = any; type ZodRawShape = any; } export const z: any, x: any, string: any, strictObject: any; export default z; }\n${["zod/v4", "zodiac", "outside"].map((name) => `declare module "${name}";`).join("\n")}` };
const schemasIn = (forms) => {
  const files = { "src/lib/fields.ts": FIELDS, ...Object.fromEntries(forms.map((source, i) => [`src/lib/form-${i}.ts`, source.includes("from ") ? source : `${ZOD_IMPORT}\n${source}\nexport {};\n`])) };
  expect(errorsIn({ ...files, ...PACKAGES })).toEqual([]);
  return gate.scan(tree(files)).taskTypes.sort();
};
const schemaAt = (line) => (_, i) => ["src/lib/form-", i, ".ts schema in line ", line].join("");

it("63 a zod schema that lists a title or a name and a planning field fails, for each way to list them", () => {
  const forms = [
    "export const s = z.object({ title: z.string(), dueDate: z.string() });",
    "export const s = z.strictObject({ name: z.string(), assignee: z.string().nullable() });",
    "export const s = z.looseObject({ title: z.string(), due_date: z.string() });",
    "export const s = z.object({ title: z.string(), dueDate: z.string() }).strict(); export type T = z.infer<typeof s>;",
    "export const s = z.object({ title: z.string(), dueDate: z.string() }).passthrough().optional();",
    "export const s = z.object({ 'title': z.string(), ['dueDate']: z.string() } as const);",
    "export const s = z.object({ title: z.string(), [DUE]: z.string() });",
    "const title = z.string(); export const s = z.object({ title, dueDate: z.string() });",
    // At any place, not only in a constant.
    "export const read = (body: unknown) => z.object({ title: z.string(), dueDate: z.string() }).parse(body);",
    "export const s = z.array(z.object({ title: z.string(), dueDate: z.string() }));",
    "export const s = z.object({ tasks: z.array(z.object({ title: z.string(), dueDate: z.string() })) });",
    // A list of fields with a name of its own, here or in another file, as a whole or spread.
    "export const s = z.object(TASK_FIELDS);",
    "export const s = z.object(FROZEN_FIELDS).strict();",
    "export const s = z.object(makeFields());",
    "export const s = z.object({ ...TASK_FIELDS, id: z.string() });",
    "export const s = z.object({ title: z.string(), ...DUE_FIELD });",
    "const own = { title: z.string() } as const; export const s = z.object({ ...own, ...DUE_FIELD });",
    "declare const wide: boolean; export const s = z.object({ title: z.string(), ...(wide ? DUE_FIELD : {}) });",
    // A part from outside hides nothing that core writes beside it.
    "export const s = z.object({ ...OUTSIDE, title: z.string(), dueDate: z.string() });",
    "export const s = z.object({ ...OUTSIDE, title: z.string(), [DUE]: z.string() });",
    "export const s = z.object({ ...OUTSIDE, title: z.string(), ...DUE_FIELD });",
    "export const s = z.object({ ...OUTSIDE, ...{ ...OUTSIDE, title: z.string() }, ...DUE_FIELD });",
    "const own = { ...OUTSIDE, title: z.string(), dueDate: z.string() }; export const s = z.object({ ...own, id: z.string() });",
    "export const s = z.object(MIXED_FIELDS);",
    "export const s = z.object({ title: z.string(), ...FIELDS.due });",
    // So does a list with a type of zod's own, or with one that names no field.
    "const own = { title: z.string(), dueDate: z.string() } satisfies z.ZodRawShape; export const s = z.object(own);",
    "const own: z.ZodRawShape = { title: z.string(), dueDate: z.string() }; export const s = z.object(own);",
    "const own: Record<string, z.ZodTypeAny> = { title: z.string(), dueDate: z.string() }; export const s = z.object({ ...own });",
    "const own = Object.freeze({ title: z.string(), dueDate: z.string() } satisfies z.ZodRawShape); export const s = z.object(own);",
    // The type of a dictionary hides none of the lists in it.
    "const lists: Record<string, z.ZodRawShape> = { due: { dueDate: z.string() } }; export const s = z.object({ title: z.string(), ...lists.due });",
    "const lists: { due: z.ZodRawShape } = { due: { dueDate: z.string() } }; export const s = z.object({ title: z.string(), ...lists['due'] });",
    "const lists = Object.freeze({ due: { dueDate: z.string() } satisfies z.ZodRawShape }); export const s = z.object({ title: z.string(), ...lists.due });",
    "const lists: Record<string, Record<string, z.ZodRawShape>> = { of: { due: { dueDate: z.string() } } }; export const s = z.object({ title: z.string(), ...lists.of.due });",
    "const lists: Record<string, z.ZodRawShape> = { due: { dueDate: z.string() } }; const again = lists; const due = again.due; export const s = z.object({ title: z.string(), ...due });",
    "export const s = z.object({ title: z.string(), ...FIELDS['due'] });",
    // Each choice counts, also beside such a part.
    "declare const wide: boolean; export const s = z.object({ ...OUTSIDE, title: z.string(), ...(wide ? DUE_FIELD : { id: z.string() }) });",
    "declare const wide: boolean; export const s = z.object({ ...OUTSIDE, title: z.string(), ...(wide && DUE_FIELD) });",
    "declare const wide: boolean; export const s = z.object(wide ? OUTSIDE : TASK_FIELDS);",
    "export const s = z.object(OUTSIDE ?? TASK_FIELDS);",
  ];
  expect(schemasIn(forms)).toEqual(forms.map(schemaAt(2)).sort());
}, 120_000);

it("63 the schema library is known by its import, whatever name the file gives it", () => {
  const list = "({ title: x.string(), dueDate: x.string() });";
  const read = [
    `import { z as x } from "zod";\nexport const s = x.object${list}`,
    `import * as x from "zod";\nexport const s = x.strictObject${list}`,
    `import x from "zod";\nexport const s = x.looseObject${list}`,
    `import { z as x } from "zod/v4";\nexport const s = x.object${list}`,
    `import { z as x } from "zod";\nexport const s = x\n  .object${list}`,
  ];
  expect(schemasIn(read)).toEqual(read.map((_, i) => schemaAt(i === 4 ? 3 : 2)(_, i)).sort());
  const other = [
    `import { x } from "zod";\nexport const s = x.object${list}`,
    `import { z as x } from "zodiac";\nexport const s = x.object${list}`,
    `import { z } from "zod";\nconst x = { string: () => z.string(), object: (value: object) => value };\nexport const s = x.object${list}`,
    `import { z } from "zod";\nexport const s = (x: any) => x.object${list}`,
    `import { z } from "zod";\nexport const s = (z: any) => z.object({ title: "", dueDate: "" });`,
  ];
  expect(schemasIn(other)).toEqual([]);
}, 120_000);

it("64 other schemas pass, and a nested one counts only for its own fields", () => {
  expect(schemasIn([
    "export const s = z.object({ title: z.string(), status: z.string() });",
    "export const s = z.object({ dueDate: z.string(), startDate: z.string() });",
    "export const s = z.object({ title: z.string(), plan: z.object({ dueDate: z.string() }) });",
    "export const s = z.object({ dueDate: z.string(), owner: z.object({ name: z.string() }) });",
    "export const s = z.object(OTHER_FIELDS); export const t = z.object({ ...OTHER_FIELDS, id: z.string() });",
    "export const s = z.object({}); export const t = z.object();",
    "export const s = z.record(z.string(), z.string()); export const t = z.enum(['title', 'dueDate']);",
    // Each of two choices has one of the fields, never both.
    "declare const wide: boolean; export const s = z.object(wide ? { title: z.string() } : { dueDate: z.string() });",
    "declare const wide: boolean; export const s = z.object({ ...(wide ? { title: z.string() } : { dueDate: z.string() }) });",
    "declare const wide: boolean; export const s = z.object({ ...OUTSIDE, ...(wide ? { title: z.string() } : DUE_FIELD) });",
    "declare const wide: boolean; const own = (wide ? { title: z.string() } : { dueDate: z.string() }) satisfies z.ZodRawShape; export const s = z.object(own);",
    "declare const wide: boolean; const list = wide ? { title: z.string() } : { dueDate: z.string() }; export const s = z.object(list); export const t = z.object({ ...list });",
    "const lists: Record<string, z.ZodRawShape> = { due: { dueDate: z.string() }, other: { id: z.string() } }; export const s = z.object({ title: z.string(), ...lists.other });",
    // A condition is no list of fields, whatever its own members are.
    "export const make = (more?: { deadline: number }) => z.object({ title: z.string(), ...(more && { note: z.string() }) });",
    "export const make = (more?: { name: string }) => z.object({ ...OUTSIDE, dueDate: z.string(), ...(more ? { note: z.string() } : {}) });",
    // What the outside part has is not known.
    "export const s = z.object(OUTSIDE); export const t = z.object({ ...OUTSIDE, title: z.string() });",
    "declare const picked: Pick<typeof OUTSIDE, 'title' | 'dueDate'>; export const s = z.object(picked); export const t = z.object({ ...picked });",
  ])).toEqual([]);
}, 120_000);

it("65 these forms of a schema are not read (stated limits)", () => {
  expect(schemasIn([
    "const s = z.object({ title: z.string() }); export const t = s.extend({ dueDate: z.string() });",
    "const s = z.object({ title: z.string() }); export const t = s.merge(z.object({ dueDate: z.string() }));",
    "const s = z.object({ title: z.string() }); export const t = z.object({ ...s.shape, dueDate: z.string() });",
    "const { object } = z; export const s = object({ title: z.string(), dueDate: z.string() });",
    "export const tool = { inputSchema: TASK_FIELDS };",
    "const make = () => ({ ...OUTSIDE, title: z.string(), dueDate: z.string() }); export const s = z.object(make());",
    "const due = { dueDate: z.string() } satisfies z.ZodRawShape; const held = { due }; export const s = z.object({ title: z.string(), ...held.due });",
    "const { due } = FIELDS; export const s = z.object({ title: z.string(), ...due });",
    "export const make = (own: z.ZodRawShape = DUE_FIELD) => z.object({ title: z.string(), ...own });",
    "const lists: Record<string, z.ZodRawShape> = { ...FIELDS }; export const s = z.object({ title: z.string(), ...lists.due });",
    "const own: Record<string, z.ZodTypeAny> = {}; own.title = z.string(); own.dueDate = z.string(); export const s = z.object(own);",
    "export const s = z.object(Object.fromEntries(['title', 'dueDate'].map((name) => [name, z.string()])));",
    "let own: z.ZodRawShape; own = { title: z.string(), dueDate: z.string() }; export const s = z.object(own);",
    "declare const own: Record<'title' | 'dueDate', z.ZodTypeAny>; export const s = z.object(own);",
    "export const tool = { type: 'object', properties: { title: { type: 'string' }, dueDate: { type: 'string' } } };",
  ])).toEqual([]);
}, 120_000);

it("63 such a schema fails the check, once with all its nested ones, and no list lets it pass", () => {
  const source = 'import { z } from "zod";\nexport const s = z.object({\n  title: z.string(),\n  dueDate: z.string(),\n  steps: z.array(z.object({ name: z.string(), deadline: z.string() })),\n});\nexport type Task = z.infer<typeof s>;\n';
  expect(gate.scan(tree({ [FILE]: source })).taskTypes).toEqual([`${FILE} schema in line 2`]);
  const entry = { file: FILE, imports: ["schema in line 2"] };
  for (const list of [{}, { recorded: [{ ...entry, issue: "cinatra#1" }] }, { allowed: [{ ...ALLOWED, ...entry }] }]) {
    const r = check({ [FILE]: source }, list);
    expect(r.ok, text(r)).toBe(false);
    expect(text(r)).toContain("core declares a type for tasks, or a zod schema that lists its fields");
    expect(text(r)).toContain(`+ ${FILE} schema in line 2`);
  }
}, 120_000);
