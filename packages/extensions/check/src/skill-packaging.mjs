// What an installation refuses about the skills of a package, said at a submission (cinatra#7704):
// the verdict of the installation over the files of the package, handed to it as
// src/lib/skill-packaging-install-gate.ts hands them. `./vendor/skill-packaging-verdict.mjs` is a
// copy, byte for byte, of scripts/audit/_lib/skill-packaging-verdict.mjs, which new extensions copy
// and which therefore stays where it is; a test compares the two. One reason of the verdict is one
// finding; no rule here reads a SKILL.md itself.

import { KNOWN_KINDS, SKILL_PACKAGING_RULES } from "./conformance-rules.mjs";
import { canHoldSkill, groupPackageBundles } from "./skill-folders.mjs";
import { SKILL_ROUTER_FILENAME, validateNonSkillExtensionPackage, validateSkillExtensionPackage } from "./vendor/skill-packaging-verdict.mjs";

// The longest sentence of the verdict that a finding takes over: it can quote a whole line of a file.
const MOST = 500;

const text = (bytes) => Buffer.from(bytes).toString("utf8");

// A raw line of SKILL.md can hold control characters: a finding names them, as JSON writes them.
const named = (message) => message.replace(/\p{Cc}/gu, (sign) => `\\u${sign.codePointAt(0).toString(16).padStart(4, "0")}`);

const cut = (message) => (message.length > MOST ? `${message.slice(0, MOST)}…` : message);

function ofSkillPackage(packageName, manifest, files) {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const { bundles, strays } = groupPackageBundles([...byPath.keys()]);
  return validateSkillExtensionPackage({
    packageName,
    manifest,
    straySkillMdPaths: strays,
    bundles: bundles.map(({ dirName, relDir, routerRel }) => ({
      dirName,
      relDir,
      routerText: text(byPath.get(routerRel).bytes),
      files: files.filter(({ path }) => path.startsWith(`${relDir}/`)).map(({ path, bytes }) => ({ path: path.slice(relDir.length + 1), byteLength: bytes.length })),
    })),
  });
}

// No repository of an extension may keep a SKILL.md for its tests (config/skill-fixture-allowlist.json).
const ofAnotherKind = (packageName, kind, files) =>
  validateNonSkillExtensionPackage({
    packageName,
    kind,
    allowlist: [],
    skillMdPaths: files.map(({ path }) => path).filter((path) => path === SKILL_ROUTER_FILENAME || path.endsWith(`/${SKILL_ROUTER_FILENAME}`)),
  });

/** The file of a finding: the SKILL.md of the skill that the reason is about, or package.json. */
// A path of the verdict is a SKILL.md or the folder of a skill, whose name can end like that file.
const fileOf = (path) => (path === undefined ? "package.json" : path === SKILL_ROUTER_FILENAME || path.endsWith(`/${SKILL_ROUTER_FILENAME}`) ? path : `${path}/${SKILL_ROUTER_FILENAME}`);

/** `files` are the files of a submitted package, `{ path, bytes }`, with a package.json that has been read. */
export function skillPackagingFindings(files) {
  const pkg = JSON.parse(text(files.find(({ path }) => path === "package.json").bytes));
  const kind = pkg.cinatra?.kind;
  // Without a kind of the product the installation refuses the package for the kind, and the manifest rules say so.
  if (!KNOWN_KINDS.includes(kind)) return [];
  const packageName = typeof pkg.name === "string" ? pkg.name : "(unnamed)";
  const read = files.filter(({ path }) => canHoldSkill(path));
  const violations = kind === "skill" ? ofSkillPackage(packageName, pkg.cinatra, read) : ofAnotherKind(packageName, kind, read);
  return violations.flatMap(({ code, message, path }) => {
    const rule = SKILL_PACKAGING_RULES[code];
    // A reason without a rule here is one that the manifest rules report.
    return rule ? [{ rule, file: fileOf(path), detail: cut(named(message)) }] : [];
  });
}
