#!/usr/bin/env node
/**
 * Agent extension code gate (cinatra#4885): an extension of kind `agent` ships
 * no program code at all. A skill, with its scripts, is its own extension of
 * kind `skill` that the agent depends on (core refuses a skill inside a
 * non-skill extension: `validateNonSkillExtensionPackage` in
 * scripts/audit/_lib/skill-packaging-verdict.mjs); skills are out of this
 * check's scope, like connectors.
 *
 * LIMITS. A file is left out as a test ONLY by its base name (`*.test.<ext>`,
 * `*.spec.<ext>`, `isTestFile`), so runtime code named like that on purpose is
 * not counted. The check RECORDS ITEMS; it does not judge what a file does. A new file of a
 * content kind (a `.json`, a `.md`) is not counted even if something executes
 * it. Code inside a connector and code in core are out of its scope.
 *
 * Over the pinned extensions (both locks plus `cinatra.devExtensions`) it reads
 * each pack from its PINNED COMMIT (the lock's `resolvedSha`) in its git
 * checkout at `extensions/<scope>/<name>`, never from the working tree or the
 * index, and records, per key, the items of twelve classes that may only go
 * down (the head's items must be contained in the recorded ones, as a multiset;
 * class 9 records a line count per file and is read by `lineDiffWithList`,
 * class 11 a digest per file and is read by `digestDiffWithList`):
 * `nonContentFiles` (agent packs, by `isAgentPack`: files that are not content
 * by `isContent`, not under a `.git` folder, `isSkippedDir`,
 * and not named `*.test.<ext>` or `*.spec.<ext>`, `isTestFile`),
 * `toolDeclarations` (`cinatra.tools` values), `extensionToolSteps` and
 * `unreadableSteps` (per pack and `cinatra/*.json` file, see `flowSteps`), and
 * `uiDependencies` (cinatra#4532: per agent, skill or workflow pack, its
 * declared dependencies on a UI package, see `uiDependencyItems`) and
 * `rendererComponents` (cinatra#4532: per agent, skill or workflow pack, its
 * `cinatra.fieldRenderers` entries that carry a `component`, see
 * `rendererComponentItems`) and `hitlDeclarations` (cinatra#4532: per skill,
 * workflow or connector pack that is not an agent, its `cinatra.fieldRenderers`
 * entries, see `hitlDeclarationItems`) and `jsxFiles` (cinatra#4532: per agent,
 * skill or workflow pack, the `.tsx` and `.jsx` files it tracks, see
 * `jsxFileItems`) and `nonContentFileLines` (cinatra#4885: per agent pack, each
 * file of class 1 under `cinatra/` or `src/` with its line count at the pinned
 * commit, which may not grow, see `fileLineItems`) and `primitiveCopies`
 * (cinatra#4532: per agent, skill or workflow pack, the files it tracks under
 * `src/components/ui/`, see `primitiveCopyItems`) and `nonContentFileDigests`
 * (cinatra#4885: per agent pack, each file of class 9 with the SHA-256 digest of
 * its blob at the pinned commit, see THE DIGEST RULE below).
 * Rules and the list: scripts/audit/extension-coupling-gates.md.
 *
 * THE DIGEST RULE (cinatra#4885, class 11, `nonContentFileDigests`). Class 9
 * bounds the SIZE of a recorded program file of an agent; a file whose content
 * changes while its line count stays equal (or drops) passes class 9. This class
 * records, for exactly the files class 9 records (a class 1 file of an agent
 * pack whose first path segment is `cinatra` or `src`), the item
 * `<file>: sha256:<hex>`: the SHA-256 (`node:crypto`) of the file's blob read
 * from the git objects at the pinned commit, the same bytes class 9 counts.
 * On every run: a file whose digest differs from the recorded one fails and
 * names the file with both digests; a file with no recorded digest fails (it is
 * new; class 1 and class 9 fail for it too); a recorded file that is gone is
 * stale (shrink with --write-baseline). The list of files only shrinks: the
 * base guard refuses a file the base does not record and a removed class; the
 * class is in `LATER_CLASSES`, so a base list without it seeds it once.
 * A CHANGED DIGEST IS ACCEPTED ON PURPOSE, WITH A REASON. The entry of a pack may
 * carry `reasons`, an object `{ "<file>": "<sentence>" }` (each key a file of
 * the entry; each value a sentence by `isPermitReason` of the floor base
 * guard: at least six words of three letters or more, four of them different).
 * Against the base, a recorded file whose digest differs from the base's must
 * carry a reason that differs from the base's reason for it, written in the
 * same change; otherwise the base guard counts it as growth. The writer
 * `--accept-digests "<reason>"` (a --write-baseline that also accepts changed
 * digests) writes the new digests of the recorded files that changed and puts
 * the reason next to each; plain --write-baseline refuses a changed digest.
 * A reason stays next to its file while the digest is unchanged.
 * AN ORDINARY PIN ADVANCE. A pin advance that leaves the recorded files as they
 * were changes no digest: nothing to do. One that edits a recorded file (a fix,
 * a refactor, a removal of lines on the way out of the list) fails here, once
 * per changed file, in the pull request that moves the lock; that pull request
 * runs `node scripts/audit/agent-extension-code-gate.mjs --accept-digests
 * "<what the pin changes in the file and why>"` and commits the list with the
 * lock. A smaller line count is lowered by the same write. A larger one is
 * still refused (class 9). The vendored `extension-kind-gate.mjs` and the other
 * class 1 files outside `cinatra/` and `src/` are not digested, so the template
 * update every pack takes changes nothing here.
 * Stated limits: the digest is of the bytes, so any change (a space, a line
 * end) is a finding to accept; the reason is a sentence the check cannot judge,
 * and the reviewer of the list diff reads it; code moved into a file of a
 * content kind, or a file outside `cinatra/` and `src/`, is not digested.
 * Next stage, not read here: the same rule in the extensions' own manifest
 * check (`extension-kind-gate.mjs`).
 *
 * THE PRIMITIVE-COPY RULE (cinatra#4532, class 10, `primitiveCopies`). An agent,
 * a skill or a workflow pack (`isRolePack`, decided as for `uiDependencies`,
 * `rendererComponents` and `jsxFiles`) tracks no file under `src/components/ui/`
 * at its pinned commit. That folder is where a pack keeps its own copies of the
 * product's design primitives; the product renders an agent's step with its own
 * primitives. What the check reads: the file list of the pinned commit of each
 * such pack, as it lists it for the other classes (`git ls-tree -r` at the
 * lock's commit), never the working tree. A path is an item when its first
 * three segments inside the pack are exactly `src`, `components`, `ui` (the
 * spelling is exact, case included) and something stands below them
 * (`isPrimitiveCopyPath`), whatever the kind of file and the depth. Left out: a
 * test file by `isTestFile` (a base name `*.test.<ext>` or `*.spec.<ext>`; no
 * folder name decides), as in `jsxFiles`. One item per path. Fail closed: a
 * pinned pack whose file list cannot be read is a scanner error. The list is
 * shrink-only against the base: the class is in `LATER_CLASSES`, so a base list
 * without it is seeded once and a removed class fails.
 * OVERLAP with other classes: a `.tsx` or `.jsx` file there is also an item of
 * `jsxFiles`; for an agent it is also an item of class 1 (`nonContentFiles`, as
 * every file of a non-content kind) and, being under `src/`, of class 9
 * (`nonContentFileLines`). A file of a content kind (`.json`, `.svg`, ...) is an
 * item of this class only. Not read: the manifest `files` list, `.npmignore`
 * and npm's exclusions (the check does not decide what a package publishes), the
 * packs of another kind (connector, artifact) and the contents of any file.
 * Stated limits: a tracked file that is not published counts too; an entry that
 * is itself named `src/components/ui` (a link or a gitlink) has nothing below
 * it in the tree and is not counted; the folder is read at the pack root only.
 * Next stage, not read here: primitive copies kept under another folder name;
 * React and UI imports read with the parser; the connector and artifact reach
 * rules; an artifact display declared outside an artifact package; a setup
 * surface declared outside a connector.
 *
 * THE STEP-SCREEN RULE (cinatra#5289, first stage, class 12,
 * `stepRendererComponents`). An agent's step is never drawn by a screen
 * component an extension ships: core draws it from the data the step emits
 * (A2UI), and an artifact pack carries only views of artifacts. A
 * `cinatra.fieldRenderers` binding is the thing a flow's step or gate names as
 * its renderer; its id is always an agent step, `@<scope>/<agent>:<step>`
 * (`BINDING_ID_RE` in scripts/extensions/agent-binding-kinds.mjs). The sanctioned
 * artifact channel, `cinatra.artifact.ui` (views of an artifact), is a different
 * block and is NOT read here.
 * What the check READS: for EVERY pinned pack, whatever its kind, the manifest
 * `package.json` at the pinned commit, its `cinatra.fieldRenderers` array (the one
 * place bindings live: the generator collects it from every record,
 * generate-extension-manifest.mjs, `validateFieldRendererDeclarations`), read by
 * `fieldRendererEntries` as for the classes above (a shape the product does not
 * read is a scanner error). An entry that carries a `component` (the product's
 * own test, `component !== undefined`) is one item, keyed by the declaring pack:
 * `<binding id> -> <component.entry> (asks: <true|false>)` (`(no entry)` when
 * `component.entry` is not a string; `[<position>]` for an entry without a
 * string id). `asks` is true when a flow node of any pinned pack's
 * `cinatra/*.json` (the flow files read for classes 3 and 4) asks the user
 * through the binding: an `InputMessageNode` (a HITL gate) that names the id in
 * `metadata.cinatra.renderer` or a value of `metadata.cinatra.inputRenderers`,
 * the two fields the compiler takes a gate's renderer from, or a `StartNode`
 * that names it in a value of `metadata.cinatra.inputRenderers`, which the
 * compiler puts on the run's input form as `x-renderer`
 * (packages/agents/src/oas-compiler.ts, the InputMessageNode branch and
 * `startRenderers`). False otherwise: no pinned flow asks the user through it
 * (a step output view, or a binding no pinned flow names). Both kinds are
 * recorded and may only shrink; a binding MOVED to another pack is a new item of
 * that pack and fails. OVERLAP: an agent, skill or workflow pack's item is also
 * an item of `rendererComponents`.
 * Stated limits: a flow file outside `cinatra/*.json` at the pack root, or a flow
 * assembled at run time, is not read for `asks`; an item whose `asks` or entry
 * changes is a new item (the old one is stale).
 * Third stage (cinatra#5335): `asks` is also true when `cinatra/oas.json` names the
 * id by `x-renderer` on a start-node input that setup asks for: one that
 * `metadata.cinatra.required` names and whose `json_schema` is not `x-hidden`,
 * whatever `inputRenderers` or `hidden` say, as one supported road mounts it
 * (see `schemaRendererIds`). Stated limit: an optional input is not read,
 * though the grouped setup form shows optional inputs (execution.ts:4673-4681).
 * This changes only `asks`; as a changed `asks` is a new item, a recorded
 * `asks: false` binding that a flow starts to ask through this way fails.
 * Next stage, not read here: a gate whose own renderer resolves each property
 * through the registry (the grouped setup form); the first stage's metadata reading, which reads every
 * `cinatra/*.json` (an old `cinatra/agent.json` beside `cinatra/oas.json` included)
 * and every object in it; the same rule in the extensions' own manifest check
 * (`extension-kind-gate.mjs`) and on the install road; bindings declared by
 * extensions installed after the build.
 * Fourth stage (cinatra#5848): `asks` is also true when CORE hands a field to the
 * binding's component by a condition of its own, with no flow naming the id. Core
 * registers every pack binding with `conditionFor(id, kind)` in
 * packages/agents/src/register-default-renderers.ts: strict id equality (the
 * binding id or a bare alias of its kind), unless the kind's entry in the kind
 * table `RENDERER_KIND_TABLE` carries `makeCondition`, which then decides alone;
 * the registry draws a field with the first entry, by priority, whose condition
 * holds (field-renderer-registry.ts, `resolve`). What the check READS: that file
 * in the working tree, the object literal assigned to `RENDERER_KIND_TABLE`, and in
 * each kind's object literal a `makeCondition` member: inline, or an identifier
 * declared in that file or imported by name (`import { a as b }` too) from a
 * relative or `@/` module (one hop). A kind counts when its condition can hold
 * without the binding being named (see `conditionMatchesWithoutNaming`): a
 * condition counts as naming only when each value it can return true by is
 * `<ids>.includes(...)` on the factory's first parameter (narrowed by `&&` only),
 * or `true` under an `if` whose test is that form; any other result (the field's
 * name, its schema's type or format, the context alone) counts. A binding whose
 * manifest `kind` is such a kind reads `asks: true`. Fail-closed: a missing file,
 * no `RENDERER_KIND_TABLE` or no read of `.makeCondition` in that file, and a
 * spread, computed or non-object member of the table are scanner errors; a
 * factory the check cannot find or read counts. As core names no extension, the
 * kinds come from core's source alone; no kind or extension name is in this file.
 * Stated limits: the argument of `includes` is not read; a condition that names
 * the ids in a disguised form (a copied or reassigned list, a value held in a
 * variable and returned) is read by the rule above, so a disguised heuristic can
 * read as naming and a plain helper variable reads as matching; a regular
 * expression literal holding a quote can upset the reading. Next stage, not read
 * here: a flow that names a kind's bare alias (`bareAliases`) instead of the id;
 * the default branch of `conditionFor` itself; a condition given to a binding
 * anywhere but the kind table.
 *
 * Usage: node scripts/audit/agent-extension-code-gate.mjs [--report | --write-baseline | --accept-digests "<reason>" | --seed]
 * Exit codes: 0 = clean, 1 = findings / stale or grown list, 2 = scanner error.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";

import { compareFloorWithBase, isPermitReason, readFileAtBase, reportFloorGuard } from "./lib/floor-base-guard.mjs";
// The UI package list, the agent and role-pack decisions, the test-file
// predicate and the error class are the shared conformance rules' one copy
// (cinatra#5331): an extension's own repository runs the same through the
// reusable workflow. That module imports node built-ins only (it loads the
// TypeScript parser on demand, never here), so this gate still runs before
// the install.
import {
  AGENT_DEFINITION_PATHS,
  holdsPath as holds,
  isAgentPack,
  isRolePack,
  isTestFile,
  ROLE_KINDS,
  ScannerError,
  UI_PACKAGES,
} from "../extensions/lib/conformance-rules.mjs";

export { AGENT_DEFINITION_PATHS, isAgentPack, isRolePack, isTestFile, ROLE_KINDS, ScannerError, UI_PACKAGES };

const GATE = "agent-extension-code";
export const FLOOR_FILE = "scripts/audit/agent-extension-code-gate.baseline.json";
export const GATE_FILE = "scripts/audit/agent-extension-code-gate.mjs";
export const FLOOR_BASE_VAR = "AGENT_EXTENSION_CODE_BASE";
export const LOCK_FILES = ["cinatra-dev-extensions.lock.json", "cinatra-required-extensions.lock.json"];
export const CLASSES = ["nonContentFiles", "toolDeclarations", "extensionToolSteps", "unreadableSteps", "uiDependencies", "rendererComponents", "hitlDeclarations", "stepRendererComponents", "jsxFiles", "nonContentFileLines", "primitiveCopies", "nonContentFileDigests"];
/** Classes added after the list was seeded: a list without such a class holds none of its items, and a base list without it seeds it (`listGrowth`). */
export const LATER_CLASSES = new Set(["uiDependencies", "rendererComponents", "hitlDeclarations", "stepRendererComponents", "jsxFiles", "nonContentFileLines", "primitiveCopies", "nonContentFileDigests"]);
/** The class whose items are `<file>: <lines>`: compared by number, not as a multiset (`lineDiffWithList`, `listGrowth`). */
export const LINES_CLASS = "nonContentFileLines";
/** The class whose items are `<file>: sha256:<hex>`, with optional `reasons` per entry: compared per file (`digestDiffWithList`, `listGrowth`). */
export const DIGEST_CLASS = "nonContentFileDigests";
export const EXTENSION_TOOL = "extension_tool";

