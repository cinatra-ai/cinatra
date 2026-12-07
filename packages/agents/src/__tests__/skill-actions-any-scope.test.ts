/**
 * cinatra#5061 — the step-skill lookup (`fetchSkillsBySlug`) finds the skill
 * under the id REGISTRATION gave it, for a package of any vendor scope.
 *
 * Nothing here seeds an id by hand. Each case registers a real skill folder
 * through the real `registerColocatedWorkspaceSkills` (the registration road,
 * with only the catalog write mocked to record the id it was handed), then
 * looks the skill up the way a step does and expects the lookup to find it.
 * The lookup derives the id with the same `deriveSkillRegistration`, so a
 * package that registers under another id than its own name is found too.
 *
 * The scope and names below are made up and occur nowhere in core. The one
 * case that needs a package whose skills register under another id than its
 * name takes its name from the lock (see its test), because registration's
 * list of such packages is exact.
 *
 * Run: cd packages/agents && pnpm exec vitest run src/__tests__/skill-actions-any-scope.test.ts
 *
 * Two cases pass before the change and with it (the legacy slug and the empty
 * lookup are unchanged); they are declared for the red-first check.
 * red-first-pin: a bare legacy package slug keeps its first-party default
 * red-first-pin: no package named ⇒ no lookup
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const installed = new Map<string, Record<string, unknown>>();
const requestedIds: string[] = [];

// The catalog write is the only mocked part of registration: it records what
// registration handed it, as the catalog would key it.
vi.mock("../../../skills/src/register-extension-skill", () => ({
  registerExtensionSkill: async (input: { skillId: string; packageName: string }) => {
    const slug = input.skillId.slice(input.skillId.indexOf(":") + 1);
    installed.set(input.skillId, {
      id: input.skillId,
      name: slug,
      description: `skill ${slug}`,
      packageName: input.packageName,
    });
  },
}));
vi.mock("../../../skills/src/storage/git-commit", () => ({ commitSkillChange: async () => undefined }));
vi.mock("@/lib/database", () => ({ replaceSkillCatalogInDatabase: async () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@cinatra-ai/registries", () => ({ resolveInstalledVendorName: () => undefined }));
// The real resolver stands behind `@cinatra-ai/skills`: `deriveSkillRegistration`
// and `registerColocatedWorkspaceSkills` below are the real functions.
vi.mock("@cinatra-ai/skills", async () => {
  const real = await vi.importActual<typeof import("../../../skills/src/extension-skill-resolver")>(
    "../../../skills/src/extension-skill-resolver",
  );
  return {
    deriveSkillRegistration: real.deriveSkillRegistration,
    registerColocatedWorkspaceSkills: real.registerColocatedWorkspaceSkills,
  };
});
// The lookup reads the session for its actor; these cases run signed out.
vi.mock("@/lib/auth-session", () => ({ getAuthSession: async () => null }));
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

import { deriveSkillRegistration, registerColocatedWorkspaceSkills } from "@cinatra-ai/skills";
import { fetchSkillsBySlug } from "../skill-actions";

const tmpDirs: string[] = [];

/** Registers `<slug>` of package `pkgName` (directory `pkgDirName`) through the real registration road. */
async function register(pkgName: string, pkgDirName: string, slug: string): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "skill-actions-any-scope-"));
  tmpDirs.push(root);
  const pkgDir = path.join(root, pkgDirName);
  await mkdir(path.join(pkgDir, "skills", slug), { recursive: true });
  await writeFile(path.join(pkgDir, "skills", slug, "SKILL.md"), `---\nname: ${slug}\ndescription: skill ${slug}\n---\n\nBody.\n`);
  const registered = await registerColocatedWorkspaceSkills({ pkgDir, pkgName, pkgDirName });
  expect(registered).toHaveLength(1);
  expect(installed.has(registered[0]!)).toBe(true);
  return registered[0]!;
}

beforeEach(() => {
  installed.clear();
  requestedIds.length = 0;
});

afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe("cinatra#5061 — fetchSkillsBySlug finds a skill under the id registration gave it", () => {
  it("finds a skill of a package of another scope by the package's full name", async () => {
    const id = await register("@quillbrook-labs/ledger-sketch-agent", "ledger-sketch-agent", "ledger-tally");
    expect(id).toBe("@quillbrook-labs/ledger-sketch-agent:ledger-tally");
    const items = await fetchSkillsBySlug("ledger-tally", "@quillbrook-labs/ledger-sketch-agent");
    expect(requestedIds).toEqual([id]);
    expect(items).toEqual([
      {
        id,
        name: "ledger-tally",
        description: "skill ledger-tally",
        packageName: "@quillbrook-labs/ledger-sketch-agent",
      },
    ]);
  });

  it("a full name written without the leading @ is normalized the way registration normalizes it", async () => {
    const id = await register("quillbrook-labs/ledger-sketch-agent", "ledger-sketch-agent", "ledger-tally");
    const items = await fetchSkillsBySlug("ledger-tally", "quillbrook-labs/ledger-sketch-agent");
    expect(requestedIds).toEqual([id]);
    expect(items.map(i => i.id)).toEqual([id]);
  });

  it("a bare legacy package slug keeps its first-party default", async () => {
    const id = await register("@cinatra-ai/made-up-ledger-agent", "made-up-ledger-agent", "blog-post-outline");
    const items = await fetchSkillsBySlug("blog-post-outline", "made-up-ledger-agent");
    expect(requestedIds).toEqual([id]);
    expect(items.map(i => i.id)).toEqual([id]);
  });

  it("finds a skill of a package that registers under another id than its own name, by its full name and by its bare slug", async () => {
    // Registration's list of such packages is exact and holds pinned packs, which
    // a test may not name; they are read from the lock and found by asking the
    // real derivation which of them register under another name.
    const lock = JSON.parse(readFileSync(path.join(__dirname, "../../../../cinatra-required-extensions.lock.json"), "utf8")) as {
      packages: Array<{ packageName?: string }>;
    };
    const renamed = lock.packages
      .map((row) => row.packageName ?? "")
      .filter((name) => name.startsWith("@") && name.includes("/"))
      .filter((name) => {
        try {
          return deriveSkillRegistration(name, name.split("/")[1]!, "probe").packageName !== name;
        } catch {
          return false;
        }
      });
    expect(renamed.length).toBeGreaterThan(0);
    for (const name of renamed) {
      installed.clear();
      requestedIds.length = 0;
      const dir = name.split("/")[1]!;
      const id = await register(name, dir, "made-up-slug");
      expect(id.startsWith(`${name}:`)).toBe(false);
      for (const reference of [name, dir]) {
        const items = await fetchSkillsBySlug("made-up-slug", reference);
        expect(items.map(i => i.id)).toEqual([id]);
        expect(requestedIds.at(-1)).toBe(id);
      }
    }
  });

  it("a package registration refuses (the reserved namespace) is not looked up", async () => {
    expect(await fetchSkillsBySlug("chat-anything", "@cinatra-ai/chat")).toEqual([]);
    expect(await fetchSkillsBySlug("chat-anything", "chat")).toEqual([]);
    expect(requestedIds).toEqual([]);
  });

  it("no package named ⇒ no lookup", async () => {
    expect(await fetchSkillsBySlug("ledger-tally")).toEqual([]);
    expect(requestedIds).toEqual([]);
  });
});
