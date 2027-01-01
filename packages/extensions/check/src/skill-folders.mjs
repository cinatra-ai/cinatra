// Where a package holds its skills, by the paths of its files: the one reading of the
// installation (src/lib/skill-packaging-install-gate.ts), of core's CI
// (scripts/audit/skill-packaging-gate.mjs) and of the extension check. It reads no disk and
// imports nothing: the CI gate runs before anything is installed.

/** The file of a skill. */
const SKILL_FILE_NAME = "SKILL.md";

/** Folders that nobody looks into for a skill, at any depth. */
export const FOLDERS_WITHOUT_SKILLS = Object.freeze(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo"]);

/** Whether a file lies in none of these folders. */
export const canHoldSkill = (path) => !path.split("/").slice(0, -1).some((folder) => FOLDERS_WITHOUT_SKILLS.includes(folder));

/**
 * The skills of a package and its other SKILL.md files. A skill stands at
 * `skills/<name>/SKILL.md`; a SKILL.md at any other place is a stray, which no upload takes.
 *
 * @param {string[]} files paths below the package folder, with forward slashes
 * @returns {{ bundles: { relDir: string, dirName: string, routerRel: string }[], strays: string[] }}
 */
export function groupPackageBundles(files) {
  const bundles = [];
  const strays = [];
  for (const path of files) {
    const parts = path.split("/");
    if (parts.at(-1) !== SKILL_FILE_NAME) continue;
    if (parts.length === 3 && parts[0] === "skills") bundles.push({ relDir: `skills/${parts[1]}`, dirName: parts[1], routerRel: path });
    else strays.push(path);
  }
  return { bundles, strays };
}