/**
 * THE AGENT RULE. A pinned pack is an agent when its manifest says kind
 * `agent`, OR when its pinned tree holds `cinatra/oas.json` at the pack root
 * `extensions/<scope>/<name>`, the one definition file the product's discovery
 * reads (`DEFINITION_PLACES` in packages/agents/src/agent-source-dirs.ts, used
 * by `collectDefinitions` in src/lib/git-native-agent-ingest.ts; the seed of
 * scripts/extensions/build-required-oas-seed.mjs tests the same path). A tree
 * entry at, or below, such a path matches (discovery's `existsSync` is true
 * for a file, a link or a folder). The other `DEFINITION_PLACES`, the old
 * `cinatra/agent.json` and `agent.json` (`OLD_DEFINITION_PATHS`), are reported
 * by the product and not loaded (#4920): a pack that holds one and no
 * `cinatra/oas.json` fails this gate with the file to move, so it is never
 * skipped in silence; a pack of kind `agent` stays an agent whatever it holds.
 */
export const OLD_DEFINITION_PATHS = Object.freeze(["cinatra/agent.json", "agent.json"]);
/** The old definition files of a pack that holds no `cinatra/oas.json` (empty otherwise). */
export function oldDefinitionFiles(entries) {
  return AGENT_DEFINITION_PATHS.some((p) => holds(entries, p)) ? [] : OLD_DEFINITION_PATHS.filter((p) => holds(entries, p));
}

/**
 * THE ROLE RULE (cinatra#4532). An agent, a skill or a workflow has no screen
 * of its own: core draws an agent's HITL step with its generic gate from the
 * declaration. Such a pack declares no dependency on a UI package. The pack is
 * judged by its manifest kind (`cinatra.kind`, the value the product reads)
 * `skill` or `workflow` (the legacy kind the product's record still carries),
 * or by the agent rule above. The rule is about the DECLARATION: a bundler can
 * inline any declared package into what is published (build-server-entry.mjs
 * inlines react reached from a TypeScript `cinatra.serverEntry`, whichever
 * field declares it), so a development-only declaration counts too. A
 * dependency is a key of `dependencies`, `peerDependencies`,
 * `optionalDependencies` (the fields `sdkOnlyManifestDeps` and
 * `hostServedManifestDeps` in scripts/extensions/inventory.mjs read) or
 * `devDependencies`; the target of an `npm:<name>` or `workspace:<name>@`
 * alias value there; or a name in `bundledDependencies` / `bundleDependencies`.
 * `overrides` and `resolutions` declare no dependency of the package (they
 * only pin versions of what something else declares) and are not read; a
 * `file:`, `link:` or URL value names no package and is a stated limit.
 * The list `UI_PACKAGES`, `ROLE_KINDS` and `isRolePack` (as `isAgentPack` and
 * `AGENT_DEFINITION_PATHS` above) live in the shared conformance rules
 * (scripts/extensions/lib/conformance-rules.mjs) and are re-exported here.
 */
export const DEPENDENCY_FIELDS = Object.freeze(["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"]);
export const BUNDLE_FIELDS = Object.freeze(["bundledDependencies", "bundleDependencies"]);

/**
 * The UI dependencies a manifest declares, as sorted `<field>: <name>` items
 * (`<field>: <key> -> <name>` for an alias). An absent or `null` field
 * declares nothing; a dependency field that is not an object, or a bundle
 * field that is neither a boolean nor a list of names, is a scanner error.
 */
export function uiDependencyItems(packageJson, label = "package.json") {
  const items = [];
  for (const field of DEPENDENCY_FIELDS) {
    const deps = packageJson?.[field];
    if (deps === undefined || deps === null) continue;
    if (!isPlainObject(deps)) throw new ScannerError(`${label}: ${field} is not an object`);
    for (const [key, spec] of Object.entries(deps)) {
      const m = typeof spec === "string" ? ALIAS_RE.exec(spec.trim()) : null;
      const alias = m ? (m[1] ?? m[2]) : undefined;
      if (UI_PACKAGES.includes(key)) items.push(`${field}: ${key}`);
      else if (alias && UI_PACKAGES.includes(alias)) items.push(`${field}: ${key} -> ${alias}`);
    }
  }
  for (const field of BUNDLE_FIELDS) {
    const names = packageJson?.[field];
    if (names === undefined || names === null || typeof names === "boolean") continue;
    if (!Array.isArray(names) || names.some((n) => typeof n !== "string")) throw new ScannerError(`${label}: ${field} is not a list of names`);
    for (const n of names) if (UI_PACKAGES.includes(n)) items.push(`${field}: ${n}`);
  }
  return items.sort();
}

