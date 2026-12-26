/**
 * THE PINNED DRAFTING AND OUTREACH PACKS NO LONGER SERVE A SAVED_DRAFTS TOOL (cinatra#4504, #3089, #3828).
 *
 * The earlier pin advance (cinatra#4504) moved @cinatra-ai/email-drafting-agent and
 * @cinatra-ai/email-outreach-agent to commits that declared a `saved_drafts` tool. Both packs have since
 * replaced it with generic flow steps, so this file reads the REAL pinned packs (run it after
 * `node scripts/ci/sync-dev-extensions.mjs --pinned`; the pack trees live under extensions/) and checks:
 *
 *   - the lock no longer holds the two pins before #4504;
 *   - neither pack declares `saved_drafts` in its own `cinatra.tools`;
 *   - the generated binding map holds no outreach binding of kind `email-drafts-review`.
 *
 *   pnpm vitest run src/lib/__tests__/saved-drafts-tool-resolves-3089.test.ts
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { parseDeclaredTools } from "@cinatra-ai/sdk-extensions/manifest";
import { GENERATED_FIELD_RENDERER_BINDINGS } from "@/lib/generated/agent-bindings";

const REPO_ROOT = process.cwd();
const DRAFTING = "@cinatra-ai/email-drafting-agent";
const OUTREACH = "@cinatra-ai/email-outreach-agent";
const PREVIOUS_PINS: Record<string, string> = {
  [DRAFTING]: "faf05c2afee7e78412978f2e646e2c3273c48837",
  [OUTREACH]: "92874fdd00de8ad63fc585c68598b08f4ea7fd85",
};

function lockPin(file: string, packageName: string): string {
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, file), "utf8")) as {
    packages: Array<{ packageName: string; resolvedSha: string }>;
  };
  const entry = lock.packages.find((p) => p.packageName === packageName);
  if (!entry) throw new Error(`${packageName} is not in ${file}`);
  return entry.resolvedSha;
}

function packRoot(packageName: string): string {
  return path.join(REPO_ROOT, "extensions", packageName.replace("@", "").replace("/", path.sep));
}

function packJson(packageName: string): { version: string; cinatra: Record<string, unknown> } {
  return JSON.parse(readFileSync(path.join(packRoot(packageName), "package.json"), "utf8"));
}

describe("the lock pins the packs that serve the drafts review (cinatra#4504)", () => {
  it.each([DRAFTING, OUTREACH])("%s is no longer at its previous pin", (name) => {
    const pin = lockPin("cinatra-dev-extensions.lock.json", name);
    expect(pin).toMatch(/^[0-9a-f]{40}$/);
    expect(pin).not.toBe(PREVIOUS_PINS[name]);
  });
});

// Both packs now read their saved drafts with generic flow steps
// (email-drafting-agent#67, and the outreach agent from its pin at 4840232a):
// neither declares a `saved_drafts` tool any more, and the outreach agent's
// own drafts review binding left its package with it.
describe.each([DRAFTING, OUTREACH])("%s at its pin reads its saved drafts without a tool of its own", (name) => {
  it("declares no saved_drafts tool", () => {
    const pkg = packJson(name);
    const declared = pkg.cinatra.tools === undefined ? [] : parseDeclaredTools(pkg.cinatra.tools, name);
    expect(declared.map((t) => t.name)).not.toContain("saved_drafts");
  });
});

describe("the generated binding map no longer holds the outreach drafts review", () => {
  it("has no binding id of the outreach agent of kind email-drafts-review", () => {
    const outreachReviews = GENERATED_FIELD_RENDERER_BINDINGS.filter(
      (x) => x.id.startsWith(`${OUTREACH}:`) && x.kind === "email-drafts-review",
    );
    expect(outreachReviews).toEqual([]);
  });
});
