/**
 * cinatra#5061 — the step-skill lookup (`fetchSkillsBySlug`) finds a skill of a
 * package of ANY vendor scope.
 *
 * The registered skill id is `<full package name>:<slug>`
 * (`deriveSkillRegistration`), so a step that names its skill package by its
 * full scoped name is looked up under exactly that name. A bare, scope-less
 * package slug is the legacy first-party spelling and keeps its first-party
 * default.
 *
 * The scope and names below are made up and occur nowhere in core.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/skill-actions-any-scope.test.ts
 *
 * Two cases pass before the change and with it (the legacy slug and the empty
 * lookup are unchanged); they are declared for the red-first check.
 * red-first-pin: a bare legacy package slug keeps its first-party default
 * red-first-pin: no package named ⇒ no lookup
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const installed = new Map<string, Record<string, unknown>>();
const requestedIds: string[] = [];

vi.mock("@cinatra-ai/skills/mcp-handlers", () => ({
  createSkillsPrimitiveHandlers: () => ({}),
}));
vi.mock("@cinatra-ai/mcp-client", () => ({
  createInProcessPrimitiveTransport: () => ({}),
  invokePrimitive: async (_t: unknown, req: { primitiveName: string; input: { skillId?: string } }) => {
    if (req.primitiveName !== "skills_installed_get") throw new Error(`unexpected ${req.primitiveName}`);
    const id = String(req.input.skillId);
    requestedIds.push(id);
    return installed.get(id) ?? null;
  },
}));

import { fetchSkillsBySlug } from "../skill-actions";

beforeEach(() => {
  installed.clear();
  requestedIds.length = 0;
});

describe("cinatra#5061 — fetchSkillsBySlug takes a skill package of any vendor scope", () => {
  it("finds a skill of a package of another scope by the package's full name", async () => {
    const id = "@quillbrook-labs/ledger-sketch-agent:ledger-tally";
    installed.set(id, {
      id,
      name: "Ledger tally",
      description: "Tallies a ledger sketch",
      packageName: "@quillbrook-labs/ledger-sketch-agent",
    });
    const items = await fetchSkillsBySlug("ledger-tally", "@quillbrook-labs/ledger-sketch-agent");
    expect(requestedIds).toEqual([id]);
    expect(items).toEqual([
      {
        id,
        name: "Ledger tally",
        description: "Tallies a ledger sketch",
        packageName: "@quillbrook-labs/ledger-sketch-agent",
      },
    ]);
  });

  it("a full name written without the leading @ is normalized the way skill ids are derived", async () => {
    const id = "@quillbrook-labs/ledger-sketch-agent:ledger-tally";
    installed.set(id, { id, name: "Ledger tally", description: "" });
    const items = await fetchSkillsBySlug("ledger-tally", "quillbrook-labs/ledger-sketch-agent");
    expect(requestedIds).toEqual([id]);
    expect(items.map(i => i.id)).toEqual([id]);
  });

  it("a bare legacy package slug keeps its first-party default", async () => {
    const id = "@cinatra-ai/made-up-ledger-agent:blog-post-outline";
    installed.set(id, { id, name: "Blog post outline", description: "" });
    const items = await fetchSkillsBySlug("blog-post-outline", "made-up-ledger-agent");
    expect(requestedIds).toEqual([id]);
    expect(items.map(i => i.id)).toEqual([id]);
  });

  it("no package named ⇒ no lookup", async () => {
    expect(await fetchSkillsBySlug("ledger-tally")).toEqual([]);
    expect(requestedIds).toEqual([]);
  });
});