/**
 * The `cinatra.fieldRenderers` entries of a manifest, read as the product reads
 * them (`validateFieldRendererDeclarations` in
 * scripts/extensions/agent-binding-kinds.mjs, which the generator and the
 * runtime collector both call): an ARRAY of plain objects, absent or `null`
 * meaning none; an object map is not read. Each entry as `{ item, entry }`,
 * the item being `fieldRenderers: <id>` (`fieldRenderers: [<position>]` for an
 * entry without a string id). A value that is not an array, or an entry that is
 * not a plain object, is a shape the product does not read: a scanner error
 * that names the package, never a silent pass.
 */
function fieldRendererEntries(packageJson, label) {
  const declared = packageJson?.cinatra?.fieldRenderers;
  if (declared === undefined || declared === null) return [];
  if (!Array.isArray(declared)) throw new ScannerError(`${label}: cinatra.fieldRenderers is not an array`);
  return declared.map((entry, i) => {
    if (!isPlainObject(entry)) throw new ScannerError(`${label}: cinatra.fieldRenderers[${i}] is not an object`);
    return { item: `fieldRenderers: ${typeof entry.id === "string" ? entry.id : `[${i}]`}`, entry };
  });
}

/**
 * THE RENDERER RULE (cinatra#4532). An agent, skill or workflow pack
 * (`isRolePack`) declares no `cinatra.fieldRenderers` entry that carries a
 * `component`: core draws a HITL step with its one generic gate, and a pack
 * that ships a screen of its own keeps a second renderer alive. The key the
 * product takes a component from is `component`, and its own test of it is
 * `component !== undefined`. A JSON value is never `undefined`, so an entry
 * counts when it carries the key, whatever the value: the product rejects an
 * entry whose `component` is not an object holding an `entry`, and such a
 * declaration is no good one, so it is counted too. The shapes are read by
 * `fieldRendererEntries`.
 */
export function rendererComponentItems(packageJson, label = "package.json") {
  return fieldRendererEntries(packageJson, label).filter(({ entry }) => entry.component !== undefined).map(({ item }) => item).sort();
}

/**
 * THE HITL RULE (cinatra#4532). A HITL step declaration (`cinatra.fieldRenderers`)
 * belongs to an agent, and to an artifact pack that hosts the HITL renderers of
 * agents (ruling 133-1, packages/sdk-extensions/src/artifact-contract.ts: the
 * artifact kind admits the key, and the generator collects it from every
 * record). A pack of kind `skill`, `workflow` or `connector` that is not an
 * agent (`isHitlFreePack`) declares no entry at all, with or without a
 * `component`. An agent (kind `agent`, or a pinned tree with `cinatra/oas.json`)
 * and an artifact pack are not read by this rule. The shapes are read by
 * `fieldRendererEntries`; the caller reads them for EVERY pinned pack, so a
 * shape the product does not read fails closed wherever it stands.
 */
export const HITL_FREE_KINDS = Object.freeze(["skill", "workflow", "connector"]);
export function isHitlFreePack(kind, entries) {
  return HITL_FREE_KINDS.includes(kind) && !isAgentPack(kind, entries);
}
export function hitlDeclarationItems(packageJson, label = "package.json") {
  return fieldRendererEntries(packageJson, label).map(({ item }) => item).sort();
}

/**
 * THE STEP-SCREEN RULE (cinatra#5289, class 12): the rule and its scope are in
 * the header of this file. `stepRendererBindings` returns `{ id, entry }` per
 * `cinatra.fieldRenderers` entry that carries a `component`, any pack kind;
 * `gateRendererIds` returns the renderer ids the `InputMessageNode`s of one
 * parsed flow name; `stepRendererItem` joins the two into one item.
 */
export function stepRendererBindings(packageJson, label = "package.json") {
  return fieldRendererEntries(packageJson, label)
    .filter(({ entry }) => entry.component !== undefined)
    .map(({ item, entry }) => ({ id: item.slice("fieldRenderers: ".length), entry: typeof entry.component?.entry === "string" ? entry.component.entry : "(no entry)", kind: typeof entry.kind === "string" ? entry.kind : undefined }));
}
export function gateRendererIds(flow) {
  const ids = new Set();
  const seen = new WeakSet();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (v.component_type === "InputMessageNode" || v.component_type === "StartNode") {
      const cin = isPlainObject(v.metadata) && isPlainObject(v.metadata.cinatra) ? v.metadata.cinatra : {};
      if (v.component_type === "InputMessageNode" && typeof cin.renderer === "string") ids.add(cin.renderer);
      if (isPlainObject(cin.inputRenderers)) for (const r of Object.values(cin.inputRenderers)) if (typeof r === "string") ids.add(r);
    }
    for (const c of Object.values(v)) walk(c);
  };
  walk(flow);
  return ids;
}
/** `activated`: the kinds core activates by a condition that holds without naming the id (`hostActivatedKinds`, fourth stage). */
export const stepRendererItem = ({ id, entry, kind }, gateIds, activated = new Set()) => `${id} -> ${entry} (asks: ${gateIds.has(id) || (kind !== undefined && activated.has(kind))})`;

/**
 * Third stage (cinatra#5335): the renderer ids a flow names by `x-renderer` inside a
 * schema, read only where the product mounts a field by that key. One place is read:
 * the inputs of the flow's start node (`$referenced_components[start_node.$component_ref]`,
 * as packages/agents/src/oas-compiler.ts:2414 takes it). Two roads build the run's
 * input form from it: the compiler (oas-compiler.ts:2504-2512, `required` at :2541)
 * and, for a template stored with an empty input schema, the fallback that reads the
 * mounted `cinatra/oas.json` (packages/agents/src/input-schema-resolver.ts:131 and
 * :207-213). Both copy `json_schema`'s `x-` keys and both take `metadata.cinatra.required`.
 * The fallback applies neither `metadata.cinatra.inputRenderers` nor
 * `metadata.cinatra.hidden` (it returns the hidden list beside the properties, and
 * setup does not read it). Setup asks for each required input whose property is not
 * `x-hidden` (packages/agents/src/execution.ts:4435 and :4507-4509) and mounts it by
 * its `x-renderer` through the field registry (execution.ts:4538-4541, resolved in
 * packages/agents/src/agent-hitl-screen-card.tsx:786).
 * So an input counts when `metadata.cinatra.required` names it and its `json_schema`
 * is not `x-hidden`, whatever `inputRenderers` or `hidden` say. Not read: an optional
 * input, and the properties of a gate's schema (a gate is drawn by its own renderer;
 * the schema fallback draws the properties through the registry-bypassing floor,
 * schema-field-renderer.tsx:1657).
 */
export function schemaRendererIds(flow) {
  const ids = new Set();
  if (!isPlainObject(flow) || !isPlainObject(flow.$referenced_components)) return ids;
  const startId = isPlainObject(flow.start_node) ? flow.start_node.$component_ref : undefined;
  const start = typeof startId === "string" ? flow.$referenced_components[startId] : undefined;
  if (!isPlainObject(start) || !Array.isArray(start.inputs)) return ids;
  const cin = isPlainObject(start.metadata) && isPlainObject(start.metadata.cinatra) ? start.metadata.cinatra : {};
  const required = Array.isArray(cin.required) ? cin.required : [];
  for (const input of start.inputs) {
    if (!isPlainObject(input) || typeof input.title !== "string" || !isPlainObject(input.json_schema)) continue;
    const xr = input.json_schema["x-renderer"];
    if (typeof xr !== "string" || input.json_schema["x-hidden"] || !required.includes(input.title)) continue;
    ids.add(xr);
  }
  return ids;
}

/**
 * Fourth stage (cinatra#5848): the kinds whose host condition can draw a field
 * with the binding's component although no flow names the binding id. The rule,
 * what is read and the stated limits are in the header of this file. Core's own
 * source is read as text (this gate runs before the install, so no parser is at
 * hand): `maskSource` blanks comments and the contents of string literals, so
 * brackets and keywords are only the code's own.
 */
