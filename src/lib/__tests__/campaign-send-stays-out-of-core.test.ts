// cinatra#4860, cinatra#4856: core holds no code named after the campaign send.
// The delivery agent sends the approved mails through the email connector's send
// tool, so core carries neither the send's module nor the names of its tools.
//
// Reads the path and the text of every product module under src/ and packages/:
// each file with a source extension of the core/extension border gate, and each
// .json file. Generated files are read as well. Tests and the folders of tests,
// installs and build output are left out. A comment that spells an old name
// fails as well: it would point the reader at code that is gone.
//
// Only the retired names count, each as a whole name: a longer word that begins
// like one of them (a sender verification, a sender list) is another thing.
//
// STATED LIMIT: a campaign send written again under a wholly different name is
// not seen here; the core/extension border gate reads type ids and tool names.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");
// The one list of source extensions, from the core/extension border gate.
const { SOURCE_EXTENSIONS } = (await import(
  pathToFileURL(path.join(REPO_ROOT, "scripts/ci/core-extension-border-gate.mjs")).href
)) as unknown as { SOURCE_EXTENSIONS: ReadonlySet<string> };
const ROOTS = ["src", "packages"];
const LEFT_OUT_FOLDERS = ["__tests__", "tests", "node_modules", "dist", "coverage", ".turbo"];
// The retired names: the send's module and package, its types and functions in
// their camel-case forms, its constants and its tools.
const CAMPAIGN_SEND_NAMES: readonly RegExp[] = [
  /(?<![A-Za-z0-9])trigger-email-send(?![A-Za-z0-9])/,
  /(?:(?<![A-Za-z0-9])t|T)riggerEmailSend(?![a-z0-9])/,
  /(?<![A-Za-z0-9])TRIGGER_EMAIL_SEND(?![A-Za-z0-9])/,
  /(?<![A-Za-z0-9_])email_outreach_(?:send_test_start|send_initial_(?:start|cancel|status)|system_jobs_initial_send_run|system_process_due_follow_ups)(?![A-Za-z0-9_])/,
];
const carriesCampaignSendName = (text: string): boolean => CAMPAIGN_SEND_NAMES.some((name) => name.test(text));

// The deleted package's name stays reserved, so no extension can take the name
// of a former core package. Only that quoted name, only in these two lists.
const RESERVED_NAME_LINES: Readonly<Record<string, string>> = {
  "packages/agents/src/reserved-workspace-slugs.ts": '"trigger-email-send",',
  "src/lib/extension-capability-ownership-grants.ts": '"@cinatra-ai/trigger-email-send",',
};

function productModules(dir: string, repoRoot = REPO_ROOT): string[] {
  return readdirSync(path.join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return LEFT_OUT_FOLDERS.includes(entry.name) ? [] : productModules(rel, repoRoot);
    const extension = path.extname(entry.name);
    const read = extension === ".json" || SOURCE_EXTENSIONS.has(extension);
    return read && !/\.(?:test|spec)\.[a-z]+$/.test(entry.name) ? [rel] : [];
  });
}

function findings(rel: string, text: string): string[] {
  const found = carriesCampaignSendName(rel) ? [`${rel}: the module's name`] : [];
  text.split("\n").forEach((line, i) => {
    if (carriesCampaignSendName(line) && line.trim() !== RESERVED_NAME_LINES[rel]) {
      found.push(`${rel}:${i + 1}: ${line.trim()}`);
    }
  });
  return found;
}

describe("core holds no code named after the campaign send (cinatra#4860)", () => {
  it("finds the names in the forms the deleted code had", () => {
    expect(findings("src/lib/trigger-email-send-use-cases.ts", "")).toHaveLength(1);
    expect(findings("src/lib/a.ts", "export function createTriggerEmailSendUseCases() {}")).toHaveLength(1);
    expect(findings("src/lib/a.ts", '  "email_outreach_send_initial_start",')).toHaveLength(1);
    expect(findings("src/lib/a.ts", '"trigger-email-send",')).toHaveLength(1);
    expect(findings("src/lib/a.ts", 'const TOOL = "email_send";')).toEqual([]);
  });

  it("finds each retired name", () => {
    const retired = [
      'import "@/lib/trigger-email-send-use-cases";',
      "type Deps = TriggerEmailSendDeps;",
      "const triggerEmailSendNow = 1;",
      "const x = TRIGGER_EMAIL_SEND_MEMBERS;",
      '"email_outreach_send_test_start",',
      '"email_outreach_send_initial_start",',
      '"email_outreach_send_initial_cancel",',
      '"email_outreach_send_initial_status",',
      '"email_outreach_system_jobs_initial_send_run",',
      '"email_outreach_system_process_due_follow_ups",',
    ];
    expect(retired.filter((line) => findings("src/lib/a.ts", line).length !== 1)).toEqual([]);
  });

  it("leaves a name that only begins like a retired one", () => {
    const unrelated = [
      "function triggerEmailSenderVerification() {}",
      "type Check = TriggerEmailSenderCheck;",
      "const TRIGGER_EMAIL_SENDER = 1;",
      'import "@/lib/trigger-email-sender";',
      "const list = email_outreach_sender_list;",
      '"email_outreach_send_initial_startup",',
      '"email_outreach_system_settings_get",',
      '"email_outreach_recipients_update",',
      "const retriggerEmailSend = 1;",
    ];
    expect(unrelated.flatMap((line) => findings("src/lib/a.ts", line))).toEqual([]);
    expect(findings("src/lib/trigger-email-sender-verification.ts", "")).toEqual([]);
  });

  it("reads a module of every source extension and leaves tests, installs and build output out", () => {
    const root = mkdtempSync(path.join(tmpdir(), "campaign-send-"));
    try {
      const plant = (rel: string) => {
        mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        writeFileSync(path.join(root, rel), 'export const TOOL = "email_outreach_send_initial_start";\n');
        return rel;
      };
      const seen = ["ts", "tsx", "mts", "cts", "mjs", "cjs", "js", "jsx", "json"].map((extension) => plant(`src/lib/mail.${extension}`));
      seen.push(plant("packages/a/src/mail.js"), plant("packages/a/register.mts"), plant("src/lib/generated/mail.ts"));
      for (const rel of [
        "src/lib/mail.md", "src/lib/mail.test.ts", "src/lib/mail.spec.js", "src/lib/__tests__/mail.ts",
        "packages/a/tests/mail.ts", "packages/a/dist/mail.js", "packages/a/node_modules/b/mail.js",
      ]) plant(rel);
      const found = ROOTS.flatMap((dir) => productModules(dir, root)).flatMap((rel) => findings(rel, readFileSync(path.join(root, rel), "utf8")));
      expect(found.map((line) => line.split(":")[0]).sort()).toEqual(seen.sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds none in the product modules of src/ and packages/", () => {
    const packages = readdirSync(path.join(REPO_ROOT, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory());
    const modules = ROOTS.flatMap((dir) => productModules(dir));
    // Both lists are read, so the walk reaches src/ and packages/.
    expect(modules).toEqual(expect.arrayContaining(Object.keys(RESERVED_NAME_LINES)));
    const found = [
      ...packages.filter((p) => carriesCampaignSendName(p.name)).map((p) => `packages/${p.name}: the package's name`),
      ...modules.flatMap((rel) => findings(rel, readFileSync(path.join(REPO_ROOT, rel), "utf8"))),
    ];
    expect(
      found,
      "Core carries a retired name of the campaign send again. The delivery agent sends the approved mails through the email connector's send tool, so remove the code or the comment named here.",
    ).toEqual([]);
  });
});
