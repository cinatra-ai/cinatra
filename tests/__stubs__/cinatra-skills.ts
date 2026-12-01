// Minimal stub for @cinatra-ai/skills.
// src/app/settings/agents/actions.ts imports `listInstalledSkills` from this
// package; the real entry point pulls in @cinatra-ai/llm and
// other modules that are not resolvable in the vitest sandbox. We export
// only what the actions module references so module load succeeds.

export async function listInstalledSkills(): Promise<
  Array<{ id: string; name?: string; description?: string }>
> {
  return [];
}

// src/lib/mcp-instructions.ts imports these from the
// bare specifier at module-load time (the MCP autodiscovery SKILL.md reader).
// Faithful minimal re-implementation so dependent modules load in the sandbox.
export function stripSkillFrontmatter(content: string): string {
  return content.replace(/^---\n[\s\S]*?\n---\n?/, "").trim();
}

type ReadLocalPackageSkillInput = {
  packageDir?: string;
  extensionDir?: string;
  skillSlug: string;
  stripFrontmatter?: boolean;
};

export function readLocalPackageSkillContent(
  input: ReadLocalPackageSkillInput,
): string | null {
  const {
    packageDir,
    extensionDir,
    skillSlug,
    stripFrontmatter: doStrip = false,
  } = input;

  const { readFileSync, existsSync } = require("node:fs");
  const path = require("node:path");

  const candidates = extensionDir
    ? [
        path.join(
          process.cwd(),
          "extensions",
          "cinatra-ai",
          extensionDir,
          "skills",
          skillSlug,
          "SKILL.md",
        ),
      ]
    : packageDir
      ? [
          path.join(
            process.cwd(),
            "packages",
            packageDir,
            "skills",
            skillSlug,
            "SKILL.md",
          ),
        ]
      : [];

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const raw = readFileSync(candidate, "utf8");
      return doStrip ? stripSkillFrontmatter(raw) : raw;
    } catch {
      continue;
    }
  }

  return null;
}

// Catalog read/rebuild split (cinatra#1364): src/lib/extensions-dev-watcher.ts
// (and other boot wiring) imports the explicit rebuild + pure snapshot from
// the barrel. No-op stubs — tests that assert rebuild behavior vi.mock the
// package themselves.
export async function rebuildSkillsCatalog(_options?: {
  reason?: string;
}): Promise<{ skillPackages: unknown[]; skills: unknown[] }> {
  return { skillPackages: [], skills: [] };
}

export async function readSkillsCatalogSnapshot(): Promise<{
  skillPackages: unknown[];
  skills: unknown[];
}> {
  return { skillPackages: [], skills: [] };
}

// src/lib/assistant-runtime/cinatra-assistant-config.ts reads the assistant
// package's declared skill dependencies through this (cinatra#1927). The stub
// answers what every installation answers today: the package is not installed,
// so the seam keeps the in-code skill bundle, silently.
export async function resolveDeclaredSkillEdgesForPackage(): Promise<{ ok: false; reason: "consumer-not-found-or-ambiguous" }> {
  return { ok: false, reason: "consumer-not-found-or-ambiguous" };
}