export const HOST_KIND_TABLE_FILE = "packages/agents/src/register-default-renderers.ts";
export const HOST_KIND_TABLE = "RENDERER_KIND_TABLE";
export const HOST_CONDITION_KEY = "makeCondition";
const MODULE_SUFFIXES = Object.freeze(["", ".ts", ".tsx", ".mts", ".js", ".mjs", "/index.ts", "/index.tsx"]);
const IDENT_RE = /^[A-Za-z_$][\w$]*/;
const FIRST_PARAM_RE = /^\(\s*([A-Za-z_$][\w$]*)/;
/** A top-level `const`/`let`/`var` name (group 1) or `function` name (group 2). */
const DECLARATION_RE = /(?:^|[\n;])\s*(?:export\s+)?(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?![\w$])|(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\()/g;
const CONDITION_READ_RE = /\.\s*makeCondition(?![\w$])/;
const KIND_TABLE_RE = /(?<![\w$])(?:const|let|var)\s+RENDERER_KIND_TABLE(?![\w$])/;
const BRACKETS = { "(": ")", "[": "]", "{": "}" };
const isCloser = (c) => c === ")" || c === "]" || c === "}";

/** `text` with each comment blanked and the contents of each string or template literal turned to `_` (quotes kept); same length, so a position in it is a position in `text`. */
export function maskSource(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const [c, d] = [text[i], text[i + 1]];
    if (c === "/" && (d === "/" || d === "*")) {
      const close = d === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      const end = close < 0 ? text.length : d === "/" ? close : close + 2;
      out += text.slice(i, end).replace(/[^\n]/g, " ");
      i = end;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      j = Math.min(j, text.length);
      out += c + text.slice(i + 1, j).replace(/[^\n]/g, "_") + (j < text.length ? text[j] : "");
      i = j + 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The position of the bracket that closes the one at `at` in masked text, or -1. */
function closeOf(m, at) {
  const want = [];
  for (let i = at; i < m.length; i++) {
    if (BRACKETS[m[i]]) want.push(BRACKETS[m[i]]);
    else if (isCloser(m[i])) {
      if (want.pop() !== m[i]) return -1;
      if (!want.length) return i;
    }
  }
  return -1;
}
/** The position of the bracket that opens the one that closes at `at`, or -1. */
function openOf(m, at) {
  const want = [];
  for (let i = at; i >= 0; i--) {
    if (isCloser(m[i])) want.push(m[i]);
    else if (BRACKETS[m[i]]) {
      if (BRACKETS[m[i]] !== want.pop()) return -1;
      if (!want.length) return i;
    }
  }
  return -1;
}
/** The end of the expression that starts at `from`: a character of `stops` where no bracket is open, the closer of an outer bracket, or the end. */
function exprEnd(m, from, stops = ";") {
  let depth = 0;
  for (let i = from; i < m.length; i++) {
    if (BRACKETS[m[i]]) depth += 1;
    else if (isCloser(m[i])) {
      if (depth === 0) return i;
      depth -= 1;
    } else if (depth === 0 && stops.includes(m[i])) return i;
  }
  return m.length;
}
/** `s` with every bracketed part blanked: what stands at the top level. */
function topLevel(s) {
  let depth = 0;
  let out = "";
  for (const c of s) {
    if (BRACKETS[c]) depth += 1;
    else if (isCloser(c)) depth -= 1;
    out += depth > 0 || isCloser(c) ? " " : c;
  }
  return out;
}
/** `s` split at each top-level `sep`. */
function splitTop(s, sep) {
  const top = topLevel(s);
  const parts = [];
  let last = 0;
  for (let i = top.indexOf(sep); i >= 0; i = top.indexOf(sep, i + sep.length)) {
    parts.push(s.slice(last, i));
    last = i + sep.length;
  }
  return [...parts, s.slice(last)];
}
function stripParens(s) {
  let t = s.trim();
  while (t.startsWith("(") && closeOf(t, 0) === t.length - 1) t = t.slice(1, -1).trim();
  return t;
}
const skipSpace = (m, i) => {
  while (i < m.length && /\s/.test(m[i])) i += 1;
  return i;
};
/** The `=` of the assignment after `from` (no bracket open; not `=>`, `==`, `<=`, `>=` or `!=`), or -1. */
function assignmentAt(m, from) {
  let depth = 0;
  for (let i = from; i < m.length; i++) {
    if (BRACKETS[m[i]]) depth += 1;
    else if (isCloser(m[i])) depth -= 1;
    else if (depth === 0 && m[i] === "=" && m[i + 1] !== ">" && m[i + 1] !== "=" && !"=!<>".includes(m[i - 1])) return i;
  }
  return -1;
}

/**
 * True when `expr` (masked) can only be true where `ids` names the field: at the
 * top level no `||`, `??`, `?:` or comma, and one of its `&&` parts is exactly
 * `<ids>.includes(...)`.
 */
function namesOnly(expr, ids) {
  const e = stripParens(expr);
  if (/\|\||\?\?|\?(?!\.)|,/.test(topLevel(e))) return false;
  return splitTop(e, "&&").some((part) => {
    const p = stripParens(part);
    const call = p.startsWith(ids) ? /^\s*\.\s*includes\s*\(/.exec(p.slice(ids.length)) : null;
    return call !== null && closeOf(p, ids.length + call[0].length - 1) === p.length - 1;
  });
}
/** True when the `return` at `at` stands directly under an `if` whose test names only (`namesOnly`). */
function guardedByNaming(m, at, ids) {
  let i = at - 1;
  while (i >= 0 && /\s/.test(m[i])) i -= 1;
  if (m[i] === "{") for (i -= 1; i >= 0 && /\s/.test(m[i]); i -= 1);
  if (m[i] !== ")") return false;
  const open = openOf(m, i);
  return open > 0 && /\bif\s*$/.test(m.slice(0, open)) && namesOnly(m.slice(open + 1, i), ids);
}

/**
 * True when the condition a factory returns can hold without the field naming
 * the ids. `factory` is the masked text of the factory (its value, or its whole
 * `function` declaration); `ids` the name of its first parameter (the match-id
 * list core passes). Its results are each `return` and each arrow body that is not
 * a block; a result that is itself a function is the factory handing back the
 * condition and is skipped. The condition names only when every other result is
 * `false`, names only (`namesOnly`) or is guarded by such an `if`; no result, or
 * no `ids`, counts as matching.
 */
export function conditionMatchesWithoutNaming(factory, ids) {
  if (typeof ids !== "string" || !ids) return true;
  const results = [];
  for (const r of factory.matchAll(/(?<![\w$.])return(?![\w$])/g)) {
    const from = r.index + r[0].length;
    results.push({ expr: factory.slice(from, exprEnd(factory, from)), at: r.index });
  }
  for (const a of factory.matchAll(/=>/g)) {
    const from = skipSpace(factory, a.index + 2);
    if (factory[from] !== "{") results.push({ expr: factory.slice(from, exprEnd(factory, from, ";,")), at: -1 });
  }
  if (!results.length) return true;
  return results.some(({ expr, at }) => {
    const e = stripParens(expr);
    if (/^(?:async\s+)?function(?![\w$])/.test(e) || topLevel(e).includes("=>")) return false;
    return !(e === "false" || namesOnly(e, ids) || (at >= 0 && guardedByNaming(factory, at, ids)));
  });
}

/** The factory written at `[from, to)` of masked `m`: `{ text, ids }`, ids being its first parameter (undefined when it has none the check can read). */
function inlineFactory(m, from, to) {
  const text = m.slice(from, to);
  const t = text.trim().replace(/^async\s+/, "");
  const fn = /^function\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)/.exec(t);
  const arrow = /^\(\s*([A-Za-z_$][\w$]*)|^([A-Za-z_$][\w$]*)\s*=>/.exec(t);
  return { text, ids: fn?.[1] ?? arrow?.[1] ?? arrow?.[2] };
}

/** The factory declared as `name` at the top of the masked module `m` (`const`/`let`/`var` or `function`), or null. */
function declaredFactory(m, name) {
  const decl = [...m.matchAll(DECLARATION_RE)].find((d) => (d[1] ?? d[2]) === name);
  if (!decl) return null;
  if (decl[1]) {
    const eq = assignmentAt(m, decl.index + decl[0].length);
    return eq < 0 ? null : inlineFactory(m, eq + 1, exprEnd(m, eq + 1));
  }
  const params = decl.index + decl[0].length - 1;
  const paramsEnd = closeOf(m, params);
  const body = paramsEnd < 0 ? -1 : m.indexOf("{", paramsEnd);
  const end = body < 0 ? -1 : closeOf(m, body);
  if (end < 0) return null;
  const ids = FIRST_PARAM_RE.exec(m.slice(params, paramsEnd + 1));
  return { text: m.slice(decl.index, end + 1), ids: ids?.[1] };
}

/** The repository file an import specifier of `fromRel` names (relative or `@/`), or null. */
function moduleFile(root, fromRel, spec) {
  const base = spec.startsWith("@/") ? `src/${spec.slice(2)}` : spec.startsWith(".") ? posix.join(posix.dirname(fromRel), spec) : null;
  if (base === null || base.startsWith("..")) return null;
  const stems = /\.[mc]?js$/.test(base) ? [base, base.replace(/\.([mc]?)js$/, ".$1ts"), base.replace(/\.[mc]?js$/, ".tsx")] : [base];
  for (const stem of stems) {
    for (const suffix of MODULE_SUFFIXES) {
      const rel = `${stem}${suffix}`;
      if (attempt(() => statSync(join(root, rel)).isFile(), () => false)) return rel;
    }
  }
  return null;
}

/** The factory `name` refers to in the module `rel` (masked `m`, source `src`): declared there, or imported by name from a module one hop away; null when it cannot be read. */
function resolveFactory(root, rel, src, m, name) {
  const own = declaredFactory(m, name);
  if (own) return own;
  for (const imp of m.matchAll(/(?<![\w$])import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(["'])/g)) {
    const quote = imp.index + imp[0].length - 1;
    const spec = src.slice(quote + 1, m.indexOf(imp[2], quote + 1));
    for (const part of imp[1].split(",")) {
      const words = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if ((words[1] ?? words[0]) !== name || !words[0]) continue;
      const file = moduleFile(root, rel, spec);
      return file ? declaredFactory(maskSource(readFileSync(join(root, file), "utf8")), words[0]) : null;
    }
  }
  return null;
}

/** The members of the object literal whose `{` stands at `open` in masked `m`: `{ key, from, to }`, or `{ key, shorthand: true }`; any other member is a scanner error. */
function objectMembers(m, src, open, label) {
  const close = closeOf(m, open);
  if (close < 0) throw new ScannerError(`${label}: an object literal the check cannot read`);
  const members = [];
  for (let i = open + 1; ; ) {
    while (i < close && /[\s,]/.test(m[i])) i += 1;
    if (i >= close) return members;
    let key;
    if (m[i] === '"' || m[i] === "'") {
      const end = m.indexOf(m[i], i + 1);
      key = src.slice(i + 1, end);
      i = end + 1;
    } else {
      key = IDENT_RE.exec(m.slice(i, close))?.[0];
      if (!key) throw new ScannerError(`${label}: a member the check does not read (a spread, a computed key or a method): ${JSON.stringify(src.slice(i, Math.min(close, i + 40)).trim())}`);
      i += key.length;
    }
    i = skipSpace(m, i);
    if (m[i] === "," || i >= close) {
      members.push({ key, shorthand: true });
      continue;
    }
    if (m[i] !== ":") throw new ScannerError(`${label}: the member ${key} is no \`key: value\` (a method or another form the check does not read)`);
    const to = exprEnd(m, i + 1, ",");
    members.push({ key, from: i + 1, to });
    i = to;
  }
}

/**
 * The kinds of core's kind table whose condition can hold without the binding
 * being named, read from `HOST_KIND_TABLE_FILE` under `root` (the working tree).
 * Scanner errors as stated in the header of this file.
 */
export function hostActivatedKinds(root) {
  const rel = HOST_KIND_TABLE_FILE;
  if (!existsSync(join(root, rel))) throw new ScannerError(`${rel} is missing: the step-screen rule reads core's kind table there (cinatra#5848)`);
  const src = readFileSync(join(root, rel), "utf8");
  const m = maskSource(src);
  if (!CONDITION_READ_RE.test(m)) throw new ScannerError(`${rel} reads no \`.${HOST_CONDITION_KEY}\` of a kind: the step-screen rule's reading of core's field conditions no longer holds (cinatra#5848)`);
  const decl = KIND_TABLE_RE.exec(m);
  const eq = decl ? assignmentAt(m, decl.index + decl[0].length) : -1;
  const open = eq < 0 ? -1 : m.indexOf("{", eq);
  if (open < 0) throw new ScannerError(`${rel} assigns no object literal to ${HOST_KIND_TABLE} (cinatra#5848)`);
  const kinds = new Set();
  for (const kind of objectMembers(m, src, open, `${rel} ${HOST_KIND_TABLE}`)) {
    const at = kind.shorthand ? -1 : skipSpace(m, kind.from);
    if (at < 0 || m[at] !== "{" || closeOf(m, at) !== m.slice(0, kind.to).trimEnd().length - 1) throw new ScannerError(`${rel} ${HOST_KIND_TABLE}: the kind ${kind.key} is not an object literal, the one form the check reads (cinatra#5848)`);
    const cond = objectMembers(m, src, at, `${rel} ${HOST_KIND_TABLE} ${kind.key}`).find((p) => p.key === HOST_CONDITION_KEY);
    if (!cond) continue;
    const value = cond.shorthand ? HOST_CONDITION_KEY : m.slice(cond.from, cond.to).trim();
    if (value === "undefined" || value === "null" || value === "false") continue;
    const factory = IDENT_RE.exec(value)?.[0] === value ?resolveFactory(root, rel, src, m, value) : inlineFactory(m, cond.from, cond.to);
    if (!factory || conditionMatchesWithoutNaming(factory.text, factory.ids)) kinds.add(kind.key);
  }
  return kinds;
}

/**
 * THE SCREEN-FILE RULE (cinatra#4532). An agent, a skill or a workflow pack
 * (`isRolePack`) tracks no `.tsx` or `.jsx` file at its pinned commit: it has
 * no screen of its own. The pack is read from the tree `packFiles` lists (a link
 * too). A file counts by its name (`JSX_FILE_RE`, the case of the extension
 * aside), unless `isTestFile` leaves it out: the same base-name predicate as
 * for class 1, so no folder name decides.
 *
 * The rule reads what a pack TRACKS, not what it publishes: the manifest
 * `files` list, `.npmignore` and npm's built-in exclusions are not read. A
 * tracked file that is not published is counted too (stated limit); it is
 * recorded like any other and leaves the list when the pack removes or moves it.
 */
export const JSX_FILE_RE = /\.(?:tsx|jsx)$/i;
export function jsxFileItems(entries) {
  return entries.map((e) => e.rel).filter((rel) => JSX_FILE_RE.test(rel) && !isTestFile(rel)).sort();
}

/**
 * THE SIZE RULE (cinatra#4885). A file of class 1 (a program file of an agent
 * pack, as `nonContentFiles` finds it at the pinned commit) whose path inside
 * the pack starts with `cinatra/` or `src/` (the first path segment, no other
 * position: `isSizeBound`) may not grow: the list records, per pack, each such
 * file with its LINE COUNT, as the item `<file>: <lines>`. Every other class 1
 * file (at the pack root, under `scripts/`, `test/`, `tests/`, a config file)
 * is neither recorded nor judged by this class; class 1 still records that it
 * exists. What is counted: the blob of the file read from the git
 * objects at the pinned commit; one line per `\n` byte, plus one for a last
 * line that has no `\n` (an empty blob has 0 lines); a `\r` is no line end.
 * The count of a file must not exceed the recorded one; a smaller count and a
 * recorded file that is gone are stale; a file with no recorded count fails (it
 * is new, and class 1 fails for it as well). A file that is not a regular
 * blob (a link, a gitlink) or holds a NUL byte (a binary file) has no lines to
 * count: a scanner error that names it.
 */
export const SIZE_BOUND_DIRS = Object.freeze(["cinatra", "src"]);
/** True when `rel` starts with a folder of `SIZE_BOUND_DIRS`: the first path segment decides. */
export const isSizeBound = (rel) => {
  const i = rel.indexOf("/");
  return i > 0 && SIZE_BOUND_DIRS.includes(rel.slice(0, i));
};
const LINE_ITEM_RE = /^(.+): (0|[1-9][0-9]*)$/s;
export const lineItem = (rel, lines) => `${rel}: ${lines}`;
/** `{ rel, lines }` of an item `<file>: <lines>`, or `null` when it is none. */
export function parseLineItem(item) {
  const m = LINE_ITEM_RE.exec(item);
  return m ? { rel: m[1], lines: Number(m[2]) } : null;
}
/** The number of lines of `blob` (a Buffer); a NUL byte makes it binary, a scanner error that names `label`. */
export function countLines(blob, label = "the file") {
  if (blob.includes(0)) throw new ScannerError(`${label} is a binary file (it holds a NUL byte): its lines cannot be counted`);
  let n = 0;
  for (const b of blob) if (b === 10) n++;
  return blob.length > 0 && blob[blob.length - 1] !== 10 ? n + 1 : n;
}

/** THE DIGEST RULE (class 11): the rule is in the header of this file. An item is `<file>: sha256:<hex>`. */
const DIGEST_ITEM_RE = /^(.+): sha256:([0-9a-f]{64})$/s;
export const digestOf = (blob) => `sha256:${createHash("sha256").update(blob).digest("hex")}`;
export const digestItem = (rel, blob) => `${rel}: ${digestOf(blob)}`;
/** `{ rel, digest }` of an item `<file>: sha256:<hex>` (`digest` keeps the `sha256:` prefix), or `null` when it is none. */
export function parseDigestItem(item) {
  const m = DIGEST_ITEM_RE.exec(item);
  return m ? { rel: m[1], digest: `sha256:${m[2]}` } : null;
}

/**
 * THE PRIMITIVE-COPY RULE (cinatra#4532, class 10): the rule and its scope are
 * in the header of this file. `isPrimitiveCopyPath` is true when the first
 * three path segments inside the pack are exactly `PRIMITIVE_SEGMENTS` and
 * something stands below them; `primitiveCopyItems` takes the pack's
 * `packFiles` list and returns the sorted paths, test files (`isTestFile`) left out.
 */
export const PRIMITIVE_SEGMENTS = Object.freeze(["src", "components", "ui"]);
export const isPrimitiveCopyPath = (rel) => {
  const parts = rel.split("/");
  return parts.length > PRIMITIVE_SEGMENTS.length && PRIMITIVE_SEGMENTS.every((s, i) => parts[i] === s);
};
export function primitiveCopyItems(entries) {
  return entries.map((e) => e.rel).filter((rel) => isPrimitiveCopyPath(rel) && !isTestFile(rel)).sort();
}

/**
 * THE CONTENT RULE, closed. A file is content when its extension, exact name
 * or top folder is listed here. Nothing else is content: a file under a
 * `skills/` folder of an agent pack counts like any other file.
 */
export const CONTENT = Object.freeze({
  extensions: new Set([".json", ".md", ".txt", ".yaml", ".yml", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".csv"]),
  names: new Set(["LICENSE", "NOTICE", ".gitignore", ".gitattributes", ".npmignore", ".editorconfig"]),
  topDirs: new Set([".github"]),
});

const SAFE_SCOPED_PKG_RE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BLOB_MODES = new Set(["100644", "100755"]);
const FLOW_RE = /^cinatra\/[^/]+\.json$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;
// `npm:<name>[@<range>]` or `workspace:<name>@<range>` (a plain `workspace:*` or `workspace:^1` names no other package).
const ALIAS_RE = /^(?:npm:((?:@[^/@\s]+\/)?[^/@\s]+)(?:@.*)?|workspace:((?:@[^/@\s]+\/)?[a-z0-9][^/@\s]*)@.*)$/;
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const attempt = (fn, onError) => {
  try {
    return fn();
  } catch (e) {
    return onError(e);
  }
};
const fail = (what) => (e) => {
  throw new ScannerError(`${what}: ${e?.code ?? e?.message ?? e}`);
};

/** True when `rel` (forward slashes) is content. */
export function isContent(rel) {
  const parts = rel.split("/");
  if (parts.length >= 2 && CONTENT.topDirs.has(parts[0])) return true;
  const name = parts[parts.length - 1];
  if (CONTENT.names.has(name)) return true;
  const dot = name.lastIndexOf(".");
  return dot > 0 && CONTENT.extensions.has(name.slice(dot).toLowerCase());
}

/** True when `rel` lies under a folder named `.git`; no other folder name leaves a file out (a committed `node_modules` is counted: the product requires runtime dependencies bundled). */
export function isSkippedDir(rel) {
  return rel.split("/").slice(0, -1).some((d) => d === ".git");
}


/** The non-content files among `files` (`{ rel, link }`) outside `.git` that are not `*.test.*`/`*.spec.*` files, sorted. */
export function nonContentFiles(files) {
  return files.filter((f) => !isSkippedDir(f.rel) && !isTestFile(f.rel) && (f.link || !isContent(f.rel))).map((f) => f.rel).sort();
}

/**
 * The keys of `cinatra.tools` (empty when absent or `null`, as for the product's
 * `parseDeclaredTools` in packages/sdk-extensions/src/manifest.ts). Every value
 * counts: a valid name seen first is the name; any other array entry is
 * `cinatra.tools[<i>]`; an object map gives `cinatra.tools.<key>` per own key;
 * any other value is `cinatra.tools`.
 */
export function toolDeclarationKeys(packageJson) {
  const block = packageJson?.cinatra;
  const tools = isPlainObject(block) && hasOwn(block, "tools") ? block.tools : null;
  if (tools === null) return [];
  if (!Array.isArray(tools)) {
    const own = isPlainObject(tools) ? Object.keys(tools) : [];
    return own.length > 0 ? own.map((k) => `cinatra.tools.${k}`).sort() : ["cinatra.tools"];
  }
  const seen = new Set();
  const key = (name, i) => (typeof name === "string" && TOOL_NAME_RE.test(name) && !seen.has(name) ? seen.add(name) && name : `cinatra.tools[${i}]`);
  return tools.map((t, i) => key(isPlainObject(t) ? t.name : undefined, i)).sort();
}

/**
 * One walk over a parsed flow file, every object once. `steps`: objects whose
 * `data` (object, or string parsing to one) has `tool` === extension_tool.
 * `unreadable`: ApiNode-shaped objects (`url`, `http_method` or component_type
 * ApiNode) whose string `data` does not parse, or whose `tool` is not a plain
 * string or holds `{{`. Both as sorted `id ...` lines.
 */
export function flowSteps(flow) {
  const steps = [];
  const unreadable = [];
  const seen = new WeakSet();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) return v.forEach(walk);
    if (hasOwn(v, "data")) {
      const id = typeof v.id === "string" && v.id ? v.id : typeof v.name === "string" && v.name ? v.name : "(no id)";
      const apiShape = hasOwn(v, "url") || hasOwn(v, "http_method") || v.component_type === "ApiNode";
      let data = v.data;
      if (typeof data === "string") {
        data = attempt(() => JSON.parse(data), () => undefined);
        if (data === undefined && apiShape) unreadable.push(`${id}: data is a string that does not parse as JSON`);
      }
      if (isPlainObject(data) && hasOwn(data, "tool")) {
        if (typeof data.tool !== "string" || data.tool.includes("{{")) {
          if (apiShape) unreadable.push(`${id}: data.tool is not a plain name`);
        } else if (data.tool === EXTENSION_TOOL) {
          steps.push(`${id} -> ${isPlainObject(data.input) && typeof data.input.name === "string" ? data.input.name : "(no module name)"}`);
        }
      }
    }
    for (const c of Object.values(v)) walk(c);
  };
  walk(flow);
  return { steps: steps.sort(), unreadable: unreadable.sort() };
}

/** The items of `a` (a multiset) that `b` does not hold, each as often as it is missing, sorted. */
export function missingItems(a, b) {
  const left = new Map();
  for (const i of b ?? []) left.set(i, (left.get(i) ?? 0) + 1);
  const out = [];
  for (const i of a ?? []) {
    const n = left.get(i) ?? 0;
    if (n > 0) left.set(i, n - 1);
    else out.push(i);
  }
  return out.sort();
}

const itemsOf = (map, k) => (map && hasOwn(map, k) ? map[k].items : []);
const keysOf = (...maps) => [...new Set(maps.flatMap((m) => Object.keys(m ?? {})))].sort();

const lineCounts = (map, k) => new Map(itemsOf(map, k).map(parseLineItem).filter(Boolean).map(({ rel, lines }) => [rel, lines]));

/**
 * The size class, per pack and file: `fresh` is a file with no recorded count
 * or a larger count than the recorded one; `stale` is a recorded count that is
 * larger than the file's now, or whose file is gone. Both as `key: file: ...`.
 */
export function lineDiffWithList(found, listed) {
  const out = { fresh: [], stale: [] };
  for (const k of keysOf(found, listed)) {
    const [now, was] = [lineCounts(found, k), lineCounts(listed, k)];
    for (const rel of [...new Set([...now.keys(), ...was.keys()])].sort()) {
      const [n, m] = [now.get(rel), was.get(rel)];
      if (n === undefined) out.stale.push(`${k}: ${rel}: ${m} lines recorded, the file is gone`);
      else if (m === undefined) out.fresh.push(`${k}: ${rel}: ${n} lines, no recorded count`);
      else if (n > m) out.fresh.push(`${k}: ${rel}: ${n} lines, recorded ${m}`);
      else if (n < m) out.stale.push(`${k}: ${rel}: ${m} lines recorded, now ${n}`);
    }
  }
  return out;
}

const digests = (map, k) => new Map(itemsOf(map, k).map(parseDigestItem).filter(Boolean).map(({ rel, digest }) => [rel, digest]));
const reasonsOf = (map, k) => (map && hasOwn(map, k) && map[k].reasons ? map[k].reasons : Object.create(null));

/**
 * The digest class, per pack and file: `fresh` is a file with no recorded
 * digest or another digest than the recorded one; `stale` is a recorded file
 * that is gone. Both as `key: file: ...`. The `reasons` play no part here.
 */
export function digestDiffWithList(found, listed) {
  const out = { fresh: [], stale: [] };
  for (const k of keysOf(found, listed)) {
    const [now, was] = [digests(found, k), digests(listed, k)];
    for (const rel of [...new Set([...now.keys(), ...was.keys()])].sort()) {
      const [n, m] = [now.get(rel), was.get(rel)];
      if (n === undefined) out.stale.push(`${k}: ${rel}: digest recorded, the file is gone`);
      else if (m === undefined) out.fresh.push(`${k}: ${rel}: ${n}, no recorded digest`);
      else if (n !== m) out.fresh.push(`${k}: ${rel}: the content changed: ${n}, recorded ${m}`);
    }
  }
  return out;
}

/**
 * Per class: items found that the list does not hold (`fresh`, whatever the
 * count) and items the list holds that are gone (`stale`), as `key: item`.
 * The size class compares by number (`lineDiffWithList`), the digest class
 * per file (`digestDiffWithList`).
 */
export function diffWithList(findings, list) {
  const out = Object.create(null);
  for (const cls of CLASSES) {
    if (cls === LINES_CLASS) {
      out[cls] = lineDiffWithList(findings[cls], list[cls]);
      continue;
    }
    if (cls === DIGEST_CLASS) {
      out[cls] = digestDiffWithList(findings[cls], list[cls]);
      continue;
    }
    out[cls] = { fresh: [], stale: [] };
    for (const k of keysOf(findings[cls], list[cls])) {
      const [found, listed] = [itemsOf(findings[cls], k), itemsOf(list[cls], k)];
      for (const i of missingItems(found, listed)) out[cls].fresh.push(`${k}: ${i}`);
      for (const i of missingItems(listed, found)) out[cls].stale.push(`${k}: ${i}`);
    }
  }
  return out;
}

/**
 * Growth of `head` against `base`: an item the base does not hold (as a
 * multiset), or a removed class; in the size class a file the base does not
 * record, or a count above the base's; in the digest class a file the base does
 * not record, or a digest other than the base's without a new reason (no
 * reason at the head, or the base's reason for that file unchanged).
 */
export function listGrowth(base, head) {
  const lines = [];
  for (const cls of CLASSES) {
    if (base?.[cls] && !head?.[cls]) lines.push(`[${cls}] the class is removed (a class is never removed)`);
    // A class the base list does not carry is introduced by this change: its items are the class's seed.
    if (LATER_CLASSES.has(cls) && base && !base[cls]) continue;
    if (cls === DIGEST_CLASS) {
      for (const k of keysOf(head?.[cls])) {
        const [was, wasWhy, why] = [digests(base?.[cls], k), reasonsOf(base?.[cls], k), reasonsOf(head[cls], k)];
        for (const [rel, d] of digests(head[cls], k)) {
          if (!was.has(rel)) lines.push(`[${cls}] ${k}: ${rel} (the base does not hold it)`);
          else if (d !== was.get(rel) && (!hasOwn(why, rel) || why[rel] === (hasOwn(wasWhy, rel) ? wasWhy[rel] : undefined))) {
            lines.push(`[${cls}] ${k}: ${rel}: the digest changed (${d}, the base records ${was.get(rel)}) without a new reason (accept it with --accept-digests "<reason>")`);
          }
        }
      }
      continue;
    }
    if (cls === LINES_CLASS) {
      for (const k of keysOf(head?.[cls])) {
        const was = lineCounts(base?.[cls], k);
        for (const [rel, n] of lineCounts(head[cls], k)) {
          if (!was.has(rel)) lines.push(`[${cls}] ${k}: ${rel} (the base does not hold it)`);
          else if (n > was.get(rel)) lines.push(`[${cls}] ${k}: ${rel}: ${n} lines (the base records ${was.get(rel)})`);
        }
      }
      continue;
    }
    for (const k of keysOf(head?.[cls])) for (const i of missingItems(itemsOf(head[cls], k), itemsOf(base?.[cls], k))) lines.push(`[${cls}] ${k}: ${i} (the base does not hold it)`);
  }
  return lines.sort();
}

/** Parse a list: every class an object of `{ count, items }`, `count` the number of items; a class of `LATER_CLASSES` may be absent (it holds nothing). Throws otherwise. Prototype-free copy. */
export function parseList(text) {
  const raw = JSON.parse(text);
  if (!isPlainObject(raw)) throw new Error("the list is not an object");
  const out = Object.create(null);
  for (const cls of CLASSES) {
    if (LATER_CLASSES.has(cls) && !hasOwn(raw, cls)) continue;
    if (!isPlainObject(raw[cls])) throw new Error(`the class ${cls} is missing or not an object`);
    out[cls] = Object.create(null);
    for (const [k, e] of Object.entries(raw[cls])) {
      if (!isPlainObject(e) || !Array.isArray(e.items) || e.items.some((s) => typeof s !== "string") || e.count !== e.items.length) {
        throw new Error(`the entry ${cls}.${k} is not { count, items }`);
      }
      if (cls === LINES_CLASS) {
        const rels = e.items.map((i) => parseLineItem(i)?.rel);
        if (rels.some((r) => r === undefined) || new Set(rels).size !== rels.length) throw new Error(`the entry ${cls}.${k} holds an item that is not "<file>: <lines>", or names a file twice`);
      }
      if (cls === DIGEST_CLASS) {
        const rels = e.items.map((i) => parseDigestItem(i)?.rel);
        if (rels.some((r) => r === undefined) || new Set(rels).size !== rels.length) throw new Error(`the entry ${cls}.${k} holds an item that is not "<file>: sha256:<hex>", or names a file twice`);
        if (hasOwn(e, "reasons")) {
          if (!isPlainObject(e.reasons)) throw new Error(`the entry ${cls}.${k} carries reasons that are not an object`);
          const reasons = Object.create(null);
          for (const [rel, why] of Object.entries(e.reasons)) {
            if (!rels.includes(rel)) throw new Error(`the entry ${cls}.${k} carries a reason for ${JSON.stringify(rel)}, which it does not record`);
            if (!isPermitReason(why)) throw new Error(`the entry ${cls}.${k} carries a reason for ${JSON.stringify(rel)} that is no sentence (at least six words of three letters or more, four of them different)`);
            reasons[rel] = why;
          }
          out[cls][k] = { count: e.count, items: [...e.items], reasons };
          continue;
        }
      }
      out[cls][k] = { count: e.count, items: [...e.items] };
    }
  }
  return out;
}

const readJson = (path, label) => {
  const text = attempt(() => readFileSync(path, "utf8"), fail(`cannot read ${label}`));
  return attempt(() => JSON.parse(text), fail(`${label} is not JSON`));
};

/**
 * The pinned packs, sorted by name: `{ name, sha }` for every entry of both
 * locks and every key of `cinatra.devExtensions`. The commit is the lock's
 * `resolvedSha`; a name without one, or with two different ones, is a scanner
 * error.
 */
export function pinnedPacks(root) {
  const shas = new Map();
  const checkName = (n, where) => {
    if (typeof n !== "string" || !SAFE_SCOPED_PKG_RE.test(n)) throw new ScannerError(`${where} names an invalid package ${JSON.stringify(n)}`);
  };
  for (const f of LOCK_FILES) {
    const lock = readJson(join(root, f), f);
    if (!Array.isArray(lock?.packages)) throw new ScannerError(`${f} carries no packages array`);
    for (const p of lock.packages) {
      checkName(p?.packageName, f);
      if (typeof p.resolvedSha !== "string" || !SHA_RE.test(p.resolvedSha)) throw new ScannerError(`${f} pins ${p.packageName} to no full commit hash (resolvedSha ${JSON.stringify(p.resolvedSha)})`);
      if (shas.has(p.packageName) && shas.get(p.packageName) !== p.resolvedSha) throw new ScannerError(`${p.packageName} is pinned to two different commits`);
      shas.set(p.packageName, p.resolvedSha);
    }
  }
  const dev = readJson(join(root, "package.json"), "package.json")?.cinatra?.devExtensions;
  if (!isPlainObject(dev)) throw new ScannerError("package.json carries no cinatra.devExtensions object");
  for (const n of Object.keys(dev)) {
    checkName(n, "cinatra.devExtensions");
    if (!shas.has(n)) throw new ScannerError(`cinatra.devExtensions names ${n}, which no lock pins to a commit`);
  }
  if (shas.size === 0) throw new ScannerError("the pinned universe is empty; refusing to pass vacuously");
  return [...shas.keys()].sort().map((name) => ({ name, sha: shas.get(name) }));
}

// Git reads only objects: no GIT_* variable from the caller redirects it, no
// replace ref swaps an object, no lazy fetch completes a partial clone.
const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_NO_LAZY_FETCH: "1" };
const gitIn = (dir, args, what, encoding = "utf8") =>
  attempt(
    () => execFileSync("git", ["--no-replace-objects", "-C", dir, ...args], { encoding, env: GIT_ENV, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }),
    (e) => {
      throw new ScannerError(`${what}: ${String(e?.stderr ?? "").trim() || e?.code || e?.message || e}`);
    },
  );

/** The git checkout of `name` (`extensions/<scope>/<name>`), holding `sha` as a commit. */
export function packCheckout(root, name, sha) {
  const rel = `extensions/${name.slice(1)}`;
  const dir = join(root, rel);
  if (!existsSync(join(dir, "package.json")) && !existsSync(join(dir, ".git"))) throw new ScannerError(`the pinned pack ${name} is not checked out at ${rel}`);
  const notCheckout = `${rel} is not a git checkout of its own (CI materialises each pack with clone-extensions, i.e. \`node scripts/ci/sync-dev-extensions.mjs --pinned --shallow\`: a depth-1 git checkout at the pinned commit)`;
  if (!existsSync(join(dir, ".git"))) throw new ScannerError(notCheckout);
  const top = gitIn(dir, ["rev-parse", "--show-toplevel"], `${rel}: git rev-parse failed`).trim();
  if (attempt(() => realpathSync(top), () => top) !== realpathSync(dir)) throw new ScannerError(notCheckout);
  gitIn(dir, ["cat-file", "-e", `${sha}^{commit}`], `${rel} does not contain the pinned commit ${sha}`);
  return { dir, rel };
}

/** Every entry of the pinned commit's tree as `{ rel, mode, link }` (mode 120000 a link, 160000 a gitlink: `link`). */
export function packFiles(dir, sha, label) {
  const out = gitIn(dir, ["ls-tree", "-r", "--full-tree", "-z", sha], `git ls-tree of ${sha} failed in ${label}`);
  // `<mode> <type> <object>\t<path>`
  return out.split("\0").filter(Boolean).map((line) => {
    const mode = line.slice(0, line.indexOf(" "));
    return { rel: line.slice(line.indexOf("\t") + 1), mode, link: !BLOB_MODES.has(mode) };
  });
}

/** A regular file of the pinned commit, parsed as JSON. */
export function readPinnedJson(dir, sha, entry, label) {
  if (!entry || !BLOB_MODES.has(entry.mode)) throw new ScannerError(`${label} is ${entry ? `not a regular file (mode ${entry.mode})` : "missing"} at the pinned commit ${sha}`);
  const text = gitIn(dir, ["cat-file", "blob", `${sha}:${entry.rel}`], `cannot read ${label} at the pinned commit ${sha}`);
  return attempt(() => JSON.parse(text), fail(`${label} at the pinned commit is not JSON`));
}

/**
 * The size rule's items for `files` (the class 1 paths of one pack under a
 * folder of `SIZE_BOUND_DIRS`, sorted):
 * `<file>: <lines>` per file, read from its blob at the pinned commit, in the
 * order of `files`. `entries` is the pack's `packFiles` list.
 */
export function fileLineItems(dir, sha, entries, files, label) {
  return sizedFileItems(dir, sha, entries, files, label).lines;
}

/** The size rule's items (`lines`) and the digest rule's items (`digests`) for the same `files`, each blob read once. */
export function sizedFileItems(dir, sha, entries, files, label) {
  const byPath = new Map(entries.map((e) => [e.rel, e]));
  const out = { lines: [], digests: [] };
  for (const rel of files) {
    const entry = byPath.get(rel);
    const what = `${label}/${rel}`;
    if (!BLOB_MODES.has(entry.mode)) throw new ScannerError(`${what} is not a regular file (mode ${entry.mode}) at the pinned commit ${sha}: its lines cannot be counted`);
    const blob = gitIn(dir, ["cat-file", "blob", `${sha}:${rel}`], `cannot read ${what} at the pinned commit ${sha}`, "buffer");
    out.lines.push(lineItem(rel, countLines(blob, what)));
    out.digests.push(digestItem(rel, blob));
  }
  return out;
}

export function scan(root) {
  if (!existsSync(join(root, "extensions"))) throw new ScannerError("no extensions/ tree: run `node scripts/ci/sync-dev-extensions.mjs --pinned` first");
  const findings = Object.fromEntries(CLASSES.map((c) => [c, Object.create(null)]));
  const oldLayout = [];
  const packs = pinnedPacks(root);
  const activated = hostActivatedKinds(root);
  const gateIds = new Set();
  const stepBindings = [];
  for (const { name, sha } of packs) {
    const { dir, rel } = packCheckout(root, name, sha);
    const entries = packFiles(dir, sha, rel);
    const byPath = new Map(entries.map((e) => [e.rel, e]));
    const pkg = readPinnedJson(dir, sha, byPath.get("package.json"), `${rel}/package.json`);
    if (pkg?.name !== name) throw new ScannerError(`${rel} at the pinned commit ${sha} names the package ${JSON.stringify(pkg?.name)}, not ${name}`);
    const kind = pkg?.cinatra?.kind;
    if (typeof kind !== "string" || !kind) throw new ScannerError(`the pinned pack ${name} (${rel}) has no readable cinatra.kind`);
    const tools = toolDeclarationKeys(pkg);
    if (tools.length) findings.toolDeclarations[name] = { count: tools.length, items: tools };
    for (const e of entries.filter((x) => FLOW_RE.test(x.rel)).sort((a, b) => (a.rel < b.rel ? -1 : 1))) {
      const flow = readPinnedJson(dir, sha, e, `${rel}/${e.rel}`);
      for (const id of gateRendererIds(flow)) gateIds.add(id);
      // The product reads only `cinatra/oas.json`; an old file beside it is never read (agent-definition-order.ts).
      if (e.rel === "cinatra/oas.json") for (const id of schemaRendererIds(flow)) gateIds.add(id);
      const { steps, unreadable } = flowSteps(flow);
      if (steps.length) findings.extensionToolSteps[`${name} :: ${e.rel}`] = { count: steps.length, items: steps };
      if (unreadable.length) findings.unreadableSteps[`${name} :: ${e.rel}`] = { count: unreadable.length, items: unreadable };
    }
    const old = oldDefinitionFiles(entries);
    if (old.length) oldLayout.push(`${name}: move ${old.join(" and ")} to cinatra/oas.json`);
    if (isAgentPack(kind, entries)) {
      const files = nonContentFiles(entries);
      if (files.length) {
        findings.nonContentFiles[name] = { count: files.length, items: files };
        const sized = files.filter(isSizeBound);
        if (sized.length) {
          const { lines, digests: sums } = sizedFileItems(dir, sha, entries, sized, rel);
          findings[LINES_CLASS][name] = { count: sized.length, items: lines };
          findings[DIGEST_CLASS][name] = { count: sized.length, items: sums };
        }
      }
    }
    const declaredBy = `${name} (${rel}/package.json at the pinned commit ${sha})`;
    if (isRolePack(kind, entries)) {
      const ui = uiDependencyItems(pkg, `${rel}/package.json at the pinned commit ${sha}`);
      if (ui.length) findings.uiDependencies[name] = { count: ui.length, items: ui };
      const renderers = rendererComponentItems(pkg, declaredBy);
      if (renderers.length) findings.rendererComponents[name] = { count: renderers.length, items: renderers };
      const screens = jsxFileItems(entries);
      if (screens.length) findings.jsxFiles[name] = { count: screens.length, items: screens };
      const copies = primitiveCopyItems(entries);
      if (copies.length) findings.primitiveCopies[name] = { count: copies.length, items: copies };
    }
    // Read for every pinned pack, so a shape the product does not read fails closed in any kind; recorded for a pack that is no agent or artifact.
    const hitl = hitlDeclarationItems(pkg, declaredBy);
    if (hitl.length && isHitlFreePack(kind, entries)) findings.hitlDeclarations[name] = { count: hitl.length, items: hitl };
    const bound = stepRendererBindings(pkg, declaredBy);
    if (bound.length) stepBindings.push([name, bound]);
  }
  // After every flow is read: `asks` needs the gates of all pinned packs, and core's kinds that a field condition activates.
  for (const [name, bound] of stepBindings) findings.stepRendererComponents[name] = { count: bound.length, items: bound.map((b) => stepRendererItem(b, gateIds, activated)).sort() };
  return { findings, packCount: packs.length, oldLayout, activated };
}

/** The base guard; a resolving base holding neither the list nor this script is the introducing change. */
export function checkListAgainstBase({ repoRoot, headList, env = process.env }) {
  const result = compareFloorWithBase({ gate: GATE, envVar: FLOOR_BASE_VAR, floorPath: FLOOR_FILE, headFloor: headList, parse: parseList, grown: listGrowth, repoRoot, env });
  if (result.status !== "unreadable" || !result.ref) return result;
  const resolves = attempt(() => (execFileSync("git", ["rev-parse", "--verify", "--quiet", `${result.ref}^{commit}`], { cwd: repoRoot, stdio: "ignore" }), true), () => false);
  if (!resolves) return result;
  if (readFileAtBase(repoRoot, result.ref, FLOOR_FILE).ok || readFileAtBase(repoRoot, result.ref, GATE_FILE).ok) return result;
  return { status: "introducing", ok: true, ref: result.ref, lines: [`[${GATE}] floor base guard: the base "${result.ref}" holds neither ${FLOOR_FILE} nor ${GATE_FILE} — this change introduces the gate, and its list is the seed.`] };
}

const total = (map) => Object.values(map).reduce((n, e) => n + e.count, 0);
const totals = (f) => CLASSES.map((c) => `${total(f[c])} ${c} in ${Object.keys(f[c]).length} key(s)`).join(", ");
const NOTE = "Agent extension code gate (cinatra#4885): per key, the recorded items (a multiset); the head's items must be contained in them, " +
  "a gone item is stale (shrink with --write-baseline); `count` is information. " +
  "Class nonContentFileLines records `<file>: <lines>` per agent pack for the class 1 files under cinatra/ or src/: a file may not have more lines than recorded, and a smaller count is stale. " +
  "Class nonContentFileDigests records `<file>: sha256:<hex>` for the same files: a changed digest fails until it is accepted on purpose with --accept-digests \"<reason>\", which records the reason under `reasons`. See scripts/audit/extension-coupling-gates.md and the header of scripts/audit/agent-extension-code-gate.mjs.";

const RULE_TEXT = {
  uiDependencies: "an agent, skill or workflow extension depends on no UI package",
  rendererComponents: "an agent, skill or workflow extension declares no field renderer component",
  hitlDeclarations: "a skill, workflow or connector extension declares no HITL field renderer",
  stepRendererComponents: "an extension of any kind binds no agent step to a screen component: an agent step is drawn by core from the data the step emits; an artifact pack carries only views of artifacts",
  jsxFiles: "an agent, skill or workflow extension tracks no .tsx or .jsx file",
  nonContentFileLines: "a program file of an agent extension under cinatra/ or src/ does not grow: its line count is at most the recorded one; a file with no recorded count is new",
  primitiveCopies: "an agent, skill or workflow extension tracks no file under src/components/ui/",
  nonContentFileDigests: "a recorded program file of an agent extension under cinatra/ or src/ keeps its recorded content; a changed digest is accepted on purpose with --accept-digests \"<reason>\"; a file with no recorded digest is new",
};

const OLD_LAYOUT_NOTE = "a pinned pack holds an old definition file and no cinatra/oas.json; the product reports it and does not load it:";

export function main(argv = process.argv.slice(2), { repoRoot = process.cwd(), env = process.env, log = console.log, err = console.error } = {}) {
  const stop = (code, ...lines) => (lines.forEach((l) => err(l)), code);
  const floorPath = join(repoRoot, FLOOR_FILE);
  const present = existsSync(floorPath);
  let findings, packCount, oldLayout, activated, list;
  try {
    ({ findings, packCount, oldLayout, activated } = scan(repoRoot));
    list = present ? attempt(() => parseList(readFileSync(floorPath, "utf8")), fail(`${FLOOR_FILE} is not a readable list`)) : null;
  } catch (e) {
    return stop(2, `[${GATE}] scanner error: ${e?.message ?? e}`);
  }
  if (argv.includes("--report")) {
    log(`[${GATE}] ${packCount} pinned extension(s) scanned; ${totals(findings)}.`);
    log(`[${GATE}] kinds core activates by a field condition that holds without naming the binding (${HOST_KIND_TABLE_FILE}): ${[...activated].sort().join(", ") || "(none)"}.`);
    for (const cls of CLASSES) {
      log(`\n${cls}: ${total(findings[cls])}`);
      for (const k of Object.keys(findings[cls]).sort((a, b) => findings[cls][b].count - findings[cls][a].count || a.localeCompare(b))) {
        log(`  ${k}: ${findings[cls][k].count}`);
        for (const i of findings[cls][k].items) log(`    ${i}`);
      }
    }
    if (oldLayout.length) log([`\n${OLD_LAYOUT_NOTE}`, ...oldLayout.map((l) => `  ${l}`)].join("\n"));
    return 0;
  }
  if (oldLayout.length) return stop(1, `[${GATE}] FAIL — ${OLD_LAYOUT_NOTE}`, ...oldLayout.map((l) => `  ${l}`));
  const seed = argv.includes("--seed");
  const acceptAt = argv.indexOf("--accept-digests");
  const accept = acceptAt >= 0 ? argv[acceptAt + 1] : undefined;
  if (seed || acceptAt >= 0 || argv.includes("--write-baseline")) {
    const mode = seed ? "--seed" : acceptAt >= 0 ? "--accept-digests" : "--write-baseline";
    if (acceptAt >= 0 && !isPermitReason(accept)) return stop(1, `[${GATE}] REFUSING --accept-digests — give the reason as the next argument: a sentence of at least six words of three letters or more, four of them different, that says what changed in the files and why.`);
    if (seed && present) return stop(1, `[${GATE}] REFUSING --seed — ${FLOOR_FILE} exists; lower it with --write-baseline.`);
    if (!seed && !list) return stop(1, `[${GATE}] REFUSING ${mode} — ${FLOOR_FILE} is missing (only --seed writes a first list).`);
    const out = { note: NOTE };
    for (const cls of CLASSES) out[cls] = Object.fromEntries(Object.keys(findings[cls]).sort().map((k) => [k, findings[cls][k]]));
    // A reason stays next to an unchanged digest; --accept-digests puts its reason next to each recorded file whose digest changed.
    for (const [k, e] of Object.entries(out[DIGEST_CLASS])) {
      const [was, why, reasons] = [digests(list?.[DIGEST_CLASS], k), reasonsOf(list?.[DIGEST_CLASS], k), {}];
      for (const [rel, d] of digests(out[DIGEST_CLASS], k)) {
        if (was.get(rel) === d && hasOwn(why, rel)) reasons[rel] = why[rel];
        else if (was.has(rel) && was.get(rel) !== d && accept !== undefined) reasons[rel] = accept;
      }
      if (Object.keys(reasons).length) out[DIGEST_CLASS][k] = { ...e, reasons };
    }
    const grew = list ? listGrowth(list, out) : [];
    if (grew.length) return stop(1, `[${GATE}] REFUSING ${mode} — the list only shrinks:`, ...grew.map((g) => `  + ${g}`));
    writeFileSync(floorPath, JSON.stringify(out, null, 2) + "\n");
    log(`[${GATE}] wrote ${FLOOR_FILE}: ${totals(findings)}.`);
    return 0;
  }
  if (!list) return stop(1, `[${GATE}] FAIL — ${FLOOR_FILE} is missing. Run with --seed once (the introducing change).`);
  let failed = !reportFloorGuard(checkListAgainstBase({ repoRoot, headList: list, env }), { log, error: err });
  const diff = diffWithList(findings, list);
  for (const cls of CLASSES) {
    const { fresh, stale } = diff[cls];
    if (fresh.length) err(`[${GATE}] FAIL — [${cls}] items the list does not hold (${RULE_TEXT[cls] ?? "an agent extension ships no program code"}):`);
    for (const p of fresh) err(`  + ${p}`);
    if (stale.length) err(`[${GATE}] FAIL — [${cls}] recorded items that are gone (shrink the list: --write-baseline):`);
    for (const p of stale) err(`  - ${p}`);
    failed ||= fresh.length + stale.length > 0;
  }
  if (diff[DIGEST_CLASS].fresh.some((p) => p.includes(": the content changed: "))) err(`[${GATE}] A recorded file whose content changed (a pin advance that edits it) is accepted on purpose, in the change that moves the lock: node ${GATE_FILE} --accept-digests "<what changed in the file and why>".`);
  if (failed) return stop(1, `[${GATE}] Fix: move the work into a skill extension (kind skill, declared as a dependency), into core's generic machinery or into a connector; a HITL screen is a cinatra.fieldRenderers declaration core draws. See scripts/audit/extension-coupling-gates.md.`);
  log(`[${GATE}] OK — ${packCount} pinned extensions; recorded: ${totals(findings)}.`);
  return 0;
}

if (process.argv[1]?.endsWith("agent-extension-code-gate.mjs")) process.exitCode = main();
