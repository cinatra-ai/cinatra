// cinatra#4860, cinatra#4856: core holds no code named after the campaign send.
// The delivery agent sends the approved mails through the email connector's send
// tool, so core carries neither the send's module nor the names of its tools.
//
// Reads the path and the text of every product module under src/ and
// packages/*/src (tests left out). A comment that spells an old name fails as
// well: it would point the reader at code that is gone.
//
// STATED LIMIT: a campaign send written again under a wholly different name is
// not seen here; the core/extension border gate reads type ids and tool names.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../../..");
const CAMPAIGN_SEND_NAME = /trigger[-_]?email[-_]?send|email[-_]?outreach[-_]?(?:send|system)/i;

// The deleted package's name stays reserved, so no extension can take the name
// of a former core package. Only that quoted name, only in these two lists.
const RESERVED_NAME_LINES: Readonly<Record<string, string>> = {
  "packages/agents/src/reserved-workspace-slugs.ts": '"trigger-email-send",',
  "src/lib/extension-capability-ownership-grants.ts": '"@cinatra-ai/trigger-email-send",',
};

function productModules(dir: string): string[] {
  return readdirSync(path.join(REPO_ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return ["__tests__", "node_modules", "dist"].includes(entry.name) ? [] : productModules(rel);
    }
    return /\.(?:tsx?|mjs|json)$/.test(entry.name) && !/\.test\.[a-z]+$/.test(entry.name) ? [rel] : [];
  });
}

function findings(rel: string, text: string): string[] {
  const found = CAMPAIGN_SEND_NAME.test(rel) ? [`${rel}: the module's name`] : [];
  text.split("\n").forEach((line, i) => {
    if (CAMPAIGN_SEND_NAME.test(line) && line.trim() !== RESERVED_NAME_LINES[rel]) {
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

  it("finds none in the product modules of src/ and packages/*/src", () => {
    const packages = readdirSync(path.join(REPO_ROOT, "packages"), { withFileTypes: true }).filter((e) => e.isDirectory());
    const roots = packages
      .filter((p) => readdirSync(path.join(REPO_ROOT, "packages", p.name)).includes("src"))
      .map((p) => `packages/${p.name}/src`);
    const modules = ["src", ...roots].flatMap(productModules);
    // Both lists are read, so the walk reaches src/ and packages/.
    expect(modules).toEqual(expect.arrayContaining(Object.keys(RESERVED_NAME_LINES)));
    expect(packages.filter((p) => CAMPAIGN_SEND_NAME.test(p.name)).map((p) => p.name)).toEqual([]);
    expect(modules.flatMap((rel) => findings(rel, readFileSync(path.join(REPO_ROOT, rel), "utf8")))).toEqual([]);
  });
});
