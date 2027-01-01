#!/usr/bin/env node
// CI gate: THE CORE/EXTENSION BORDER.
//
// THE RULE THIS GATE ENFORCES: the border between the core and the extensions
// is strictly upheld. A pack's knowledge — its tables, its type ids, its flow,
// its name — does not live in the host, and the host's knowledge does not live
// in a pack. Exactly four crossings are legitimate:
//
//   (1) the lock re-pin written by the update-{required,dev}-extension-lock
//       scripts;
//   (2) the materializer's generated maps (config/build-config.manifest.json ->
//       the generated tsconfig paths, src/lib/generated/*);
//   (3) the display map resolving a DECLARED type to a DECLARED renderer slot;
//   (4) a passthrough tool admitted by name whose scope is the caller's own
//       declared dependency or declared table.
//
// Everything else is a crossing, and this gate names it with file, line and the
// contract sentence it breaks. See docs/internals/contracts/core-extension-border.md.
//
// SCOPE: PRODUCT code only, under src/ and packages/. Tests, mocks, fixtures,
// generated maps, type declarations and test-runner configs are excluded — a
// pack name in a test fixture is the fixture doing its job, and a pack name in
// a generated map is crossing (2). The materialized extensions/ tree is never
// scanned for crossings: it is a pack's own source, checked out read-only at a
// committed pin (scripts/ci/sync-dev-extensions.mjs), not host code. Two readings
// read it as input: the manifest of each locked package (declared type ids and
// step kinds, below), and the code files of each locked package for the outside
// hosts it names (`vendor-short-name-in-core-name`, cinatra#5357).
//
// DECLARED TYPE IDS (cinatra#4531, rule `pack-type-id-in-core`): besides the text reading of type
// ids under a lock-derived namespace, the rule reads the object type ids the pinned extensions
// declare in their manifests (`cinatra.artifact.objectTypes[].type`, loadDeclaredTypeIds), so it
// holds for an extension of any package name and any namespace. A whole string token of core
// product code (a string literal, a template literal without a substitution, JSX text) whose value
// equals a declared id is a finding; an id the text reading already reads is left to it, so a place
// is reported once. THE NAMESPACE READING: a whole token of the same kinds whose value is an object
// type id `@scope/name:local` by the product's canonical grammar (TYPE_ID_GRAMMAR_RE: letters, digits,
// `_` and `-` in each part) under a namespace in which a pinned extension declares at least one id
// is a finding too, also when that exact id is not declared, so core cannot
// spell a new or retired id of an extension's namespace; a namespace no extension declares ids in is
// not read. A locked package without a readable manifest fails closed. Stated limits: JSON, the
// literal spans of a template with a substitution and regular expressions are not read for declared
// ids or namespaces (main holds none in them today), and an id is matched whole, never as a part of
// a longer text. Like every reading of this gate, these readings skip the SKIP_DIRS folders (build/,
// coverage/, __stubs__/, __snapshots__/ among them, wherever they stand under src/ and packages/),
// and like the other literal readings they skip declaration files and the module names of
// isTestOrToolingName and FIXTURE_OR_TEST_HELPER_MODULE_RE (fixtures, conformance-fixtures, testing,
// *.fixture.*, *.mock.*, vitest.*, vite.config.*, playwright.config.*); no product file stands in them today.
//
// UNUSED STEP KINDS (rule `unused-step-kind`): walkProductFiles under src/ and packages/ reads
// .ts, .tsx, .mts, .cts, .js, .jsx, .mjs and .cjs, with the SKIP_DIRS, GENERATED_PATHS,
// FIXTURE_PATHS and isProductFile exclusions. At any depth scanStepScreenKindTables reads the
// object literal keys of variables whose identifiers end in KIND_TABLE or KindTable (excluding
// for-in and for-of bindings), including shorthand and computed keys resolved by kindTableEntries.
// Unreadable entries still fail under pack-step-kind-in-core.
// Each key must equal a string at cinatra.fieldRenderers[].kind in
// extensions/<scope without @>/<name>/package.json for some packages[].packageName in either
// cinatra-required-extensions.lock.json or cinatra-dev-extensions.lock.json. Missing or unreadable
// pinned manifests fail closed. Direct registrations, later writes, aliases, flow files and
// runtime-only installations do not enter this comparison.
// The ledger records one kind (cinatra#5849): wayflow-setup-form, which agents installed at
// runtime declare to identify setup forms.
//
// HOST PORTS AND SERVICES: unbounded-port-member checks the ports of register(ctx)
// for a free name paired with an untyped value. unbounded-host-service-member
// and unbounded-injected-service-member check SDK service declarations (cinatra#7329).
// unbounded-host-service-object-member checks object parameters and returned services (cinatra#7627).
//
// SINGLE-FAMILY STEP KINDS (cinatra#5364, rule `single-family-step-kind-in-core`): a kind of a
// step-screen kind table that carries no pack word but that only one extension family uses, read
// from the pinned manifests (singleFamilyStepKinds: the bindings of `cinatra.fieldRenderers` and the
// packages a manifest names). Its key is the file and the kind; the users are named in the
// message only, so they may shrink freely. Stated limits: a kind no pinned extension uses is not read here, and a
// family is seen only through what its manifests name.
//
// JSON (cinatra#4531, stage 4, rule `pack-slug-in-core-json`): core's own `.json` files in the
// same directories with the same directory exclusions (so the generated inventories under
// GENERATED_PATHS, src/lib/authz/__generated__ and src/lib/object-history/__generated__, and the
// design fixture tree are not read), minus test, spec, mock, story and fixture files by name. Every string value
// and every object key is read after `JSON.parse` (a tsconfig/jsconfig through TypeScript's config
// reader), never by text match; a file that does not parse is a finding ("form not read yet"). No
// lockfile stands in these directories: the two extension locks and pnpm-lock.yaml are at the
// repository root, outside this stage's scan (stage 5 below reads the root files). Stated limits: a
// JSON file outside src/ and packages/ (imported or not), a number or boolean, and a key written twice in one
// object (only the last is read) are not read.
//
// ROOT JSON (cinatra#4531, stage 5, rule `pack-slug-in-core-root-json`): core's own `.json` files
// that are DIRECT children of the repository root, read with the same reading (scanPackLeafJson)
// and the same name filter (isProductJsonFile). The set read is the directory listing at run time
// minus the exact file names in ROOT_JSON_EXCLUDED_FILES, so a new root JSON file is read by
// default. Not read, by exact name: the two extension locks (their job is to name packs; crossing
// (1)) and design-select.json (the untracked plan scripts/ci/design-select.mjs writes in CI). Not
// read, by exact JSON Pointer (ROOT_JSON_EXCLUDED_POINTERS): package.json's /cinatra/extensions,
// /cinatra/systemExtensions and /cinatra/devExtensions (the declared pack lists the locks follow)
// and tsconfig.json's /compilerOptions/paths (the region scripts/config/generate-build-config.mjs
// writes from config/build-config.manifest.json; crossing (2)); the rest of both files is read. A
// root file that does not parse is a finding ("form not read yet"); so is a `.json` file with
// comments other than a tsconfig/jsconfig. Stated limits: a symlinked root file, a `.jsonc` or
// `.json5` file, and deliberate evasion (a leaf joined to other characters, a slug built from
// pieces, a pack named inside an excluded pointer or an excluded file) are not read. Next stage:
// JSON in other root directories (config/ is read by stage 6 below; scripts/, .github/ and the rest).
//
// CONFIG JSON (cinatra#4531, stage 6, rule `pack-slug-in-core-config-json`): core's own `.json` files
// under the root directory config/, at any depth, read with the same reading (scanPackLeafJson,
// unchanged), the same name filter (isProductJsonFile) and the same directory walk (walkProductFiles,
// so SKIP_DIRS holds there too). The set read is the walk at run time minus the exact repo-relative
// paths in CONFIG_JSON_EXCLUDED_FILES, so a new JSON file under config/ is read by default, and so is a
// file of an excluded file's base name in another directory. Not read, by exact path:
// config/build-config.manifest.json, the hand-kept input of scripts/config/generate-build-config.mjs:
// its lists name packs for the generator (crossing (2)) and its comment and annotation fields may name
// packs; it is read by `pack-slug-in-core-manifest-json` (cinatra#5360, stage 2, below). A config/
// file that does not parse is a finding ("form not read yet"). Stated limits: a symlinked file or
// directory, a `.jsonc` or `.json5` file, and deliberate evasion (a leaf joined to other characters, a
// slug built from pieces, a pack named inside the excluded file) are not read. Next stage: JSON in the
// other root directories that hold tracked `.json` files today: scripts/ (145), migrations/ (86),
// tests/ (41), public/ (15), .github/ (7), docker/ (7).
//
// SHORT NAME SETS (cinatra#5356, stage 1, rule `pack-short-name-set-in-core`): the short name of an
// extension is its package leaf without the kind suffix (`quill` of `@scope/quill-connector`), derived
// from the locks, and every name its manifest declares for itself (cinatra#5490, MANIFEST_NAME_FIELDS:
// `cinatra.slug`, `cinatra.llmProvider.provider`, `cinatra.widgetStream.agentSlug`, read from the
// extension tree; an unreadable manifest fails the check); a short name carried only by artifact packs is not read (it names a kind of content,
// which core may name too). A closed set in a product source file whose string members are EXACTLY the
// short names of two or more packs is a finding, once per set: the elements of an array literal (also
// inside `new Set([...])` and `z.enum([...])`), the members of a union type (flattened through
// parentheses and nested unions), the `case` labels of one switch, the compared strings of one
// condition (the outermost expression built from `&&`, `||`, `!`, wrappers and parentheses; any other
// operand is a border and is read as if it stood alone), and the
// keys of an object literal (property, shorthand, method, getter, setter; an identifier, a string or a
// bracketed string). Every member is read after unwrap (parentheses, `as`, `as const`, `satisfies`,
// `<T>`, `!`), so an equivalent spelling gives the same finding. An object or array literal that is an
// assignment target is a pattern and is not read. Stated limits: a single comparison, a set with one
// short name, a bracketed key that is not a string (`[key]`), comparisons in separate statements (an
// if/else-if chain, two `if`s), a ternary, a call argument (`list.includes("quill")`), a set built by
// spreads or conditional spreads, and a short name joined to other text are not read; two short names
// that are everyday words in one set are read. An entry-tuple table (`new Map([["quill", a], ...])`),
// a tuple type, object type keys and enum members are not read either: no place in core holds two
// short names in them, or in conditional spreads, today. Next stage: a single short name in a
// decision position once a property separates a vendor from an everyday word without a word list.
//
// VENDOR NAMES (cinatra#5357, stage 1, rule `vendor-short-name-in-core-name`): a file, folder or
// route name that core defines and that carries the short name of a pinned extension whose own code
// names an outside host carrying that short name. The vendor set is derived from the extensions,
// never listed in core; what is read, the stated limits and the next stage are in the contract
// doc's section of the same name. Stage 2 (rules `vendor-short-name-in-core-table` and
// `vendor-short-name-in-core-job`) reads, with the same vendor set and comparison, the table names
// core declares through drizzle and the background job names and job ids of JOB_NAMES_FILE. Stage 3
// (rule `vendor-short-name-in-core-export`) reads the names core's code files export.
//
// PAGE IMPORTS (cinatra#5361, rules `core-page-imports-vendor-named-module` and
// `core-page-imports-vendor-named-package-export`): a route entry file that imports a module the
// vendor-name rule reports. Stage 1 reads relative and tsconfig-aliased specifiers. Stage 2 reads a
// bare specifier of a workspace package with an `exports` map, in the two export forms the workspace
// packages use today (an exact key with a string target or a one-level conditions object of
// strings); an import through any other form is not judged.
// Stage 2 is a rule of its own because a rule on main only shrinks: a later stage of the same property is seeded once
// with what it finds. Each specifier takes one road, so an import is reported once. Stage 3 (rule
// `core-app-file-imports-vendor-named-module`) reads, the same way, the product code files under
// src/app that are no route entry file. See the contract doc's sections of the same names.
//
// OUTSIDE THE ROOTS (cinatra#5360, stage 1, rule `pack-identity-outside-product-roots`): the
// identity readings, unchanged, over the files outside src/ and packages/ that the build, the boot
// and the migration runner load: the code files (SOURCE_EXTENSIONS) that are direct children of the
// root (rootCodeFiles: next.config.ts, vitest.config.ts and every other one, a new one by default;
// declaration, test and spec files are not read), the code files under migrations/core/ at any
// depth, and the JSON files under docker/ at any depth (SKIP_DIRS holds, so docker/wayflow/tests is
// not read). A code file takes the text reading (table names, type ids, full package names), the
// declared type id reading and the leaf reading; a JSON file takes the JSON leaf reading. A finding's
// detail starts with the reading's own rule id. JSON under config/ is stage 6's. Stated limits: the
// same as those readings'; JSON under migrations/ (manifest.d: stage 2 below) and SQL files are not read
// (the two SQL files are the frozen legacy entries 0001 and 0002; every new migration is a module under
// migrations/core/, which is read); the migration reading reports the names of extensions the lock
// files pin (and the recorded list's). Names no lock pins are not read: decided on cinatra#5360, no rule
// is built, because the only such names in core are core's own identities, declared data, history and
// dead strings, and telling them apart would need a hand-kept list in the check. YAML is stage 3's;
// package.json is read by stage 5 except its three declared lists; short names without a kind suffix
// are cinatra#5356's.
//
// TWO HAND-WRITTEN MANIFESTS (cinatra#5360, stage 2, rule `pack-slug-in-core-manifest-json`): the JSON
// leaf reading (stage 4's tokens and leaves) over config/build-config.manifest.json (the input of
// scripts/config/generate-build-config.mjs; nothing generates it) and the `.json` files that are direct
// children of migrations/manifest.d (the ledger fragments migrations/manifest-reader.mjs reads). Not
// read, as comments no reader acts on: the manifest's top-level `//` and the `comment` member of a
// `next*Packages` item, and a fragment's `summary`. In the key an array index is `[]` and a repeat at
// the same place is an occurrence, so an inserted line moves no key. Stated limits: the frozen
// migrations/manifest.json, a subfolder or non-JSON file of manifest.d, numbers, booleans, a leaf joined
// to other characters, and comment places are not read. As in every leaf rule, a type id's package part
// is a leaf (`@scope/<leaf>:x`, split at `:`) and is reported; the type id readings themselves
// (`pack-type-id-in-core`: declared ids and namespaces) do not run on these files. Next stage: names
// no lock pins.
//
// YAML (cinatra#5360, stage 3, rule `pack-slug-in-core-yaml`): the leaf reading over every regular file
// named `*.yml` or `*.yaml` directly at the repository root except pnpm-lock.yaml (pnpm writes it from
// package.json and pnpm-workspace.yaml), and every such file anywhere under docker/ (only a node_modules
// folder is not walked); no file name is left out. That is the set the gates workflow's filter lines
// `*.{yml,yaml}` (root only) and `docker/**/*.{yml,yaml}` match; readFilesOutsideProductRoots is the list
// its test holds against the filter. Every document is parsed by the `yaml` package (a root
// devDependency the gates job installs) and read on its node tree: each string scalar and scalar map key
// where it is written. An alias is a reference to the node read at its anchor, so it is never expanded
// and a name in an anchored node has one place, the anchor's; a merge key `<<` adds no place. The key is
// stage 2's (`[]` for an array index, repeats as occurrences). A `#` comment is no node and is never
// read; a file the parser reports an error for is a finding. No finding today. package.json needs no
// new reading: stage 5 reads it all except the three declared lists the lock tests hold equal to the
// locks. Stated limits: YAML outside the root and docker/ (.github/, scripts/, tests folders elsewhere)
// is not read, nor a symbolic link, numbers, booleans, a leaf joined to other characters or built from
// pieces, or a short name without a kind suffix (cinatra#5356). YAML under .github/ (CI, not the build,
// the boot or the deployment) and scripts/ (tooling) is a stated limit.
//
// BUILD AND BOOT TEXT (cinatra#5360, stage 4, rule `pack-slug-in-core-build-text`): every regular file
// named `Dockerfile`, `Dockerfile.*` (`Dockerfile.` included) or `.dockerignore` directly at the root or
// anywhere under docker/, every regular `*.py` file anywhere under docker/ (the wayflow image's tests
// included: its Dockerfile copies tests/ into the image), and the root `Makefile`; no folder under
// docker/ is skipped, node_modules included (buildTextFiles). These kinds have no parser here and are
// read whole, comments included; nothing of their syntax is interpreted (the JSON and YAML stages skip
// comments because a real parser drops them). The names looked for are exactly the package names the
// two lock files pin, read by the rule's own reader (buildTextLockNames) from
// cinatra-required-extensions.lock.json and cinatra-dev-extensions.lock.json: no filter (not by kind
// suffix, not by workspace package) and nothing added from the recorded list, so a retired package
// that only a ledger key names is not looked for, and neither is any name no lock pins. A finding is
// an occurrence of one of them as the lock declares it, `@<scope>/<name>`, or the same without its `@`
// (`<scope>/<name>`, the form of a path `extensions/<scope>/<name>`), as a literal string whose
// neighbours on both sides are no letter, digit, `.`, `_` or `-`. The key is the package name with an
// occurrence number in file order. The gates workflow's path filter names these files (its test holds
// buildTextFiles against the filter lines both ways). Stated limits: a bare name without its scope (62 places in these files today, mostly fixture
// ids in docker/wayflow/tests) is not read; the PHP under docker/wordpress and docker/drupal (plugins and
// seed content of the development WordPress and Drupal sites, not core's build or boot), shell scripts,
// .env.example (an example the build does not load), patches/ (a patch of a third-party package), SQL
// migration bodies, code under scripts/ (measured: 63 findings of the root code reading in 11 of 273
// files, most of them the gates' own rule and carve-out data, such as conformance-rules.mjs and
// extension-suite-gate.mjs) and symbolic links are not read.
//
// TOOL-NAME SETS (cinatra#5364, rule `pack-named-tool-name-set`): a set named
// `*TOOL_NAMES`/`*ToolNames` whose value is `new Set([...])` or an array literal is read by the parser. The same word
// rules decide; the contract doc's sections of `pack-named-core-tool` and `pack-named-passthrough` state the limits.
//
// REVERSED SLUGS AND HAND CATALOG READERS (cinatra#5364, rules `pack-slug-reversed-in-core` and
// `hand-catalog-reader-in-core`): a pinned connector's reversed slug `connector-<stem>` in the stage 1
// positions of `pack-slug-in-core`, and a core module that reads the hand catalog of connectors
// (packages/connectors-catalog) through a value import or re-export, or a literal `import()` or
// `require()` call. Catalog readers have one entry per file keyed by the file alone.
//
// RETIRED WORD RULES (cinatra#5060): the five `registry-word-in-core*` rules matched host job
// names, capability ids, capability id arguments and capability constants against a list of border
// words. An extension may have any name, so a list of words cannot be the border; the rules and their
// ledger entries are removed. They stand in RETIRED_RULES, so a base ledger that still ratchets them
// does not fail the append-only rule check below.
//
// CORE'S OWN TOOLS (cinatra#5354, stage 1, rule `pack-named-core-tool`): a tool that core registers
// itself under a name that STARTS with two or more leading words of one pinned package's name
// (packNameTokens) is a finding, one per name and file. The candidates are the core rows of the authz
// inventory (AUTHZ_INVENTORY_FILE) on the `mcp` road; a row counts only when the syntax tree of its
// file holds a call `server.registerTool("<name>", ...)` with that name (serverRegisterToolCalls).
// See the border document.
//
// FLOW SHAPE VALUES (cinatra#5354, rule `pack-flow-shape-in-core`): a whole string token of core
// product code that equals a shape value (`data.input._shape`, `data.result_shape` of a passthrough
// ApiNode) that only one extension family's flow files (`cinatra/oas.json`) name. The values are
// derived from the pinned flows; see the border document.
//
// CORE'S TOOL TABLES (cinatra#5354, rule `pack-named-core-tool-table`): the same pack-name rule on
// every key of a tool table that core's own registration loops read (registeredToolTables: a table
// looked up as `T[name]` beside a `server.registerTool(name, ...)` call), read from the table with the
// TypeScript parser, not from the authz inventory. See the border document.
//
// PACK-NAMED VALUES (cinatra#4866, rule `pack-named-value-in-core`): a whole text, a template or an
// object key of core that starts with the complete short name (two or more words) of a pinned agent,
// artifact or skill package and goes on with `_` or `-`, such as a job, tool or alias name. See the
// border document.
//
// BRAND ICON IMPORTS (cinatra#4517, rule `brand-icon-import-in-core`): a vendor mark that core
// imports from a brand icon package (scripts/ci/lib/brand-icon-packages.mjs), one entry per file and
// icon. A generic icon of a package that also holds brands is no finding. See the border document.
// In react-icons/lia, which draws Font Awesome again, the names of Font Awesome's brands are marks too.
//
// EXTENSION PICTURE TABLES (cinatra#7997, rule `extension-picture-table-in-core`): a row of a table in
// core that gives a pinned extension, under any of its own names, a picture. See the border document.
//
// CONNECTOR ADDRESSES (cinatra#7772, rule `connector-short-name-in-core-address`): a name that the
// manifest of a connector declares, as a whole path segment or query value of a string or template
// in core that starts with one slash. See the border document for the forms it reads.
//
// DECLARED PROVIDER NAMES (cinatra#4517, rule `vendor-provider-name-in-core`): every vendor
// short-name reading (decisions, lookups, `.includes` arguments, object keys, types, file, table, job
// and export names) also reads the provider names a pinned manifest declares as
// `cinatra.llmProvider.provider` (deriveProviderShortNames), and reads them at a tag operand too
// (`providerKind === "<provider>"`). This rule only reads provider names declared by pinned packages.
//
// CONNECTION KEYS (cinatra#7325, rule `vendor-connection-key-name-in-core`): read pinned non-artifact
// connection keys outside core package prefixes. Keep shared names with their existing readings.
//
// OUTSIDE SYSTEMS (cinatra#7560, rule `vendor-outside-system-name-in-core`): read the name a pinned
// non-artifact package declares in `cinatra.outsideSystem`, when it is one lower-case word, wherever a
// connection key is read. A name marked as an ordinary word is read as a whole string literal only.
//
// TYPE UNIONS (cinatra#7326): read the string members of every type union.
//
// THREE MORE POSITIONS (cinatra#7326, stage 1): SDK members, host service ids and package
// folders each keep their own rule and one matching name. Each file records a member once
// per owner and an id once.
//
// MODULE CONSTANTS (cinatra#7326): read top-level constant names and plain string values.
//
// LOCAL FUNCTIONS (cinatra#7326): read the names of functions that a file does not export.
//
// PERMITTED VALUES (cinatra#7326): read the strings a schema or a top-level constant list permits.
//
// CALL ARGUMENTS (cinatra#7326): read the plain strings core hands to a call.
//
// IMPORTS (cinatra#7326): the TypeScript compiler says which file an import names.
//
// COMMENTS ARE NOT CODE. Text scans use maskComments to preserve line numbers.
// Syntax readings visit the parsed nodes directly.
//
// THE BASELINE (scripts/ci/core-extension-border-baseline.json) is SHRINK-ONLY. It
// records the crossings that stood on main the day this gate landed, each with
// the file, the rule and a one-line reason. It carries no wildcard: an entry
// names one file and one detail. A finding outside it fails immediately, and a
// baselined pack-shaped core module that GROWS — a new file in a baselined
// directory, or a recorded file above its recorded line count — fails too,
// because the key of a growth finding can never match a recorded key. An entry
// whose crossing is gone is STALE and fails, as in the sibling gates, until
// --write-baseline shrinks the ratchet.
//
// THE BASE GUARD (cinatra#3831): the ledger of the checkout is compared with
// the copy on the base branch, entry by entry and count by count, through the
// shared guard scripts/audit/lib/floor-base-guard.mjs. A new entry, a new
// recorded file or a raised count fails. The base is CORE_EXTENSION_BORDER_BASE
// when set, else the pull request's base branch; a base that cannot be read
// fails closed with a line that names the reason. The ledger's `rules` list
// names the rules it ratchets: a rule the base's list lacks is seeded once in
// the pull request that adds it (cinatra#4852); a listed rule never gains an
// entry, and every rule the base ratchets must still be known at the head (the
// rule set is append-only, so a rename cannot reset a floor). A base ledger without the list ratchets every rule its base copy of
// this script knows (zero-entry rules too); that copy unread fails closed.
// A SET THAT LOST A MEMBER (cinatra#6513): an entry of a set rule (SET_ENTRY_RULES) records the names
// of one closed set, `FILE::NAME, NAME (POSITION)`. When a member leaves the set its key changes.
// Such a key is a shrink, not a new entry, when a base entry of the same rule, file and position is
// gone at the head and its names are a strict superset of the new key's names. Each base entry
// covers at most one new key, so a set split in two still grows. A set that gains a name, or a new
// set beside one that stays, is a new entry as before. Stated limit: the key holds no line, so the
// set read as the shrink may be another set of the same file and position (as for every key here).
//
// Usage:
//   node scripts/ci/core-extension-border-gate.mjs                  # check (exit 1 on any finding outside the baseline, a stale entry or a grown ledger)
//   node scripts/ci/core-extension-border-gate.mjs --report         # print every finding, baselined ones included
//   node scripts/ci/core-extension-border-gate.mjs --write-baseline # regenerate, carrying every existing reason forward
//   CORE_EXTENSION_BORDER_BASE=<ref> node scripts/ci/core-extension-border-gate.mjs  # also fail if the ledger GREW vs <ref>

import { readFileSync, writeFileSync, readdirSync, existsSync, statSync, realpathSync, lstatSync } from "node:fs";
import { dirname, join, relative, sep, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import typescript from "typescript";
// The parser is bound ONCE to a plain const. Under vitest the module runner rewrites each read of an imported
// binding into an accessor read on its module object; read as `ts.<name>` at each of the scan's millions of node visits,
// it more than doubled a full scan of the tree (about 22 s on node, about 49 s in vitest) and pushed the
// test file's ledger cases past their limit. The same object is read either way; on node nothing changes.
const ts = typescript;
import { compareFloorWithBase, readFileAtBase, reportFloorGuard } from "../audit/lib/floor-base-guard.mjs";
import { readArtifactClaimIds } from "../audit/extension-produces-deps-gate.mjs";
import { Modules } from "../audit/connector-artifact-road-gate.mjs";
import { appDirWalk, appEntryReading } from "../audit/lib/app-entry-file.mjs";
import { CLAIMED_OBJECT_TYPE_ID_RE } from "../extensions/artifact-objecttypes-claims.mjs";
import { isModuleLoaderCall, moduleLoaderCalls } from "./lib/module-loader-calls.mjs";
import { jsonLeafOccurrences, jsonPointer, KIND_SUFFIX_RE, leafParts, packLeafNames, PATH_PART_SEPARATORS } from "./lib/pack-leaf-reading.mjs";
import { NESTING_KEYS } from "../../packages/extensions/check/src/agent-flow.mjs";
import { collectPassthroughSteps } from "./lib/passthrough-steps.mjs";
import { brandIconSource, installedFontAwesomeBrands } from "./lib/brand-icon-packages.mjs";
import { connectorDeclaredNames, scanAddressShortNames } from "./lib/address-short-names.mjs";
import { scanRoleNames } from "./lib/role-names.mjs";
import { rawSqlColumnsAndIndexes } from "./lib/raw-sql-column-names.mjs";
import { rawSqlTables } from "./lib/raw-sql-table-names.mjs";
import { isPathData } from "./lib/svg-path-data.mjs";
import { Document, LineCounter, isAlias, isMap, isScalar, isSeq, parse as parseYaml, parseAllDocuments } from "yaml";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = join(__dirname, "..", "..");
const DEFAULT_BASELINE = join(DEFAULT_REPO_ROOT, "scripts", "ci", "core-extension-border-baseline.json");

/** The variable a workflow names the base reference in (cinatra#3831). */
export const FLOOR_BASE_VAR = "CORE_EXTENSION_BORDER_BASE";

/** The ledger, repo-relative, as the base guard reads it at the base. */
export const FLOOR_FILE = "scripts/ci/core-extension-border-baseline.json";

/** Where the ledger stood before it moved beside its script. A base commit that
 *  predates the move holds it here; the base guard reads this path when the
 *  base has none at FLOOR_FILE, so the move itself is still compared. */
export const LEGACY_FLOOR_FILE = "config/core-extension-border-baseline.json";
/** This script, repo-relative: its base copy names the rules a pre-`rules` base ledger ratchets. */
export const GATE_FILE = "scripts/ci/core-extension-border-gate.mjs";

/** The roots that hold host product code. The materialized `extensions/` tree
 *  is deliberately absent. */
export const PRODUCT_ROOTS = ["src", "packages"];

export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"]);

/** Directories that are not product code. The materializer's own generated map
 *  directory is crossing (2) and is skipped by PATH (see GENERATED_PATHS), not
 *  by bare directory name — a directory merely NAMED `generated` anywhere else
 *  is ordinary product code and is scanned. */
export const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  "dist",
  "build",
  "coverage",
  "__tests__",
  "tests",
  "__stubs__",
  "__mocks__",
  "__fixtures__",
  "__snapshots__",
]);

/** The host's own reserved namespace. `@cinatra-ai/host:*` is a HOST
 *  capability sentinel, not a pack id — the host naming itself is not a
 *  crossing. */
export const HOST_RESERVED_PACKAGE = "@cinatra-ai/host";

/** The materializer-owned generated maps — crossing (2) — and the generated inventories that
 *  record source files by path, extension files included, written by their own build scripts
 *  (scripts/build-authz-inventory.mjs, scripts/build-write-surface-inventory.mjs; cinatra#4531).
 *  Skipped by exact path so no other directory can shelter under the name. */
export const GENERATED_PATHS = new Set(["src/lib/generated", "src/lib/authz/__generated__", "src/lib/object-history/__generated__"]);

/** The design fixture tree (cinatra#4531): the routes and seeded kits the design conformance
 *  suite renders. They are fixtures, out of the scan like every fixture, skipped by exact path. */
export const FIXTURE_PATHS = new Set(["src/app/design-fixtures"]);

/** The file names no reading takes, whatever the extension: tests, specs, mocks, fixtures, stories and
 *  configuration for Vitest, Vite and Playwright. One predicate keeps the list together. */
export function isTestOrToolingName(name) {
  if (/\.(test|spec|mock)\./.test(name)) return true;
  if (/\.fixture\./.test(name) || /\.stories\./.test(name)) return true;
  return /^(?:vitest|vite\.config|playwright\.config)\./.test(name);
}

export function isProductFile(name) {
  if (isTestOrToolingName(name)) return false;
  if (name.endsWith(".d.ts")) return false;
  const dot = name.lastIndexOf(".");
  return dot >= 0 && SOURCE_EXTENSIONS.has(name.slice(dot));
}

/** `pack-slug-in-core-json` (cinatra#4531, stage 4): a JSON file of core's own, by name: it ends
 *  `.json` and is not a test, spec, mock, story or fixture file (the name exclusions of isProductFile and of
 *  FIXTURE_OR_TEST_HELPER_MODULE_RE). */
export function isProductJsonFile(name) {
  if (!name.endsWith(".json")) return false;
  if (isTestOrToolingName(name)) return false;
  // The fixture and test helper names the leaf rules leave out (FIXTURE_OR_TEST_HELPER_MODULE_RE), as JSON.
  if (/^(?:fixtures|conformance-fixtures|testing)\.json$/.test(name)) return false;
  return true;
}

/** Walk one directory for product source files (absolute paths). `accept` decides a file by its
 *  name (isProductFile by default; isProductJsonFile for the JSON reading of stage 4). */
export function walkProductFiles(dir, acc = [], repoRoot = null, accept = isProductFile) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const relDir = repoRoot ? relative(repoRoot, full).split(sep).join("/") : null;
      if (relDir && (GENERATED_PATHS.has(relDir) || FIXTURE_PATHS.has(relDir))) continue;
      walkProductFiles(full, acc, repoRoot, accept);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!accept(entry.name)) continue;
    acc.push(full);
  }
  return acc;
}

/** The comment ranges of `text` as the TypeScript parser reads the file (cinatra#5360): the file is
 *  parsed with the script kind of its extension (scriptKindOf: JSX for .tsx and .jsx), and for every
 *  token of the syntax tree (Node.getChildren, which the parser builds with its own template and
 *  regular expression re-scanning) the trivia before it is read at `token.pos`:
 *  `ts.getTrailingCommentRanges` gives its comments up to the first line break (those that close the
 *  line of the token before), `ts.getLeadingCommentRanges` the comments after it. The end-of-file
 *  token gives the comments after the last token. So a comment
 *  inside a template's `${ }`, between JSX attributes or after a regular expression that holds `//` is
 *  found, and a `//` inside a string, a template or a regular expression is not a comment. JsxText is
 *  no trivia (`<p>// x</p>` is text), so its position is not read; the comment nodes of JSDoc are
 *  not walked (they lie inside a comment). The parser is error-tolerant: a file with parse
 *  diagnostics still gives its tree and its comments, and those are masked; no other path is taken. */
let lastParsed = { file: null, text: null, sf: null };

/** One parse of a file (no parent pointers) for the comment reading and the literal rules; the last
 *  file's tree is kept, so the readings of one file share one parse. */
export function parseSource(file, text) {
  if (lastParsed.file !== file || lastParsed.text !== text) {
    lastParsed = { file, text, sf: ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(file)) };
  }
  return lastParsed.sf;
}

function commentRanges(text, file) {
  const sf = parseSource(file, text);
  const ranges = new Map();
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.JsxText) return;
      for (const r of ts.getTrailingCommentRanges(text, node.pos) ?? []) ranges.set(r.pos, r.end);
      for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? []) ranges.set(r.pos, r.end);
      return;
    }
    for (const child of children) visit(child);
  };
  visit(sf);
  return ranges;
}

let lastMasked = { text: null, file: null, out: null };

/** Replace every comment with spaces, keeping newlines (so line numbers and offsets are unchanged).
 *  The comments are found by the TypeScript parser (commentRanges), never by a hand-made reader.
 *  `file` names the file only for its extension (the script kind); without it the text is read as
 *  TypeScript. */
export function maskComments(text, file = "file.ts") {
  if (lastMasked.text === text && lastMasked.file === file) return lastMasked.out;
  const chars = text.split("");
  for (const [pos, end] of commentRanges(text, file)) {
    for (let k = pos; k < end; k += 1) if (chars[k] !== "\n") chars[k] = " ";
  }
  const out = chars.join("");
  lastMasked = { text, file, out };
  return out;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

function finding(rule, file, line, detail, message) {
  return { rule, file, line, detail, message };
}

/** `${rule}::${file}::${detail}` — stable across line moves, so a baselined
 *  crossing that merely shifts down the file stays baselined. */
export function keyOf(f) {
  return `${f.rule}::${f.file}::${f.detail}`;
}

const TABLE_LITERAL_RE = /ext_cinatra_ai_[a-z0-9_]+/g;
const BRANCH_RE = /[!=]==\s*["'`](@cinatra-ai\/[a-z0-9][a-z0-9.-]*)["'`]/g;
const BRANCH_REVERSED_RE = /["'`](@cinatra-ai\/[a-z0-9][a-z0-9.-]*)["'`]\s*[!=]==/g;
const BRANCH_CASE_RE = /\bcase\s+["'`](@cinatra-ai\/[a-z0-9][a-z0-9.-]*)["'`]\s*:/g;
const BARE_PACKAGE_RE = /["'`](@cinatra-ai\/[a-z0-9][a-z0-9.-]*)["'`]/g;

/** A pack whose npm name carries a role suffix declares its types under the
 *  BARE stem: `@cinatra-ai/email-artifacts` owns `@cinatra-ai/email:*`. The
 *  type-id rule reads the stem too, or a restatement of a pack's declared type
 *  in core is invisible merely because the namespace is not spelled the way the
 *  package is. Derived from the locks — never hand-listed. */
const ROLE_SUFFIX_RE = /-(agents?|artifacts?|connectors?|skills?|workflows?|mcp)$/;

export function packTypeNamespaces(packs, workspacePackages = new Set()) {
  const ns = new Map();
  for (const p of packs) {
    ns.set(p, p);
    const stem = p.replace(ROLE_SUFFIX_RE, "");
    if (stem === p) continue;
    if (workspacePackages.has(stem) || packs.has(stem) || stem === HOST_RESERVED_PACKAGE) continue;
    if (!ns.has(stem)) ns.set(stem, p);
  }
  return ns;
}

/** The text reading's test (cinatra#5399): the lock-derived namespace (packTypeNamespaces) of `value`
 *  when the whole value is an object type id by the product's canonical grammar (TYPE_ID_GRAMMAR_RE:
 *  `@scope/name:local`, letters, digits, `_` and `-` in each part), else null. The host's reserved
 *  namespace and a workspace package's namespace are core's own. So an id inside a longer text, and an
 *  id-like value with a `.` or `/` in its local part (a URL, a path), is not a type id of this reading. */
export function lockTypeIdNamespace(value, namespaces, workspacePackages) {
  if (!TYPE_ID_GRAMMAR_RE.test(value)) return null;
  const ns = value.slice(0, value.indexOf(":"));
  if (ns === HOST_RESERVED_PACKAGE || workspacePackages.has(ns)) return null;
  return namespaces.has(ns) ? ns : null;
}

/** A repeated crossing is a SEPARATE crossing. The second and later occurrence
 *  of the same rule and detail carries its ordinal into the detail, so it gets
 *  its own key and cannot ride the entry that covers the first. */
export function occurrenceDetail(counts, rule, detail) {
  const k = `${rule}::${detail}`;
  const n = (counts.get(k) ?? 0) + 1;
  counts.set(k, n);
  return n === 1 ? detail : `${detail} (occurrence ${n})`;
}

/** The three text-level crossing classes: a pack's physical table name, a
 *  pack's type id, and a branch on a pack's package name. */
export function scanTextForCrossings({ file, text, packs, workspacePackages }) {
  const namespaces = packTypeNamespaces(packs, workspacePackages);
  const masked = maskComments(text, file);
  const out = [];
  const counts = new Map();
  const push = (rule, line, detail, message) => {
    out.push(finding(rule, file, line, occurrenceDetail(counts, rule, detail), message));
  };

  for (const m of masked.matchAll(TABLE_LITERAL_RE)) {
    push(
      "pack-table-literal",
      lineOf(masked, m.index),
      m[0],
      "core spells a pack's physical table name; the prefix is derived from the caller's own manifest, never written in the host",
    );
  }

  // The text reading of type ids (cinatra#5399): the WHOLE value of each parsed string token
  // (exactStringLiterals) that is a type id by the canonical grammar under a lock-derived namespace.
  for (const { value, line } of text.includes(":") ? exactStringLiterals({ file, text }) : []) {
    const ns = lockTypeIdNamespace(value, namespaces, workspacePackages);
    if (!ns) continue;
    push(
      "pack-type-id-in-core",
      line,
      value,
      `core hard-codes a type id declared by the pack ${namespaces.get(ns)}; the calling extension names its type, never this tree`,
    );
  }

  // A pack's package name written in core AT ALL is the crossing — an equality
  // test, a `case`, a lookup table, an `.includes([...])` list or a computed key
  // are one behaviour. Naming a locked pack needs no operator beside it.
  for (const m of masked.matchAll(BARE_PACKAGE_RE)) {
    const pkg = m[1];
    if (!packs.has(pkg)) continue;
    push(
      "pack-package-name-branch",
      lineOf(masked, m.index),
      pkg,
      "product code names one pack; behaviour follows a declaration, never an identity",
    );
  }

  for (const re of [BRANCH_RE, BRANCH_REVERSED_RE, BRANCH_CASE_RE]) {
    for (const m of masked.matchAll(re)) {
      const pkg = m[1];
      if (pkg === HOST_RESERVED_PACKAGE) continue;
      if (workspacePackages.has(pkg)) continue;
      if (packs.has(pkg)) continue; // already reported by the bare-name rule
      push(
        "pack-package-name-branch",
        lineOf(masked, m.index),
        pkg,
        "product code branches on a package name; behaviour follows a declaration, never an identity",
      );
    }
  }

  return out.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
}

/** Underscore-joined leading name segments (two or more) of every pack, e.g.
 *  `@cinatra-ai/blog-pipeline-agent` -> `blog_pipeline`, `blog_pipeline_agent`.
 *  Two segments is the floor so a single generic word (`blog`, `email`) can
 *  never make a generic tool name look pack-named. */
export function packNameTokens(packs) {
  const tokens = new Set();
  for (const p of packs) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const segs = leaf.split("-").filter(Boolean);
    for (let k = 2; k <= segs.length; k += 1) tokens.add(segs.slice(0, k).join("_"));
  }
  return tokens;
}

/** The pack token a tool name carries, or null. */
export function admissionCrossesBorder(tool, tokens) {
  for (const t of tokens) {
    if (new RegExp(`(?:^|_)${t}(?:_|$)`).test(tool)) return t;
  }
  return null;
}

/** A tool-admission set: `const <NAME>TOOLS = new Set([...])`. The passthrough
 *  route's ALLOWED_TOOLS and the W7 EXTENSION_SCOPED_TOOLS both take this
 *  shape, so the rule follows the shape rather than one module's name. */
const TOOL_SET_RE =
  /(?:const|let|var)\s+([A-Za-z0-9_]*(?:TOOLS|Tools))\s*(?::[^=]*?)?=\s*new Set\s*(?:<[^>]*>)?\s*\(\s*\[([\s\S]*?)\]\s*\)/g;

/** `pack-named-tool-name-set` (cinatra#5364): the rule id of a tool-name set's findings. */
export const PACK_NAMED_TOOL_NAME_SET_RULE = "pack-named-tool-name-set";

/** The names a variable declaration holds when it is a tool-name set (cinatra#5364), or null. Read
 *  from the syntax tree of the TypeScript parser: the declared name is an identifier that ends in
 *  `TOOL_NAMES` or `ToolNames` (core's HIDDEN_TOOL_NAMES); its
 *  initializer, after unwrap (parentheses, `as`, `as const`, `satisfies`, `!`), is an array literal
 *  (core's RUN_START_TOOL_NAMES, LIFECYCLE_SLOT_TOOL_NAMES, RESERVED_HOST_TOOL_NAMES), or
 *  `new Set(...)` with or without type arguments whose first argument, after unwrap, is an array
 *  literal (trailing commas and any layout are the parser's). Each element, after unwrap, that is a string literal, a
 *  template without a substitution or an identifier whose every binding in the file is a `const` of
 *  one such string (resolveComputedKey) is a name, as `{ name, node }`. Not read: a spread, a call, a
 *  template with a substitution, `Object.freeze([...])` (no tool-name list in core takes that form
 *  today), and a set built after the declaration (`.add`). */
function toolNameSetNames(sf, decl) {
  if (!ts.isIdentifier(decl.name)) return null;
  const declared = decl.name.text;
  if (!(declared.endsWith("TOOL_NAMES") || declared.endsWith("ToolNames"))) return null;
  const init = decl.initializer && unwrap(decl.initializer);
  if (!init) return null;
  let arg = null;
  if (ts.isArrayLiteralExpression(init)) arg = init;
  else if (ts.isNewExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === "Set") {
    arg = init.arguments?.[0] && unwrap(init.arguments[0]);
  }
  if (!arg || !ts.isArrayLiteralExpression(arg)) return null;
  const out = [];
  for (const el of arg.elements) {
    if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) continue;
    const name = resolveComputedKey(sf, el);
    if (name !== null) out.push({ name, node: el });
  }
  return out;
}

/** The members of core's tool-name sets that carry one pack's name (cinatra#5364): every name
 *  toolNameSetNames reads, decided by the passthrough word rule (admissionCrossesBorder), under the
 *  rule id PACK_NAMED_TOOL_NAME_SET_RULE (the base guard never lets a rule it already ratchets gain
 *  an entry). Text in a string or a comment is never a declaration. The files of the leaf rule are
 *  read; a declaration file and a fixture or test helper module are not. */
export function scanToolNameSets({ file, text, packs }) {
  if (DECLARATION_FILE_RE.test(file) || FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file)) return [];
  // Only a cheap skip of files that cannot hold such a name; the parser decides.
  if (!text.includes("TOOL_NAMES") && !text.includes("ToolNames")) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(file));
  const tokens = packNameTokens(packs);
  const out = [];
  const counts = new Map();
  walk(sf, (n) => {
    if (!ts.isVariableDeclaration(n)) return;
    for (const { name, node } of toolNameSetNames(sf, n) ?? []) {
      const token = admissionCrossesBorder(name, tokens);
      if (!token) continue;
      out.push(
        finding(
          PACK_NAMED_TOOL_NAME_SET_RULE,
          file,
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          occurrenceDetail(counts, PACK_NAMED_TOOL_NAME_SET_RULE, name),
          `core holds a tool name of one pack's domain in a tool-name set (${token}); a family's tool names are that family's, declared by it and reached through the generic roads`,
        ),
      );
    }
  });
  return out;
}

/** A passthrough admission named after one pack. Every admission is by name and
 *  by scope; the name may not be a pack's. A member of a tool-name set is read
 *  by scanToolNameSets and reported first, under PACK_NAMED_TOOL_NAME_SET_RULE. */
export function scanScopedToolAdmissions({ file, text, packs }) {
  const nameSets = scanToolNameSets({ file, text, packs });
  if (!/(?:TOOLS|Tools)\s*(?::[^=]*?)?=\s*new Set/.test(text)) return nameSets;
  const masked = maskComments(text, file);
  const tokens = packNameTokens(packs);
  const out = [...nameSets];
  const counts = new Map();
  // An admission spelled through a same-file constant is the same admission.
  // `const BLOG_TOOL = "blog_x"; new Set([...GENERIC, BLOG_TOOL])` admits the
  // tool exactly as the inline literal does, so the identifiers a set lists are
  // resolved against the file's own string constants before the rule reads them.
  const constants = new Map();
  for (const c of masked.matchAll(/(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*(?::[^=]*?)?=\s*["'`]([A-Za-z0-9_.-]+)["'`]/g)) {
    constants.set(c[1], { value: c[2], index: c.index });
  }
  for (const block of masked.matchAll(TOOL_SET_RE)) {
    const base = block.index + block[0].indexOf(block[2]);
    const admissions = [];
    for (const m of block[2].matchAll(/["'`]([A-Za-z0-9_.-]+)["'`]/g)) {
      admissions.push({ tool: m[1], index: base + m.index });
    }
    for (const m of block[2].matchAll(/(?:^|[[,\s.])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=[,\]]|$)/g)) {
      const known = constants.get(m[1]);
      if (known) admissions.push({ tool: known.value, index: known.index });
    }
    admissions.sort((a, b) => a.index - b.index);
    for (const { tool, index } of admissions) {
      const token = admissionCrossesBorder(tool, tokens);
      if (!token) continue;
      out.push(
        finding(
          "pack-named-passthrough",
          file,
          lineOf(masked, index),
          occurrenceDetail(counts, "pack-named-passthrough", tool),
          `passthrough tool admitted under one pack's name (${token}); admissions are by name and by scope, and the scope is the caller's own declaration`,
        ),
      );
    }
  }
  return out;
}

/** `pack-named-core-tool` (cinatra#5354, stage 1): the rule id. */
export const PACK_NAMED_CORE_TOOL_RULE = "pack-named-core-tool";

/** Where core's own tool registrations are read: the authz inventory, written by
 *  scripts/build-authz-inventory.mjs from the registration sites. A test of the authz suite runs
 *  that builder with `--check`, which keeps the committed file equal to the builder's reading at
 *  every merged head. */
export const AUTHZ_INVENTORY_FILE = "src/lib/authz/__generated__/inventory.json";

/** The pack name token a tool name STARTS with (packNameTokens: two or more leading words of a
 *  pinned package's name, joined by `_`), the longest one, or null. The name is the token itself or
 *  the token followed by `_`. A token that stands later in the name is not read. */
export function packTokenStartingName(name, tokens) {
  let best = null;
  for (const t of tokens) {
    if ((name === t || name.startsWith(`${t}_`)) && (!best || t.length > best.length)) best = t;
  }
  return best;
}

/** The rows of core's own tool registrations in the authz inventory: every row whose file is
 *  not under `extensions/`. FAIL CLOSED: a missing or unreadable inventory, or one with no core
 *  row, throws, because an empty list would turn the rule off without saying so. */
export function readCoreToolRegistrations(repoRoot) {
  const p = join(repoRoot, AUTHZ_INVENTORY_FILE);
  let rows;
  try {
    rows = JSON.parse(readFileSync(p, "utf8")).primitives;
  } catch (e) {
    throw new Error(`[core-extension-border] cannot read core's tool registrations from ${AUTHZ_INVENTORY_FILE} (${e.message}) — the gate fails closed`);
  }
  const core = Array.isArray(rows) ? rows.filter((r) => typeof r?.file === "string" && !r.file.startsWith("extensions/")) : [];
  if (core.length === 0) {
    throw new Error(`[core-extension-border] ${AUTHZ_INVENTORY_FILE} holds no tool that core registers — the gate fails closed`);
  }
  return core;
}

/** Whether a call is the one registration form this rule reads (cinatra#5354), a closed shape:
 *  the call has no `?.` and no type arguments; its callee is a property access `.registerTool` with
 *  no `?.`; the object of that access is an identifier, or a chain of property accesses with no `?.`
 *  that ends in an identifier or `this`; and the object's last name ends with `server` (`server`,
 *  `this.server`, `app.mcpserver`). Any other form is not read. This is a subset of what the
 *  builder's first pattern (`server\s*\.\s*registerTool\s*\(`) matches as text; like the builder's
 *  own syntax reader (readRegistration in scripts/build-authz-inventory.mjs), it takes no `?.`. */
function isServerRegisterTool(call) {
  // The accepted shape, closed: a call with no `?.` and no type arguments, whose callee is a
  // property access `.registerTool` with no `?.`, whose object is an identifier or a chain made only
  // of property accesses with no `?.` down to an identifier or `this`, and whose last name ends with
  // `server`. Any other node anywhere in that object is not read.
  if (call.questionDotToken || call.typeArguments) return false;
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken || callee.name.text !== "registerTool") return false;
  const obj = callee.expression;
  let last;
  if (ts.isIdentifier(obj)) last = obj.text;
  else if (ts.isPropertyAccessExpression(obj)) last = obj.name.text;
  else return false;
  if (!last.endsWith("server")) return false;
  let link = obj;
  while (ts.isPropertyAccessExpression(link)) {
    if (link.questionDotToken) return false;
    link = link.expression;
  }
  return ts.isIdentifier(link) || link.kind === ts.SyntaxKind.ThisKeyword;
}

/** The tool names one file registers by `server.registerTool("<name>", ...)`, read from the syntax
 *  tree of the TypeScript parser (cinatra#5354), as Map<name, line>. The name is the first argument,
 *  a string literal or a template without a substitution. A comment, a string or a template is not
 *  a call, so registration-looking text there is never read. The line is the line of the name; the
 *  first one counts. */
export function serverRegisterToolCalls({ file, text }) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const out = new Map();
  const visit = (node) => {
    if (ts.isCallExpression(node) && isServerRegisterTool(node)) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && !out.has(arg.text)) {
        out.set(arg.text, sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** `pack-named-core-tool-table` (cinatra#5354): the rule id of a pack-named tool that core registers
 *  as a key of a tool table. Its own rule id, because the base guard never lets a rule it already
 *  ratchets gain an entry: `pack-named-core-tool` stays shrink-only, and this reading is seeded once. */
export const PACK_NAMED_CORE_TOOL_TABLE_RULE = "pack-named-core-tool-table";

function unwrapExpression(node) {
  let n = node;
  while (
    n &&
    (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n) || ts.isNonNullExpression(n))
  ) {
    n = n.expression;
  }
  return n;
}

function toolTableError(where, what) {
  return new Error(`[core-extension-border] ${where} — ${what}; the ${PACK_NAMED_CORE_TOOL_TABLE_RULE} rule cannot read it — the gate fails closed`);
}

/** Whether a binding name (an identifier or a destructuring pattern) binds `name`. */
function bindsName(node, name) {
  if (!node) return false;
  if (ts.isIdentifier(node)) return node.text === name;
  if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
    return node.elements.some((el) => ts.isBindingElement(el) && bindsName(el.name, name));
  }
  return false;
}

/** The declaration an identifier refers to, by the lexical scopes of its file: `{ kind: "const", decl }`
 *  for a `const` with a plain identifier name; `{ kind: "import", spec, imported }` for a named import;
 *  `{ kind: "other", what }` for any other binding (a parameter, a `let` or `var`, a destructured
 *  name, a default or namespace import, a function or a class); null when the file declares none. */
function declarationOf(id) {
  const name = id.text;
  let n = id.parent;
  while (n) {
    if (ts.isFunctionLike(n) && n.parameters?.some((p) => bindsName(p.name, name))) return { kind: "other", what: "a parameter" };
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n) || ts.isForStatement(n)) && n.initializer && ts.isVariableDeclarationList(n.initializer)) {
      if (n.initializer.declarations.some((d) => bindsName(d.name, name))) return { kind: "other", what: "a loop variable" };
    }
    const statements = ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n) || ts.isCaseClause(n) || ts.isDefaultClause(n) ? n.statements : null;
    for (const st of statements ?? []) {
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === name) {
            return st.declarationList.flags & ts.NodeFlags.Const ? { kind: "const", decl: d } : { kind: "other", what: "a let or var" };
          }
          if (bindsName(d.name, name)) return { kind: "other", what: "a destructured name" };
        }
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) {
        return { kind: "other", what: "a function, class or enum" };
      } else if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteral(st.moduleSpecifier)) {
        const c = st.importClause;
        if (c.name?.text === name) return { kind: "other", what: "a default import" };
        const b = c.namedBindings;
        if (b && ts.isNamespaceImport(b) && b.name.text === name) return { kind: "other", what: "a namespace import" };
        if (b && ts.isNamedImports(b)) {
          const el = b.elements.find((e) => e.name.text === name);
          if (el) return { kind: "import", spec: st.moduleSpecifier.text, imported: (el.propertyName ?? el.name).text };
        }
      }
    }
    n = n.parent;
  }
  return null;
}

/** The repo-relative file a module specifier of `file` names, resolved by TypeScript's own module
 *  resolution (ts.resolveModuleName) with the compiler options of the product's tsconfig.json, read
 *  once per run (ctx.compilerOptions). Null when TypeScript resolves nothing, resolves a package
 *  (an external library) or a declaration file, or a file outside the repository. */
function resolveToolTableModule(ctx, file, spec) {
  ctx.compilerOptions ??= productCompilerOptions(ctx.repoRoot);
  ctx.realRoot ??= realpathSync(ctx.repoRoot);
  const r = ts.resolveModuleName(spec, join(ctx.realRoot, file), ctx.compilerOptions, ts.sys).resolvedModule;
  if (!r || r.isExternalLibraryImport || r.resolvedFileName.endsWith(".d.ts")) return null;
  const rel = relative(ctx.realRoot, realpathSync(r.resolvedFileName)).split(sep).join("/");
  if (rel.startsWith("../") || rel === ".." || posix.isAbsolute(rel)) return null;
  const text = ctx.readText(rel);
  return text === null || text === undefined ? null : { file: rel, text };
}

/** The tool tables a value names (cinatra#5354), read through the TypeScript parser. Through
 *  parentheses, `as`, `satisfies`, `<T>` and `!`: an identifier is followed to its declaration
 *  (declarationOf; a named import is followed to the top-level `const` of that name in the module
 *  TypeScript resolves, resolveToolTableModule); an object literal whose members are all spreads of
 *  identifiers is a merge, and each spread is followed; any other non-empty object literal is a tool
 *  table; the empty object and every other value (a call, for example a handler map a function builds)
 *  is no table and is not read. FAIL CLOSED: an identifier that is no `const` of the file (a parameter,
 *  a `let`, a destructured name, a default or namespace import, an import that does not resolve to a
 *  file of the repository, or a name that cannot be found) throws. */
function toolTablesOfValue(ctx, node, sf, file) {
  const v = unwrapExpression(node);
  if (!v) return [];
  const lineOf = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  if (ts.isIdentifier(v)) {
    const seenKey = `${file}:${v.getStart(sf)}`;
    if (ctx.seen.has(seenKey)) return [];
    ctx.seen.add(seenKey);
    const where = `${file}:${lineOf(v)}`;
    const d = declarationOf(v);
    if (!d) throw toolTableError(where, `the tool table name ${v.text} has no declaration in the file`);
    if (d.kind === "other") throw toolTableError(where, `the tool table name ${v.text} is ${d.what}, not a const`);
    if (d.kind === "const") return d.decl.initializer ? toolTablesOfValue(ctx, d.decl.initializer, sf, file).map((t) => ({ ...t, name: t.name ?? v.text })) : [];
    const mod = resolveToolTableModule(ctx, file, d.spec);
    if (!mod) throw toolTableError(where, `the module ${d.spec} of the tool table name ${v.text} does not resolve to a file of the repository`);
    const msf = ctx.parse(mod.file, mod.text);
    for (const st of msf.statements) {
      if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === d.imported && decl.initializer) {
          return toolTablesOfValue(ctx, decl.initializer, msf, mod.file).map((t) => ({ ...t, name: t.name ?? d.imported }));
        }
      }
    }
    throw toolTableError(where, `${mod.file} has no top-level const ${d.imported} (the tool table name ${v.text})`);
  }
  if (ts.isObjectLiteralExpression(v)) {
    if (v.properties.length === 0) return [];
    if (v.properties.every((p) => ts.isSpreadAssignment(p) && ts.isIdentifier(unwrapExpression(p.expression)))) {
      return v.properties.flatMap((p) => toolTablesOfValue(ctx, p.expression, sf, file));
    }
    return [{ file, sf, name: null, object: v }];
  }
  return [];
}

/** The tool tables core registers from (cinatra#5354), read from the product's own registration
 *  loops with the TypeScript parser. A REGISTRATION is a `server.registerTool(...)` call of the shape
 *  the call rule reads (isServerRegisterTool) whose first argument is an identifier: the name comes
 *  from a loop. Its function is the nearest function-like node around the call (or the file). Each
 *  element access `T[x]` in that same function, outside any function nested in it, whose object is an
 *  identifier and whose index is an identifier with the call argument's name (through `as`,
 *  `satisfies` and `!`) is a table lookup; T is followed to the tables it names (toolTablesOfValue). A
 *  block-level redeclaration of the name inside the same function is not told apart (a stated limit).
 *  Today every such loop iterates a handler map and looks each name up in a
 *  `TOOL_META` table: `const meta = TOOL_META[name] ?? ...; server.registerTool(name, ...)`. Every
 *  member of a table read this way must be a property whose key is an identifier, a string literal (any
 *  quote) or a template without a substitution, and whose value is an object literal. FAIL CLOSED: any
 *  other member (a spread, a computed key, a shorthand property, a method or an accessor, a numeric
 *  key, a value that is not an object literal) throws, naming the file, the line and the member.
 *  `files` is a Map of repo-relative core file to its text (the files that hold `registerTool`);
 *  `readText(file)` gives any other repo-relative file, or null. Returns the tables, each with its keys
 *  as Map<key, line> (the first key counts). */
export function registeredToolTables({ files, readText, repoRoot }) {
  const parsed = new Map();
  const parse = (file, text) => {
    if (!parsed.has(file)) parsed.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindOf(file)));
    return parsed.get(file);
  };
  const ctx = { readText, repoRoot, parse, seen: new Set(), compilerOptions: null, realRoot: null };
  const tables = new Map();
  for (const [file, text] of files) {
    const sf = parse(file, text);
    const visit = (node) => {
      if (ts.isCallExpression(node) && isServerRegisterTool(node)) {
        const arg = unwrapExpression(node.arguments[0]);
        if (arg && ts.isIdentifier(arg)) {
          // The registration's own function: the nearest function-like node around the call (or the
          // file). Its lookups are read without entering a nested function, so a callback with a
          // parameter of the same name is never read.
          let fn = node.parent;
          while (fn && !ts.isSourceFile(fn) && !ts.isFunctionLike(fn)) fn = fn.parent;
          const look = (n) => {
            if (ts.isElementAccessExpression(n)) {
              const index = unwrapExpression(n.argumentExpression);
              if (index && ts.isIdentifier(index) && index.text === arg.text && ts.isIdentifier(unwrapExpression(n.expression))) {
                for (const t of toolTablesOfValue(ctx, n.expression, sf, file)) {
                  const id = `${t.file}:${t.object.getStart(t.sf)}`;
                  if (!tables.has(id)) tables.set(id, t);
                }
              }
            }
            ts.forEachChild(n, (c) => {
              if (!ts.isFunctionLike(c)) look(c);
            });
          };
          if (fn) {
            ts.forEachChild(fn, (c) => {
              if (!ts.isFunctionLike(c)) look(c);
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const out = [];
  for (const t of tables.values()) {
    const keys = new Map();
    const lineAt = (node) => t.sf.getLineAndCharacterOfPosition(node.getStart(t.sf)).line + 1;
    for (const p of t.object.properties) {
      const key =
        ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name))
          ? p.name.text
          : null;
      if (key === null || !ts.isObjectLiteralExpression(unwrapExpression(p.initializer))) {
        throw toolTableError(
          `${t.file}:${lineAt(p)}`,
          `the tool table ${t.name ?? "(unnamed)"} holds a member (${compact(p.getText(t.sf))}) that is not a property with a literal key and an object literal value`,
        );
      }
      if (!keys.has(key)) keys.set(key, lineAt(p.name));
    }
    out.push({ file: t.file, name: t.name, keys, text: t.sf.text });
  }
  return out;
}

/** `pack-named-core-tool-table` (cinatra#5354): a key of a tool table core registers from
 *  (registeredToolTables) that STARTS with two or more leading words of one pinned package's name
 *  (packNameTokens) is a finding at the key's line, one per name and file; the detail is the key. A
 *  key that the table's own file also registers by an explicit `server.registerTool("<key>", ...)`
 *  call is the call rule's (`pack-named-core-tool`) and is not reported here. */
export function scanCoreToolTables({ files, packs, readText, repoRoot }) {
  const tokens = packNameTokens(packs);
  const out = [];
  const seen = new Set();
  for (const t of registeredToolTables({ files, readText, repoRoot })) {
    let calls = null;
    for (const [key, line] of t.keys) {
      const token = packTokenStartingName(key, tokens);
      if (!token) continue;
      calls ??= serverRegisterToolCalls({ file: t.file, text: t.text });
      if (calls.has(key) || seen.has(`${t.file}::${key}`)) continue;
      seen.add(`${t.file}::${key}`);
      out.push(
        finding(
          PACK_NAMED_CORE_TOOL_TABLE_RULE,
          t.file,
          line,
          key,
          `core registers a tool under one pack's name (${token}) as a key of its tool table; the tools of one extension family are that family's, declared by it and reached through the generic roads`,
        ),
      );
    }
  }
  return out;
}

/** `pack-named-value-in-core` (cinatra#4866): the rule id of a name that core writes after a pack. */
export const PACK_NAMED_VALUE_RULE = "pack-named-value-in-core";

/** The declared kinds whose packages this rule reads, and no other: a connector, a workflow, a package
 *  that declares no kind and a kind that is added later give no name. */
const NAMED_VALUE_KINDS = new Set(["agent", "artifact", "skill"]);

/** The complete short name of every package of `kinds` (`package name => declared kind`), `_`-joined,
 *  with and without its kind: `@cinatra-ai/lint-policy-agent`, an agent, gives `lint_policy` and
 *  `lint_policy_agent`. An ending that is not the declared kind belongs to the name. A short name of
 *  one word gives nothing (`image-artifact`), and a name's first words alone give nothing
 *  (`email_body` of `email-body-matcher-skill`): both are ordinary words that core uses for things of
 *  its own. */
function packFullNames(kinds) {
  const out = new Set();
  for (const [p, kind] of kinds) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const ending = [`-${kind}`, `-${kind}s`].find((e) => leaf.endsWith(e));
    const stem = ending ? leaf.slice(0, -ending.length) : leaf;
    if (!stem.includes("-")) continue;
    for (const name of [stem, leaf]) out.add(name.replaceAll("-", "_"));
  }
  return out;
}

/** The kind that the manifest of every pinned package declares (`cinatra.kind`, the field the product
 *  reads), never one guessed from the package's name. A manifest that cannot be read throws. */
function loadPackKinds(repoRoot, pinnedPacks) {
  return new Map([...readPinnedManifests(repoRoot, pinnedPacks)].map(([name, manifest]) => [name, manifest?.cinatra?.kind ?? null]));
}

/** The reader of names written after a pinned pack: `(value) => words | null`. The words are the
 *  longest complete short name (packFullNames) that `value` starts with, joined by `_` or `-`,
 *  when another `_` or `-` follows them. The short names of every package compete for the longest, and
 *  only one that a package of NAMED_VALUE_KINDS gives is an answer. `reader.mayHold(text)` is the cheap
 *  skip. */
function packNamedValueReader(kinds) {
  const read = packFullNames([...kinds].filter(([, kind]) => NAMED_VALUE_KINDS.has(kind)));
  const runs = [...packFullNames(kinds)].sort((a, b) => b.length - a.length || a.localeCompare(b));
  if (read.size === 0) return Object.assign(() => null, { mayHold: () => false });
  const run = `(${runs.map((t) => t.split("_").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[_-]")).join("|")})`;
  const start = new RegExp(`^${run}(?![A-Za-z0-9])`);
  const anywhere = new RegExp(`${run}[_-]`);
  const reader = (value) => {
    if (/\s/.test(value)) return null;
    const words = start.exec(value)?.[1];
    if (!words || !/^[_-]/.test(value.slice(words.length))) return null;
    return read.has(words.replaceAll("-", "_")) ? words : null;
  };
  return Object.assign(reader, { mayHold: (text) => anywhere.test(text) });
}

/** `pack-named-value-in-core` in one core file: every string literal, template without a
 *  substitution, first piece of a template with one, and key of an object literal that `reader`
 *  (packNamedValueReader) answers. One finding per name and file; the detail is the name, and
 *  `<first piece>${}` for a template with a substitution. The files are those of the leaf rule. */
export function scanPackNamedValues({ file, text, reader }) {
  if (!reader.mayHold(text)) return [];
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const found = new Map();
  const add = (value, name, line) => {
    const words = reader(value);
    if (words && !found.has(name)) found.set(name, { words, line });
  };
  walk(sf, (n) => {
    if (!ts.isStringLiteral(n) && !ts.isNoSubstitutionTemplateLiteral(n) && !ts.isTemplateHead(n)) return;
    add(n.text, ts.isTemplateHead(n) ? `${n.text}\${}` : n.text, sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1);
  });
  for (const { value, line } of objectLiteralPropertyNames({ file, text })) add(value, value, line);
  return [...found].map(([name, { words, line }]) =>
    finding(
      PACK_NAMED_VALUE_RULE,
      file,
      line,
      name,
      `core writes a name that starts with one pack's name (${words}); the names of an extension family are that family's, declared by it and read through the generic roads`,
    ),
  );
}

/** A tool that core registers itself under a name that starts with one pinned pack's name
 *  (cinatra#5354, stage 1). The candidates are the `mcp` rows of `rows` (readCoreToolRegistrations).
 *  The inventory builder finds them by matching text, comments and strings included, so a row is
 *  only a candidate: it counts only when serverRegisterToolCalls finds a call with that name in the
 *  row's file. Every row's file is checked first, before any name is matched: a row on a file that
 *  is not in the tree fails closed, because the inventory test keeps every row on a file of the
 *  tree, so such a row means the inventory is stale. `readText(file)` gives the text of a
 *  repo-relative file, or null. One finding per name and file; the detail is the tool name. */
export function scanCoreToolRegistrations({ rows, packs, readText }) {
  const tokens = packNameTokens(packs);
  const texts = new Map();
  for (const r of rows) {
    const file = String(r?.file ?? "");
    if (texts.has(file)) continue;
    const text = readText(file);
    if (text === null || text === undefined) {
      throw new Error(
        `[core-extension-border] the authz inventory names ${file}, which is not in the tree — the inventory is stale (pnpm authz:inventory); the gate fails closed`,
      );
    }
    texts.set(file, text);
  }
  const calls = new Map();
  const callsIn = (file) => {
    if (!calls.has(file)) calls.set(file, serverRegisterToolCalls({ file, text: texts.get(file) }));
    return calls.get(file);
  };
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (r?.road !== "mcp") continue;
    const name = String(r?.primitiveName ?? "");
    const file = String(r?.file ?? "");
    const token = packTokenStartingName(name, tokens);
    if (!token || seen.has(`${file}::${name}`)) continue;
    const line = callsIn(file).get(name);
    if (line === undefined) continue;
    seen.add(`${file}::${name}`);
    out.push(
      finding(
        PACK_NAMED_CORE_TOOL_RULE,
        file,
        line,
        name,
        `core registers a tool under one pack's name (${token}); the tools of one extension family are that family's, declared by it and reached through the generic roads`,
      ),
    );
  }
  return out;
}

/** The word runs that name one pack (cinatra#4852), derived from the locks:
 *  every run of two or more consecutive words of a pack's stem (its package
 *  name without the scope and the role suffix), and the single word of a
 *  one-word stem or the first word of a connector (its vendor word) for the
 *  packs whose name carries the agent or connector role. A one-word artifact
 *  or skill stem (`text`, `image`) is a type or shape word and is left out.
 *  `@cinatra-ai/email-follow-up-agent` gives `email-follow`, `follow-up`,
 *  `email-follow-up`; `@cinatra-ai/gmail-connector` gives `gmail`. */
const STEP_ROLE_RE = /-(agents?|connectors?|workflows?)$/;
const CONNECTOR_ROLE_RE = /-connectors?$/;

export function packStepWordRuns(packs) {
  const runs = new Set();
  for (const p of packs) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const words = leaf.replace(ROLE_SUFFIX_RE, "").split("-").filter(Boolean);
    if (words.length === 0) continue;
    for (let k = 2; k <= words.length; k += 1) {
      for (let i = 0; i + k <= words.length; i += 1) runs.add(words.slice(i, i + k).join("-"));
    }
    if (STEP_ROLE_RE.test(leaf) && words.length === 1) runs.add(words[0]);
    if (CONNECTOR_ROLE_RE.test(leaf)) runs.add(words[0]);
  }
  return runs;
}

/** The longest pack word run a step-screen kind's name carries, or null. */
export function kindCrossesBorder(kind, runs) {
  const words = String(kind).split(/[-_]/).filter(Boolean);
  for (let k = words.length; k >= 1; k -= 1) {
    for (let i = 0; i + k <= words.length; i += 1) {
      const run = words.slice(i, i + k).join("-");
      if (runs.has(run)) return run;
    }
  }
  return null;
}

/** The pinned packages whose word runs a kind's name carries (cinatra#4852),
 *  sorted: the lock-derived words that make it a finding. Each one is named in
 *  the finding's detail, so the ledger key carries the package identity the
 *  way every other rule's key does, and `loadPackUniverse` keeps a pack the
 *  ledger names in the universe after it leaves the locks. */
export function kindMatchedPacks(kind, packs) {
  const words = String(kind).split(/[-_]/).filter(Boolean);
  const kindRuns = new Set();
  for (let k = 1; k <= words.length; k += 1) {
    for (let i = 0; i + k <= words.length; i += 1) kindRuns.add(words.slice(i, i + k).join("-"));
  }
  const out = [];
  for (const p of packs) {
    for (const run of packStepWordRuns([p])) {
      if (kindRuns.has(run)) {
        out.push(String(p));
        break;
      }
    }
  }
  return out.sort();
}

/** `single-family-step-kind-in-core` (cinatra#5364): the rule id of the kinds that exist for one
 *  extension family, found from what the pinned extensions declare, not from the kind's name. */
export const SINGLE_FAMILY_KIND_RULE = "single-family-step-kind-in-core";
export const UNUSED_STEP_KIND_RULE = "unused-step-kind";

/** The step kinds that exist for one extension family (cinatra#5364), derived from the manifests of
 *  the pinned extensions (`manifests`: Map<package name, parsed package.json>). Nothing is listed by
 *  hand. Two readings of the manifests:
 *  - THE USERS of a kind: every package whose `cinatra.fieldRenderers` holds a binding of that kind,
 *    with the packages its binding `id` (`<package>:<local>`) and `declaredBy` name;
 *  - THE REFERENCES of a package: every pinned package named by a string (a key or a value, at any
 *    depth) of its `cinatra` block or by a key of its dependency maps, as the whole name or as the
 *    head of `<name>:<x>` or `<name>/<x>`.
 *  The FAMILY of a kind is its users and every package that reaches one of them through references
 *  (the users' dependents, transitively). A kind exists for one family when one package of that set
 *  reaches every other member of it: one extension and what it is built from. A kind that two
 *  unrelated extensions use (no package reaches both) is shared, and a kind no extension uses is not
 *  read here. Returns Map<kind, sorted users> for the single-family kinds only. When supplied,
 *  declaredKinds collects every binding kind before the family filter. */
export function singleFamilyStepKinds(manifests, declaredKinds) {
  const graph = familyGraph(manifests);
  const users = new Map();
  for (const [name, m] of manifests) {
    const bindings = m?.cinatra?.fieldRenderers;
    if (!Array.isArray(bindings)) continue;
    for (const b of bindings) {
      if (typeof b?.kind !== "string") continue;
      declaredKinds?.add(b.kind);
      const u = users.get(b.kind) ?? new Set();
      u.add(name);
      for (const x of [b.id, b.declaredBy]) {
        const o = typeof x === "string" ? graph.ownerOf(x) : null;
        if (o) u.add(o);
      }
      users.set(b.kind, u);
    }
  }
  return singleFamilyUsers(users, graph);
}

/** The references between the pinned packages (`manifests`: Map<package name, parsed package.json>)
 *  that singleFamilyStepKinds describes: `ownerOf` (the pinned package a string names, or null),
 *  `references` and `dependents` (Map<package, Set<package>>). Shared by the single-family readings
 *  (cinatra#5364, cinatra#5354). */
export function familyGraph(manifests) {
  const names = new Set(manifests.keys());
  const ownerOf = (s) => {
    const t = String(s);
    if (names.has(t)) return t;
    const m = /^(@[^/]+\/[^/:]+)[:/]/.exec(t);
    return m && names.has(m[1]) ? m[1] : null;
  };
  const stringsOf = (v, out) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) stringsOf(x, out);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        out.push(k);
        stringsOf(x, out);
      }
    }
    return out;
  };
  const references = new Map();
  const dependents = new Map();
  for (const [name, m] of manifests) {
    const depKeys = ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((k) =>
      m?.[k] && typeof m[k] === "object" ? Object.keys(m[k]) : [],
    );
    const refs = new Set();
    for (const s of [...stringsOf(m?.cinatra ?? {}, []), ...depKeys]) {
      const o = ownerOf(s);
      if (o && o !== name) refs.add(o);
    }
    references.set(name, refs);
    for (const r of refs) dependents.set(r, new Set([...(dependents.get(r) ?? []), name]));
  }
  return { ownerOf, references, dependents };
}

/** The keys of `users` (Map<key, Set<package>>) that one extension family uses, by the family test
 *  of singleFamilyStepKinds over `graph` (familyGraph): the users and every package that reaches one
 *  of them through references; one family when one member reaches every other member. Returns
 *  Map<key, sorted users> for those keys only. */
export function singleFamilyUsers(users, graph) {
  const { references, dependents } = graph;
  const reach = (from) => {
    const seen = new Set([from]);
    const todo = [from];
    while (todo.length) {
      for (const x of references.get(todo.pop()) ?? []) {
        if (seen.has(x)) continue;
        seen.add(x);
        todo.push(x);
      }
    }
    return seen;
  };
  const out = new Map();
  for (const [kind, u] of users) {
    const family = new Set();
    const todo = [...u];
    while (todo.length) {
      const x = todo.pop();
      if (family.has(x)) continue;
      family.add(x);
      for (const d of dependents.get(x) ?? []) todo.push(d);
    }
    const members = [...family];
    if (members.some((r) => members.every((x) => reach(r).has(x)))) out.set(kind, [...u].sort());
  }
  return out;
}

/** The single-family step kinds of the pinned extensions (cinatra#5364): the manifest of each
 *  package the two locks name, read from `extensions/<scope without @>/<name>/package.json` as
 *  loadDeclaredTypeIds reads it. FAIL CLOSED: a locked package without a readable manifest throws. */
export function loadSingleFamilyStepKinds(repoRoot, declaredKinds) {
  return singleFamilyStepKinds(readLockedManifests(repoRoot, "the step kinds the extensions declare"), declaredKinds);
}

/** The manifest of each package the two locks name (Map<package name, parsed package.json>), read
 *  from `extensions/<scope without @>/<name>/package.json`. FAIL CLOSED: no locked package, or a
 *  locked package without a readable manifest, throws; `what` names the reading in the message. */
export function readLockedManifests(repoRoot, what) {
  const names = new Set();
  for (const lock of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    const p = join(repoRoot, lock);
    if (!existsSync(p)) continue;
    for (const row of JSON.parse(readFileSync(p, "utf8")).packages ?? []) {
      if (row?.packageName) names.add(String(row.packageName));
    }
  }
  const manifests = new Map();
  const missing = [];
  for (const name of [...names].sort()) {
    try {
      manifests.set(name, JSON.parse(readFileSync(join(repoRoot, "extensions", name.replace(/^@/, ""), "package.json"), "utf8")));
    } catch {
      missing.push(name);
    }
  }
  if (names.size === 0 || missing.length) {
    throw new Error(
      `[core-extension-border] cannot read ${what} (${names.size} locked packages, ` +
        `${missing.length} without a readable manifest under extensions/${missing.length ? `: ${missing.slice(0, 5).join(", ")}` : ""}) — ` +
        "clone the extension tree first (scripts/ci/sync-dev-extensions.mjs --pinned; CI: the clone-extensions action)",
    );
  }
  return manifests;
}

/** `pack-flow-shape-in-core` (cinatra#5354): the rule id of the shape values that one extension
 *  family's flows name and that core spells. */
export const PACK_FLOW_SHAPE_RULE = "pack-flow-shape-in-core";

/** An extension's flow file, relative to its package directory: the file the product loads an
 *  agent's flow from (getAgentPackage, packages/extensions/src/utils.ts). */
export const FLOW_FILE = "cinatra/oas.json";

/** The two shape fields of a passthrough step's `data`, as paths below `data`. */
const SHAPE_FIELDS = [
  ["input", "_shape"],
  ["result_shape"],
];

function flowRuleFailure(rule, what) {
  return new Error(`[core-extension-border] ${what} — the ${rule} rule fails closed rather than read nothing`);
}

function* lockedFlows(repoRoot, manifests, rule) {
  for (const [name, manifest] of manifests) {
    const rel = `extensions/${name.replace(/^@/, "")}/${FLOW_FILE}`;
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) {
      if (manifest?.cinatra?.kind === "agent") throw flowRuleFailure(rule, `the agent ${name} has no flow file ${rel}`);
      continue;
    }
    let flow;
    try {
      flow = JSON.parse(readFileSync(abs, "utf8"));
    } catch (e) {
      throw flowRuleFailure(rule, `the flow file ${rel} does not parse (${e.message})`);
    }
    yield { name, rel, flow };
  }
}

/** The shape values the flows of the pinned packages name (cinatra#5354), as Map<value, Set<package>>.
 *  For each package of `manifests` (readLockedManifests) the flow file
 *  `extensions/<scope without @>/<name>/cinatra/oas.json` is read with `JSON.parse`, and its
 *  passthrough steps by the check's own step reader (collectPassthroughSteps of
 *  scripts/ci/lib/passthrough-steps.mjs: every `ApiNode` among the components the product's own
 *  traversal reaches, walkFlowComponents mirrored, a node's payload never entered, whose `url` is
 *  exactly `{{CINATRA_BASE_URL}}/api/agents/passthrough`, the one form the product counts as the host
 *  route; its `data` an object or a string that parses to one). The values are `data.input._shape`
 *  and `data.result_shape`. A `data` text that is not a JSON object before rendering is skipped.
 *  FAIL CLOSED, with the file and the node: a flow file that does not parse, a shape field that is
 *  present but is not a non-empty string or holds a template (`{{`), and a package of
 *  `cinatra.kind` `agent` without a flow file. A package of another kind without a flow file names
 *  no shape. */
export function flowShapeUsers(repoRoot, manifests) {
  const users = new Map();
  for (const { name, rel, flow } of lockedFlows(repoRoot, manifests, PACK_FLOW_SHAPE_RULE)) {
    for (const step of collectPassthroughSteps(flow)) {
      if (!step.data) continue;
      for (const path of SHAPE_FIELDS) {
        let holder = step.data;
        for (const key of path.slice(0, -1)) holder = holder && typeof holder === "object" && !Array.isArray(holder) ? holder[key] : undefined;
        if (!holder || typeof holder !== "object" || Array.isArray(holder)) continue;
        if (!Object.prototype.hasOwnProperty.call(holder, path.at(-1))) continue;
        const value = holder[path.at(-1)];
        const field = `data.${path.join(".")}`;
        if (typeof value !== "string" || value === "" || value.includes("{{")) {
          throw flowRuleFailure(PACK_FLOW_SHAPE_RULE, `${rel}: node "${step.nodeId}" has ${field} ${JSON.stringify(value)}, not a plain string value`);
        }
        users.set(value, new Set([...(users.get(value) ?? []), name]));
      }
    }
  }
  return users;
}

/** The shape values one extension family's flows name (cinatra#5354), as Map<value, sorted users>:
 *  flowShapeUsers, kept by the family test (singleFamilyUsers over familyGraph). */
export function loadSingleFamilyShapes(repoRoot) {
  const manifests = readLockedManifests(repoRoot, "the flows of the pinned extensions");
  return singleFamilyUsers(flowShapeUsers(repoRoot, manifests), familyGraph(manifests));
}

/** `pack-flow-shape-in-core` in one core file: every whole string token (exactStringLiterals) whose
 *  value equals a shape value of `shapes` (loadSingleFamilyShapes). The detail is the value; a repeat
 *  in the same file carries its ordinal; the users are named in the message only. */
export function scanFlowShapeLiterals({ file, text, shapes }) {
  if (shapes.size === 0 || ![...shapes.keys()].some((v) => text.includes(v))) return [];
  const out = [];
  const counts = new Map();
  for (const { value, line } of exactStringLiterals({ file, text })) {
    const users = shapes.get(value);
    if (!users) continue;
    const f = finding(
      PACK_FLOW_SHAPE_RULE,
      file,
      line,
      occurrenceDetail(counts, PACK_FLOW_SHAPE_RULE, value),
      `core spells a shape value that only one extension family's flows name (${users.join(", ")}); ` +
        "the family shapes its own data, and the host keeps generic roads",
    );
    f.packages = users;
    out.push(f);
  }
  return out;
}

const FIELD_RULE = "single-family-field-name-in-core";
const DECISION_FILES = [
  "packages/agents/src/hitl-gate-submit.ts",
  "packages/agents/src/review-task-actions.ts",
  "packages/agents/src/run-resume-under-claim.ts",
  "packages/agents/src/wayflow-user-response-envelope.ts",
  "packages/agents/src/mcp/resume-message.ts",
  "src/app/api/agents/passthrough/route.ts",
  "src/app/api/lifecycle-views/decide/route.ts",
];

function singleFamilyFields(repoRoot) {
  const manifests = readLockedManifests(repoRoot, "the flows of the pinned extensions");
  const users = new Map();
  for (const { name, flow } of lockedFlows(repoRoot, manifests, FIELD_RULE)) {
    const add = (field) => {
      if (typeof field !== "string" || field.includes("{{")) return;
      if (!users.has(field)) users.set(field, new Set());
      users.get(field).add(name);
    };
    // A field is read by its position in the flow, never by a key name found somewhere:
    // the titles of a component's inputs and outputs, and in their schemas the keys of
    // `properties`, followed through `properties.<field>` and `items`. No other schema
    // keyword is followed.
    const readSchema = (schema) => {
      if (!schema || typeof schema !== "object") return;
      const { properties, items } = schema;
      if (properties && typeof properties === "object" && !Array.isArray(properties)) {
        for (const [field, inner] of Object.entries(properties)) {
          add(field);
          readSchema(inner);
        }
      }
      readSchema(items);
    };
    // The walk is that of the compiler's forEachNestedObject.
    const visit = (component) => {
      if (Array.isArray(component)) return component.forEach(visit);
      if (!component || typeof component !== "object") return;
      const { inputs, outputs, metadata } = component;
      for (const list of [inputs, outputs]) {
        for (const entry of Array.isArray(list) ? list : []) {
          add(entry?.title);
          [entry, entry?.json_schema, entry?.schema].forEach(readSchema);
        }
      }
      readSchema(metadata?.cinatra?.inputMessageSchema);
      for (const key of NESTING_KEYS) {
        if (!Object.hasOwn(component, key)) continue;
        visit(key === "$referenced_components" ? Object.values(component[key] ?? {}) : component[key]);
      }
    };
    visit(flow);
  }
  return singleFamilyUsers(users, familyGraph(manifests));
}

/** The expression whose value a string token gives unchanged: through parentheses, type wrappers,
 *  the branches of a conditional and the operands of `??`, `||` and `&&`. */
function stringPlace(node) {
  let place = node;
  for (;;) {
    const p = place.parent;
    const passes = ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)
      || ts.isTypeAssertionExpression(p) || ts.isNonNullExpression(p)
      || (ts.isConditionalExpression(p) && p.condition !== place)
      || (ts.isBinaryExpression(p) && ts.isLogicalOrCoalescingBinaryOperator(p.operatorToken.kind));
    if (!passes) return place;
    place = p;
  }
}

/** Whether a type parameter stands anywhere in a type. The field rule does not judge a string by such
 *  a type. The compiler writes the type out in full, also a type alias of a function's own scope, and
 *  ends its own cycles. A parameter that the written type itself declares (`<Q>(v: Q) => Q`, the `P` of
 *  `[P in Part]`, `infer U`) does not count. An interface or class declared inside a generic
 *  function or class can use that one's parameters, so its name counts. */
function hasTypeParameter(checker, type, sf) {
  const written = checker.typeToTypeNode(type, sf, ts.NodeBuilderFlags.NoTruncation | ts.NodeBuilderFlags.IgnoreErrors);
  if (!written) return true;
  const own = new Set();
  const used = [];
  let usesThis = false;
  walk(written, (n) => {
    if (n.kind === ts.SyntaxKind.ThisType) usesThis = true;
    else if (ts.isTypeParameterDeclaration(n)) own.add(n.name.symbol);
    else if (ts.isIdentifier(n) && n.symbol) used.push(n.symbol);
  });
  return usesThis || used.some((symbol) => symbol.flags & ts.SymbolFlags.TypeParameter
    ? !own.has(symbol)
    : symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)
      && checker.getDeclaredTypeOfSymbol(symbol).outerTypeParameters?.length > 0);
}

/** Whether a string token stands in a position the field rule reads and no literal type there
 *  names it. The positions: an initializer or default, a call argument, a list element, a side of an
 *  equality comparison and a `case`. */
function isUntypedFieldString(checker, node, sf) {
  const place = stringPlace(node);
  const p = place.parent;
  let other;
  if (ts.isBinaryExpression(p) && ts.isEqualityOperatorKind(p.operatorToken.kind)) other = p.left === place ? p.right : p.left;
  else if (ts.isCaseClause(p) && p.expression === place) other = p.parent.parent.expression;
  else if (!(
    ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.initializer === place)
    || (ts.isCallExpression(p) && p.arguments.includes(place))
    || ts.isArrayLiteralExpression(p)
  )) return false;
  // The type is asked for without what the string itself would make a type parameter.
  const types = [checker.getContextualType(node, ts.ContextFlags.IgnoreNodeInferences), other && checker.getTypeAtLocation(other)];
  return !types.some((type) => type && (hasTypeParameter(checker, type, sf)
    || (type.isUnion() ? type.types : [type]).some((t) => t.isStringLiteral() && t.value === node.text)));
}

function fieldNameFindings(repoRoot) {
  const fields = singleFamilyFields(repoRoot);
  // The program is the project as tsc sees it, so that global declarations are known.
  // Only the checked files are read.
  const options = productCompilerOptions(repoRoot);
  const { fileNames } = ts.getParsedCommandLineOfConfigFile(join(repoRoot, "tsconfig.json"), {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => { throw flowRuleFailure(FIELD_RULE, "tsconfig.json cannot be read"); } });
  const program = ts.createProgram([...new Set([...fileNames, ...DECISION_FILES.map((file) => join(repoRoot, file))])], options);
  const checker = program.getTypeChecker();
  const out = [];
  for (const file of DECISION_FILES) {
    const sf = program.getSourceFile(join(repoRoot, file));
    if (!sf) throw flowRuleFailure(FIELD_RULE, `missing ${file}`);
    for (const spec of sf.imports) {
      if (!checker.getSymbolAtLocation(spec) && !ts.resolveModuleName(spec.text, sf.fileName, options, ts.sys).resolvedModule) {
        throw flowRuleFailure(FIELD_RULE, `${file} cannot resolve import "${spec.text}"`);
      }
    }
    const counts = new Map();
    walk(sf, (node) => {
      const isString = ts.isStringLiteralLike(node);
      if (!ts.isIdentifier(node) && !isString) return;
      const users = fields.get(node.text);
      if (!users) return;
      const place = isString ? stringPlace(node) : node;
      const p = place.parent;
      let symbol, source;
      if (ts.isPropertyAccessExpression(p) ? p.name === node : isString && ts.isElementAccessExpression(p) && p.argumentExpression === place) {
        // The compiler says which access only writes; it has no write for `delete`.
        if (ts.isWriteOnlyAccess(p) || ts.isDeleteExpression(ts.walkUpParenthesizedExpressions(p.parent))) return;
        source = p.expression;
        if (isString && hasTypeParameter(checker, checker.getTypeAtLocation(source), sf)) return;
        symbol = isString
          ? checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(source)), node.text)
          : checker.getSymbolAtLocation(node);
      } else if (isString && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InKeyword && p.left === place) {
        // `in` asks which member of a union it is, so one member that declares the name is enough.
        source = p.right;
        const type = checker.getTypeAtLocation(source);
        if (hasTypeParameter(checker, type, sf)) return;
        const declarations = (type.isUnion() ? type.types : [type])
          .flatMap((t) => checker.getPropertyOfType(t, node.text)?.declarations ?? []);
        symbol = { declarations };
      } else if (ts.isBindingElement(p) && !p.dotDotDotToken && (p.propertyName ?? p.name) === node && ts.isObjectBindingPattern(p.parent)) {
        const decl = p.parent.parent;
        if (!ts.isParameter(decl) && !ts.isVariableDeclaration(decl)) return;
        if (isString && hasTypeParameter(checker, checker.getTypeAtLocation(p.parent), sf)) return;
        symbol = checker.getPropertyOfType(checker.getNonNullableType(checker.getTypeAtLocation(p.parent)), node.text);
        // A `for of` binding has no initializer; what it reads is the list.
        const loop = decl.parent?.parent;
        source = loop && ts.isForOfStatement(loop) ? loop.expression : decl.initializer;
      } else if (!isString || !isUntypedFieldString(checker, node, sf)) return;

      if (symbol?.declarations?.some((d) =>
        !source || !ts.isTypeLiteralNode(d.parent) ||
        d.getSourceFile() !== sf || d.pos < source.pos || d.end > source.end
      )) return;
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      out.push(finding(FIELD_RULE, file, line, occurrenceDetail(counts, FIELD_RULE, node.text),
        `core spells a field that only one extension family's flows name (${users.join(", ")})`));
    });
  }
  return out;
}

/** A step-screen kind table is recognised by its NAME, as the passthrough rule
 *  follows `*TOOLS`, never by one module's file name: a `const`, `let` or `var`
 *  binding (at any depth, in any product file) whose identifier ends in
 *  `KIND_TABLE` or `KindTable`. Only the declaration is read; what code does
 *  with the table afterwards is left to tsc through the table's shape. */
const KIND_TABLE_NAME_RE = /^[A-Za-z0-9_$]*(?:KIND_TABLE|KindTable)$/;

// A `.js`, `.mjs` or `.cjs` file is parsed as JSX (cinatra#5361): Next.js reads JSX in JavaScript
// files. The compiler already parses a `ScriptKind.JS` file in its JSX variant; naming the kind
// states that here and keeps it if the compiler's default changes.
function scriptKindOf(file) {
  if (file.endsWith(".json")) return ts.ScriptKind.JSON;
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.[mc]?jsx?$/.test(file)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
}

const compact = (s) => s.replace(/\s+/g, " ").trim().slice(0, 80);

/** The expression a type wrapper or parentheses hold: `x as const`,
 *  `x satisfies T`, `(x)`, `<T>x`, `x!`. */
function unwrap(node) {
  let n = node;
  while (
    n &&
    (ts.isParenthesizedExpression(n) ||
      ts.isAsExpression(n) ||
      ts.isSatisfiesExpression(n) ||
      ts.isTypeAssertionExpression(n) ||
      ts.isNonNullExpression(n))
  ) {
    n = n.expression;
  }
  return n;
}

function walk(node, visit) {
  visit(node);
  ts.forEachChild(node, (c) => walk(c, visit));
}

/** Every binding of `name` in the file and what it holds: the value when the
 *  binding is `const NAME = "<string>"` (a string or a plain template, through
 *  `as const` / `satisfies`), else null (a `let`, `var`, parameter, import,
 *  function, class, destructured name or a const of any other value). */
function bindingsOf(sf, name) {
  const out = [];
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) {
      const isConst = (ts.getCombinedNodeFlags(n) & ts.NodeFlags.Const) !== 0;
      const init = n.initializer ? unwrap(n.initializer) : undefined;
      const literal = init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init));
      out.push(isConst && literal ? init.text : null);
      return;
    }
    if (
      (ts.isParameter(n) ||
        ts.isBindingElement(n) ||
        ts.isFunctionDeclaration(n) ||
        ts.isClassDeclaration(n) ||
        ts.isEnumDeclaration(n) ||
        ts.isImportSpecifier(n) ||
        ts.isImportClause(n) ||
        ts.isNamespaceImport(n) ||
        ts.isImportEqualsDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name) &&
      n.name.text === name
    ) {
      out.push(null);
    }
  });
  return out;
}

/** The literal name a computed key `[expr]` stands for: a string literal, a
 *  template literal with no substitution, or an identifier whose EVERY binding
 *  in the file is a `const` holding one and the same string. Anything else is
 *  null. */
function resolveComputedKey(sf, expr) {
  const e = unwrap(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (!ts.isIdentifier(e)) return null;
  const values = bindingsOf(sf, e.text);
  if (values.length === 0 || values.includes(null) || new Set(values).size !== 1) return null;
  return values[0];
}

/** The entries of one kind table declaration, each with its node: `{ kind,
 *  node }` for a key read to a literal name, `{ unreadable, node }` for one the
 *  gate cannot read (an unresolvable computed key, a spread, a method or an
 *  accessor, a table that is not an object literal, or one declared without an
 *  initializer). FAIL CLOSED: an entry is read or reported, never skipped. */
export function kindTableEntries(sf, decl) {
  if (!decl.initializer) return [{ unreadable: "(no initializer)", node: decl }];
  const init = unwrap(decl.initializer);
  if (!ts.isObjectLiteralExpression(init)) {
    return [{ unreadable: compact(decl.initializer.getText(sf)), node: decl.initializer }];
  }
  const entries = [];
  for (const p of init.properties) {
    if (ts.isSpreadAssignment(p)) {
      entries.push({ unreadable: `...${compact(p.expression.getText(sf))}`, node: p });
      continue;
    }
    if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) {
      const how = ts.isGetAccessorDeclaration(p) ? "get " : ts.isSetAccessorDeclaration(p) ? "set " : "method ";
      entries.push({ unreadable: `${how}${compact(p.name.getText(sf))}`, node: p });
      continue;
    }
    if (ts.isShorthandPropertyAssignment(p)) {
      entries.push({ kind: p.name.text, node: p });
      continue;
    }
    if (ts.isPropertyAssignment(p)) {
      const name = p.name;
      if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
        entries.push({ kind: name.text, node: p });
      } else if (ts.isNumericLiteral(name)) {
        entries.push({ kind: String(Number(name.text)), node: p });
      } else if (ts.isComputedPropertyName(name)) {
        const kind = resolveComputedKey(sf, name.expression);
        entries.push(
          kind === null ? { unreadable: `[${compact(name.expression.getText(sf))}]`, node: p } : { kind, node: p },
        );
      } else {
        entries.push({ unreadable: compact(name.getText(sf)), node: p });
      }
      continue;
    }
    entries.push({ unreadable: compact(p.getText(sf)), node: p });
  }
  return entries;
}

/** The kind tables a file declares (cinatra#4852): every variable declaration
 *  whose identifier has the kind table name shape (a loop variable aside). */
export function kindTableDeclarations(sf) {
  const declarations = [];
  walk(sf, (n) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      KIND_TABLE_NAME_RE.test(n.name.text) &&
      !(n.parent?.parent && (ts.isForOfStatement(n.parent.parent) || ts.isForInStatement(n.parent.parent)))
    ) {
      declarations.push(n);
    }
  });
  return declarations;
}

/** The shape that makes a later entry a compile error (cinatra#4852): the
 *  table is declared `const` and typed `Readonly<...>` at its declaration, so
 *  `TABLE[k] = v`, `TABLE.k = v` and `delete TABLE[k]` fail the repository's
 *  `tsc`. The gate judges the declaration only; it does not follow the table
 *  after it. Returns why a declaration is not in that shape, or null. */
export function kindTableShapeDefect(decl) {
  const isConst = (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0;
  const type = decl.type;
  const readonlyType =
    type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === "Readonly";
  if (isConst && readonlyType) return null;
  return [!isConst && "not `const`", !readonlyType && "not typed `Readonly<...>`"].filter(Boolean).join(", ");
}

/** A step-screen kind registered in core under a name that carries one pack's
 *  word run (cinatra#4852). Core keeps generic machinery under kinds named for
 *  a screen's shape; the step itself belongs to the agent that declares it.
 *  The file is read with the TypeScript parser, never by text patterns, and
 *  only the table's DECLARATION is judged: its entries, and its shape (`const`
 *  and `Readonly<...>`, so tsc refuses a later entry). Each finding names in
 *  its detail the pinned package(s) whose words it carries
 *  (`gmail-sender (@cinatra-ai/gmail-connector)`). Returns the findings and
 *  the number of kind tables the file declares. */
export function scanStepScreenKindTables({ file, text, packs, singleFamilyKinds = new Map(), declaredKinds }) {
  if (!/(?:KIND_TABLE|KindTable)/.test(text)) return { findings: [], tables: 0 };
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(file));
  const runs = packStepWordRuns(packs);
  const findings = [];
  const counts = new Map();
  const lineAt = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const refuse = (detail, node, message) =>
    findings.push(finding("pack-step-kind-in-core", file, lineAt(node), occurrenceDetail(counts, "pack-step-kind-in-core", detail), message));
  const unreadable = (what, node) =>
    refuse(
      `unreadable entry: ${what}`,
      node,
      "unreadable kind table entry: the gate cannot read this entry to a literal kind name, so it cannot judge it; " +
        "write the kind table as an object literal of string keys (a computed key only from a string or a same-file const)",
    );
  // A file that does not parse cannot be read whole: fail closed.
  for (const d of sf.parseDiagnostics ?? []) {
    unreadable(`(the file does not parse: ${compact(ts.flattenDiagnosticMessageText(d.messageText, " "))})`, sf);
    break;
  }
  const declarations = kindTableDeclarations(sf);
  for (const decl of declarations) {
    const shape = kindTableShapeDefect(decl);
    if (shape) {
      refuse(
        `kind table shape: ${decl.name.text} (${shape})`,
        decl,
        "a kind table is declared `const` and typed `Readonly<...>` so that tsc refuses an entry added after the declaration; " +
          "the gate judges only the declaration's entries",
      );
    }
    for (const entry of kindTableEntries(sf, decl)) {
      if (entry.unreadable !== undefined) {
        unreadable(entry.unreadable, entry.node);
        continue;
      }
      if (declaredKinds && !declaredKinds.has(entry.kind)) {
        findings.push(finding(
          UNUSED_STEP_KIND_RULE,
          file,
          lineAt(entry.node),
          occurrenceDetail(counts, UNUSED_STEP_KIND_RULE, entry.kind),
          "no pinned extension declares this step-screen kind in cinatra.fieldRenderers",
        ));
      }
      const run = kindCrossesBorder(entry.kind, runs);
      // cinatra#5364: a kind with no pack word that exists for one extension family. A kind the
      // word reading finds is reported there only, so a place is reported once. The key is the file
      // and the kind: the crossing is the kind in core's table. Its users are data of the finding,
      // never part of its key, so a user that leaves the kind is a shrink, not a re-key.
      if (!run && singleFamilyKinds.has(entry.kind)) {
        const users = singleFamilyKinds.get(entry.kind);
        const f = finding(
          SINGLE_FAMILY_KIND_RULE,
          file,
          lineAt(entry.node),
          occurrenceDetail(counts, SINGLE_FAMILY_KIND_RULE, entry.kind),
          `core registers a step-screen kind that only one extension family uses (${users.join(", ")}); ` +
            "the agent declares its step with a generic kind named for the screen's shape",
        );
        f.kind = entry.kind;
        f.packages = users;
        findings.push(f);
        continue;
      }
      if (!run) continue;
      const matched = kindMatchedPacks(entry.kind, packs);
      const f = finding(
        "pack-step-kind-in-core",
        file,
        lineAt(entry.node),
        occurrenceDetail(counts, "pack-step-kind-in-core", `${entry.kind} (${matched.join(", ")})`),
        `core registers a step-screen kind named after one pack (${run}); the agent declares its step with a generic kind named for the screen's shape`,
      );
      f.kind = entry.kind;
      f.packages = matched;
      findings.push(f);
    }
  }
  return { findings, tables: declarations.length };
}

// The leaf reading (KIND_SUFFIX_RE, packLeafNames, PATH_PART_SEPARATORS, leafParts) lives in
// scripts/ci/lib/pack-leaf-reading.mjs, shared with scripts/ci/boot-rows-absent-extensions.mjs
// (cinatra#5362), and is re-exported here.
export { packLeafNames, leafParts };

/** `pack-slug-in-core` (cinatra#4531): a string token whose value, or one of its parts, is a pack's
 *  leaf. The file is read with the TypeScript parser: a `StringLiteral` (a JSX attribute value is
 *  one), a `NoSubstitutionTemplateLiteral`, or a `JsxText` trimmed. The literal spans of a template
 *  with a substitution are read under their own rule (PACK_LEAF_TEMPLATE_SPAN_RULE, stage 2), and the
 *  pattern of a regular expression literal under PACK_LEAF_REGEX_RULE (stage 3). Comments and escapes are the parser's business.
 *  A declaration file (`.d.ts`, `.d.mts`, `.d.cts`) and a fixture or test helper module
 *  (FIXTURE_OR_TEST_HELPER_MODULE_RE) are not read. A file the parser cannot read fails closed. */
export const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/;
/** The fixture and test helper modules that stand in product folders (cinatra#4531): fixtures are
 *  outside the scan (docs/internals/contracts/core-extension-border.md), and these modules are named
 *  so in the tree: `fixtures.<ext>` (packages/chat/src/renderable-views/fixtures.ts),
 *  `conformance-fixtures.<ext>` (packages/agent-ui-protocol/src/conformance-fixtures.ts), the
 *  test fakes `testing.<ext>` (packages/org-write-kernel/src/testing.ts, exported as "./testing")
 *  and the SDK's test context `test-host-context.<ext>`.
 *  `pack-slug-in-core` and `single-package-declaration-reader` do not read them (one predicate for
 *  both). `dev-fixtures.ts` is the SDK's fixture contract and is read. */
export const FIXTURE_OR_TEST_HELPER_MODULE_RE = /(?:^|\/)(?:fixtures|conformance-fixtures|testing|test-host-context)\.[cm]?[jt]sx?$/;
/** `pack-slug-in-core-template-span` (cinatra#4531, stage 2): the literal text spans of a template
 *  with a substitution (`TemplateHead`, `TemplateMiddle`, `TemplateTail`, cooked), in an expression,
 *  a tagged template or a template literal type. Its own rule id, because the base guard never lets
 *  a rule it already ratchets gain an entry: stage 1's entries stay shrink-only, and this reading is
 *  seeded once as a new rule. */
export const PACK_LEAF_TEMPLATE_SPAN_RULE = "pack-slug-in-core-template-span";

/** The leaves among the parts of one literal span of a template (cinatra#4531, stage 2). A span is a
 *  FRAGMENT: its edge that touches a substitution may continue into the substituted value, so a part
 *  counts only when it is bounded on both sides by a separator of the rule or by the outer end of the
 *  whole template. The first part of a middle or tail span (after `}`) and the last part of a head or
 *  middle span (before `${`) touch a substitution and are not read; a leaf joined to a substitution
 *  (`${x}<leaf>`, `<leaf>${x}`) is a stated limit. */
export function templateSpanLeafParts(value, kind, leaves) {
  const parts = value.split(PATH_PART_SEPARATORS);
  const touchesLeft = kind === ts.SyntaxKind.TemplateMiddle || kind === ts.SyntaxKind.TemplateTail;
  const touchesRight = kind === ts.SyntaxKind.TemplateHead || kind === ts.SyntaxKind.TemplateMiddle;
  const end = parts.length - (touchesRight ? 1 : 0);
  return parts
    .slice(touchesLeft ? 1 : 0, end)
    .map((part) => part.trim())
    .filter((part) => leaves.has(part));
}

function isTemplateSpanLiteral(n) {
  return n.kind === ts.SyntaxKind.TemplateHead || n.kind === ts.SyntaxKind.TemplateMiddle || n.kind === ts.SyntaxKind.TemplateTail;
}

/** `pack-slug-in-core-regex` (cinatra#4531, stage 3): a regular expression literal whose pattern
 *  names a pack's leaf. Its own rule id, for the same reason as stage 2: the base guard seeds the new
 *  reading once, and the entries of stages 1 and 2 stay shrink-only. */
export const PACK_LEAF_REGEX_RULE = "pack-slug-in-core-regex";

/** A character that continues a name: any Unicode letter or digit, `-` or `_`. */
const NAME_CHAR_RE = /^[\p{L}\p{N}_-]/u;

/** The leaves that a regular expression literal names (cinatra#4531, stage 3). `literal` is the
 *  token text (`/pattern/flags`); only the pattern is read, the flags are not. A backslash directly
 *  before a `-` is removed (`foo\-connector` reads as `foo-connector`); nothing else is unescaped.
 *  A leaf counts at each place where it occurs as a whole name: the character before it and the
 *  character after it (if any) do not continue a name. A letter written as a regular expression
 *  escape (`\b`, `\s`, `\w`: one backslash before it) is syntax, not a name character, so
 *  `/\b<leaf>\b/` is read. Stated limit: no character-class, alternation, group or case-folding
 *  reasoning, so a name split by regular expression syntax (`foo-(connector|agent)`,
 *  `foo[-]connector`) or written in another case under the `i` flag is not found. */
export function regexLiteralLeaves(literal, leaves) {
  const close = literal.lastIndexOf("/");
  const pattern = literal.slice(1, close > 0 ? close : literal.length).replace(/\\-/g, "-");
  const continuesName = (i) => {
    if (i < 0 || i >= pattern.length) return false;
    // the whole code point at i (the low half of a pair reaches back one unit)
    const ch = String.fromCodePoint(pattern.codePointAt(i >= 1 && /[\uDC00-\uDFFF]/.test(pattern[i]) && /[\uD800-\uDBFF]/.test(pattern[i - 1]) ? i - 1 : i));
    if (!NAME_CHAR_RE.test(ch)) return false;
    const escapeLetter = /[A-Za-z]/.test(pattern[i]) && pattern[i - 1] === "\\" && pattern[i - 2] !== "\\";
    return !escapeLetter;
  };
  const found = [];
  for (const leaf of leaves.keys()) {
    for (let at = pattern.indexOf(leaf); at !== -1; at = pattern.indexOf(leaf, at + 1)) {
      if (!continuesName(at - 1) && !continuesName(at + leaf.length)) found.push({ at, leaf });
    }
  }
  return found.sort((a, b) => a.at - b.at || a.leaf.localeCompare(b.leaf)).map((f) => f.leaf);
}

/** The parsed file a literal rule reads, or null for a file no literal rule reads (a declaration
 *  file, a fixture or test helper module). A file the parser cannot read fails closed. */
function parseLiteralRuleFile(file, text) {
  if (DECLARATION_FILE_RE.test(file) || FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file)) return null;
  const sf = parseSource(file, text);
  const broken = (sf.parseDiagnostics ?? [])[0];
  if (broken) {
    throw new Error(
      `[core-extension-border] ${file} does not parse (${compact(ts.flattenDiagnosticMessageText(broken.messageText, " "))}) — ` +
        "the leaf rule fails closed rather than skipping the file",
    );
  }
  return sf;
}

/** The whole string tokens of one core file (cinatra#4531, tool names): every `StringLiteral` (a JSX
 *  attribute value and a quoted property name are ones), `NoSubstitutionTemplateLiteral` and
 *  `JsxText` trimmed, as `{ value, line }`. The same files, parser and exclusions as
 *  scanPackLeafLiterals. The literal spans of a template with a substitution, regular expressions
 *  and identifiers are not tokens of this reading. */
export function exactStringLiterals(source) {
  return fixedTextPieces(source).filter((piece) => !piece.part).map(({ value, jsxText, line }) => ({ value, jsxText, line }));
}

/** The same tokens with what a reading inside the text needs: `written` is false
 *  for a tagged template whose written text differs from its cooked text, and
 *  line offsets in multiline text are reliable when it matches the source.
 *  The fixed parts of a template with a substitution (head, middles, tail) come
 *  too. Each has a `part` that says on which sides a substitution stands. */
export function fixedTextPieces({ file, text: source }) {
  // The parser gives a template's text with LF line ends, whatever the file has.
  const text = source.replace(/\r\n?/g, "\n");
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  walk(sf, (n) => {
    let value = null;
    const jsxText = ts.isJsxText(n);
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) value = n.text;
    else if (jsxText) value = n.text.trim();
    else if (isTemplateSpanLiteral(n)) value = n.text;
    if (!value) return;
    const part = isTemplateSpanLiteral(n) ? { before: !ts.isTemplateHead(n), after: !ts.isTemplateTail(n) } : undefined;
    const template = !part ? n : part.before ? n.parent.parent : n.parent;
    const start = n.getStart(sf);
    const line = sf.getLineAndCharacterOfPosition(start).line + 1;
    const multiline = /[\r\n]/.test(value) && text.startsWith(value, start + (jsxText ? 0 : 1));
    const tagged = ts.isTaggedTemplateExpression(template.parent) && template.parent.template === template;
    const written = !tagged || text.slice(start + 1, n.end - (part?.after ? 2 : 1)) === value;
    out.push({ value, jsxText, line, multiline, written, part });
  });
  return out;
}

/** The key JavaScript gives an unquoted property name that is not a string, or null. An identifier
 *  is its own text. A numeric literal: the parser's `text` already is the number written in decimal
 *  (hex, binary, octal, exponent and `_` separators resolved); `String(Number(...))` turns it into the
 *  canonical key (`0.0` -> `0`, `1e3` -> `1000`). A bigint literal: the parser's `text` keeps the
 *  written base and the `n`; `BigInt(...)` without the `n` gives the decimal key (`0x10n` -> `16`). */
function nonStringPropertyKey(name) {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isNumericLiteral(name)) return String(Number(name.text));
  if (ts.isBigIntLiteral(name)) return BigInt(name.text.slice(0, -1)).toString();
  return null;
}

/** The unquoted property names of object literals in one core file (cinatra#5355, tool names, the
 *  property-name reading): the name of each member of an `ObjectLiteralExpression` (a property, a
 *  shorthand property, a method, a getter or a setter) that is an identifier, a numeric literal or a
 *  bigint literal, by the key JavaScript gives it (nonStringPropertyKey), as `{ value, line }`. The
 *  same files, parser and exclusions as exactStringLiterals. A quoted name (`"x": 1`) and a computed
 *  name that is a string or a template without a substitution (`["x"]: 1`) are string tokens and stay
 *  with exactStringLiterals, so a place is read once. Not read: any other computed name (`[0]`,
 *  `[-1]`, `[key]`), the names of a type, an interface or a class, and the names of destructuring
 *  patterns, in declarations, parameters and assignments (an object literal that is an assignment
 *  target, below). */
export function objectLiteralPropertyNames({ file, text }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const record = (obj) => {
    for (const member of obj.properties) {
      const value = member.name ? nonStringPropertyKey(member.name) : null;
      if (value !== null) {
        out.push({ value, line: sf.getLineAndCharacterOfPosition(member.name.getStart(sf)).line + 1 });
      }
    }
  };
  // An object literal that is an assignment TARGET is a destructuring pattern, not an object being
  // built: its names are not read (the reasoning of isAssignmentTarget in
  // scripts/build-authz-inventory.mjs, walked top down because this parse keeps no parent links).
  // A target is the left side of an assignment operator, the initializer of `for (... of/in ...)`
  // without a declaration, and, inside a target, an array element, a spread and a property value,
  // through parentheses, `as`, `satisfies`, `<T>` and `!`. A default value inside a target
  // (`{ a = {...} }`, `{ a: x = {...} }`, `[x = {...}]`) is an expression and is read.
  const visit = (node, isTarget) => {
    if (isTarget) {
      const u = unwrapTarget(node);
      if (ts.isObjectLiteralExpression(u)) {
        for (const member of u.properties) {
          if (ts.isPropertyAssignment(member)) {
            visit(member.name, false);
            visit(member.initializer, true);
          } else if (ts.isShorthandPropertyAssignment(member)) {
            if (member.objectAssignmentInitializer) visit(member.objectAssignmentInitializer, false);
          } else if (ts.isSpreadAssignment(member)) {
            visit(member.expression, true);
          } else {
            visit(member, false);
          }
        }
        return;
      }
      if (ts.isArrayLiteralExpression(u)) {
        for (const el of u.elements) visit(ts.isSpreadElement(el) ? el.expression : el, true);
        return;
      }
      visit(u, false);
      return;
    }
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
      visit(node.left, true);
      visit(node.right, false);
      return;
    }
    if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
      visit(node.initializer, true);
      visit(node.expression, false);
      visit(node.statement, false);
      return;
    }
    if (ts.isObjectLiteralExpression(node)) record(node);
    ts.forEachChild(node, (c) => visit(c, false));
  };
  visit(sf, false);
  return out;
}

/** True when a token of a core file is a prefix of extension tool names (cinatra#5355, tool names,
 *  the prefix reading). `token` is one token of the two readings above (exactStringLiterals,
 *  objectLiteralPropertyNames); `extensionNames` are the served extension tool names; `servedNames`
 *  are all names the host serves. The token counts when it ends where a name part ends (its last
 *  character is no letter and no digit, as `_` in `gmail_`), at least one extension tool name starts
 *  with it and is longer, and no served name that is not an extension tool name starts with it. A
 *  token that ends inside a name part (`gmail`, `crm_list`) is not read: the same text is an
 *  ordinary word or a slug. */
export function isExtensionToolNamePrefix(token, extensionNames, servedNames) {
  if (!token || /[\p{L}\p{N}]$/u.test(token)) return false;
  for (const name of servedNames) if (!extensionNames.has(name) && name.startsWith(token)) return false;
  for (const name of extensionNames) if (name.length > token.length && name.startsWith(token)) return true;
  return false;
}

/** True for `=` and every compound and logical assignment operator. */
function isAssignmentOperator(kind) {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

/** The expression under parentheses, `!`, `as`, `<T>` and `satisfies`. */
function unwrapTarget(e) {
  while (
    ts.isParenthesizedExpression(e) ||
    ts.isNonNullExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isTypeAssertionExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

/** The object type id grammar of the namespace reading: the product's canonical one,
 *  CLAIMED_OBJECT_TYPE_ID_RE of packages/objects/src/claims.ts (`@scope/package:local`, letters, digits,
 *  `_` and `-` in each part), through its one plain-script mirror (scripts/extensions/artifact-objecttypes-claims.mjs;
 *  a script cannot import the TypeScript source without a build). The border test pins this regex
 *  character for character to the product's, so a drift fails. */
export const TYPE_ID_GRAMMAR_RE = CLAIMED_OBJECT_TYPE_ID_RE;

/** The namespace (the part before the first colon) of each declared object type id, as
 *  Map<namespace, declaring package names (sorted)>; read once per map of declared ids. */
const declaredNamespacesCache = new WeakMap();
export function declaredTypeIdNamespaces(declaredTypeIds) {
  let out = declaredNamespacesCache.get(declaredTypeIds);
  if (out) return out;
  const owners = new Map();
  for (const [id, names] of declaredTypeIds) {
    const ns = id.slice(0, id.indexOf(":"));
    owners.set(ns, new Set([...(owners.get(ns) ?? []), ...names]));
  }
  out = new Map([...owners].map(([ns, names]) => [ns, [...names].sort()]));
  declaredNamespacesCache.set(declaredTypeIds, out);
  return out;
}

/** `pack-type-id-in-core`, the declared reading (cinatra#4531): a whole string token (exactStringLiterals:
 *  a `StringLiteral`, a template literal without a substitution, JSX text trimmed) whose value EQUALS an
 *  object type id a pinned extension declares in its manifest (`declaredTypeIds`, loadDeclaredTypeIds),
 *  under any package name and any namespace. THE NAMESPACE READING: a whole token of the same kinds whose
 *  value is an object type id by the product's canonical grammar (TYPE_ID_GRAMMAR_RE) under a namespace in which
 *  a pinned extension declares at least one id (declaredTypeIdNamespaces) is a finding too, also when that
 *  exact id is not declared; a namespace no extension declares ids in is not read. An id the text reading of scanTextForCrossings already
 *  reads (its namespace is a lock-derived pack namespace) is left to that reading, so a place is
 *  reported once; an id under the host's reserved namespace or a workspace package's namespace is not
 *  a pack's, as in that reading. Same rule id: the base guard refuses a new entry of the rule. */
export function scanDeclaredTypeIds({ file, text, declaredTypeIds, packs, workspacePackages }) {
  if (!declaredTypeIds || declaredTypeIds.size === 0 || !text.includes(":")) return [];
  const namespaces = packTypeNamespaces(packs, workspacePackages);
  const declaredNamespaces = declaredTypeIdNamespaces(declaredTypeIds);
  const out = [];
  const counts = new Map();
  for (const { value, line } of exactStringLiterals({ file, text })) {
    // The exact reading first; else the namespace reading: the object type id shape under a namespace
    // some pinned extension declares ids in, also when this id is not declared.
    let owners = declaredTypeIds.get(value);
    if (!owners && TYPE_ID_GRAMMAR_RE.test(value)) owners = declaredNamespaces.get(value.slice(0, value.indexOf(":")));
    if (!owners) continue;
    const ns = value.slice(0, value.indexOf(":"));
    if (ns === HOST_RESERVED_PACKAGE || workspacePackages.has(ns)) continue;
    // The text reading's own test (lockTypeIdNamespace) on the same token: that reading reports it.
    if (lockTypeIdNamespace(value, namespaces, workspacePackages)) continue;
    out.push(
      finding(
        "pack-type-id-in-core",
        file,
        line,
        occurrenceDetail(counts, "pack-type-id-in-core", value),
        declaredTypeIds.has(value)
          ? `core hard-codes a type id declared by ${owners.join(", ")}; the calling extension names its type, never this tree`
          : `core hard-codes a type id under the namespace ${ns}, in which ${owners.join(", ")} declare${owners.length === 1 ? "s" : ""} ids; the calling extension names its type, never this tree`,
      ),
    );
  }
  return out;
}

/** `pack-slug-reversed-in-core` (cinatra#5364): the rule id of a connector's reversed slug. */
export const PACK_SLUG_REVERSED_RULE = "pack-slug-reversed-in-core";

/** The reversed slug of every pinned connector (cinatra#5364): `connector-<stem>` for a leaf
 *  `<stem>-connector` (packLeafNames), mapped to the package(s) that carry it. Only the connector
 *  kind: the reversed forms of the other kinds (`agent-planner`, `artifact-contract`) are ordinary
 *  words of core today. */
export function reversedConnectorLeaves(packs) {
  const out = new Map();
  for (const [leaf, owners] of packLeafNames(packs)) {
    if (!leaf.endsWith("-connector")) continue;
    const reversed = `connector-${leaf.slice(0, -"-connector".length)}`;
    out.set(reversed, [...new Set([...(out.get(reversed) ?? []), ...owners])].sort());
  }
  return out;
}

export function scanPackLeafLiterals({ file, text, packs }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const leaves = packLeafNames(packs);
  const reversed = reversedConnectorLeaves(packs);
  const out = [];
  const counts = new Map();
  walk(sf, (n) => {
    let found = [];
    let rule = "pack-slug-in-core";
    // cinatra#5364: the reversed connector slug, read in the stage 1 positions only (a string
    // literal, a template without a substitution, JSX text), split by the same separators.
    const plain = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : ts.isJsxText(n) ? n.text.trim() : null;
    if (plain !== null) {
      for (const slug of leafParts(plain, reversed)) {
        const owners = reversed.get(slug);
        out.push(
          finding(
            PACK_SLUG_REVERSED_RULE,
            file,
            sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            occurrenceDetail(counts, PACK_SLUG_REVERSED_RULE, `${slug} (${owners.join(", ")})`),
            `core names the connector ${owners.join(", ")} by its reversed slug; behaviour follows a declaration, never a pack's name`,
          ),
        );
      }
    }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) found = leafParts(n.text, leaves);
    else if (ts.isJsxText(n)) found = leafParts(n.text.trim(), leaves);
    else if (isTemplateSpanLiteral(n)) {
      rule = PACK_LEAF_TEMPLATE_SPAN_RULE;
      found = templateSpanLeafParts(n.text, n.kind, leaves);
    } else if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      rule = PACK_LEAF_REGEX_RULE;
      found = regexLiteralLeaves(n.text, leaves);
    }
    for (const leaf of found) {
      const owners = leaves.get(leaf);
      out.push(
        finding(
          rule,
          file,
          sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
          occurrenceDetail(counts, rule, `${leaf} (${owners.join(", ")})`),
          `core names the pack ${owners.join(", ")} by its unscoped name; behaviour follows a declaration, never a pack's name`,
        ),
      );
    }
  });
  return out;
}

/** `pack-short-name-set-in-core` (cinatra#5356, stage 1): a closed set in core that holds the short
 *  names of two or more extensions. Its own rule id, seeded once by the base guard. */
export const PACK_SHORT_NAME_SET_RULE = "pack-short-name-set-in-core";

/** The short name of every pack that is not an artifact (cinatra#5356): its leaf without the kind
 *  suffix (`quill` of `@scope/quill-connector`), mapped to the package(s) that carry it. Derived from
 *  the pack universe, never hand-listed. An artifact pack names a kind of content (`text`, `image`),
 *  which core may name as a concept of its own, so a short name carried only by artifact packs is left
 *  out; a short name that an agent, assistant, connector, skill or workflow also carries is read. */
export function packShortNames(packs, declaredNames = new Map()) {
  const names = new Map();
  const add = (short, p) => names.set(short, [...new Set([...(names.get(short) ?? []), String(p)])].sort());
  for (const p of packs) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const m = KIND_SUFFIX_RE.exec(leaf);
    if (!m || m[1].startsWith("artifact")) continue;
    add(leaf.slice(0, m.index), p);
  }
  // cinatra#5490: the names the pinned extensions declare for themselves in their manifests
  // (loadManifestShortNames) are short names too.
  for (const [short, owners] of declaredNames) for (const p of owners) add(short, p);
  return names;
}

/** The manifest fields that hold a name an extension declares for ITSELF (cinatra#5490), each read
 *  as text from the `cinatra` block of the extension's own package.json: its slug, the provider id it
 *  registers as an LLM provider, and the route slug of its widget agent. Display text (displayName,
 *  labels, descriptions) is not a name and is not read. */
export const MANIFEST_NAME_FIELDS = [
  ["cinatra.slug", (c) => [c.slug]],
  ["cinatra.llmProvider.provider", (c) => [c.llmProvider?.provider]],
  ["cinatra.widgetStream.agentSlug", (c) => [c.widgetStream].flat().map((w) => w?.agentSlug)],
];

/** The capability skill names (cinatra#5512): the values of `cinatra.capabilities`, the map from a
 *  capability key to the extension's own skill slug, as Map<name, declaring packages (sorted)>. Read
 *  from every manifest the product's resolver (packages/skills/src/extension-skill-resolver.ts) takes as
 *  a possible provider: one that declares a `cinatra.kind` (`if (!kind) return null;`), of ANY kind,
 *  because a caller chooses the kinds it accepts (`allowKinds`, default `skill`; an artifact provider is
 *  accepted when allowed). Not the short-name exclusion of artifact packs: that belongs to
 *  manifestShortNames. The object condition is the resolver's (`if (rawCaps && typeof rawCaps ===
 *  "object" && !Array.isArray(rawCaps))`), and so is the value condition (`if (typeof v === "string" &&
 *  v)`). Read by the rule `pack-skill-name-set-in-core` only. */
export function manifestSkillNames(manifests) {
  const names = new Map();
  for (const [p, manifest] of manifests) {
    const c = manifest?.cinatra;
    if (!c?.kind) continue;
    const raw = c.capabilities;
    if (!(raw && typeof raw === "object" && !Array.isArray(raw))) continue;
    for (const v of Object.values(raw)) {
      if (typeof v === "string" && v) names.set(v, [...new Set([...(names.get(v) ?? []), String(p)])].sort());
    }
  }
  return names;
}

/** The names the manifests of the pinned extensions declare (MANIFEST_NAME_FIELDS), as
 *  Map<name, declaring packages (sorted)>. `manifests` is Map<package name, parsed package.json>. A
 *  pack that is an artifact (by its kind suffix, as packShortNames, or its declared `cinatra.kind`) is
 *  left out for the reason packShortNames gives. */
export function manifestShortNames(manifests, fields = MANIFEST_NAME_FIELDS) {
  const names = new Map();
  for (const [p, manifest] of manifests) {
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const c = manifest?.cinatra;
    if (!c || typeof c !== "object" || /-artifacts?$/.test(leaf) || c.kind === "artifact") continue;
    for (const [, read] of fields) {
      for (const v of read(c)) {
        if (typeof v === "string" && v) names.set(v, [...new Set([...(names.get(v) ?? []), String(p)])].sort());
      }
    }
  }
  return names;
}

/** manifestShortNames over the manifest of every pinned package, read with JSON.parse from
 *  `extensions/<scope without @>/<name>/package.json` (the place the pinned sync writes). FAIL CLOSED:
 *  a manifest that cannot be read or parsed throws, as a missing extension directory does for the
 *  declared type ids, because a missing manifest would drop its names without saying so. */
export function loadManifestShortNames(repoRoot, pinnedPacks, fields = MANIFEST_NAME_FIELDS) {
  return manifestShortNames(readPinnedManifests(repoRoot, pinnedPacks), fields);
}

/** manifestSkillNames over the manifest of every pinned package, by the same reading and failure. */
export function loadManifestSkillNames(repoRoot, pinnedPacks) {
  return manifestSkillNames(readPinnedManifests(repoRoot, pinnedPacks));
}

function readPinnedManifests(repoRoot, pinnedPacks) {
  const manifests = new Map();
  const unread = [];
  for (const p of [...pinnedPacks].sort()) {
    try {
      manifests.set(p, JSON.parse(readFileSync(join(repoRoot, "extensions", String(p).replace(/^@/, ""), "package.json"), "utf8")));
    } catch {
      unread.push(p);
    }
  }
  if (unread.length) {
    throw new Error(
      `[core-extension-border] cannot read the manifest names of the pinned extensions (${unread.length} without a readable ` +
        `package.json under extensions/: ${unread.slice(0, 5).join(", ")}) — clone the extension tree first ` +
        "(scripts/ci/sync-dev-extensions.mjs --pinned; CI: the clone-extensions action); the gate fails closed rather than " +
        "read the short names without them",
    );
  }
  return manifests;
}

const EQUALITY_TOKENS = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const LOGICAL_TOKENS = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken]);
const isLogical = (n) => ts.isBinaryExpression(n) && LOGICAL_TOKENS.has(n.operatorToken.kind);
const isNot = (n) => ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken;
const isNullish = (n) => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
const isEquality = (n) => ts.isBinaryExpression(n) && EQUALITY_TOKENS.has(n.operatorToken.kind);

/** The value of a string member (cinatra#5356): a string literal or a template without a substitution,
 *  after unwrap (parentheses, `as` and `as const`, `satisfies`, `<T>` and `!` do not change a value). */
const stringValue = (n) => {
  const u = n && unwrap(n);
  return u && (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) ? u.text : null;
};

/** A type without its parentheses (`("x")` is `"x"`). */
function unwrapType(t) {
  let n = t;
  while (n && ts.isParenthesizedTypeNode(n)) n = n.type;
  return n;
}

/** The written key of one object literal member (cinatra#5356), or null: a property, a shorthand
 *  property, a method, a getter or a setter, named by an identifier, a string, or a bracketed string
 *  (`["x"]`, after unwrap). A spread and a bracketed name that is not a string are not keys. */
function memberKey(member) {
  const name = member.name;
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) return stringValue(name.expression);
  return null;
}

/** The object and array literals that are an assignment TARGET (a destructuring pattern, not a value
 *  being built), found top down: the left side of `=`, the initializer of `for (... of/in ...)` without
 *  a declaration, and inside a target an array element, a spread and a property value, through unwrap. */
function collectAssignmentTargets(node, out) {
  const u = unwrap(node);
  if (ts.isObjectLiteralExpression(u)) {
    out.add(u);
    for (const m of u.properties) {
      if (ts.isPropertyAssignment(m)) collectAssignmentTargets(m.initializer, out);
      else if (ts.isSpreadAssignment(m)) collectAssignmentTargets(m.expression, out);
    }
  } else if (ts.isArrayLiteralExpression(u)) {
    out.add(u);
    for (const el of u.elements) collectAssignmentTargets(ts.isSpreadElement(el) ? el.expression : el, out);
  } else if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    collectAssignmentTargets(u.left, out); // a default value inside a pattern: `[x = 1]`
  }
}

/** One condition (cinatra#5356): the OUTERMOST boolean expression built from `&&`, `||`, `!`, unwrap
 *  wrappers and parentheses. `values` gets the string members of every equality comparison (`===`,
 *  `==`, `!==`, `!=`) in it, at any depth of `!` and wrappers. `parts` gets the nodes of the condition's
 *  OWN structure only: each `&&`, `||` and `!` and the wrappers that lead to one. A comparison belongs
 *  to the condition through `values`. Every other operand is a border (an array or object literal, a
 *  call, a ternary, an arrow function, a `??`, anything else): it is not a part, so the walk reads it
 *  exactly as if it stood alone. */
function readCondition(node, parts, values) {
  const u = unwrap(node);
  if (isEquality(u)) {
    values.push(stringValue(u.left), stringValue(u.right));
    return;
  }
  if (!isLogical(u) && !isNot(u)) return; // a border: not part of this condition
  for (let w = node; ; w = w.expression) {
    parts.add(w); // the wrappers on the way down, then the `&&`, `||` or `!` itself
    if (w === u) break;
  }
  if (isLogical(u)) {
    readCondition(u.left, parts, values);
    readCondition(u.right, parts, values);
  } else {
    readCondition(u.operand, parts, values);
  }
}

/** The members of each closed set in one file (cinatra#5356), as `{ node, position, values }`. A set
 *  is: the string elements of an array literal (`new Set([...])` and `z.enum([...])` take one); the
 *  string members of a union type, flattened through parentheses and nested unions (the outermost
 *  union only); the string `case` labels of one switch; the string members of the equality
 *  comparisons of one condition (readCondition); and the written keys of an object literal
 *  (memberKey). Every member is read after unwrap, so an equivalent spelling gives the same set.
 *
 *  THE WALK'S MARKS, and the one reading each switches off for the marked node itself (its children
 *  are always walked with every reading):
 *  - `targets`: an object or array literal that is an assignment target is a destructuring pattern,
 *    not a value; it is not read as an array or as object keys.
 *  - `conditionParts`: a `&&`, `||`, `!` or wrapper that is already part of an outer condition does
 *    not start a second condition. Nothing else is switched off: a set that stands as an operand of a
 *    condition is read exactly as if it stood alone.
 *  - `nestedUnions`: a union inside a union (through parentheses) was read with the outer one and does
 *    not start a second union set. */
function closedSets(sf) {
  const sets = [];
  const targets = new Set();
  const conditionParts = new Set();
  const nestedUnions = new Set();
  const flattenUnion = (t, values) => {
    const u = unwrapType(t);
    if (ts.isUnionTypeNode(u)) {
      nestedUnions.add(u);
      for (const m of u.types) flattenUnion(m, values);
    } else values.push(ts.isLiteralTypeNode(u) ? stringValue(u.literal) : null);
  };
  const visit = (n) => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) collectAssignmentTargets(n.left, targets);
    if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && !ts.isVariableDeclarationList(n.initializer)) {
      collectAssignmentTargets(n.initializer, targets);
    }
    if (ts.isArrayLiteralExpression(n)) {
      if (!targets.has(n)) sets.push({ node: n, position: "array literal", values: n.elements.map(stringValue) });
    } else if (ts.isObjectLiteralExpression(n)) {
      if (!targets.has(n)) sets.push({ node: n, position: "object keys", values: n.properties.map(memberKey) });
    } else if (ts.isUnionTypeNode(n)) {
      if (!nestedUnions.has(n)) {
        const values = [];
        flattenUnion(n, values);
        sets.push({ node: n, position: "union type", values });
      }
    } else if (ts.isCaseBlock(n)) {
      sets.push({ node: n, position: "switch cases", values: n.clauses.map((c) => (ts.isCaseClause(c) ? stringValue(c.expression) : null)) });
    } else if (isLogical(unwrap(n)) || isNot(unwrap(n))) {
      if (!conditionParts.has(n)) {
        const values = [];
        readCondition(n, conditionParts, values);
        sets.push({ node: n, position: "one condition", values });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return sets;
}

/** The members of a closed set that `pack-short-name-set-in-core` reports, or null: the distinct
 *  string members that are short names of `vocabulary` (sorted, `found`) and the packs that own them
 *  (sorted, `owners`), when they are two or more names of two or more packs. cinatra#5490: one pack
 *  may declare several names (its leaf and its manifest names); a set of the names of ONE pack is
 *  not a set of extensions. */
function shortNameSetMembers(values, vocabulary) {
  const found = [...new Set(values.filter((v) => v !== null && vocabulary.has(v)))].sort();
  if (found.length < 2) return null;
  const owners = [...new Set(found.flatMap((v) => vocabulary.get(v)))].sort();
  return owners.length < 2 ? null : { found, owners };
}

/** `pack-short-name-set-in-core` (cinatra#5356, stage 1): a closed set (closedSets) whose string
 *  members are EXACTLY the short names of two or more different packs (packShortNames). A set of
 *  extensions is a decision written for those extensions: a list of site systems, of LLM providers, of
 *  agent lanes. One finding per set, at the line where the set starts; its detail is the short names
 *  found, sorted, with the position. The same files, parser and exclusions as scanPackLeafLiterals. */
export function scanPackShortNameSets({ file, text, packs, declaredNames = new Map(), skillNames = new Map() }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const names = packShortNames(packs, declaredNames);
  // cinatra#5512: the same sets read once more with the capability skill names added (withSkills).
  const merged = new Map(declaredNames);
  for (const [n, owners] of skillNames) merged.set(n, [...new Set([...(merged.get(n) ?? []), ...owners])]);
  const withSkills = skillNames.size ? packShortNames(packs, merged) : null;
  const out = [];
  const counts = new Map();
  // Returns the matched names of the finding it reported for the set, or null when it reported none.
  const read = (set, vocabulary, rule, reportedBefore = null) => {
    const members = shortNameSetMembers(set.values, vocabulary);
    if (!members) return null;
    const { found, owners } = members;
    if (reportedBefore && reportedBefore.join("\n") === found.join("\n")) return null;
    out.push(
      finding(
        rule,
        file,
        sf.getLineAndCharacterOfPosition(set.node.getStart(sf)).line + 1,
        occurrenceDetail(counts, rule, `${found.join(", ")} (${set.position})`),
        `core holds a closed set of the extensions ${owners.join(", ")} by their short names; behaviour follows a declaration, never a list of extensions`,
      ),
    );
    return found;
  };
  for (const set of closedSets(sf)) {
    const reported = read(set, names, PACK_SHORT_NAME_SET_RULE);
    // pack-skill-name-set-in-core: steps back only where the rule above reported this same set with
    // the same matched names.
    if (withSkills) read(set, withSkills, PACK_SKILL_NAME_SET_RULE, reported);
  }
  return out;
}

/** `vendor-short-name-decision-in-core` (cinatra#5356, stage 2): the rule id of one vendor short
 *  name compared with a value of connector or provider identity. */
export const VENDOR_DECISION_RULE = "vendor-short-name-decision-in-core";

/** The last names that mark a value of connector or provider identity (cinatra#5356, stage 2),
 *  lower case, matched as the END of the operand's last name, case ignored. Derived from what core's
 *  comparisons with a vendor short name compare today. */
export const IDENTITY_NAME_ENDINGS = ["provider", "connectorid", "connectorkey", "slug", "vendor", "packagename"];

/** The text of an identity operand, or null: after unwrap, an identifier, or a chain of property
 *  accesses (no call, no element access, no `?.`) down to an identifier or `this`, whose last name
 *  ends with one of IDENTITY_NAME_ENDINGS (case ignored). */
function identityOperandText(node, sf) {
  const u = node && unwrap(node);
  if (!u) return null;
  let link = u;
  while (ts.isPropertyAccessExpression(link)) {
    if (link.questionDotToken) return null;
    link = link.expression;
  }
  if (!(ts.isIdentifier(link) || link.kind === ts.SyntaxKind.ThisKeyword)) return null;
  const last = ts.isIdentifier(u) ? u.text : ts.isPropertyAccessExpression(u) ? u.name.text : null;
  if (!last) return null;
  const lower = last.toLowerCase();
  return IDENTITY_NAME_ENDINGS.some((e) => lower.endsWith(e)) ? u.getText(sf) : null;
}

/** One vendor short name used as a decision key on an identity value (cinatra#5356, stage 2). Read
 *  with the TypeScript parser, in the files the leaf rule reads: an equality comparison (`===`,
 *  `==`, `!==`, `!=`) whose one side is a string literal or a template without a substitution
 *  (after unwrap) equal to a short name of `vendors` (deriveVendorShortNames), and whose other side
 *  is an identity operand (identityOperandText); and a `case` label of such a value in a `switch`
 *  over an identity operand. The detail is the short name and the operand; one finding per place. */
export function scanVendorIdentityDecisions({ file, text, vendors }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const counts = new Map();
  const report = (name, operand, node, position) => {
    const v = vendors.get(name);
    out.push(
      vendorFinding(
        name,
        VENDOR_DECISION_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_DECISION_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
        `core decides on the vendor extension ${v.packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  };
  walk(sf, (n) => {
    if (isEquality(n)) {
      for (const [lit, other] of [[n.left, n.right], [n.right, n.left]]) {
        const name = stringValue(lit);
        if (name === null || !vendors.has(name)) continue;
        const operand = identityOperandText(other, sf);
        if (operand) report(name, operand, n, "comparison");
      }
    } else if (ts.isSwitchStatement(n)) {
      const operand = identityOperandText(n.expression, sf);
      if (!operand) return;
      for (const c of n.caseBlock.clauses) {
        if (!ts.isCaseClause(c)) continue;
        const name = stringValue(c.expression);
        if (name !== null && vendors.has(name)) report(name, operand, c, "switch case");
      }
    }
  });
  return out;
}

/** `vendor-short-name-decision-in-core-screen` (cinatra#5481, stage 1): one vendor short name
 *  compared with ANY value in a core screen file. Its own rule id, because the base guard never lets
 *  a rule it already ratchets gain an entry: `vendor-short-name-decision-in-core` stays shrink-only,
 *  and this reading is seeded once. */
export const VENDOR_SCREEN_DECISION_RULE = "vendor-short-name-decision-in-core-screen";

/** The file kinds the two vendor decision readings split between them (cinatra#5481, stage 3): a
 *  screen file (`.tsx`, `.jsx`) for `vendor-short-name-decision-in-core-screen`, every other product
 *  source kind (`.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`; a declaration file is never read) for
 *  `vendor-short-name-decision-in-core-code`. */
const SCREEN_FILE_RE = /\.[jt]sx$/;
const CODE_FILE_RE = /\.[cm]?[jt]s$/;

/** One vendor short name used as a decision key in a core screen file (cinatra#5481, stage 1). The
 *  value compared needs no declaration and no name: what is read is the literal. Read with the
 *  TypeScript parser, in the files the leaf rule reads whose name ends in `.tsx`: an equality
 *  comparison (`===`, `==`, `!==`, `!=`) whose one side is a string literal or a template without a
 *  substitution (after unwrap) equal to a short name of `vendors` (deriveVendorShortNames), whatever
 *  the other side is (a local, a property, a call, an optional chain); and such a `case` label of a
 *  `switch` over any expression. A place that `vendor-short-name-decision-in-core` reports (its other
 *  side is an identity operand) is left to that rule.
 *
 *  NOT READ in this stage: the same comparisons in `.ts` files, where core compares the short name
 *  `github` with the source kind of an installed package (where a package came from, a value of
 *  core's own), which the literal alone cannot tell from a branch on the extension (stage 2,
 *  scanVendorCodeDecisions, reads them with a position check); `.includes(...)` calls, element
 *  access (`x["name"]`) and object keys (stage 3, scanVendorLookups, reads the first two).
 *
 *  Stage 3 (cinatra#5481): a `.jsx` file is a screen file too and is read here the same way. */
export function scanVendorScreenDecisions({ file, text, vendors, readTags = false }) {
  if (!SCREEN_FILE_RE.test(file)) return [];
  // A screen's tags are read, except for the names whose tags count at a connection only.
  const isTag = readTags === "connection" ? exemptTag(readTags) : () => false;
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const counts = new Map();
  const report = (name, operand, node, position) => {
    const v = vendors.get(name);
    out.push(
      vendorFinding(
        name,
        VENDOR_SCREEN_DECISION_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_SCREEN_DECISION_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
        `a core screen decides on the vendor extension ${v.packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  };
  walk(sf, (n) => {
    if (isEquality(n)) {
      for (const [lit, other] of [[n.left, n.right], [n.right, n.left]]) {
        const name = stringValue(lit);
        if (name === null || !vendors.has(name) || identityOperandText(other, sf) || isTag(other)) continue;
        report(name, unwrap(other).getText(sf), n, "comparison");
      }
    } else if (ts.isSwitchStatement(n)) {
      if (identityOperandText(n.expression, sf) || isTag(n.expression)) return;
      for (const c of n.caseBlock.clauses) {
        if (!ts.isCaseClause(c)) continue;
        const name = stringValue(c.expression);
        if (name !== null && vendors.has(name)) report(name, unwrap(n.expression).getText(sf), c, "switch case");
      }
    }
  });
  return out;
}

/** `vendor-short-name-decision-in-core-code` (cinatra#5481, stage 2): the reading of stage 1 in core
 *  `.ts` files. Its own rule id for the same reason as stage 1: the base guard never lets a rule it
 *  already ratchets gain an entry, so this reading is seeded once and then only shrinks. */
export const VENDOR_CODE_DECISION_RULE = "vendor-short-name-decision-in-core-code";

const CONNECTION_NAME_RE = /connector|connection/i;

/** True when `node` (after unwrap) is a TAG position: an identifier, or a chain of property accesses
 *  (`?.` allowed) down to an identifier or `this`, whose last name is `type` or `kind`, or ends in
 *  the camelCase word part `Type` or `Kind` (`sourceType`, `declaredType`, `sourceKind`). A
 *  comparison of a string with a tag reads the variant of a tagged value of core's own (where an
 *  installed package came from: `source.type === "github"`), not an extension's identity. */
function isTagOperand(node) {
  const u = node && unwrap(node);
  if (!u) return false;
  let link = u;
  while (ts.isPropertyAccessExpression(link)) {
    link = link.expression;
  }
  if (!(ts.isIdentifier(link) || link.kind === ts.SyntaxKind.ThisKeyword)) return false;
  const last = ts.isIdentifier(u) ? u.text : ts.isPropertyAccessExpression(u) ? u.name.text : null;
  return last !== null && /(?:^(?:type|kind)|(?:Type|Kind))$/.test(last);
}

/** Does a name or a string in this expression or type say connector or connection? A comment does not. */
function namesConnection(node) {
  if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node) || ts.isStringLiteralLike(node)) && CONNECTION_NAME_RE.test(node.text)) return true;
  return ts.forEachChild(node, namesConnection) ?? false;
}

// The names core gives a tag of its own, one or many: `RowKind`, `row_kind`, `ROW_KIND`, `kindOf`, `ROW_KINDS`,
// `KIND_ORDER`. A name that says what stands behind a tag (`systemByKind`,
// `labelForType`, `SYSTEM_PER_KIND`) is none.
const OWN_TAG_RE = /(?:(?:^|_)(?:type|kind)s?|(?:Type|Kind)s?|(?:^|_)(?:TYPE|KIND)S?)(?:Of|_?(?:Enum|Set|List|Order|ENUM|SET|LIST|ORDER))?$/;
const KEYED_BY_TAG_RE = /(?:^(?:by|for|per)|By|For|Per)(?:Type|Kind)|(?:^|_)(?:by|for|per)_(?:type|kind)|(?:^|_)(?:BY|FOR|PER)_(?:TYPE|KIND)/;
const isOwnTagName = (name) => OWN_TAG_RE.test(name) && !KEYED_BY_TAG_RE.test(name);

/** Does this expression end in a tag of core's own? Its last name is one (`row.kind`, `rows[0].kind`,
 *  `getRow().kind`, `row["kind"]`, `rowKind()`, `ROW_KIND`), and the expression names no connector and
 *  no connection. */
function isOwnTagOperand(node) {
  let u = node && unwrap(node);
  if (!u || namesConnection(node)) return false;
  while (ts.isCallExpression(u) || ts.isAwaitExpression(u)) u = unwrap(u.expression);
  const last = ts.isIdentifier(u) ? u.text
    : ts.isPropertyAccessExpression(u) ? u.name.text
    : ts.isElementAccessExpression(u) ? stringValue(u.argumentExpression) : null;
  return last !== null && isOwnTagName(last);
}

function exemptTag(readTags) {
  if (readTags === "connection") {
    return isOwnTagOperand;
  }
  return readTags ? () => false : isTagOperand;
}

/** A type that names a tag of core's own: `RowKind`, `rows.RowKind`, `import("./rows").RowKind`, `Row["kind"]`, `NonNullable<Row["kind"]>`,
 *  `typeof row.kind`, `(typeof ROW_KINDS)[number]`. */
function isTagType(type) {
  const t = unwrapType(type);
  if (!t || namesConnection(t)) return false;
  if (ts.isTypeQueryNode(t)) return isOwnTagName((t.exprName.right ?? t.exprName).text);
  if (ts.isIndexedAccessTypeNode(t)) {
    return t.indexType.kind === ts.SyntaxKind.NumberKeyword ? isTagType(t.objectType) : isOwnTagName(literalTypeValue(t.indexType) ?? "");
  }
  const name = ts.isTypeReferenceNode(t) ? t.typeName : ts.isImportTypeNode(t) ? t.qualifier : null;
  if (!name) return false;
  return name.text === "NonNullable" ? isTagType(t.typeArguments?.[0]) : isOwnTagName((name.right ?? name).text);
}

/** One vendor short name used as a decision key in a core `.ts` file (cinatra#5481, stage 2). Read as
 *  scanVendorScreenDecisions reads a `.tsx` file (the same forms, the same derived vendor set, the
 *  same hand-off of an identity operand to `vendor-short-name-decision-in-core`), in the files the
 *  leaf rule reads whose name ends in `.ts`, with one position check more: a comparison whose other
 *  side, or a `switch` whose expression, is a tag operand (isTagOperand) is not read. There core
 *  compares the short name `github` with the install source kind of a package, a value of its own.
 *
 *  Stage 3 (cinatra#5481) reads the same in `.mts`, `.cts`, `.js`, `.mjs` and `.cjs` files
 *  (CODE_FILE_RE); `.includes(...)` on an array literal and element access are read by
 *  scanVendorLookups.
 *
 *  NOT READ: other call arguments; object keys; names outside the derived vendor set. A value of
 *  extension identity that is NAMED as a tag (`connector.type === "<short name>"`) is not read; that
 *  takes a disguise, so it is a stated limit. The run with the declared provider names passes
 *  `readTags`, and there a tag operand is read like any other, in every reading that has the
 *  exemption. */
export function scanVendorCodeDecisions({ file, text, vendors, readTags = false }) {
  if (!CODE_FILE_RE.test(file) || DECLARATION_FILE_RE.test(file)) return [];
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const isTag = exemptTag(readTags);
  const out = [];
  const counts = new Map();
  const report = (name, operand, node, position) => {
    const v = vendors.get(name);
    out.push(
      vendorFinding(
        name,
        VENDOR_CODE_DECISION_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_CODE_DECISION_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
        `core decides on the vendor extension ${v.packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  };
  walk(sf, (n) => {
    if (isEquality(n)) {
      for (const [lit, other] of [[n.left, n.right], [n.right, n.left]]) {
        const name = stringValue(lit);
        if (name === null || !vendors.has(name) || identityOperandText(other, sf) || isTag(other)) continue;
        report(name, unwrap(other).getText(sf), n, "comparison");
      }
    } else if (ts.isSwitchStatement(n)) {
      if (identityOperandText(n.expression, sf) || isTag(n.expression)) return;
      for (const c of n.caseBlock.clauses) {
        if (!ts.isCaseClause(c)) continue;
        const name = stringValue(c.expression);
        if (name !== null && vendors.has(name)) report(name, unwrap(n.expression).getText(sf), c, "switch case");
      }
    }
  });
  return out;
}

/** `vendor-short-name-lookup-in-core` (cinatra#5481, stage 3): one vendor short name used as a
 *  lookup key, in a membership test on an array literal or in an element access. Its own rule id for
 *  the reason of the two stages before it: the base guard never lets a rule it already ratchets gain
 *  an entry. */
export const VENDOR_LOOKUP_RULE = "vendor-short-name-lookup-in-core";

/** One vendor short name used as a lookup key in a core product file of any source kind
 *  (cinatra#5481, stage 3). Read with the TypeScript parser, in the files the leaf rule reads, at two
 *  positions:
 *  - `.includes(<value>)` (also `?.includes`) called on an array literal (after unwrap) that holds a
 *    string literal or a template without a substitution equal to a short name of `vendors`
 *    (deriveVendorShortNames), one finding per short name, `<name> vs <value> (includes)`. Not read:
 *    a call whose first argument is a tag operand (isTagOperand: the install source kind, as in
 *    scanVendorCodeDecisions), and an array that `pack-short-name-set-in-core` reports as a closed set
 *    (two or more short names of two or more packs, shortNameSetMembers over `shortNames`, the
 *    packShortNames of the run): such a place stays with that rule, so it is recorded once.
 *  - an element access whose key (after unwrap) is such a string (`table["<name>"]`, also `?.[`),
 *    `<name> vs <receiver> (element access)`.
 *
 *  The callee, the receiver and the argument are read after unwrap (parentheses, `as`, `satisfies`,
 *  `!`, `<T>`), also through `?.`: `[..].includes!(x)` and `([..].includes)(x)` are read as
 *  `[..].includes(x)` is.
 *
 *  NOT READ: `.includes` on anything but an array literal (a named list, `list.includes("<name>")`;
 *  stage 4, scanVendorIncludesArguments, reads a short name as the argument), other calls (`.has`,
 *  `.indexOf`, `.some`: stage 5, scanVendorCallLookups, reads them), object keys, and names outside
 *  the derived vendor set.
 *  A list built elsewhere and named reaches the membership test only through a binding; following
 *  bindings is a later stage. Stated limits, as for stage 5: the computed spelling of the method
 *  (`list["includes"](x)`) and a method taken off its receiver (`const has = list.includes.bind(list)`)
 *  are not read, as they take a disguise. */
export function scanVendorLookups({ file, text, vendors, shortNames = new Map(), readTags = false }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const isTag = exemptTag(readTags);
  const out = [];
  const counts = new Map();
  const report = (name, operand, node, position) => {
    const v = vendors.get(name);
    out.push(
      vendorFinding(
        name,
        VENDOR_LOOKUP_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_LOOKUP_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
        `core looks up the vendor extension ${v.packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  };
  walk(sf, (n) => {
    // The callee is read after unwrap, as the receiver and the argument are: `list.includes!("x")` and
    // `(list.includes)("x")` run the same membership test.
    const callee = ts.isCallExpression(n) ? unwrap(n.expression) : null;
    if (callee && ts.isPropertyAccessExpression(callee) && callee.name.text === "includes") {
      const list = unwrap(callee.expression);
      if (!ts.isArrayLiteralExpression(list) || isTag(n.arguments[0])) return;
      const values = list.elements.map(stringValue);
      if (shortNameSetMembers(values, shortNames)) return;
      const value = n.arguments[0] ? unwrap(n.arguments[0]).getText(sf) : "";
      for (const name of new Set(values.filter((v) => v !== null && vendors.has(v)))) report(name, value, n, "includes");
    } else if (ts.isElementAccessExpression(n)) {
      const name = stringValue(n.argumentExpression);
      if (name !== null && vendors.has(name)) report(name, unwrap(n.expression).getText(sf), n, "element access");
    }
  });
  return out;
}

/** `vendor-short-name-includes-in-core` (cinatra#5481, stage 4): one vendor short name as the
 *  argument of `.includes`. Its own rule id for the reason of the stages before it: the base guard
 *  never lets a rule it already ratchets gain an entry, so this reading is seeded once and then only
 *  shrinks. */
export const VENDOR_INCLUDES_RULE = "vendor-short-name-includes-in-core";

/** One vendor short name as the argument of `.includes` in a core product file of any source kind
 *  (cinatra#5481, stage 4). Read with the TypeScript parser, in the files the leaf rule reads: a call
 *  `<receiver>.includes(<name>)` (also `?.includes`) whose first argument (after unwrap) is a string
 *  literal or a template without a substitution equal to a short name of `vendors`
 *  (deriveVendorShortNames), whatever the receiver is (a named list, a string, a call result),
 *  `<name> vs <receiver> (includes argument)`. Not read: a receiver that is a tag operand
 *  (isTagOperand: the install source kind, as in scanVendorCodeDecisions). The callee, the receiver
 *  and the argument are read after unwrap (parentheses, `as`, `satisfies`, `!`, `<T>`), also through
 *  `?.`: `list.includes!("<name>")` and `(list.includes)("<name>")` are read as
 *  `list.includes("<name>")` is.
 *
 *  NOT READ: other calls with such an argument (`.has`, `.indexOf`: stage 5, scanVendorCallLookups,
 *  reads them; `.startsWith`, a lookup function
 *  such as `surfaceFor("<name>")`), the type position (`T["<name>"]`), object keys, and names
 *  outside the derived vendor set. Stated limits: a string assembled at run time (`"open" + "ai"`)
 *  is not a literal, the computed spelling of the method (`list["includes"]("<name>")`) is not
 *  read, and neither is a method taken off its receiver (`list.includes.bind(list)`); each takes a
 *  disguise. */
export function scanVendorIncludesArguments({ file, text, vendors, readTags = false }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const isTag = exemptTag(readTags);
  const out = [];
  const counts = new Map();
  walk(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    // The callee is read after unwrap, as the receiver and the argument are: `list.includes!("x")` and
    // `(list.includes)("x")` run the same membership test.
    const callee = unwrap(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "includes") return;
    const name = n.arguments[0] ? stringValue(n.arguments[0]) : null;
    if (name === null || !vendors.has(name) || isTag(callee.expression)) return;
    const receiver = unwrap(callee.expression).getText(sf);
    out.push(
      vendorFinding(
        name,
        VENDOR_INCLUDES_RULE,
        file,
        sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_INCLUDES_RULE, `${name} vs ${receiver.split(/\s+/).join("")} (includes argument)`),
        `core tests a value for the vendor extension ${vendors.get(name).packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  });
  return out;
}

/** `vendor-short-name-call-in-core` (cinatra#5481, stage 5): one vendor short name in a `.has`,
 *  `.indexOf` or `.some` lookup. Its own rule id for the reason of the stages before it: the base guard
 *  never lets a rule it already ratchets gain an entry, so this reading is seeded once and then only
 *  shrinks. */
export const VENDOR_CALL_RULE = "vendor-short-name-call-in-core";

/** The SDK file that declares the host's port names (`HOST_PORT_NAMES`, the frozen port set). */
export const HOST_PORT_NAMES_FILE = "packages/sdk-extensions/src/host-context.ts";

/** The host port names the SDK declares: the string members of `export const HOST_PORT_NAMES = [...]`
 *  in HOST_PORT_NAMES_FILE, read with the TypeScript parser (the list is never typed again here). A
 *  missing file, a missing or empty list, or a member that is not a string fails closed. */
export function loadHostPortNames(repoRoot) {
  const abs = join(repoRoot, HOST_PORT_NAMES_FILE);
  if (!existsSync(abs)) throw vendorReadFailure(`${HOST_PORT_NAMES_FILE} is missing (the host port names)`);
  const sf = ts.createSourceFile(HOST_PORT_NAMES_FILE, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let names = null;
  walk(sf, (n) => {
    if (names || !ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || n.name.text !== "HOST_PORT_NAMES") return;
    const list = n.initializer && unwrap(n.initializer);
    if (!list || !ts.isArrayLiteralExpression(list)) return;
    const values = list.elements.map(stringValue);
    if (values.length > 0 && !values.includes(null)) names = new Set(values);
  });
  if (!names) throw vendorReadFailure(`${HOST_PORT_NAMES_FILE} declares no HOST_PORT_NAMES list of strings`);
  return names;
}

/** The elements of a literal list receiver (after unwrap): an array literal, or `new Set([...])` over
 *  one; else null. */
function literalListValues(node) {
  const u = node && unwrap(node);
  if (!u) return null;
  if (ts.isArrayLiteralExpression(u)) return u.elements.map(stringValue);
  if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "Set" && u.arguments?.length === 1) {
    const inner = unwrap(u.arguments[0]);
    if (ts.isArrayLiteralExpression(inner)) return inner.elements.map(stringValue);
  }
  return null;
}

/** One vendor short name in a `.has`, `.indexOf` or `.some` lookup in a core product file of any
 *  source kind (cinatra#5481, stage 5). Read with the TypeScript parser, in the files the leaf rule
 *  reads, at two positions (also `?.`):
 *  - the ARGUMENT: `<receiver>.has(<name>)` and `<receiver>.indexOf(<name>)` whose first argument
 *    (after unwrap) is a string literal or a template without a substitution equal to a short name of
 *    `vendors` (deriveVendorShortNames), whatever the receiver is (a literal list included),
 *    `<name> vs <receiver> (has argument)` or `(indexOf argument)`. Not read: a receiver that is a
 *    tag operand (isTagOperand), and a `.has` argument that is one of the host port names the SDK
 *    declares (`portNames`, loadHostPortNames) on a receiver that is not a literal list: that call is a
 *    port grant (`granted.has("<port>")`), which tests the granted port set, never a literal list.
 *  - the RECEIVER: `.has(<value>)`, `.indexOf(<value>)` or `.some(<predicate>)` called on a literal
 *    list (an array literal or `new Set([...])` over one, after unwrap) that holds such a short name,
 *    one finding per short name, `<name> vs <value> (has)`, `(indexOf)` or `(some)`. Not read: a call
 *    whose first argument is a tag operand, and a list that `pack-short-name-set-in-core` reports as a
 *    closed set (shortNameSetMembers over `shortNames`), which stays with that rule, as in
 *    scanVendorLookups.
 *  The two positions are read independently: one call can cross in both. A short name found in both
 *  positions of one call is one finding (the receiver reading's); different short names are one
 *  finding each. A tag operand in one position skips the reading of the other, as a comparison with
 *  a tag is not read: the call then tests core's own tagged value.
 *  A short name compared inside a `.some` predicate (`(n) => n === "<name>"`) is a comparison, read by
 *  the comparison rules of the stages before.
 *
 *  NOT READ: a named list or set (`PROVIDERS.has(x)`: following bindings is a later stage), a short
 *  name as the argument of other calls (`.startsWith`, a lookup function such as
 *  `surfaceFor("<name>")`), the type position (`T["<name>"]`), object keys, and names outside the
 *  derived vendor set. The callee, the receiver and the argument are read after unwrap (parentheses,
 *  `as`, `satisfies`, `!`, `<T>`), also through `?.` and `.has?.(...)`.
 *
 *  Stated limits: a short name that is also a declared host port name is not read as the argument of
 *  `.has` on a receiver that is not a literal list; the computed spelling of the method
 *  (`enabled["has"]("<name>")`) is not read, as it is deliberately unusual; a method taken off its
 *  receiver (`const has = set.has.bind(set)`, `Set.prototype.has.call(set, "<name>")`) is not read; a
 *  string assembled at run time (concatenation, a template with a substitution) is not a literal. All
 *  but the first take a disguise. Next stages: a short name held in a named constant and passed
 *  (`set.has(QUILL)`), and other lookup methods (`.get`, `.find`, `.findIndex`, `.lastIndexOf`,
 *  `.every`, `.filter`), with the bindings and lookup functions above. */
export function scanVendorCallLookups({ file, text, vendors, portNames = new Set(), shortNames = new Map(), readTags = false }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const isTag = exemptTag(readTags);
  const out = [];
  const counts = new Map();
  const report = (name, operand, node, position) => {
    out.push(
      vendorFinding(
        name,
        VENDOR_CALL_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, VENDOR_CALL_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
        `core looks up the vendor extension ${vendors.get(name).packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
      ),
    );
  };
  walk(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    // The callee, the receiver and the argument are each read after unwrap (parentheses, `as`,
    // `satisfies`, `!`, `<T>`): `enabled.has!("x")` and `(enabled.has)("x")` run the same lookup.
    const callee = unwrap(n.expression);
    if (!ts.isPropertyAccessExpression(callee)) return;
    const method = callee.name.text;
    if (method !== "has" && method !== "indexOf" && method !== "some") return;
    const receiver = callee.expression;
    const argument = n.arguments[0];
    // The two positions are read independently; a short name found in both of one call is reported
    // once, by the receiver reading.
    const list = literalListValues(receiver);
    const reported = new Set();
    if (list && !isTag(argument) && !shortNameSetMembers(list, shortNames)) {
      const value = argument ? unwrap(argument).getText(sf) : "";
      for (const name of new Set(list.filter((v) => v !== null && vendors.has(v)))) {
        report(name, value, n, method);
        reported.add(name);
      }
    }
    if (method === "some") return;
    const name = argument ? stringValue(argument) : null;
    if (name === null || !vendors.has(name) || reported.has(name) || isTag(receiver)) return;
    // A port grant tests the granted port set, a value; a literal list is never one.
    if (method === "has" && !list && portNames.has(name)) return;
    report(name, unwrap(receiver).getText(sf), n, `${method} argument`);
  });
  return out;
}

/** `vendor-short-name-key-in-core` (cinatra#5481, stage 6): one vendor short name as a key of an
 *  object literal that is a lookup table. Its own rule id for the reason of the stages before it: the
 *  base guard never lets a rule it already ratchets gain an entry, so this reading is seeded once and
 *  then only shrinks. */
export const VENDOR_KEY_RULE = "vendor-short-name-key-in-core";

/** The generic types that hold a table type and keep its keys: `Readonly<T>`, `Partial<T>`, `Required<T>`. */
const TABLE_TYPE_HOLDERS = new Set(["Readonly", "Partial", "Required"]);

/** The names a file declares as a type alias or an interface, anywhere in the file (cinatra#5481,
 *  stage 7): a cheap first test, so the checker runs only for a name that can be a same-file table. */
function declaredTypeNames(sf) {
  const names = new Set();
  walk(sf, (n) => {
    if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) names.add(n.name.text);
  });
  return names;
}

/** A program over one file alone, with the TypeScript checker (cinatra#5481, stage 6): no library, no
 *  module resolution, so an imported name resolves to its import and nothing outside the file is read.
 *  A caller that holds the parsed file passes it as `parsed`, so the checker answers for its nodes. */
function singleFileChecker(file, text, parsed = null) {
  const kind = scriptKindOf(file);
  // The program gives the file the name it asked for, so a parsed file keeps its own.
  const name = parsed?.fileName ?? `/core-border-lookup/file${kind === ts.ScriptKind.TSX ? ".tsx" : kind === ts.ScriptKind.JSX ? ".jsx" : ".ts"}`;
  const sf = parsed ?? ts.createSourceFile(name, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, kind);
  const host = {
    getSourceFile: (f) => (f === name ? sf : undefined),
    getDefaultLibFileName: () => "/core-border-lookup/lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/core-border-lookup",
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (f) => f === name,
    readFile: (f) => (f === name ? text : undefined),
    directoryExists: () => true,
    getDirectories: () => [],
  };
  const options = { noLib: true, noResolve: true, allowJs: true, types: [], target: ts.ScriptTarget.Latest, jsx: ts.JsxEmit.Preserve };
  return { sf, checker: ts.createProgram({ rootNames: [name], options, host }).getTypeChecker() };
}

/** A resolver of table type names for one file (cinatra#5481, stage 7): given a type reference without
 *  type arguments, the declaration that name stands for in its own scope, read by the TypeScript checker
 *  over the file alone, when that is a type alias or an interface of this file without type parameters
 *  (and, for an interface, without `extends`, and declared once); else null. An imported name resolves
 *  to its import and is no same-file table; a local type that shadows another reads its own
 *  declaration. The checker runs only for a name the file declares (declaredTypeNames). */
function tableTypeResolver(file, text, sf) {
  const names = declaredTypeNames(sf);
  let state = null;
  return (ref) => {
    if (!names.has(ref.typeName.text)) return null;
    state ??= (() => {
      const { sf: checked, checker } = singleFileChecker(file, text);
      const refs = new Map();
      walk(checked, (n) => {
        if (ts.isTypeReferenceNode(n)) refs.set(`${n.pos}:${n.end}`, n);
      });
      return { checker, refs };
    })();
    const at = state.refs.get(`${ref.pos}:${ref.end}`);
    if (!at) return null;
    const decls = state.checker.getSymbolAtLocation(at.typeName)?.declarations ?? [];
    if (decls.length !== 1) return null;
    const d = decls[0];
    if (ts.isTypeAliasDeclaration(d) && !d.typeParameters?.length) return d;
    if (ts.isInterfaceDeclaration(d) && !d.typeParameters?.length && !d.heritageClauses?.length) return d;
    return null;
  };
}

/** The table a declared type stands for (cinatra#5481, stages 6 and 7), or null, as
 *  `{ keys, signatures }`: `Record<K, V>` gives one signature `{ key: K, value: V }`, a type literal or
 *  an interface gives one per index signature it holds (`{ [n: number]: V; [id: string]: W }` gives
 *  both), and `keys` lists their key types. `Readonly<T>`, `Partial<T>`, `Required<T>`, parentheses and
 *  a table type name of this file (`resolve`, tableTypeResolver: `type M = Record<string, V>`) are read
 *  through. */
function tableTypeOf(type, resolve = null, seen = new Set()) {
  let t = unwrapType(type);
  while (t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && TABLE_TYPE_HOLDERS.has(t.typeName.text) && t.typeArguments?.length === 1) {
    t = unwrapType(t.typeArguments[0]);
  }
  if (!t) return null;
  if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && t.typeName.text === "Record" && t.typeArguments?.length === 2) {
    const key = unwrapType(t.typeArguments[0]);
    return { keys: [key], signatures: [{ key, value: t.typeArguments[1] }] };
  }
  if (resolve && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && !t.typeArguments?.length && !seen.has(t.typeName.text)) {
    const d = resolve(t);
    if (!d) return null;
    const next = new Set(seen).add(t.typeName.text);
    return ts.isTypeAliasDeclaration(d) ? tableTypeOf(d.type, resolve, next) : indexSignatureTable(d.members);
  }
  if (ts.isTypeLiteralNode(t)) return indexSignatureTable(t.members);
  return null;
}

function indexSignatureTable(members) {
  const signatures = members
    .filter((m) => ts.isIndexSignatureDeclaration(m) && m.parameters[0]?.type)
    .map((m) => ({ key: unwrapType(m.parameters[0].type), value: m.type }));
  return signatures.length ? { keys: signatures.map((x) => x.key), signatures } : null;
}

/** The key types of a declared table type, empty when the type is no table type (tableTypeOf). */
function tableKeyTypes(type, resolve = null) {
  return tableTypeOf(type, resolve)?.keys ?? [];
}

/** The value type a table gives one member (cinatra#5481, stage 7), or null: a member named by a
 *  number (`0: ...`, `"0": ...`) takes the value of a `number` index signature when the table has one;
 *  any member takes the value of the first signature whose key type is no `number` and no `symbol`
 *  (a `string` key, an identity type, a union, `PropertyKey`), as TypeScript itself pairs them. */
function memberValueType(table, member) {
  const kindOf = (t) => unwrapType(t)?.kind;
  const name = member.name;
  const numeric = !!name && (ts.isNumericLiteral(name) || (ts.isStringLiteral(name) && /^(?:0|[1-9]\d*)$/.test(name.text)));
  if (numeric) {
    const n = table.signatures.find((x) => kindOf(x.key) === ts.SyntaxKind.NumberKeyword);
    if (n) return n.value;
  }
  const s = table.signatures.find((x) => kindOf(x.key) !== ts.SyntaxKind.NumberKeyword && kindOf(x.key) !== ts.SyntaxKind.SymbolKeyword);
  return s ? s.value : null;
}

/** True when a table's key type admits an extension's identity: `string`, or a named type whose last
 *  name ends with one of IDENTITY_NAME_ENDINGS (case ignored: `LlmProvider`, `ConnectorId`), or a
 *  union that holds one of these; also the global `PropertyKey` (stage 7). A key type of any other
 *  name (a union core declares for its own
 *  values, such as a share network or a host port name) is core's own vocabulary and is not read. */
function isIdentityKeyType(type) {
  const t = unwrapType(type);
  if (!t) return false;
  if (t.kind === ts.SyntaxKind.StringKeyword) return true;
  if (ts.isUnionTypeNode(t)) return t.types.some(isIdentityKeyType);
  if (ts.isTypeReferenceNode(t)) {
    const name = ts.isIdentifier(t.typeName) ? t.typeName.text : t.typeName.right.text;
    // cinatra#5481, stage 7: the global `PropertyKey` is `string | number | symbol`.
    if (ts.isIdentifier(t.typeName) && name === "PropertyKey") return true;
    const lower = name.toLowerCase();
    return IDENTITY_NAME_ENDINGS.some((e) => lower.endsWith(e));
  }
  return false;
}

/** The object literal an expression holds (cinatra#5481, stage 6), read down through parentheses, `!`,
 *  `as T`, `satisfies T`, `<T>` and an `Object.freeze(...)` call, with the types declared on the way
 *  (`as const` declares none), innermost first; null when the expression holds no object literal. */
function heldObjectLiteral(expr, types) {
  const n = expr;
  if (!n) return null;
  if (ts.isObjectLiteralExpression(n)) return { object: n, types };
  if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) return heldObjectLiteral(n.expression, types);
  if (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)) {
    const isConst = ts.isTypeReferenceNode(n.type) && ts.isIdentifier(n.type.typeName) && n.type.typeName.text === "const";
    return heldObjectLiteral(n.expression, isConst ? types : [n.type, ...types]);
  }
  if (ts.isCallExpression(n) && n.arguments.length >= 1) {
    const callee = unwrap(n.expression);
    const owner = ts.isPropertyAccessExpression(callee) ? unwrap(callee.expression) : null;
    if (owner && ts.isIdentifier(owner) && owner.text === "Object" && callee.name.text === "freeze") return heldObjectLiteral(n.arguments[0], types);
  }
  return null;
}

/** Where each object literal of a file stands (cinatra#5481, stage 6), as a Map from the literal to
 *  `{ types, name, decl }`: the types declared on it (heldObjectLiteral; the type of the declaration it
 *  initializes comes last), the name of that declaration (`const NAME = ...`, a class property
 *  `NAME = ...` or `#NAME = ...`), else null, and that declaration node, else null. A literal under
 *  `as`, `satisfies` or `<T>` that initializes no declaration gets those types and no name. A literal
 *  held by anything else (an argument, a return value, a member of another object) is not in the map,
 *  with two exceptions. One level deep, a plain literal written in a plain literal (#7325,
 *  plainLiteralMembers) is placed with the member as decl and `NAME.member` as name. The other
 *  (stage 7) is the value of a member of a placed object whose declared table type
 *  gives that member a value type (tableTypeOf, memberValueType: the index signature that matches the
 *  member's key kind) is placed with that value type and the outer object's name, so the inner table of
 *  `Record<string, Record<string, V>>` is read as a table too. */
function objectLiteralPlaces(sf, resolve = null) {
  const places = new Map();
  walk(sf, (n) => {
    if (ts.isObjectLiteralExpression(n) && places.has(n)) {
      const { types, name, decl } = places.get(n);
      const table = types.map((t) => tableTypeOf(t, resolve)).find((x) => x !== null);
      for (const m of n.properties) {
        if (!ts.isPropertyAssignment(m)) continue;
        if (!table) {
          // #7325, one level: a plain literal written in a plain literal (plainLiteralMembers).
          const key = writtenMemberName(m);
          if (key !== null && decl && ts.isVariableDeclaration(decl) && !decl.type && decl.initializer === n && ts.isObjectLiteralExpression(m.initializer)) {
            places.set(m.initializer, { types: [], name: `${name}.${key}`, decl: m });
          }
          continue;
        }
        const value = memberValueType(table, m);
        if (!value) continue;
        const held = heldObjectLiteral(m.initializer, [value]);
        if (held && !places.has(held.object)) places.set(held.object, { types: held.types, name, decl: null });
      }
    } else if ((ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) && n.initializer) {
      const held = heldObjectLiteral(n.initializer, n.type ? [n.type] : []);
      const named = ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name);
      if (held && !places.has(held.object)) places.set(held.object, { types: held.types, name: named ? n.name.text : null, decl: named ? n : null });
    } else if (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)) {
      const held = heldObjectLiteral(n, []);
      if (held && !places.has(held.object)) places.set(held.object, { types: held.types, name: null, decl: null });
    }
  });
  return places;
}

/** The name of a property written as a plain identifier, string or number; a computed name
 *  (`["a"]`, `[-1]`) is not read (next stage). */
function writtenMemberName(member) {
  const name = member.name;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) ? name.text : null;
}

/** Every declaration of the name written at `at`: the one lookup both readings below share. */
function declarationsOfName(at, checker) {
  return checker.getSymbolAtLocation(at)?.declarations ?? [];
}

/** The members a computed lookup's receiver names, one written level deep (#7325): `NAME.inner`,
 *  `NAME["inner"]` or `NAME[0]`. Each declaration of NAME is read that is a variable without a declared
 *  type whose initializer is an object literal as written, with the member written in it as an object
 *  literal as written. Anything else (a wrapper, a declared type, a deeper path) names none. The
 *  receiver may stand behind parentheses, an assertion or `!`, as on a table read by its own name. */
function plainLiteralMembers(receiver, checker) {
  const node = unwrap(receiver);
  let name = null;
  if (ts.isPropertyAccessExpression(node)) name = node.name.text;
  else if (ts.isElementAccessExpression(node)) {
    name = ts.isNumericLiteral(node.argumentExpression) ? node.argumentExpression.text : stringValue(node.argumentExpression);
  }
  const table = name === null ? null : unwrap(node.expression);
  if (!table || !ts.isIdentifier(table)) return [];
  return declarationsOfName(table, checker).flatMap((decl) => {
    if (!ts.isVariableDeclaration(decl) || decl.type || !decl.initializer || !ts.isObjectLiteralExpression(decl.initializer)) return [];
    const member = [...decl.initializer.properties].reverse().find((m) => writtenMemberName(m) === name);
    return member && ts.isPropertyAssignment(member) && ts.isObjectLiteralExpression(member.initializer) ? [member] : [];
  });
}

/** The declarations a file reads by a computed key that is no string and no tag operand
 *  (cinatra#5481, stage 6), as a Set of `<start>:<end>` of each declaration node. The receiver is a
 *  name (`NAME[id]`, also `?.[`), a plain member one level deep (`NAME.inner[id]`, plainLiteralMembers) or a property of `this` (`this.table[id]`, `this.#table[id]`), and it
 *  is resolved to its declaration by the TypeScript checker over this file alone, so a parameter or
 *  local that shadows a table's name reads that parameter or local, and `this.table` reads the property
 *  of the class `this` stands for (not inside a nested `function`). */
function lookedUpDeclarations(file, text, isTag) {
  const { sf, checker } = singleFileChecker(file, text);
  const out = new Set();
  walk(sf, (n) => {
    if (!ts.isElementAccessExpression(n)) return;
    // #7325: on a member, only a key written as one string or number literal is fixed.
    const members = plainLiteralMembers(n.expression, checker);
    if (members.length) {
      // Only a bare literal is fixed: an assertion around it can name any key.
      const key = n.argumentExpression;
      if (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key) || ts.isNumericLiteral(key)) return;
      // A plain write and a delete read nothing. `+=` and `++` read first, and are not write-only.
      if (ts.isDeleteExpression(ts.walkUpParenthesizedExpressions(n.parent)) || ts.isWriteOnlyAccess(n)) return;
      for (const member of members) out.add(`${member.getStart(sf)}:${member.end}`);
      return;
    }
    if (stringValue(n.argumentExpression) !== null || isTag(n.argumentExpression)) return;
    const receiver = unwrap(n.expression);
    let at = null;
    if (ts.isIdentifier(receiver)) at = receiver;
    else if (ts.isPropertyAccessExpression(receiver) && unwrap(receiver.expression).kind === ts.SyntaxKind.ThisKeyword) at = receiver.name;
    if (!at) return;
    for (const d of declarationsOfName(at, checker)) {
      // Only plainLiteralMembers above selects an object member (not `this` in a method).
      if (!ts.isPropertyAssignment(d)) out.add(`${d.getStart(sf)}:${d.end}`);
    }
  });
  return out;
}

/** One vendor short name as a key of an object literal that is a lookup table, in a core product file
 *  of any source kind (cinatra#5481, stage 6). Read with the TypeScript parser, in the files the leaf
 *  rule reads. A key is a written key (memberKey: a property, a shorthand, a method, a getter or a
 *  setter, named by an identifier, a string or a bracketed string) equal to a short name of `vendors`
 *  (deriveVendorShortNames). The object is a lookup table at one of two positions:
 *  - DECLARED: a type declared on the object (objectLiteralPlaces: `as`, `satisfies`, `<T>`, or the type
 *    of the `const` or class property it initializes, also through `Object.freeze(...)`) is a table type
 *    (tableKeyTypes: `Record<K, V>` or any index signature, also inside `Readonly`, `Partial`, `Required`,
 *    and from stage 7 through a table type name of this file in its own scope, `type M = Record<string, V>`,
 *    resolved by the checker over the file alone, so an imported name is no same-file table)
 *    whose key type admits an extension's identity (isIdentityKeyType: `string`, `PropertyKey`, or a type
 *    named like an identity, `LlmProvider`). `<name> vs <table> (object key)`, where the table is the
 *    declared name, else the declared type. From stage 7 an object that is the value of a member of such
 *    a declared table is read with the table's value type (an inner table of
 *    `Record<string, Record<string, V>>`), named by the outer table.
 *  - LOOKED UP: no table type is declared on the object, it initializes a `const` or class property
 *    NAME, and the same file reads that declaration by a computed key that is no string and no tag
 *    operand (isTagOperand), as `NAME[<key>]`, `NAME.inner[<key>]` (one level, plain literals only)
 *    or, for a class property, `this.NAME[<key>]` (also `?.[`;
 *    lookedUpDeclarations resolves the receiver to its declaration, so a shadowing name reads its own). `<name> vs <NAME> (object key)`. A key that is one of the host port names
 *    the SDK declares (`portNames`, loadHostPortNames) is not read here: an object of port builders is
 *    looked up by port name.
 *  Not read: an object that `pack-short-name-set-in-core` reports as a closed set (two or more short
 *  names of two or more packs, shortNameSetMembers over `shortNames`), which stays with that rule; an
 *  object whose declared key type is any other type (core's own vocabulary: `Record<ShareNetwork, V>`,
 *  `Record<HostPortName, V>`); an object without a declared table type that is not looked up by a
 *  computed key in its file (a value with named fields, such as the host context's ports).
 *
 *  Stated limits: an object returned or passed in place under a function's declared return or
 *  parameter type, a table looked up in another file or through an alias or spread,
 *  a key built at run time (`[QUILL]`, a template with a substitution) and names outside the
 *  derived vendor set are not read. A table whose key type is named against its meaning takes a
 *  disguise. A table type name imported from another file, or with type parameters, is not read through.
 *  The type position is read by scanVendorTypePositions (stage 7). Next stage: the declared identity
 *  property of cinatra#5481. */
export function scanVendorObjectKeys({ file, text, vendors, portNames = new Set(), shortNames = new Map(), readTags = false }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  // The declarations this file reads by a computed key that is no string and no tag operand, resolved
  // only when an object without a declared table type needs them.
  let lookedUp = null;
  const resolve = tableTypeResolver(file, text, sf);
  const places = objectLiteralPlaces(sf, resolve);
  const out = [];
  const counts = new Map();
  walk(sf, (n) => {
    if (!ts.isObjectLiteralExpression(n) || !places.has(n)) return;
    const keys = n.properties.map(memberKey);
    if (!keys.some((k) => k !== null && vendors.has(k))) return;
    if (shortNameSetMembers(keys, shortNames)) return;
    const { types, name, decl } = places.get(n);
    const declared = types.find((t) => tableKeyTypes(t, resolve).length > 0);
    let table = null;
    let lookup = false;
    if (declared) {
      if (!tableKeyTypes(declared, resolve).some(isIdentityKeyType)) return;
      table = name ?? declared.getText(sf);
    } else if (decl !== null && (lookedUp ??= lookedUpDeclarations(file, text, exemptTag(readTags))).has(`${decl.getStart(sf)}:${decl.end}`)) {
      table = name;
      lookup = true;
    } else return;
    n.properties.forEach((member, i) => {
      const key = keys[i];
      if (key === null || !vendors.has(key) || (lookup && portNames.has(key))) return;
      if (vendors.get(key).literalOnly && ts.isIdentifier(member.name)) return;
      out.push(
        vendorFinding(
          key,
          VENDOR_KEY_RULE,
          file,
          sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1,
          occurrenceDetail(counts, VENDOR_KEY_RULE, `${key} vs ${table.split(/\s+/).join("")} (object key)`),
          `core keys a lookup table by the short name of the vendor extension ${vendors.get(key).packages.join(", ")}; behaviour follows a declaration, never one extension's name`,
        ),
      );
    });
  });
  return out;
}

/** `vendor-short-name-type-in-core` (cinatra#5481, stage 7): one vendor short name in a type
 *  position that picks or names one extension's entry. Its own rule id for the reason of the stages
 *  before it: the base guard never lets a rule it already ratchets gain an entry, so this reading is
 *  seeded once and then only shrinks. */
export const VENDOR_TYPE_RULE = "vendor-short-name-type-in-core";

/** The JavaScript source kinds, whose types are JSDoc type expressions (cinatra#5481, stage 7). */
const JS_FILE_RE = /\.[cm]?jsx?$/;

/** The utility types whose second type argument picks members or keys: `Pick<T, K>`, `Omit<T, K>`,
 *  `Extract<T, U>`, `Exclude<T, U>`. */
const PICKING_UTILITY_TYPES = new Set(["Pick", "Omit", "Extract", "Exclude"]);

/** The string members of a literal type (cinatra#5481, stage 7), after parentheses: one string literal
 *  type or template without a substitution gives its text, a union gives each member flattened through
 *  parentheses and nested unions (null for a member that is no string literal type; a `null` or
 *  `undefined` member is left out), anything else gives an empty list. */
function literalTypeValues(type) {
  const t = unwrapType(type);
  if (!t) return [];
  if (ts.isUnionTypeNode(t)) return t.types.filter((m) => !isNullishType(m)).flatMap((m) => (ts.isUnionTypeNode(unwrapType(m)) ? literalTypeValues(m) : [literalTypeValue(m)]));
  const v = literalTypeValue(t);
  return v === null ? [] : [v];
}

/** True for the type `null` or `undefined`: a union member that is no value of the set. */
function isNullishType(type) {
  const t = unwrapType(type);
  return !!t && (t.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword));
}

function literalTypeValue(type) {
  const t = unwrapType(type);
  return t && ts.isLiteralTypeNode(t) && (ts.isStringLiteral(t.literal) || ts.isNoSubstitutionTemplateLiteral(t.literal)) ? t.literal.text : null;
}

/** One vendor short name in a type position of a core product file of any source kind (cinatra#5481,
 *  stage 7). Read with the TypeScript parser, in the files the leaf rule reads: a string literal type
 *  (a string or a template without a substitution, also as a member of a union, through parentheses)
 *  equal to a short name of `vendors` (deriveVendorShortNames), at five positions:
 *  - the index of an INDEXED ACCESS TYPE, `T["<name>"]`, `<name> vs <T> (indexed access type)`;
 *  - the extends type of a CONDITIONAL TYPE, `P extends "<name>" ? A : B`,
 *    `<name> vs <P> (conditional type)`;
 *  - the second type argument of a picking utility type (PICKING_UTILITY_TYPES: `Pick`, `Omit`,
 *    `Extract`, `Exclude`), `<name> vs <first argument> (<utility> type argument)`;
 *  - the declared type of a declaration whose name ends like an identity value (IDENTITY_NAME_ENDINGS,
 *    case ignored: a property signature, a class property, a parameter, a variable, a type alias),
 *    `provider: "<name>"`, `<name> vs <declared name> (identity type)`;
 *  - any other type argument that is one string (cinatra#7325), `Row<"<name>">`, `rowFor<"<name>">()`,
 *    `<name> vs <what takes it> (type argument)`.
 *  In a JavaScript file (`.js`, `.mjs`, `.cjs`, `.jsx`) the types are JSDoc type expressions, read at
 *  the same positions (after the first review): the picks and type arguments anywhere in a JSDoc type, and the
 *  identity position on `@param {T} name`, `@property {T} name`, `@typedef {T} Name` and `@type {T}` on
 *  a declaration of one name. A JSDoc comment in a TypeScript file declares no type and is not read.
 *  Not read: a short name that is also a host port name the SDK declares (`portNames`,
 *  loadHostPortNames): `ExtensionHostContext["<port>"]` picks a port of the host's own port set, as in
 *  the stages before; a union that `pack-short-name-set-in-core` reports as a closed set (two or more
 *  short names of two or more packs, shortNameSetMembers over `shortNames`), which stays with that
 *  rule; a short name as one member of a union anywhere else (a set member, not a pick: core's own
 *  vocabulary such as the share networks or an install source kind holds one); a declaration whose
 *  name does not end like an identity value (a tag such as `source: "<name>"`).
 *
 *  Stated limits: a name inside an object or tuple type that is a type argument, the default of a type
 *  parameter, a type predicate (`x is "<name>"`), a mapped type over a literal key, a template literal type with a
 *  substitution, a literal type reached through another type name, and names outside the derived
 *  vendor set are not read. An identity value declared under a name that does not end like one takes
 *  a disguise. */
export function scanVendorTypePositions({ file, text, vendors, portNames = new Set(), shortNames = new Map(), readTags = false }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const counts = new Map();
  const read = (type, operand, node, position) => {
    const values = literalTypeValues(type);
    if (shortNameSetMembers(values, shortNames)) return;
    for (const name of new Set(values.filter((v) => v !== null && vendors.has(v) && !portNames.has(v)))) {
      out.push(
        vendorFinding(
          name,
          VENDOR_TYPE_RULE,
          file,
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          occurrenceDetail(counts, VENDOR_TYPE_RULE, `${name} vs ${operand.split(/\s+/).join("")} (${position})`),
          `a core type picks the vendor extension ${vendors.get(name).packages.join(", ")} by its short name; behaviour follows a declaration, never one extension's name`,
        ),
      );
    }
  };
  // The identity position: a declared name that ends like an identity value and a type whose members
  // other than `null` and `undefined` are all short names. A union member is read only as part of a pick,
  // so a union here gives a finding only for a declaration that holds no other member than short names.
  const readIdentity = (type, declared, node) => {
    if (!type || !declared) return;
    const lower = declared.toLowerCase();
    if (!IDENTITY_NAME_ENDINGS.some((e) => lower.endsWith(e))) return;
    const values = literalTypeValues(type);
    if (values.length === 0 || values.some((v) => v === null || !vendors.has(v))) return;
    read(type, declared, node, "identity type");
  };
  const isPickingUtility = (n) =>
    ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && PICKING_UTILITY_TYPES.has(n.typeName.text) && n.typeArguments?.length === 2;
  // The three pick positions, in TypeScript type syntax and in a JSDoc type expression alike.
  const readPick = (n) => {
    if (ts.isIndexedAccessTypeNode(n)) {
      read(n.indexType, n.objectType.getText(sf), n, "indexed access type");
    } else if (readTags === "connection" && isTagType(ts.isConditionalTypeNode(n) ? n.checkType : n.typeArguments?.[0])) {
      return false;
    } else if (ts.isConditionalTypeNode(n)) {
      read(n.extendsType, n.checkType.getText(sf), n, "conditional type");
    } else if (isPickingUtility(n)) {
      read(n.typeArguments[1], n.typeArguments[0].getText(sf), n, `${n.typeName.text} type argument`);
    } else return false;
    return true;
  };
  // Any other type argument that is one string (cinatra#7325), whatever takes it: a type, a call, `new`,
  // an `extends` clause, a tag of a screen. A union there is read by `vendor-name-in-type-union`.
  const readArguments = (n) => {
    const picks = isPickingUtility(n);
    const taker = n.typeName ?? n.expression ?? n.tagName ?? n.tag ?? n.exprName ?? n.qualifier ?? n.argument;
    // The exception goes first: what takes the argument and every argument beside it name no connector and no connection.
    const beside = [taker, ...n.typeArguments, ...(ts.isImportTypeNode(n) ? [n.argument] : [])];
    const ownTag = () => !beside.some(namesConnection) && (isOwnTagOperand(taker.right ?? taker) || n.typeArguments.some(isTagType));
    n.typeArguments.forEach((type, i) => {
      if ((picks && i === 1) || literalTypeValue(type) === null || (readTags === "connection" && ownTag())) return;
      read(type, taker.getText(sf), n, "type argument");
    });
  };
  // A JSDoc tag in a JavaScript file, the identity position: `@param {T} name`, `@property {T} name`,
  // `@typedef {T} Name`, and `@type {T}` on a declaration of one name.
  const nameText = (name) =>
    !name ? null : ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) ? name.text : ts.isQualifiedName(name) ? name.right.text : null;
  const readJsDocIdentity = (tag, host) => {
    if (ts.isJSDocParameterTag(tag) || ts.isJSDocPropertyTag(tag)) {
      readIdentity(tag.typeExpression?.type, nameText(tag.name), tag);
    } else if (ts.isJSDocTypedefTag(tag) && tag.typeExpression && ts.isJSDocTypeExpression(tag.typeExpression)) {
      readIdentity(tag.typeExpression.type, nameText(tag.name), tag);
    } else if (ts.isJSDocTypeTag(tag)) {
      const decls = ts.isVariableStatement(host) ? host.declarationList.declarations : [host];
      if (decls.length === 1) readIdentity(tag.typeExpression?.type, nameText(decls[0].name), tag);
    }
  };
  const jsFile = JS_FILE_RE.test(file);
  walk(sf, (n) => {
    // cinatra#5481, stage 7, after the first review: in a JavaScript file the types are JSDoc type
    // expressions, read at the same positions. A JSDoc comment in a TypeScript file declares no
    // type there and is not read.
    if (jsFile && n.jsDoc) {
      for (const doc of n.jsDoc) {
        walk(doc, (j) => {
          if (j.typeArguments) readArguments(j);
          if (!readPick(j)) readJsDocIdentity(j, n);
        });
      }
    }
    if (n.typeArguments) readArguments(n);
    if (readPick(n)) return;
    if (
      (ts.isPropertySignature(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isTypeAliasDeclaration(n)) &&
      n.type &&
      (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name) || ts.isStringLiteral(n.name))
    ) {
      readIdentity(n.type, n.name.text, n);
    }
  });
  return out;
}

/** `pack-skill-name-set-in-core` (cinatra#5512): a closed set, read as `pack-short-name-set-in-core`
 *  reads it, that the rule above did not report and whose names, with the capability skill names added
 *  (manifestSkillNames) and each name's owning packs, are two or more and belong to two or more
 *  different packs. A rule of its own: the finding of the rule above cannot change its key, as the base
 *  guard refuses a changed key. */
export const PACK_SKILL_NAME_SET_RULE = "pack-skill-name-set-in-core";

/** `pack-slug-in-core-json` (cinatra#4531, stage 4): a JSON file of core's own (isProductJsonFile,
 *  in the directories the rule walks) whose string values or object keys name a pack's leaf. Its own
 *  rule id, for the same reason as stages 2 and 3: the base guard seeds the new reading once, and the
 *  entries of stages 1 to 3 stay shrink-only. */
export const PACK_LEAF_JSON_RULE = "pack-slug-in-core-json";

/** `pack-slug-in-core-root-json` (cinatra#4531, stage 5): the same reading over core's own `.json`
 *  files that are direct children of the repository root. Its own rule id, so the base guard seeds
 *  it once and the entries of stages 1 to 4 stay shrink-only. */
export const PACK_LEAF_ROOT_JSON_RULE = "pack-slug-in-core-root-json";

/** Root files stage 5 does not read, by EXACT name (no pattern, so no other file shelters here). */
export const ROOT_JSON_EXCLUDED_FILES = new Map([
  ["cinatra-required-extensions.lock.json", "the prod extension lock: its job is to name packs (crossing (1), written by update-required-extension-lock)"],
  ["cinatra-dev-extensions.lock.json", "the dev extension lock: its job is to name packs (crossing (1), written by update-dev-extension-lock)"],
  ["design-select.json", "the untracked design suite plan scripts/ci/design-select.mjs --out writes in CI (gitignored), not a source file"],
]);

/** Places inside a root file stage 5 does not read, by EXACT JSON Pointer; the rest of the file is read. */
export const ROOT_JSON_EXCLUDED_POINTERS = new Map([
  // The declared pack lists: their job is to name packs; the lock equality gate keeps them equal to the locks.
  ["package.json", ["/cinatra/extensions", "/cinatra/systemExtensions", "/cinatra/devExtensions"]],
  // The alias map scripts/config/generate-build-config.mjs writes from config/build-config.manifest.json (crossing (2)).
  ["tsconfig.json", ["/compilerOptions/paths"]],
]);

/** The root JSON files stage 5 reads: the directory listing at run time (plain files only), through
 *  isProductJsonFile, minus ROOT_JSON_EXCLUDED_FILES. A new root JSON file is read by default. */
export function rootJsonFiles(repoRoot) {
  return readdirSync(repoRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && isProductJsonFile(e.name) && !ROOT_JSON_EXCLUDED_FILES.has(e.name))
    .map((e) => e.name)
    .sort();
}

/** `pack-slug-in-core-config-json` (cinatra#4531, stage 6): the same reading over core's own `.json`
 *  files under the root directory config/, at any depth. Its own rule id, so the base guard seeds it
 *  once and the entries of stages 1 to 5 stay shrink-only. */
export const PACK_LEAF_CONFIG_JSON_RULE = "pack-slug-in-core-config-json";

/** The root directory stage 6 walks. */
export const CONFIG_JSON_DIR = "config";

/** config/ files stage 6 does not read, by EXACT repo-relative path (no pattern, so no other file
 *  shelters here; the same base name in another directory is read). */
export const CONFIG_JSON_EXCLUDED_FILES = new Map([
  [
    "config/build-config.manifest.json",
    "the hand-kept input of scripts/config/generate-build-config.mjs: read by its own rule, pack-slug-in-core-manifest-json (cinatra#5360, stage 2), so the entries of this rule stay shrink-only",
  ],
]);

/** The config/ JSON files stage 6 reads (repo-relative, sorted): the directory walk at run time
 *  (walkProductFiles with isProductJsonFile), minus CONFIG_JSON_EXCLUDED_FILES. A new one is read by default. */
export function configJsonFiles(repoRoot) {
  return walkProductFiles(join(repoRoot, CONFIG_JSON_DIR), [], repoRoot, isProductJsonFile)
    .map((abs) => relative(repoRoot, abs).split(sep).join("/"))
    .filter((file) => !CONFIG_JSON_EXCLUDED_FILES.has(file))
    .sort();
}

/** `pack-identity-outside-product-roots` (cinatra#5360, stage 1): the identity readings of the rule
 *  set, unchanged, over the product files outside src/ and packages/ that the build, the boot and the
 *  migration runner load. Its own rule id, so the base guard seeds it once and the entries of the
 *  other rules stay shrink-only. A finding keeps the reading's own rule id as the first part of its
 *  detail (`<rule>: <detail>`), so two readings of one place stay two keys. */
export const OUTSIDE_ROOTS_RULE = "pack-identity-outside-product-roots";

/** The root directory whose code files the migration runner loads (node-pg-migrate, migrations/core). */
export const OUTSIDE_ROOTS_MIGRATIONS_DIR = "migrations/core";

/** The root directory whose JSON files the images load at build or boot. */
export const OUTSIDE_ROOTS_JSON_DIR = "docker";

/** The code files that are direct children of the repository root (next.config.*, vitest.config.*,
 *  sentry.*.config.*, eslint.config.*, postcss.config.*, instrumentation-client.*, .pnpmfile.cjs and
 *  any new one, by default): a source extension, not a declaration file, not a test or spec file.
 *  Unlike isProductFile, a test runner config is read: vitest.config.ts is loaded by every test run. */
export function rootCodeFiles(repoRoot) {
  return readdirSync(repoRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && SOURCE_EXTENSIONS.has(e.name.slice(e.name.lastIndexOf("."))))
    .filter((e) => !DECLARATION_FILE_RE.test(e.name) && !/\.(test|spec)\./.test(e.name))
    .map((e) => e.name)
    .sort();
}

/** The files stage 1 reads, repo-relative and sorted, as `{ file, json }`: the root code files, the
 *  code files under migrations/core (walkProductFiles with isProductFile, so SKIP_DIRS and the test
 *  name filter hold), and the JSON files under docker/ (walkProductFiles with isProductJsonFile, so
 *  docker/wayflow/tests and its fixtures are skipped). */
export function outsideRootsFiles(repoRoot) {
  const rel = (abs) => relative(repoRoot, abs).split(sep).join("/");
  const code = [
    ...rootCodeFiles(repoRoot),
    ...walkProductFiles(join(repoRoot, OUTSIDE_ROOTS_MIGRATIONS_DIR), [], repoRoot).map(rel),
  ].map((file) => ({ file, json: false }));
  const json = walkProductFiles(join(repoRoot, OUTSIDE_ROOTS_JSON_DIR), [], repoRoot, isProductJsonFile).map((abs) => ({ file: rel(abs), json: true }));
  return [...code, ...json].sort((a, b) => a.file.localeCompare(b.file));
}

/** The findings of one file outside the roots: a code file through the text, declared type id and
 *  leaf readings, a JSON file through the JSON leaf reading; each under OUTSIDE_ROOTS_RULE. */
export function scanOutsideRootsFile({ file, text, json, packs, workspacePackages, declaredTypeIds }) {
  const found = json
    ? scanPackLeafJson({ file, text, packs })
    : [
        ...scanTextForCrossings({ file, text, packs, workspacePackages }),
        ...scanDeclaredTypeIds({ file, text, declaredTypeIds, packs, workspacePackages }),
        ...scanPackLeafLiterals({ file, text, packs }),
      ];
  return found.map((f) => ({ ...f, rule: OUTSIDE_ROOTS_RULE, detail: `${f.rule}: ${f.detail}` }));
}

/** `pack-slug-in-core-manifest-json` (cinatra#5360, stage 2): the JSON leaf reading (scanPackLeafJson,
 *  unchanged) over two hand-written manifests the product reads: the build config manifest (the input
 *  of scripts/config/generate-build-config.mjs) and the migration ledger fragments (read by
 *  migrations/manifest-reader.mjs). Its own rule id, so the base guard seeds it once and the entries of
 *  the other JSON rules stay shrink-only. */
export const MANIFEST_JSON_RULE = "pack-slug-in-core-manifest-json";

/** The build config manifest, by exact path (stage 6 does not read it; this rule does). */
export const BUILD_CONFIG_MANIFEST_FILE = "config/build-config.manifest.json";

/** The directory of the migration ledger fragments (migrations/manifest-reader.mjs FRAGMENT_DIR). */
export const MIGRATION_FRAGMENT_DIR = "migrations/manifest.d";

/** The JSON files this rule reads, repo-relative and sorted: the build config manifest when it exists,
 *  and every `.json` file that is a direct child of migrations/manifest.d (the ledger reader reads the
 *  direct children and refuses any file there that is no fragment, so no name filter applies). */
export function manifestJsonFiles(repoRoot) {
  const files = existsSync(join(repoRoot, BUILD_CONFIG_MANIFEST_FILE)) ? [BUILD_CONFIG_MANIFEST_FILE] : [];
  const dir = join(repoRoot, MIGRATION_FRAGMENT_DIR);
  if (existsSync(dir)) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith(".json")) files.push(`${MIGRATION_FRAGMENT_DIR}/${e.name}`);
    }
  }
  return files.sort();
}

/** The places of a manifest that are comments for people and that no reader acts on, as exact JSON
 *  Pointers (not read, like a code comment): of the build config manifest the top-level `//` lines and
 *  the `comment` member of an item of a `next*Packages` list (the generator writes it as a `//` line of
 *  next.config.ts); of a ledger fragment its `summary`. Every other place is read. */
export function manifestCommentPointers(file, doc) {
  return manifestCommentPaths(file, doc).map((path) => jsonPointer(path));
}

function manifestCommentPaths(file, doc) {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return [];
  if (file === BUILD_CONFIG_MANIFEST_FILE) {
    const out = [["//"]];
    for (const [key, list] of Object.entries(doc)) {
      if (!/^next.*Packages$/.test(key) || !Array.isArray(list)) continue;
      list.forEach((item, i) => {
        if (item !== null && typeof item === "object" && "comment" in item) out.push([key, i, "comment"]);
      });
    }
    return out;
  }
  return [["summary"]];
}

/** The findings of one manifest: the JSON leaf reading of scanPackLeafJson (the same tokens, the same
 *  leaves) under MANIFEST_JSON_RULE, minus the comment places. One difference, in the key only: an
 *  array index of the place is written `[]` (the ledger refuses `*`) and a repeat of the same leaf at the same place is numbered
 *  `(occurrence n)` in document order, as the code readings number repeats in one file. The build
 *  config manifest's lists are long and ordered, so an index key would move for every line inserted
 *  above it; a new entry that names a pack still adds an occurrence. A manifest that does not parse is
 *  a finding ("form not read yet"), as in the other JSON rules. */
export function scanManifestJson({ file, text, packs }) {
  const { doc, unread } = parseProductJson(file, text);
  if (unread !== null) return scanPackLeafJson({ file, text, packs, rule: MANIFEST_JSON_RULE });
  const leaves = packLeafNames(packs);
  return stableKeyLeafFindings({
    rule: MANIFEST_JSON_RULE,
    file,
    leaves,
    occurrences: jsonLeafOccurrences(doc, leaves, { skip: new Set(manifestCommentPointers(file, doc)) }),
    where: "in a hand-written manifest; an extension's entries are derived from its own manifest, never written in core",
  });
}

/** The leaf findings of leaf occurrences (`{ leaf, path, isKey }`, in document order) with the stable
 *  key of cinatra#5360, stage 2: the place is the JSON Pointer of the token with every array index
 *  written `[]`, and a repeat of the same leaf at the same place is numbered `(occurrence n)`. */
function stableKeyLeafFindings({ rule, file, leaves, occurrences, where }) {
  const out = [];
  const counts = new Map();
  for (const { leaf, path, isKey } of occurrences) {
    const owners = leaves.get(leaf);
    const place = jsonPointer(path.map((p) => (typeof p === "number" ? "[]" : p))) || "/";
    out.push(
      finding(
        rule,
        file,
        1,
        occurrenceDetail(counts, rule, `${leaf} (${owners.join(", ")}) at ${place}${isKey ? " (key)" : ""}`),
        `core names the pack ${owners.join(", ")} by its unscoped name ${where}`,
      ),
    );
  }
  return out;
}

/** `pack-slug-in-core-yaml` (cinatra#5360, stage 3): the leaf reading over core's own YAML files that
 *  the build, the boot and the deployment read outside src/ and packages/. Its own rule id, so the base
 *  guard seeds it once and the entries of the other rules stay shrink-only. */
export const YAML_RULE = "pack-slug-in-core-yaml";

/** The root directory whose YAML files the images and the compose stacks load. */
export const YAML_DIR = "docker";

/** The one root YAML file this rule does not read: written by pnpm from package.json and
 *  pnpm-workspace.yaml (`pnpm install --frozen-lockfile` fails on drift); its extension names follow the
 *  root dependencies, which stage 5 reads in package.json. */
export const YAML_EXCLUDED_ROOT_FILE = "pnpm-lock.yaml";

const YAML_NAME_RE = /\.ya?ml$/;

/** The YAML files this rule reads, repo-relative and sorted: every regular file named `*.yml` or
 *  `*.yaml` directly at the repository root except pnpm-lock.yaml, and every such file anywhere under
 *  docker/. No file name and no folder under docker/ is left out, except a `node_modules` folder (an
 *  install, never core's file); the set is the one the workflow's filter lines `*.{yml,yaml}` and
 *  `docker/**\/*.{yml,yaml}` match. A symbolic link is not followed. */
export function yamlFiles(repoRoot) {
  const out = readdirSync(repoRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && YAML_NAME_RE.test(e.name) && e.name !== YAML_EXCLUDED_ROOT_FILE)
    .map((e) => e.name);
  const walk = (dir) => {
    if (!existsSync(join(repoRoot, dir))) return;
    for (const e of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== "node_modules") walk(rel);
      } else if (e.isFile() && YAML_NAME_RE.test(e.name)) out.push(rel);
    }
  };
  walk(YAML_DIR);
  return out.sort();
}

/** Every file the reading rules read outside PRODUCT_ROOTS, repo-relative and sorted: the root and
 *  config/ JSON files (stages 5 and 6), the files outside the roots (cinatra#5360, stage 1), the two
 *  manifests (stage 2), the YAML files (stage 3), the build and boot text files (stage 4) and
 *  the vendor stack files (including pins.lock and <name>.Dockerfile under docker/). The
 *  workflow's path filter must match each of them
 *  (scripts/ci/__tests__/border-floors-base-guard.test.mjs), so a new reading cannot forget its filter. */
export function readFilesOutsideProductRoots(repoRoot) {
  return [...new Set([
    ...rootJsonFiles(repoRoot),
    ...configJsonFiles(repoRoot),
    ...outsideRootsFiles(repoRoot).map(({ file }) => file),
    ...manifestJsonFiles(repoRoot),
    ...yamlFiles(repoRoot),
    ...buildTextFiles(repoRoot),
    ...vendorStackDataFiles(repoRoot),
  ])].sort();
}

/** The leaf occurrences of one parsed YAML node, read where each scalar is written (the node tree of
 *  the `yaml` package's document): every string scalar value and every scalar map key, split and judged
 *  as the JSON reading judges a string (leafParts). An alias is a reference to a node read at its
 *  anchor, so it is neither expanded nor read again; a merge key `<<` takes no place of its own (its
 *  value is an alias, or a map read under `/<<`). Numbers, booleans and null are not read. */
function yamlLeafOccurrences(node, leaves, path = [], out = []) {
  if (!node || isAlias(node)) return out;
  if (isScalar(node)) {
    if (typeof node.value === "string") for (const leaf of leafParts(node.value, leaves)) out.push({ leaf, path, isKey: false });
  } else if (isMap(node)) {
    for (const pair of node.items) {
      const key = pair.key;
      const name = isScalar(key) ? String(key.value) : "?";
      if (isScalar(key) && typeof key.value === "string") {
        for (const leaf of leafParts(key.value, leaves)) out.push({ leaf, path: [...path, name], isKey: true });
      } else if (!isScalar(key)) {
        yamlLeafOccurrences(key, leaves, [...path, "?"], out);
      }
      yamlLeafOccurrences(pair.value, leaves, [...path, name], out);
    }
  } else if (isSeq(node)) {
    node.items.forEach((item, i) => yamlLeafOccurrences(item, leaves, [...path, i], out));
  }
  return out;
}

/** The findings of one YAML file: every document of the file (parseAllDocuments of the `yaml` package,
 *  YAML 1.2 core schema), read on its node tree (yamlLeafOccurrences), with the stable key. A comment
 *  (`#` to the end of the line) is no node, so it is never read. A file the parser reports an error for
 *  is a finding ("form not read yet"), never skipped. */
export function scanYamlFile({ file, text, packs }) {
  const docs = parseAllDocuments(text);
  const broken = (Array.isArray(docs) ? docs : [docs]).flatMap((d) => d.errors ?? [])[0];
  if (broken) {
    return [
      finding(
        YAML_RULE,
        file,
        1,
        `form not read yet (the file does not parse as YAML: ${compact(String(broken.message ?? broken))})`,
        "the leaf rule cannot read this YAML file; it fails closed rather than skipping the file",
      ),
    ];
  }
  const leaves = packLeafNames(packs);
  return stableKeyLeafFindings({
    rule: YAML_RULE,
    file,
    leaves,
    occurrences: docs.flatMap((d) => yamlLeafOccurrences(d.contents, leaves)),
    where: "in a YAML file of the build, the boot or the deployment; behaviour follows a declaration, never a pack's name",
  });
}

/** `pack-slug-in-core-build-text` (cinatra#5360, stage 4): the exact package names the lock files pin,
 *  in the build and boot files of other kinds outside src/ and packages/: the Dockerfiles, the
 *  .dockerignore files, the Python the runtime images run and the root Makefile. Its own rule id, so
 *  the base guard seeds it once. */
export const BUILD_TEXT_RULE = "pack-slug-in-core-build-text";

/** A Dockerfile by its name: `Dockerfile` or `Dockerfile.` followed by anything (also nothing). */
const DOCKERFILE_NAME_RE = /^Dockerfile(?:\..*)?$/;

/** The root directory whose build and boot text files this rule walks (its own constant). */
export const BUILD_TEXT_DIR = "docker";

/** The build and boot text files this rule reads, repo-relative and sorted: every regular file named
 *  `Dockerfile`, `Dockerfile.*` or `.dockerignore` directly at the repository root or anywhere under
 *  docker/, every regular `*.py` file anywhere under docker/ (no folder is skipped, node_modules
 *  included), and the root `Makefile`. A symbolic link is not followed. */
export function buildTextFiles(repoRoot) {
  const isRootKind = (name) => DOCKERFILE_NAME_RE.test(name) || name === ".dockerignore" || name === "Makefile";
  const isDockerKind = (name) => DOCKERFILE_NAME_RE.test(name) || name === ".dockerignore" || name.endsWith(".py");
  const out = readdirSync(repoRoot, { withFileTypes: true })
    .filter((e) => e.isFile() && isRootKind(e.name))
    .map((e) => e.name);
  collectFiles(repoRoot, BUILD_TEXT_DIR, isDockerKind, out);
  return out.sort();
}

function collectFiles(repoRoot, dir, accept, out) {
  if (!existsSync(join(repoRoot, dir))) return;
  for (const e of readdirSync(join(repoRoot, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) collectFiles(repoRoot, rel, accept, out);
    else if (e.isFile() && accept(e.name, rel)) out.push(rel);
  }
}

/** The two lock files whose package names this rule looks for. */
export const BUILD_TEXT_LOCK_FILES = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"];

// The rule reads the locks itself and calls no shared helper that returns names (loadPackUniverse,
// packLeafNames and the like), because each of those carries another rule's filter or addition
// (workspace packages removed, kind suffixes required, ledger names added) and so hid pinned names.
/** Every package name the two lock files pin at `repoRoot`, as it stands. Each lock is read from the
 *  tree checked; a missing lock, one that is not valid JSON, or one without a `packages` array throws
 *  a named error (fail closed). A row that is not an object with a string `packageName` throws too:
 *  both product loaders refuse such a row (packages/cli/src/cinatra-dev-extensions.mjs readPinLock,
 *  `if (!p || typeof p !== "object" || typeof p.packageName !== "string")`, and
 *  packages/cli/src/prod-extension-acquisition.mjs readRequiredExtensionsLock, line 132, which also
 *  requires the `@scope/name` form). Every non-empty packageName is taken; an empty one names no
 *  package. Nothing is filtered and nothing is added. */
export function buildTextLockNames(repoRoot) {
  const names = new Set();
  for (const lock of BUILD_TEXT_LOCK_FILES) {
    const p = join(repoRoot, lock);
    if (!existsSync(p)) {
      throw new Error(`[core-extension-border] ${BUILD_TEXT_RULE}: the lock file ${lock} is missing — the gate fails closed`);
    }
    let doc;
    try {
      doc = JSON.parse(readFileSync(p, "utf8"));
    } catch (err) {
      throw new Error(`[core-extension-border] ${BUILD_TEXT_RULE}: the lock file ${lock} is not valid JSON (${err.message}) — the gate fails closed`);
    }
    if (!Array.isArray(doc?.packages)) {
      throw new Error(`[core-extension-border] ${BUILD_TEXT_RULE}: the lock file ${lock} has no "packages" array — the gate fails closed`);
    }
    for (const [i, row] of doc.packages.entries()) {
      if (!row || typeof row !== "object" || typeof row.packageName !== "string") {
        throw new Error(`[core-extension-border] ${BUILD_TEXT_RULE}: ${lock} packages[${i}] is not an object with a packageName string — the gate fails closed`);
      }
      if (row.packageName) names.add(row.packageName);
    }
  }
  return names;
}

/** The findings of one build or boot text file. `lockNames` is buildTextLockNames of the tree checked.
 *  The file has no parser here and is read whole, comments included: nothing of its syntax is
 *  interpreted. A finding is an occurrence of one of those names as the lock declares it,
 *  `@<scope>/<name>`, or the same without its leading `@` (`<scope>/<name>`, the form of a path such as
 *  `extensions/<scope>/<name>`), as a literal string bounded on both sides: the character before it and
 *  the character after it are no letter, digit, `.`, `_` or `-`, so it is not part of a longer name.
 *  The key is the package name, a repeat in the file numbered `(occurrence n)` in file order, so an
 *  inserted line moves no key. */
export function scanBuildTextFile({ file, text, lockNames }) {
  const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const hits = [];
  for (const name of [...lockNames].sort()) {
    const body = name.startsWith("@") ? `@?${esc(name.slice(1))}` : esc(name);
    const re = new RegExp(`(?<![A-Za-z0-9._-])${body}(?![A-Za-z0-9._-])`, "g");
    for (const m of text.matchAll(re)) hits.push({ name, index: m.index });
  }
  hits.sort((a, b) => a.index - b.index || a.name.localeCompare(b.name));
  const out = [];
  const counts = new Map();
  for (const { name, index } of hits) {
    out.push(
      finding(
        BUILD_TEXT_RULE,
        file,
        text.slice(0, index).split("\n").length,
        occurrenceDetail(counts, BUILD_TEXT_RULE, name),
        `core names the pack ${name} in a build or boot file; behaviour follows a declaration, never a pack's name`,
      ),
    );
  }
  return out;
}

/** A TypeScript or JavaScript project config, which tsc reads with comments and trailing commas. */
const PROJECT_CONFIG_JSON_RE = /(?:^|\/)[tj]sconfig(?:\.[^/]*)?\.json$/;

/** The leaves that one JSON file names (cinatra#4531, stage 4). The file is read with `JSON.parse`;
 *  a `tsconfig*.json` or `jsconfig*.json` with TypeScript's own config reader
 *  (`ts.parseConfigFileTextToJson`), which accepts comments and trailing commas as tsc does. Every
 *  string value (in an object or an array, at any depth) and every object key is split and judged
 *  as stage 1 judges a string (leafParts). A finding's detail is the leaf with its package and the
 *  JSON Pointer of the token, `<leaf> (<package>) at /dependencies/@scope~1<leaf> (key)` for a key;
 *  the line is 1 (the parse gives no positions; the pointer is the place). A file that does not
 *  parse is a finding of the rule, `form not read yet (...)`, never skipped. Stated limits: numbers,
 *  booleans and null are not read; of a key written twice in one object only the last is read (as
 *  `JSON.parse` keeps it); a leaf joined to other characters inside a value is not a part.
 *  `rule` and `excludedPointers` are for stage 5 (the root files): its findings carry its own rule
 *  id, and an object member whose JSON Pointer is named exactly is not read (its key nor its value). */
export function scanPackLeafJson({ file, text, packs, rule = PACK_LEAF_JSON_RULE, excludedPointers = [] }) {
  const skip = new Set(excludedPointers);
  const leaves = packLeafNames(packs);
  const { doc, unread } = parseProductJson(file, text);
  if (unread !== null) {
    return [
      finding(
        rule,
        file,
        1,
        `form not read yet (the file does not parse as JSON: ${unread})`,
        "the leaf rule cannot read this JSON file; it fails closed rather than skipping the file",
      ),
    ];
  }
  const out = [];
  const counts = new Map();
  for (const { leaf, path, isKey } of jsonLeafOccurrences(doc, leaves, { skip })) {
    const owners = leaves.get(leaf);
    out.push(
      finding(
        rule,
        file,
        1,
        occurrenceDetail(counts, rule, `${leaf} (${owners.join(", ")}) at ${jsonPointer(path) || "/"}${isKey ? " (key)" : ""}`),
        `core names the pack ${owners.join(", ")} by its unscoped name; behaviour follows a declaration, never a pack's name`,
      ),
    );
  }
  return out;
}

/** One JSON file of core's own, parsed as the JSON rules read it: `JSON.parse` after a byte order
 *  mark is dropped (as Node's own JSON loading drops it); a `tsconfig*.json` or `jsconfig*.json`
 *  with TypeScript's own config reader, which accepts comments and trailing commas as tsc does.
 *  `{ doc, unread: null }`, or `{ doc: undefined, unread: <why it does not parse> }`. */
export function parseProductJson(file, text) {
  text = text.replace(/^\uFEFF/, "");
  if (PROJECT_CONFIG_JSON_RE.test(file)) {
    const r = ts.parseConfigFileTextToJson(file, text);
    if (r.error) return { doc: undefined, unread: compact(ts.flattenDiagnosticMessageText(r.error.messageText, " ")) };
    return { doc: r.config, unread: null };
  }
  try {
    return { doc: JSON.parse(text), unread: null };
  } catch (e) {
    return { doc: undefined, unread: compact(e.message) };
  }
}

/** The object keys of one JSON file of core's own (cinatra#5355, tool names, the json-key reading):
 *  every key of every object, at any depth and inside arrays, as `JSON.parse` gives it, as
 *  `{ value, line: 1 }` (the parse gives no positions). The file is parsed by parseProductJson; a
 *  file that does not parse fails closed with its name, as the source readers do. Not read: string
 *  values, numbers, booleans and null; of a key written twice in one object only the last (as
 *  `JSON.parse` keeps it). */
export function jsonObjectKeys({ file, text }) {
  const { doc, unread } = parseProductJson(file, text);
  if (unread !== null) {
    throw new Error(`[core-extension-border] ${file} does not parse as JSON (${unread}) — the json-key reading fails closed rather than skipping the file`);
  }
  const out = [];
  const visit = (v) => {
    if (Array.isArray(v)) {
      for (const x of v) visit(x);
    } else if (v !== null && typeof v === "object") {
      for (const [key, x] of Object.entries(v)) {
        out.push({ value: key, line: 1 });
        visit(x);
      }
    }
  };
  visit(doc);
  return out;
}

/** `single-package-declaration-reader` (cinatra#4873, stage 1): the name of a per-primitive
 *  declaration array, as a workspace package exports it (`<x>PrimitiveMetadata`). */
export const PRIMITIVE_METADATA_NAME_RE = /PrimitiveMetadata$/;

/** The workspace package that holds a repo-relative path (cinatra#4873): `packages/<dir>` for the
 *  package directory itself or a path inside it (a trailing slash is not a segment), else the path's
 *  first segment (`src` for the application; `packages` for the directory `packages` alone; `..` for
 *  a path that leaves the repository, which is no package's path). */
export function ownerOfPath(path) {
  const parts = posix.normalize(path).replace(/\/+$/, "").split("/");
  if (parts[0] === "packages" && parts.length >= 2) return `packages/${parts[1]}`;
  return parts[0];
}

/** The package an import specifier names (cinatra#4873), as an owner key of `ownerOfPath`, decided
 *  from facts the tree states:
 *  - a relative specifier (`./x`, `../x`) is resolved against the importing file; the owner of the
 *    resolved path is the package (so it stays in the importing file's own package unless the path
 *    leaves it);
 *  - a specifier that a path alias of the product's tsconfig.json matches (`@/*` -> `./src/*`) is
 *    resolved through the alias's first target, an exact pattern before the wildcard pattern with
 *    the longest prefix, as the compiler matches them; the owner of that path is the package;
 *  - a bare specifier whose package name (`@scope/name` or `name`, before any subpath) is a workspace
 *    package (`workspaceDirs`, read from `packages/<dir>/package.json`) is that package's directory;
 *  - any other bare specifier is a package of its own, `npm:<name>`, never the importer's.
 *  `aliases` is a list of `{ pattern, target }` with repo-relative targets; a `*` in the pattern is
 *  carried into the target. */
export function specifierOwner(specifier, file, { workspaceDirs = new Map(), aliases = [] } = {}) {
  const path = specifierPath(specifier, file, aliases);
  if (path !== null) return ownerOfPath(path);
  const segs = specifier.split("/");
  const name = specifier.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0];
  if (workspaceDirs.has(name)) return workspaceDirs.get(name);
  return `npm:${name}`;
}

/** The repo-relative path an import specifier names (cinatra#4873, cinatra#5361), or null for a
 *  bare specifier that no path alias matches: a relative specifier is joined to the importing
 *  file's folder; an aliased one is resolved through the alias's first target, an exact pattern
 *  before the wildcard pattern with the longest prefix, as the compiler matches them. The path is
 *  not completed with a file extension or an index file. */
export function specifierPath(specifier, file, aliases = []) {
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    return posix.join(posix.dirname(file), specifier);
  }
  // As the compiler matches `paths`: an exact pattern first, else the wildcard pattern with the
  // longest prefix before its `*`.
  const exact = aliases.find((a) => !a.pattern.includes("*") && a.pattern === specifier);
  if (exact) return exact.target;
  let best = null;
  for (const a of aliases) {
    const star = a.pattern.indexOf("*");
    if (star < 0) continue;
    const head = a.pattern.slice(0, star);
    const tail = a.pattern.slice(star + 1);
    if (specifier.length < head.length + tail.length || !specifier.startsWith(head) || !specifier.endsWith(tail)) continue;
    if (!best || head.length > best.head.length) best = { head, tail, target: a.target };
  }
  if (best) {
    // A `paths` target holds at most one `*` (the compiler refuses more): the matched middle
    // takes its place.
    const middle = specifier.slice(best.head.length, specifier.length - best.tail.length);
    const at = best.target.indexOf("*");
    return at < 0 ? best.target : best.target.slice(0, at) + middle + best.target.slice(at + 1);
  }
  return null;
}

/** The path aliases of the product's tsconfig.json (`compilerOptions.paths`), each with its FIRST
 *  target made repo-relative (cinatra#4873). A tree without a tsconfig.json has none (a fixture tree);
 *  a tsconfig.json that cannot be read fails closed. */
export function productPathAliases(repoRoot) {
  if (!existsSync(join(repoRoot, "tsconfig.json"))) return [];
  const options = productCompilerOptions(repoRoot);
  const base = options.baseUrl ?? options.pathsBasePath ?? repoRoot;
  return Object.entries(options.paths ?? {})
    .filter(([, targets]) => Array.isArray(targets) && targets.length > 0)
    .map(([pattern, targets]) => ({ pattern, target: relative(repoRoot, join(base, targets[0])).split(sep).join("/") }));
}

/** The module a statement or call reads, and its value reads (cinatra#4873, cinatra#5364): the one
 *  place that decides whether an import or export is type-only. Returns null when `node` names no
 *  module by a string (a template without a substitution for `import()`), else `{ specifier, reads }`
 *  where `reads` lists the VALUE reads as `{ kind, name, node }`; an empty list means type-only.
 *  - `import type { … }`, `import type X`, `export type { … } from`, `import type X = require(…)`:
 *    no value read.
 *  - `import { a, type B }` / `export { a, type B } from`: each specifier without its own `type`
 *    is a value read (`kind` "named", `name` the imported or exported name); `{ type B }` alone is
 *    none, and so are empty braces.
 *  - a default import `import X from`: a value read ("default").
 *  - a namespace import `import * as ns from`, `export * from`, `export * as ns from`: a value read
 *    ("namespace"); whether the namespace is later used only in type positions is not read.
 *  - a side-effect import `import "…"`: a value read ("side-effect"): the module is loaded and runs.
 *  - `import x = require("…")`: a value read ("require").
 *  - a dynamic `import("…")`: a value read ("dynamic"). */
export function moduleValueReads(node) {
  const named = (elements) =>
    elements.filter((el) => !el.isTypeOnly).map((el) => ({ kind: "named", name: (el.propertyName ?? el.name).text, node: el }));
  if (ts.isImportDeclaration(node)) {
    if (!ts.isStringLiteral(node.moduleSpecifier)) return null;
    const specifier = node.moduleSpecifier.text;
    const clause = node.importClause;
    if (!clause) return { specifier, reads: [{ kind: "side-effect", name: null, node }] };
    if (clause.isTypeOnly) return { specifier, reads: [] };
    const reads = [];
    if (clause.name) reads.push({ kind: "default", name: "default", node: clause.name });
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) reads.push({ kind: "namespace", name: null, node: clause.namedBindings });
    else if (clause.namedBindings) reads.push(...named(clause.namedBindings.elements));
    return { specifier, reads };
  }
  if (ts.isExportDeclaration(node)) {
    if (!node.moduleSpecifier || !ts.isStringLiteral(node.moduleSpecifier)) return null;
    const specifier = node.moduleSpecifier.text;
    if (node.isTypeOnly) return { specifier, reads: [] };
    if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) return { specifier, reads: [{ kind: "namespace", name: null, node }] };
    return { specifier, reads: named(node.exportClause.elements) };
  }
  if (ts.isImportEqualsDeclaration(node)) {
    const ref = node.moduleReference;
    if (!ts.isExternalModuleReference(ref) || !ts.isStringLiteral(ref.expression)) return null;
    return { specifier: ref.expression.text, reads: node.isTypeOnly ? [] : [{ kind: "require", name: null, node }] };
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const arg = node.arguments[0];
    if (!arg || !(ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) return null;
    return { specifier: arg.text, reads: [{ kind: "dynamic", name: null, node }] };
  }
  return null;
}

/** `single-package-declaration-reader` (cinatra#4873, stage 1): a module of core VALUE-imports a
 *  per-primitive declaration array of a workspace package from outside that package. Read with the
 *  TypeScript parser: every static import declaration `import { X } from "<specifier>"` (also
 *  `import { X as Y }`) whose imported name ends with `PrimitiveMetadata`, unless the import is
 *  type-only (`import type { … }` or an inline `type X`). The package of the specifier
 *  (`specifierOwner`) is compared with the package of the importing file (`ownerOfPath`): the same
 *  package is the registering side and is allowed; `src/` or another package is a finding. A
 *  declaration file is not read (it imports nothing at run time), and neither is a fixture or test
 *  helper module (FIXTURE_OR_TEST_HELPER_MODULE_RE, as for the leaf rule). A file the parser cannot
 *  read fails closed. The detail is the imported name with the declaring package. */
export function scanSinglePackageDeclarationReaders({ file, text, workspaceDirs = new Map(), aliases = [] }) {
  if (DECLARATION_FILE_RE.test(file) || FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file)) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ false, scriptKindOf(file));
  const broken = (sf.parseDiagnostics ?? [])[0];
  if (broken) {
    throw new Error(
      `[core-extension-border] ${file} does not parse (${compact(ts.flattenDiagnosticMessageText(broken.messageText, " "))}) — ` +
        "the declaration reader rule fails closed rather than skipping the file",
    );
  }
  const own = ownerOfPath(file);
  const names = new Map([...workspaceDirs].map(([name, dir]) => [dir, name]));
  const label = (owner) => names.get(owner) ?? (owner.startsWith("npm:") ? owner.slice(4) : `${owner}/`);
  const out = [];
  const counts = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    // The value reads of one import, decided by moduleValueReads; this rule reads the named ones.
    const read = moduleValueReads(stmt);
    const values = (read?.reads ?? []).filter((r) => r.kind === "named");
    if (values.length === 0) continue;
    const owner = specifierOwner(read.specifier, file, { workspaceDirs, aliases });
    if (owner === own) continue;
    for (const { name: imported, node: el } of values) {
      if (!PRIMITIVE_METADATA_NAME_RE.test(imported)) continue;
      out.push(
        finding(
          "single-package-declaration-reader",
          file,
          sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1,
          occurrenceDetail(counts, "single-package-declaration-reader", `${imported} (${label(owner)})`),
          `core reads the declarations of one package (${label(owner)}) outside that package; a host reader takes declarations from the registry or the manifests it iterates`,
        ),
      );
    }
  }
  return out;
}

/** `hand-catalog-reader-in-core` (cinatra#5364): the rule id of a core module that reads the hand
 *  catalog of connectors. */
export const HAND_CATALOG_READER_RULE = "hand-catalog-reader-in-core";

/** The hand catalog of connectors (cinatra#5317 removes it): a core workspace package, named by its
 *  folder, whose descriptors list connectors by hand. */
export const HAND_CATALOG_DIR = "packages/connectors-catalog";

/** The fixed detail of a catalog reader finding: the finding is one per file, so its key is
 *  `<file>::reads the hand catalog` and depends on the file alone; the specifiers it imports are named
 *  in the message, sorted, never in the key. */
export const HAND_CATALOG_READER_DETAIL = "reads the hand catalog";

/** A core module that reads the hand catalog (cinatra#5364): one finding per file, at its first
 *  read. moduleValueReads identifies value imports and re-exports, including `import x =
 *  require(…)` and dynamic `import()`. This rule also reads calls to the plain identifier
 *  `require`, regardless of its binding. Even a local non-loader function named `require`
 *  called with the exact catalog package name counts on purpose. For both calls the first
 *  argument must be a string literal or a template without substitutions. specifierOwner
 *  matches the package name, its subpaths and paths that resolve into HAND_CATALOG_DIR.
 *  The rule skips the catalog's own files, declarations, tests, mocks, tooling and fixture modules.
 *  A re-export counts only in the re-exporting file. The message names every specifier.
 *
 *  Next stage — The rule skips calls to `createRequire` results under other names or invoked
 *  directly, aliases of `require` and property calls such as `module.require()` and
 *  `require.resolve()`. Computed arguments stay unread. */
export function scanHandCatalogReaders({ file, text, workspaceDirs = new Map(), aliases = [] }) {
  if (isTestOrToolingName(posix.basename(file))) return [];
  if (DECLARATION_FILE_RE.test(file) || FIXTURE_OR_TEST_HELPER_MODULE_RE.test(file)) return [];
  if (ownerOfPath(file) === HAND_CATALOG_DIR) return [];
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, /*setParentNodes*/ true, scriptKindOf(file));
  let first = null;
  const specifiers = new Set();
  const visit = (n) => {
    let read = moduleValueReads(n);
    if (!read && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      const specifier = stringValue(n.arguments[0]);
      if (specifier !== null) read = { specifier, reads: [{ kind: "require", name: null, node: n }] };
    }
    if (read && read.reads.length > 0 && specifierOwner(read.specifier, file, { workspaceDirs, aliases }) === HAND_CATALOG_DIR) {
      specifiers.add(read.specifier);
      const at = n.getStart(sf);
      if (!first || at < first.at) first = { at };
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  if (!first) return [];
  return [
    finding(
      HAND_CATALOG_READER_RULE,
      file,
      sf.getLineAndCharacterOfPosition(first.at).line + 1,
      HAND_CATALOG_READER_DETAIL,
      `core reads the hand catalog of connectors (${[...specifiers].sort().join(", ")}); a host reader takes connectors from the registry or the manifests it iterates`,
    ),
  ];
}

/** `brand-icon-import-in-core` (cinatra#4517): the rule id of a vendor mark that core imports from a
 *  brand icon package. */
export const BRAND_ICON_IMPORT_RULE = "brand-icon-import-in-core";

/** Whether an import or export declaration reads nothing but empty braces and is not type-only:
 *  `import {} from "…"`, `export {} from "…"`. */
function hasEmptyValueBraces(n) {
  if (ts.isImportDeclaration(n)) {
    const c = n.importClause;
    return Boolean(c && !c.isTypeOnly && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && c.namedBindings.elements.length === 0);
  }
  return ts.isExportDeclaration(n) && !n.isTypeOnly && Boolean(n.exportClause && ts.isNamedExports(n.exportClause)) && n.exportClause.elements.length === 0;
}

/** The vendor marks one core product file imports from a brand icon package (brandIconSource), in the
 *  files the leaf rule reads. Read with the TypeScript parser: an import or export declaration, an
 *  `import x = require("…")`, a dynamic `import("…")` (moduleValueReads: a type-only import or export
 *  is erased by the build and is no read), and a call `require("…")` with a string literal or a
 *  template without a substitution. The detail is `<icon> (<package or entry>)`, one per imported
 *  name, so another mark in a recorded file is a new key; a per-icon path names the same icon as the
 *  package's root does. A read that names no icon (a namespace, `export *`, a side-effect or dynamic
 *  import, `require`, empty braces: `import {} from`, `export {} from`, which load the module) is `whole set (<package or entry>)`. In a set that also holds generic icons
 *  (the Font Awesome entries of react-icons) a named import counts only when the installed package
 *  has the icon among its brands (installedFontAwesomeBrands). */
export function scanBrandIconImports({ file, text }) {
  if (!text.includes("simple-icons") && !text.includes("react-icons")) return [];
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const counts = new Map();
  walk(sf, (n) => {
    let read = moduleValueReads(n);
    if (!read && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") {
      const specifier = n.arguments[0] ? stringValue(n.arguments[0]) : null;
      if (specifier !== null) read = { specifier, reads: [{ kind: "require", name: null, node: n }] };
    }
    const source = read && brandIconSource(read.specifier);
    if (!source) return;
    // moduleValueReads lists the names read, so it gives none for empty braces; the module still loads.
    if (hasEmptyValueBraces(n)) read.reads.push({ kind: "side-effect", name: null, node: n });
    for (const { kind, name, node } of read.reads) {
      const icon = source.mark ?? (kind === "named" ? name : null);
      if (source.mixed && icon && !installedFontAwesomeBrands(source.set).has(icon)) continue;
      out.push(
        finding(
          BRAND_ICON_IMPORT_RULE,
          file,
          sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          occurrenceDetail(counts, BRAND_ICON_IMPORT_RULE, `${icon ?? "whole set"} (${source.set})`),
          "core imports a vendor's mark; core holds no extension's logo, the extension declares its own (`cinatra.logo`)" +
            (source.mixed && !icon ? "; for a generic icon of this set use a static import by name" : ""),
        ),
      );
    }
  });
  return out;
}

/** `extension-picture-table-in-core` (cinatra#7997): the rule id of a table row in core that gives a
 *  pinned extension a picture. */
export const EXTENSION_PICTURE_TABLE_RULE = "extension-picture-table-in-core";

/** The connector names that are common words of the product: core may draw a generic icon for e-mail or a
 *  blog, or for the action to send something again. The connectors' package names are still read. */
export const GENERIC_CONNECTOR_NAMES = new Set([
  ...["email", "Email", "crm", "CRM", "blog", "Blog", "social-media", "Social Media", "media-feeds", "Media Feeds"],
  ...["mcp-client", "MCP Clients", "mcp-server", "MCP Servers", "a2a-server", "A2A Servers", "resend", "Resend"],
]);

/** The names a picture row is read for, as Map<name, packages (sorted)>, for the packages the locks pin,
 *  whatever their names end in: the package name of each, and for each whose manifest says
 *  `kind: "connector"` also the package name without the scope, without the kind at its end, the names the
 *  manifest declares (MANIFEST_NAME_FIELDS), the display name and the paired brand (`cinatra.pairedBrand`,
 *  as written and in lower case), minus GENERIC_CONNECTOR_NAMES. Any other package is read without its
 *  scope only when its name ends in a kind: without it, the name can be a common word. */
export function extensionPictureNames(packs, manifests) {
  const names = new Map();
  for (const p of packs) {
    const c = manifests.get(p)?.cinatra;
    const leaf = String(p).replace(/^@[^/]+\//, "");
    const own = [String(p)];
    if (KIND_SUFFIX_RE.test(leaf)) own.push(leaf);
    if (c?.kind === "connector") {
      const brand = typeof c.pairedBrand === "string" ? c.pairedBrand.trim() : "";
      own.push(leaf.replace(KIND_SUFFIX_RE, ""), c.displayName, brand, brand.toLowerCase(), ...MANIFEST_NAME_FIELDS.flatMap(([, read]) => read(c)));
    }
    for (const name of own) {
      if (typeof name !== "string" || !name || GENERIC_CONNECTOR_NAMES.has(name)) continue;
      names.set(name, [...new Set([...(names.get(name) ?? []), String(p)])].sort());
    }
  }
  return names;
}

const IMAGE_ADDRESS_RE = /^data:image\/|\.(?:svg|png|jpe?g|webp|gif|avif|ico)(?:[?#].*)?$/i;

/** The one table whose row may bear a connector's name: the approved design draws the share row of the extension
 *  detail (specs/app-extensions.html), where the mark stands for a link to share a page, not for the connector. */
const SHARE_ROW = { file: "src/components/svg-icons/share-network-icons.tsx", table: "SHARE_NETWORK_PATHS", name: "linkedin" };

/** Whether an object literal is the value of the constant `name` of its module. */
function isModuleTable(object, name) {
  let n = object;
  while (unwrap(n.parent) === object) n = n.parent;
  const d = n.parent;
  return ts.isVariableDeclaration(d) && d.initializer === n && ts.isIdentifier(d.name) && d.name.text === name && ts.isSourceFile(d.parent.parent.parent);
}

/** The packages core takes icons from. Every value they export counts as a picture. */
const ICON_PACKAGE_RE = /^(?:lucide-react|react-icons|@icons-pack\/react-simple-icons)(?:\/|$)/;

/** What an imported image file and a value of an icon package stand for. */
const OUTSIDE_PICTURE = Symbol("picture");
/** What such a file or package stands for as a whole (`import * as`), and what React does. */
const PICTURE_MODULE = Symbol("picture module");
const REACT_MODULE = Symbol("react");
/** What `memo`, `forwardRef` and `useMemo` of React stand for: a call of one gives what its first argument gives. */
const HANDS_ON = Symbol("hands on");
/** What a value of React stands for. A component that `lazy` makes counts as a picture, like any that draws JSX. */
const REACT_VALUES = new Map([
  ...["createElement", "lazy"].map((name) => [name, OUTSIDE_PICTURE]),
  ...["memo", "forwardRef", "useMemo"].map((name) => [name, HANDS_ON]),
]);
const ofReact = (name) => (REACT_VALUES.has(name) ? [REACT_VALUES.get(name)] : []);
/** The properties of an imported image that are its address. */
const IMAGE_ADDRESS_KEYS = new Set(["src", "blurDataURL"]);

/** The checker of each file whose names were followed (singleFileChecker). */
const nameCheckers = new WeakMap();
export function nameCheckerOf(sf) {
  if (!nameCheckers.has(sf)) nameCheckers.set(sf, singleFileChecker(sf.fileName, sf.text, sf).checker);
  return nameCheckers.get(sf);
}

/** Reads the product file that a specifier of `from` names: the compiler resolves it with the options of the
 *  product's tsconfig.json. Gives null for a file the literal rules do not read, and for each file of a tree
 *  without a tsconfig.json. */
function productModuleReader({ repoRoot, options }) {
  if (!options) return () => null;
  const root = realpathSync(repoRoot);
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  const parsed = new Map();
  let files = null;
  return (specifier, from) => {
    const resolved = ts.resolveModuleName(specifier, join(root, from), options, ts.sys, cache).resolvedModule;
    if (!resolved) return null;
    const file = relative(root, realpathSync(resolved.resolvedFileName)).split(sep).join("/");
    files ??= new Set(PRODUCT_ROOTS.flatMap((dir) => walkProductFiles(join(root, dir), [], root)).map((abs) => relative(root, abs).split(sep).join("/")));
    if (!files.has(file)) return null;
    if (!parsed.has(file)) parsed.set(file, parseLiteralRuleFile(file, readFileSync(join(root, file), "utf8")));
    return parsed.get(file);
  };
}

/** What a written value stands for: the value itself, or what a name or a property leads to. A name is
 *  followed by TypeScript's own checker in the scopes of its file, through `const` declarations and
 *  imports, to a value, a function declaration, a whole module (`import * as`) or OUTSIDE_PICTURE. A
 *  property is read from the object literal, or from the module, that what stands before it gives (givenBy).
 *  Nothing else is followed: a parameter, a `let`, a caught error, a class, a destructured name, a spread. `modules` is a
 *  productModuleReader; `path` holds the declarations on the way, so a circle ends. */
function standsFor(node, modules, path = []) {
  const n = node && unwrap(node);
  if (!n) return [];
  if (ts.isIdentifier(n)) {
    const checker = nameCheckerOf(n.getSourceFile());
    const symbol = ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
    return (symbol?.declarations ?? []).flatMap((d) => declaredAs(d, modules, path));
  }
  const key = ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) ? stringValue(n.argumentExpression) : null;
  if (key === null) return [n];
  return givenBy(n.expression, modules, path).flatMap((owner) => {
    if (owner === OUTSIDE_PICTURE) return IMAGE_ADDRESS_KEYS.has(key) ? [owner] : [];
    if (owner === PICTURE_MODULE) return [OUTSIDE_PICTURE];
    if (owner === REACT_MODULE) return ofReact(key);
    if (ts.isSourceFile(owner)) return exportedAs(owner, key, modules, path) ?? [];
    const member = ts.isObjectLiteralExpression(owner) ? owner.properties.find((m) => memberKey(m) === key) : null;
    return member && !path.includes(member) ? standsFor(memberValue(member), modules, [...path, member]) : [];
  });
}

/** What a value gives when a property of it is read: what it stands for, and behind `await`, a call of a product
 *  function and a getter, what those give. A choice, `&&`, `||` and `??` end it: which side counts is not read. */
function givenBy(node, modules, path) {
  return standsFor(node, modules, path).flatMap((value) => {
    if (typeof value === "symbol") return [value];
    if (path.includes(value)) return [];
    const from = (...nodes) => nodes.flatMap((x) => givenBy(x, modules, [...path, value]));
    if (ts.isAwaitExpression(value)) return from(value.expression);
    if (ts.isGetAccessorDeclaration(value)) return from(...returnedBy(value.body));
    if (!ts.isCallExpression(value)) return [value];
    return from(value.expression).flatMap((called) => (ts.isFunctionLike(called) ? from(...returnedBy(called.body)) : []));
  });
}

/** What the body of a function, or a statement, returns; a function inside it has its own. */
function returnedBy(body) {
  if (!body) return [];
  if (!ts.isBlock(body) && !ts.isStatement(body)) return [body];
  const out = [];
  const visit = (x) => {
    if (ts.isFunctionLike(x)) return;
    if (ts.isReturnStatement(x) && x.expression) out.push(x.expression);
    ts.forEachChild(x, visit);
  };
  visit(body);
  return out;
}

/** What the export `name` of the module `specifier` stands for; without a name, the module itself. */
function importedAs(specifier, name, from, modules, path) {
  if (givesPictures(specifier)) return [name === null ? PICTURE_MODULE : OUTSIDE_PICTURE];
  if (specifier === "react") return name === null || name === "default" ? [REACT_MODULE] : ofReact(name);
  // `dynamic(…)` of Next.js makes a component, like `lazy(…)`.
  if (specifier === "next/dynamic") return name === "default" ? [OUTSIDE_PICTURE] : [];
  const file = modules(specifier, from.fileName);
  if (!file) return [];
  return name === null ? [file] : (exportedAs(file, name, modules, path) ?? []);
}

const givesPictures = (specifier) => IMAGE_ADDRESS_RE.test(specifier) || ICON_PACKAGE_RE.test(specifier);

/** The answer for a name that no product file exports and an icon package behind an `export *` may. */
const OF_AN_ICON_PACKAGE = [OUTSIDE_PICTURE];

/** The same for a module that was read; null when it does not export the name. A name that `export *` can
 *  take from a product file comes from there; only without one is it a value of the icon package beside it. */
function exportedAs(module, name, modules, path) {
  const checker = nameCheckerOf(module);
  const own = checker.getSymbolAtLocation(module);
  const symbol = own && checker.tryGetMemberInModuleExports(name, own);
  if (symbol) return (symbol.declarations ?? []).flatMap((d) => declaredAs(d, modules, path));
  // `export *` passes on every name but the default one.
  if (name === "default") return null;
  let picture = null;
  for (const d of module.statements) {
    if (!ts.isExportDeclaration(d) || d.exportClause || path.includes(d)) continue;
    if (givesPictures(d.moduleSpecifier.text)) picture = OF_AN_ICON_PACKAGE;
    const file = modules(d.moduleSpecifier.text, module.fileName);
    const given = file && exportedAs(file, name, modules, [...path, d]);
    if (given === OF_AN_ICON_PACKAGE) picture = given;
    else if (given) return given;
  }
  return picture;
}

function declaredAs(d, modules, path) {
  if (path.includes(d)) return [];
  const on = [...path, d];
  const from = d.getSourceFile();
  if (ts.isVariableDeclaration(d)) return ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const ? standsFor(d.initializer, modules, on) : [];
  if (ts.isFunctionDeclaration(d)) return [d];
  if (ts.isExportAssignment(d)) return standsFor(d.expression, modules, on);
  if (ts.isImportClause(d)) return importedAs(d.parent.moduleSpecifier.text, "default", from, modules, on);
  if (ts.isNamespaceImport(d)) return importedAs(d.parent.parent.moduleSpecifier.text, null, from, modules, on);
  if (ts.isNamespaceExport(d)) return importedAs(d.parent.moduleSpecifier.text, null, from, modules, on);
  const name = ts.isImportSpecifier(d) || ts.isExportSpecifier(d) ? (d.propertyName ?? d.name).text : null;
  if (name === null) return [];
  const statement = ts.isImportSpecifier(d) ? d.parent.parent.parent : d.parent.parent;
  if (statement.moduleSpecifier) return importedAs(statement.moduleSpecifier.text, name, from, modules, on);
  return (nameCheckerOf(from).getExportSpecifierLocalTargetSymbol(d)?.declarations ?? []).flatMap((x) => declaredAs(x, modules, on));
}

/** Whether a value written in a row holds a picture: JSX, an image address, SVG path data, a function
 *  that returns one, an object, array or condition with one in it, what a list spreads (`...icons`), or a name or a property that stands for
 *  one of these (standsFor). Of `a ? b : c` the branches are read, of `a || b` and `a ?? b` both sides, and of
 *  `a && b` the right one: a picture on the left is only the condition. `seen` holds what the names
 *  read so far stand for, so a circle ends. Of a statement, what it returns is read. `unread` holds the functions
 *  that are not read. */
function isPicture(node, seen, modules, unread = new Set()) {
  const n = node && unwrap(node);
  if (!n) return false;
  const holds = (x) => isPicture(x, seen, modules, unread);
  // `...icons` in a list or in the arguments of a call.
  if (ts.isSpreadElement(n)) return holds(n.expression);
  if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) return true;
  const text = stringValue(n);
  if (text !== null) return IMAGE_ADDRESS_RE.test(text) || isPathData(text);
  // A call gives what its function returns; `createElement` and what an icon package exports give a picture.
  if (ts.isCallExpression(n) && standsFor(n.expression, modules).includes(HANDS_ON)) return holds(n.arguments[0]);
  if (ts.isCallExpression(n) || ts.isAwaitExpression(n)) return holds(n.expression);
  if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) {
    return standsFor(n, modules).some((x) =>
      typeof x === "symbol" ? x !== REACT_MODULE && x !== HANDS_ON : x !== n && !seen.has(x) && seen.add(x) && holds(x));
  }
  if (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n)) {
    return !unread.has(n) && holds(n.body);
  }
  if (ts.isBlock(n) || ts.isStatement(n)) return returnedBy(n).some(holds);
  if (ts.isConditionalExpression(n)) return holds(n.whenTrue) || holds(n.whenFalse);
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return holds(n.right);
  if (ts.isBinaryExpression(n) && (isLogical(n) || isNullish(n))) return holds(n.left) || holds(n.right);
  if (ts.isArrayLiteralExpression(n)) return n.elements.some(holds);
  if (ts.isObjectLiteralExpression(n)) return n.properties.some((m) => holds(memberValue(m)));
  return false;
}

/** The value of one object literal member: of a property or a shorthand
 *  property; a method or a getter stands for itself. */
function memberValue(m) {
  if (ts.isPropertyAssignment(m)) return m.initializer;
  if (ts.isShorthandPropertyAssignment(m)) return m.name;
  return ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) ? m : null;
}

/** The value of one property of a JSX element; null for a spread and for a property without a value. */
function attributeValue(a) {
  const value = ts.isJsxAttribute(a) ? a.initializer : null;
  return (value && ts.isJsxExpression(value) ? value.expression : value) ?? null;
}

/** The condition of `if (c) …`, `c ? … : …` or `c && …`, and what stands for its yes: an expression, or the
 *  statement of the `if`. Empty for any other node. */
function conditionOf(n) {
  if (ts.isIfStatement(n)) return [n.expression, n.thenStatement];
  if (ts.isConditionalExpression(n)) return [n.condition, n.whenTrue];
  if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return [n.left, n.right];
  return [];
}

/** Whether the statement of an `if` puts a picture somewhere: the right side of an assignment (`icon = <Mark />`), and the
 *  arguments of a call that is a statement of its own (`rows.push(<Mark />)`), but not of one of `console`. A
 *  function written in the statement is not read, wherever it stands in what is put. No for an expression. */
function putsPicture(body, modules) {
  if (!ts.isStatement(body)) return false;
  const out = [];
  const written = new Set();
  const visit = (x) => {
    if (ts.isFunctionLike(x)) return void written.add(x);
    if (ts.isBinaryExpression(x) && PUTS.has(x.operatorToken.kind)) out.push(x.right);
    if (ts.isExpressionStatement(x)) {
      let call = unwrap(x.expression);
      while (ts.isAwaitExpression(call) || ts.isVoidExpression(call)) call = unwrap(call.expression);
      const logs = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.expression.getText() === "console";
      if (ts.isCallExpression(call) && !logs) out.push(...call.arguments);
    }
    ts.forEachChild(x, visit);
  };
  visit(body);
  return out.some((value) => isPicture(value, new Set(), modules, written));
}

const PUTS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);

/** Whether what an expression gives is only asked, and not used: it is the condition of an `if`, a choice, `&&` or
 *  a loop, or stands under `!`, `typeof`, an equality or `Boolean(…)`. An expression that hands it on (a branch of
 *  a choice, a side of `||` or `??`, the right side of `&&`, `await`, parentheses, a type) is asked in its place. A
 *  property picked from it counts as asked: which picture it gives is not read. */
function isOnlyAsked(n) {
  const { parent } = n;
  if (conditionOf(parent)[0] === n || isNot(parent) || isEquality(parent) || ts.isTypeOfExpression(parent)) return true;
  if (ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return true;
  if (ts.isForStatement(parent)) return parent.condition === n;
  if (ts.isCallExpression(parent)) return parent.arguments[0] === n && ts.isIdentifier(parent.expression) && parent.expression.text === "Boolean";
  if (ts.isPropertyAccessExpression(parent) || (ts.isElementAccessExpression(parent) && parent.expression === n)) return true;
  const handsOn = unwrap(parent) !== parent || ts.isAwaitExpression(parent) || ts.isConditionalExpression(parent) ||
    isLogical(parent) || isNullish(parent);
  return handsOn && isOnlyAsked(parent);
}

/** The texts a condition asks for with `===` or `==`, alone or joined by `&&` and `||`. */
function comparedTexts(condition) {
  const n = unwrap(condition);
  if (!ts.isBinaryExpression(n)) return [];
  if (isLogical(n)) return [...comparedTexts(n.left), ...comparedTexts(n.right)];
  if (n.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken && n.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsToken) return [];
  return [stringValue(n.left), stringValue(n.right)].filter((text) => text !== null);
}

/** The rows of core's tables that give an extension a picture (isPicture), in the files the leaf rule
 *  reads. A row names the extension by EXACTLY one of `names` in one of these places: as an object key
 *  (`{ linkedin: <Mark /> }`), as the first member of a pair (`["linkedin", <Mark />]`, the row of a
 *  `Map`), or as a property beside the picture (`{ name: "LinkedIn", logo: "/marks/x.svg" }`). Read like a
 *  row: the properties of one JSX element, and a condition that asks for a name with a capital letter in it
 *  and gives a picture, or puts one somewhere (putsPicture). The vendor short-name rules read the names without
 *  one there.
 *  `modules` reads the other files that a picture comes from (productModuleReader). */
export function scanExtensionPictureTables({ file, text, names, modules = () => null }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const holdsPicture = (value) => isPicture(value, new Set(), modules);
  const out = [];
  const counts = new Map();
  const report = (node, name, position) =>
    out.push(
      finding(
        EXTENSION_PICTURE_TABLE_RULE,
        file,
        sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        occurrenceDetail(counts, EXTENSION_PICTURE_TABLE_RULE, `${name} (${position})`),
        `core holds a picture for the extension ${names.get(name).join(", ")}; core holds no extension's logo, the extension declares its own (\`cinatra.logo\`)`,
      ),
    );
  walk(sf, (n) => {
    if (ts.isArrayLiteralExpression(n) && n.elements.length > 1) {
      const name = stringValue(n.elements[0]);
      if (name !== null && names.has(name) && n.elements.slice(1).some(holdsPicture)) report(n, name, "pair");
    }
    if (ts.isJsxAttributes(n)) {
      for (const a of n.properties) {
        const name = stringValue(attributeValue(a));
        if (name !== null && names.has(name) && n.properties.some((o) => o !== a && holdsPicture(attributeValue(o)))) report(a, name, "JSX properties");
      }
    }
    const [condition, then] = conditionOf(n);
    for (const name of new Set(condition ? comparedTexts(condition) : [])) {
      if (names.has(name) && name !== name.toLowerCase() && (holdsPicture(then) || putsPicture(then, modules)) && !(ts.isExpression(n) && isOnlyAsked(n))) report(n, name, "condition");
    }
    if (!ts.isObjectLiteralExpression(n)) return;
    for (const m of n.properties) {
      const key = memberKey(m);
      const isShareRow = file === SHARE_ROW.file && key === SHARE_ROW.name && isModuleTable(n, SHARE_ROW.table);
      if (key !== null && names.has(key) && !isShareRow && holdsPicture(memberValue(m))) report(m, key, "object key");
      const value = ts.isPropertyAssignment(m) ? stringValue(m.initializer) : null;
      if (value !== null && names.has(value) && n.properties.some((o) => o !== m && holdsPicture(memberValue(o)))) report(m, value, "record");
    }
  });
  return out;
}

const KIND_KEY_RE = /^(.*?)::(.+?) \((@[^()]+)\)(?: \(occurrence (\d+)\))?$/;

/** A kind finding keeps the detail its ledger entry recorded while every
 *  package that entry names still matches the kind (they stay in the pack
 *  universe through the ledger): a pack ADDED to the locks that also matches
 *  the kind does not re-key a standing entry. The kind, the file and the
 *  occurrence must be the same. */
export function keepRecordedKindDetails(findings, baselineEntries) {
  const recorded = new Map();
  for (const e of baselineEntries ?? []) {
    if (e?.rule !== "pack-step-kind-in-core") continue;
    const m = KIND_KEY_RE.exec(String(e.key ?? ""));
    if (!m) continue;
    recorded.set(`${m[1]}::${m[2]}::${m[4] ?? "1"}`, { detail: String(e.key).slice(m[1].length + 2), packages: m[3].split(", ") });
  }
  for (const f of findings) {
    if (f.rule !== "pack-step-kind-in-core" || !f.kind) continue;
    const occ = /\(occurrence (\d+)\)$/.exec(f.detail)?.[1] ?? "1";
    const r = recorded.get(`${f.file}::${f.kind}::${occ}`);
    if (r && r.detail !== f.detail && r.packages.every((p) => f.packages.includes(p))) f.detail = r.detail;
  }
  return findings;
}

/** The tokens of a node, joined by one space: comments and line breaks do not count. */
function writtenTokens(node, sf) {
  const parts = node.getChildren(sf).filter((c) => !ts.isJSDoc(c));
  return parts.length ? parts.map((c) => writtenTokens(c, sf)).filter(Boolean).join(" ") : node.getText(sf);
}

export function unboundedHostServiceMemberFindings({ repoRoot }) {
  const src = "packages/sdk-extensions/src";
  const contract = `${src}/host-connector-services-contract.ts`;
  if (!existsSync(join(repoRoot, contract))) throw new Error(`Missing host service contract: ${contract}`);
  let selected = false;
  const out = new Map();
  const parts = (type) => {
    const node = unwrapType(type);
    return ts.isUnionTypeNode(node) ? node.types.flatMap(parts) : [node];
  };
  const injectedRule = "unbounded-injected-service-member";
  const objectRule = "unbounded-host-service-object-member";
  const realRoot = realpathSync(repoRoot);
  const rel = (abs) => relative(realRoot, abs).split(sep).join("/");
  const rootNames = walkProductFiles(join(realRoot, src), [], realRoot)
    .filter((abs) => parseLiteralRuleFile(rel(abs), readFileSync(abs, "utf8")));
  // The SDK's files with every declaration file of tsconfig.json's file list.
  const { fileNames } = ts.getParsedCommandLineOfConfigFile(join(realRoot, "tsconfig.json"), {},
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => { throw new Error("[core-extension-border] tsconfig.json cannot be read"); } });
  const declarations = fileNames.filter((file) => /\.d\.[mc]?ts$/.test(file));
  const program = ts.createProgram({ rootNames: [...new Set([...declarations, ...rootNames])], options: productCompilerOptions(realRoot) });
  const checker = program.getTypeChecker();
  const F = ts.TypeFlags;
  const tokens = (node) => writtenTokens(node, node.getSourceFile()).replace(/ [;,]$/, "");
  const local = (decl) => {
    const sf = decl.getSourceFile();
    const file = rel(sf.fileName);
    return !program.isSourceFileDefaultLibrary(sf) && !file.startsWith("../") && !file.split("/").includes("node_modules");
  };
  const properties = (type) => checker.getPropertiesOfType(type).filter((p) => !p.declarations?.length || p.declarations.some(local));

  function readObjects(detail, member, signature) {
    const primary = checker.getSignatureFromDeclaration(signature);
    function checked(type, symbol) {
      if (type.flags & F.Any && (type.intrinsicName === "error" || type.intrinsicName === "unresolved")) {
        const field = symbol ? ` (${symbol.name})` : "";
        throw new Error(`[core-extension-border] could not resolve a type of ${detail}${field}`);
      }
      return type;
    }
    const typeOf = (symbol) => checked(checker.getTypeOfSymbol(symbol), symbol);
    const alternatives = (t) => (checked(t).isUnion() ? t.types : [t]).filter((a) => !(a.flags & (F.Null | F.Undefined)));
    function inspect(sig, returned) {
      const own = new Set([...(primary.typeParameters ?? []), ...(sig.typeParameters ?? [])].filter((t) => !t.getConstraint()));
      function pair(types) {
        const single = types.map(alternatives).filter((values) => values.length === 1).flat();
        return single.some((t) => t.flags & F.String) && single.some((t) => t.flags & (F.Any | F.Unknown) || own.has(t));
      }
      // The checker keeps the this parameter separate.
      const params = sig.parameters.filter((p) => !p.valueDeclaration?.dotDotDotToken).map(typeOf);
      let found = returned && pair(params);
      for (const param of params.flatMap(alternatives)) {
        const constraint = param.isTypeParameter() ? checker.getBaseConstraintOfType(param) : undefined;
        for (const type of alternatives(constraint ?? param)) {
          if (!(type.flags & (F.Object | F.Intersection)) || checker.isArrayType(type) || checker.isTupleType(type)) continue;
          if (pair(properties(type).map(typeOf))) found = true;
        }
      }
      if (!found) return;
      const node = returned ?? member;
      const sf = node.getSourceFile();
      // A returned member is named by the declaration that stands in the returned type.
      let owner = returned;
      while (owner && !ts.isInterfaceDeclaration(owner) && !ts.isTypeAliasDeclaration(owner)) owner = owner.parent;
      const f = finding(objectRule, rel(sf.fileName), sf.getLineAndCharacterOfPosition(node.getStart()).line + 1,
        returned ? `${rel(member.getSourceFile().fileName)}::${detail} => ${owner?.name.text ?? "module"}: ${tokens(returned)}` : detail,
        "a service member pairs a free name with an untyped value in an object parameter or returned service (cinatra#7627)");
      // One key, one record: the same method in two alternatives of one returned union is one.
      out.set(keyOf(f), f);
    }
    function calls(type, member) {
      for (const sig of type.getCallSignatures()) {
        const node = member ?? sig.getDeclaration();
        if (node && local(node)) inspect(sig, node);
      }
    }
    inspect(primary);
    for (const result of alternatives(primary.getReturnType())) {
      const promised = result.getSymbol()?.name === "Promise" ? checker.getTypeArguments(result)[0] : undefined;
      // The parts of an intersection are read as types of their own.
      for (const service of alternatives(promised ?? result).flatMap((t) => (t.isIntersection() ? t.types : [t]))) {
        // A generic class arrives as a reference to it.
        if ((service.target ?? service).isClass()) continue;
        calls(service);
        for (const prop of properties(service)) {
          // A member is read only when one declaration makes it and the type checker gives the property
          // that declaration's own symbol. It does not always: a generic type given type arguments gets
          // a new symbol for each named member, and so can an interface that uses `this` or extends
          // another type. Those members are not read.
          const [declared, second] = prop.declarations ?? [];
          if (!declared?.name || second || checker.getSymbolAtLocation(declared.name) !== prop) continue;
          for (const type of alternatives(typeOf(prop))) calls(type, declared);
        }
      }
    }
  }

  for (const abs of rootNames) {
    const file = rel(abs);
    const sf = program.getSourceFile(abs);
    const injected = new Set();
    for (const fn of sf.statements) {
      if (!ts.isFunctionDeclaration(fn) || !fn.name || !/^set[A-Z]/.test(fn.name.text)) continue;
      if (!fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
      for (const param of fn.parameters) {
        if (!param.type) continue;
        for (const type of parts(param.type)) {
          if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && !type.typeArguments) {
            if (!fn.typeParameters?.some((p) => p.name.text === type.typeName.text)) injected.add(type.typeName.text);
          } else if (ts.isFunctionTypeNode(type)) {
            readMembers(fn.name.text, type, injectedRule);
          }
        }
      }
    }

    for (const decl of sf.statements) {
      if (!ts.isInterfaceDeclaration(decl) && !ts.isTypeAliasDeclaration(decl)) continue;
      const name = decl.name.text;
      const host = (file === contract || /^Host.*Service$/.test(name))
        && decl.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
        && !decl.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      if (!host && !injected.has(name)) continue;
      const body = ts.isInterfaceDeclaration(decl) ? decl : unwrapType(decl.type);
      if (!ts.isInterfaceDeclaration(body) && !ts.isTypeLiteralNode(body) && !ts.isFunctionTypeNode(body)) continue;
      if (host && file === contract) selected = true;
      readMembers(name, body, host ? "unbounded-host-service-member" : injectedRule);
    }

    function readMembers(name, body, rule, nested = false) {
      for (const member of ts.isFunctionTypeNode(body) ? [body] : body.members) {
        let signature = member;
        if (ts.isMethodSignature(member) || ts.isPropertySignature(member)) {
          if (!ts.isIdentifier(member.name) && !ts.isStringLiteral(member.name)) continue;
          if (ts.isPropertySignature(member)) {
            signature = unwrapType(member.type);
            if (!signature) continue;
            if (!ts.isFunctionTypeNode(signature)) {
              if (nested) continue;
              const types = parts(signature).filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword
                && !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword));
              if (types.length === 1 && ts.isTypeLiteralNode(types[0])) {
                readMembers(`${name}.${member.name.text}`, types[0], rule, true);
              }
              continue;
            }
          }
        } else if (!ts.isCallSignatureDeclaration(member) && !ts.isFunctionTypeNode(member)) continue;

        const detail = `${name}: ${tokens(member)}`;
        readObjects(detail, member, signature);
        let free = false;
        let untyped = false;
        for (const param of signature.parameters) {
          if (!param.type || param.dotDotDotToken || param.name.text === "this") continue;
          const type = unwrapType(param.type);
          if (type.kind === ts.SyntaxKind.StringKeyword) free = true;
          else if (type.kind === ts.SyntaxKind.AnyKeyword || type.kind === ts.SyntaxKind.UnknownKeyword) untyped = true;
          else if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && !type.typeArguments) {
            if (signature.typeParameters?.some((p) => !p.constraint && p.name.text === type.typeName.text)) untyped = true;
          }
        }
        if (!free || !untyped) continue;
        const f = finding(
          rule, file, sf.getLineAndCharacterOfPosition(member.getStart(sf)).line + 1, detail,
          "a host service member takes a free name (a plain string) together with an untyped payload (any, unknown or an unconstrained type parameter): a generic tunnel to any core behaviour; declare the names as a literal union the manifest bounds (cinatra#7329)",
        );
        out.set(keyOf(f), f);
      }
    }
  }
  if (!selected) throw new Error(`No host service type selected in ${contract}`);
  return [...out.values()];
}

/** The registration contract (cinatra#4872): the SDK's registration module exports the entry
 *  type `ExtensionServerEntry`, whose `register` takes the context the product hands every
 *  extension. These three names and the module's path are the only names this rule knows. */
/** How many levels below a context property the rule reads (property, member, member of a member). */
const PORT_DEPTH = 2;
export const PORT_CONTRACT = { file: "packages/sdk-extensions/src/register.ts", type: "ExtensionServerEntry", member: "register" };

/** The compiler options of the product's own tsconfig.json at the repository root. */
function productCompilerOptions(repoRoot) {
  const config = join(repoRoot, "tsconfig.json");
  const fail = (d) => {
    throw new Error(`[core-extension-border] the compiler options in tsconfig.json cannot be read (${compact(ts.flattenDiagnosticMessageText(d.messageText, " "))}) — the port rule fails closed`);
  };
  if (!existsSync(config)) fail({ messageText: "no such file" });
  const parsed = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: fail });
  for (const d of parsed?.errors ?? []) if (d.code !== 18003) fail(d); // 18003: no inputs found, the include list is not expanded
  return { ...parsed.options, noEmit: true, incremental: false, composite: false, tsBuildInfoFile: undefined };
}

/** The registration contract read once with the type checker: the program over the product's
 *  tsconfig.json, the anchor (`ExtensionServerEntry.register`) and the first parameter of each of its
 *  call signatures (the context). The port rules (`unbounded-port-member`, `port-shape`) share one
 *  reading, so the real run builds one program. Every failure to read the anchor fails closed. */
export function readPortContract({ repoRoot = DEFAULT_REPO_ROOT, contractFile = PORT_CONTRACT.file } = {}) {
  const realRoot = realpathSync(repoRoot);
  const contractPath = join(realRoot, contractFile);
  if (!existsSync(contractPath)) {
    throw new Error(`[core-extension-border] the registration contract file ${contractFile} is missing — the port rule fails closed rather than reading no port`);
  }
  const program = ts.createProgram({ rootNames: [contractPath], options: productCompilerOptions(realRoot) });
  const checker = program.getTypeChecker();
  const F = ts.TypeFlags;
  const rel = (f) => relative(realRoot, f).split(sep).join("/");
  const flat = (t) => (t.isUnion() ? t.types.flatMap(flat) : [t]);
  const fail = (what) => new Error(`[core-extension-border] the registration contract ${PORT_CONTRACT.type}.${PORT_CONTRACT.member}(…) ${what} in ${contractFile} — the rule fails closed rather than reading no port`);
  const typeOf = (sym) => checked(checker.getTypeOfSymbol(sym), sym);
  const isRest = (p) => !!p.valueDeclaration?.dotDotDotToken;

  const checked = (t, sym) => {
    if (t.flags & F.Any && (t.intrinsicName === "error" || t.intrinsicName === "unresolved")) {
      throw new Error(`[core-extension-border] the border check could not resolve a type of ${checker.symbolToString(sym)} in ${contractFile}`);
    }
    return t;
  };

  // The anchor: the entry type through the module's exports, then its `register`, then the context.
  const sourceFile = program.getSourceFile(contractPath);
  const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
  let entry = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((s) => s.name === PORT_CONTRACT.type);
  while (entry && entry.flags & ts.SymbolFlags.Alias) entry = checker.getAliasedSymbol(entry);
  if (!entry || !entry.declarations?.length) throw fail("is not an export of its module");
  const register = checker.getPropertyOfType(checker.getDeclaredTypeOfSymbol(entry), PORT_CONTRACT.member);
  if (!register) throw fail(`has no ${PORT_CONTRACT.member} property`);
  const signatures = flat(checker.getNonNullableType(typeOf(register))).flatMap((t) => t.getCallSignatures());
  if (signatures.length === 0) throw fail(`${PORT_CONTRACT.member} has no call signature`);
  const contexts = signatures.flatMap((sig) => {
    const first = sig.getParameters()[0];
    if (!first) throw fail(`has a ${PORT_CONTRACT.member} signature without a first parameter`);
    if (isRest(first)) throw fail("is variadic: the registration context is variadic; the border check cannot read it");
    // `null` and `undefined` are no context; a type parameter is its default, else its constraint.
    return flat(typeOf(first)).filter((c) => !(c.flags & (F.Null | F.Undefined))).map((c) => (c.flags & F.TypeParameter ? checker.getDefaultFromTypeParameter(c) ?? checker.getBaseConstraintOfType(c) : c));
  });
  if (contexts.some((c) => !c || c.flags & (F.Any | F.Unknown))) throw fail(`has an untyped ${PORT_CONTRACT.member} context`);
  // Each signature's context as written, null and undefined removed but a union kept (for `port-shape`).
  const contextTypes = signatures.map((sig) => {
    const t = checker.getNonNullableType(typeOf(sig.getParameters()[0]));
    return t.flags & F.TypeParameter ? checker.getDefaultFromTypeParameter(t) ?? checker.getBaseConstraintOfType(t) : t;
  });
  return { realRoot, contractFile, contractPath, program, checker, rel, flat, typeOf, isRest, entry, register, contexts, contextTypes };
}

/** `unbounded-port-member` (cinatra#4872): a host port member that takes a FREE NAME (a parameter of
 *  the plain `string` type, or an untyped one) together with an UNTYPED PAYLOAD (another parameter of type `any` or
 *  `unknown`), the shape `run(name: string, input: unknown)`. Decided on the checker's resolved
 *  types, never on how a type is written. Only the ordinary parameters of a signature are read: a
 *  rest parameter (`...args`) is never evaluated, so a free name or an untyped payload passed through
 *  a rest parameter is not found by this rule (a stated limit). The anchor is the registration contract: the module's exports, aliases
 *  followed, the entry type's `register` property, the first parameter of each call signature (the
 *  context). Every property of the context is walked on its own, and so is every member of its
 *  type, and every member of such a member that is an object (two levels down). A finding is keyed `<context property>.<member>`, the grant name the product itself uses;
 *  nothing is deduplicated except two findings with the same file and key. A type the checker cannot
 *  resolve, a variadic context, a missing contract file or a missing anchor fails closed. */
export function unboundedPortMemberFindings({ repoRoot = DEFAULT_REPO_ROOT, contractFile = PORT_CONTRACT.file, reading = null } = {}) {
  const { program, checker, rel, flat, typeOf, isRest, entry, register, contexts } = reading ?? readPortContract({ repoRoot, contractFile });
  const F = ts.TypeFlags;
  // The two questions asked of one RESOLVED position.
  const freeString = (t, seen = new Set()) => {
    if (t.flags & F.String) return true;
    if (t.flags & F.TypeParameter && !seen.has(t)) {
      const c = checker.getBaseConstraintOfType(t);
      return !!c && freeString(c, seen.add(t));
    }
    // `string & {}` (the open half of a "literal union with an open end") is still a free string.
    if (t.isIntersection()) return t.types.some((c) => c.flags & F.String) && t.types.every((c) => c.flags & F.String || (c.flags & F.Object && checker.getPropertiesOfType(c).length === 0));
    return t.isUnion() && t.types.some((c) => freeString(c, seen));
  };
  const untyped = (t, seen = new Set()) => {
    if (t.flags & (F.Any | F.Unknown)) return true;
    if (t.flags & F.TypeParameter && !seen.has(t)) {
      const c = checker.getBaseConstraintOfType(t);
      return !c || untyped(c, seen.add(t));
    }
    return t.isUnion() && t.types.some((c) => untyped(c, seen));
  };
  // One call signature: a free name (a free string, or an untyped parameter, which is wider) and, at
  // another ordinary parameter, an untyped payload. A rest parameter is not read.
  const hasShape = (sig) => {
    const types = sig.getParameters().filter((p) => !isRest(p)).map(typeOf);
    return types.some((t, i) => (freeString(t) || untyped(t)) && types.some((u, j) => i !== j && untyped(u)));
  };

  // Members: not declared in the TypeScript library (a dependency's types are read) and callable by an extension (not private or protected).
  const isOwn = (prop) => (prop.declarations ?? []).length === 0 || prop.declarations.some((d) => !program.isSourceFileDefaultLibrary(d.getSourceFile()));
  const isHidden = (prop) =>
    (prop.declarations ?? []).length > 0 &&
    prop.declarations.every((d) => (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 || (d.name && ts.isPrivateIdentifier(d.name)));
  // The members an extension can call on `t`; a union is read per constituent, a type parameter through its constraint.
  const membersOf = (t, seen = new Set()) => {
    if (t.isUnion()) return t.types.flatMap((c) => membersOf(c, seen));
    if (t.flags & F.TypeParameter) {
      const c = seen.has(t) ? undefined : checker.getBaseConstraintOfType(t);
      return c ? membersOf(c, new Set(seen).add(t)) : [];
    }
    return checker.getPropertiesOfType(checker.getApparentType(t)).filter((p) => isOwn(p) && !isHidden(p));
  };
  const portsOf = (prop) => flat(checker.getNonNullableType(typeOf(prop)));

  // THE IDENTITY of a finding: the grant name `<context property>.<member>`, with the member's file.
  // No type name is part of it and nothing is remembered between findings.
  const out = new Map();
  const judge = (name, prop) => {
    if (!flat(checker.getNonNullableType(typeOf(prop))).flatMap((c) => c.getCallSignatures()).some(hasShape)) return;
    const d = prop.valueDeclaration ?? prop.declarations?.[0] ?? register.declarations?.[0] ?? entry.declarations[0];
    const f = finding(
      "unbounded-port-member",
      rel(d.getSourceFile().fileName),
      d.getSourceFile().getLineAndCharacterOfPosition(d.getStart()).line + 1,
      name,
      "a host port member takes a free name (a plain string) together with an untyped payload (any or unknown): a generic tunnel to any core behaviour; declare the names as a literal union the manifest bounds (cinatra#4872)",
    );
    out.set(keyOf(f), f);
  };
  // The context's properties are the ports, their members are read, and so are the members of a member
  // that is itself an object (a sub-namespace), down to PORT_DEPTH levels (a self-referencing type ends there).
  const walk = (prefix, type, depth) => {
    for (const member of membersOf(type)) {
      const name = prefix ? `${prefix}.${checker.symbolToString(member)}` : checker.symbolToString(member);
      judge(name, member);
      if (depth < PORT_DEPTH) for (const part of portsOf(member)) walk(name, part, depth + 1);
    }
  };
  for (const ctx of contexts) walk("", ctx, 0);
  return [...out.values()];
}

/** `port-shape` (cinatra#4932): the registration context and each host port is a CLOSED SHAPE.
 *  Decided on the checker's resolved types only. After `null` and `undefined` are removed, the
 *  context and each port is a single object type (not a union), has no index signature, cannot be
 *  called or constructed, and every member is declared in the SDK package (the directory of the
 *  nearest package.json above the contract file, outside any node_modules; the TypeScript library is
 *  outside). A port is a property of the context whose resolved type holds an object; a property of
 *  plain data (a string, a number, a boolean, a union of literals, a list of plain data) is no port
 *  and is not read. A property that is or holds `any`, `unknown` or the bare `object` type (a list
 *  element too) is an untyped port and is refused; a list that holds an object is refused. An
 *  alias, a namespace name and an inline import type resolve to the type written in place, so they
 *  are judged as that type; an inherited member is judged by the place of its declaration. A member
 *  without a declaration (made by a mapped type) is not judged by place. A finding is keyed by the
 *  grant name of the port (`jobs`), or `(context)` for the context itself; its message names every
 *  form found. Stage 1 reads the context and its ports only: the parameter and return types of a
 *  member, and a member that is itself an object, are not read (next stage). */
export const PORT_SHAPE_CONTEXT_KEY = "(context)";
export function portShapeFindings({ repoRoot = DEFAULT_REPO_ROOT, contractFile = PORT_CONTRACT.file, reading = null } = {}) {
  const { realRoot, contractPath, program, checker, rel, flat, typeOf, entry, register, contextTypes } = reading ?? readPortContract({ repoRoot, contractFile });
  const F = ts.TypeFlags;
  // The SDK package: the nearest directory above the contract file that holds a package.json, not above the repository root.
  let sdkRoot = dirname(contractPath);
  while (sdkRoot !== realRoot && !existsSync(join(sdkRoot, "package.json")) && dirname(sdkRoot) !== sdkRoot) sdkRoot = dirname(sdkRoot);
  const inSdk = (d) => {
    const sf = d.getSourceFile();
    if (program.isSourceFileDefaultLibrary(sf)) return false;
    const r = relative(sdkRoot, sf.fileName);
    return r !== "" && !r.startsWith("..") && !r.split(sep).includes("node_modules");
  };
  const isHidden = (prop) =>
    (prop.declarations ?? []).length > 0 &&
    prop.declarations.every((d) => (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0 || (d.name && ts.isPrivateIdentifier(d.name)));
  const holdsObject = (t) => flat(t).some((c) => c.flags & (F.Object | F.Intersection | F.NonPrimitive | F.TypeParameter));
  // A type parameter is read through its constraint; one without a constraint is untyped.
  const resolved = (t) => (t.flags & F.TypeParameter ? checker.getBaseConstraintOfType(t) ?? checker.getUnknownType() : t);
  const isList = (t) => checker.isArrayType(t) || checker.isTupleType(t);
  const elementsOf = (t) => checker.getTypeArguments(t);
  // UNTYPED: `any`, `unknown` or the bare `object` type, in a union or as a list element too.
  const untypedPort = (t, seen = new Set()) => {
    if (seen.has(t)) return false;
    seen.add(t);
    return flat(resolved(t)).some((c) => c.flags & (F.Any | F.Unknown | F.NonPrimitive) || (isList(c) && elementsOf(c).some((e) => untypedPort(e, seen))));
  };
  // PLAIN DATA: a primitive or a literal (a union of them too), or a list whose every element is plain data.
  const DATA = F.StringLike | F.NumberLike | F.BigIntLike | F.BooleanLike | F.EnumLike | F.ESSymbolLike | F.Null | F.Undefined | F.Void | F.Never;
  const plainData = (t, seen = new Set()) => {
    if (seen.has(t)) return true;
    seen.add(t);
    return flat(t).every((c) => c.flags & DATA || (isList(c) && elementsOf(c).every((e) => plainData(e, seen))));
  };

  // The forms of one resolved type that is not closed, as plain phrases.
  const formsOf = (type) => {
    const forms = [];
    if (type.isUnion()) return ["a union"];
    const t = type.flags & F.TypeParameter ? checker.getBaseConstraintOfType(type) ?? type : type;
    if (checker.getIndexInfosOfType(t).length > 0) forms.push("an index signature");
    if (t.getCallSignatures().length > 0) forms.push("a call signature");
    if (t.getConstructSignatures().length > 0) forms.push("a construct signature");
    const outside = checker
      .getPropertiesOfType(t)
      .filter((p) => !isHidden(p) && (p.declarations ?? []).length > 0 && !p.declarations.every(inSdk))
      .map((p) => checker.symbolToString(p));
    if (outside.length) forms.push(`members declared outside the SDK package (${outside.sort().join(", ")})`);
    return forms;
  };

  const out = new Map();
  const report = (key, decl, forms) => {
    if (forms.length === 0) return;
    const d = decl ?? register.declarations?.[0] ?? entry.declarations[0];
    const f = finding(
      "port-shape",
      rel(d.getSourceFile().fileName),
      d.getSourceFile().getLineAndCharacterOfPosition(d.getStart()).line + 1,
      key,
      `a host port is not a closed shape: ${forms.join("; ")}; declare it as one object type in the SDK package whose members the border check can read (cinatra#4932)`,
    );
    out.set(keyOf(f), f);
  };
  for (const ctx of contextTypes) {
    report(PORT_SHAPE_CONTEXT_KEY, ctx.aliasSymbol?.declarations?.[0] ?? ctx.symbol?.declarations?.[0], formsOf(ctx));
    if (ctx.isUnion()) continue;
    for (const prop of checker.getPropertiesOfType(ctx)) {
      if (isHidden(prop)) continue;
      // Untyped is read BEFORE the non-nullable step: that step turns `unknown` into `{}`.
      const raw = typeOf(prop);
      const port = checker.getNonNullableType(raw);
      const decl = prop.valueDeclaration ?? prop.declarations?.[0];
      if (untypedPort(raw) || untypedPort(port)) report(checker.symbolToString(prop), decl, ["an untyped port (any, unknown or object)"]);
      else if (plainData(port)) continue;
      // A list that holds an object is no closed shape: ports are named properties, never list items.
      else if (flat(port).some(isList)) report(checker.symbolToString(prop), decl, ["a list that holds an object"]);
      else if (holdsObject(port)) report(checker.symbolToString(prop), decl, formsOf(port));
    }
  }
  return [...out.values()];
}

/** Every entry of the skill packaging legacy list, reported so the committed
 *  baseline has to name each one — which makes the list shrink-only. */
export function legacyExceptionFindings({ file, doc }) {
  const out = [];
  const counts = new Map();
  for (const field of ["exceptions", "embeddedSkills"]) {
    const rows = Array.isArray(doc?.[field]) ? doc[field] : [];
    for (const row of rows) {
      const raw = `${field} :: ${typeof row === "string" ? row : JSON.stringify(row)}`;
      const detail = occurrenceDetail(counts, "skill-legacy-exception", raw);
      out.push(
        finding(
          "skill-legacy-exception",
          file,
          1,
          detail,
          "the packaging legacy list is a shrink-only ratchet for pre-existing debt; a newly authored package may not enter it",
        ),
      );
    }
  }
  return out;
}

/** A materialized extensions/** file committed into this tree. Pack source is
 *  cloned at a pin, never authored here. Fails closed: git must answer. */
export function trackedExtensionFileFindings(repoRoot) {
  const res = spawnSync("git", ["ls-files", "--", "extensions"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      "[core-extension-border] cannot list tracked extensions/ files (git did not answer) — the gate fails closed rather than passing an unchecked tree",
    );
  }
  return res.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) =>
      finding(
        "materialized-extension-file",
        p,
        1,
        p,
        "pack source is materialized read-only at a committed pin; it is never committed into the host tree",
      ),
    );
}

function countLines(path) {
  const text = readFileSync(path, "utf8");
  return text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/** Measure one baselined pack-shaped core module (a file or a directory). */
export function measurePackShapedDomain(repoRoot, domainPath) {
  const abs = join(repoRoot, domainPath);
  const files = {};
  if (!existsSync(abs)) return files;
  if (statSync(abs).isDirectory()) {
    for (const f of walkProductFiles(abs, [], repoRoot)) {
      files[relative(repoRoot, f).split(sep).join("/")] = countLines(f);
    }
  } else if (isProductFile(abs.split(sep).pop())) {
    files[domainPath] = countLines(abs);
  }
  return files;
}

/** Growth of a baselined pack-shaped core module: a NEW file inside it, or a
 *  recorded file above its recorded line count. A growth key never matches a
 *  recorded key, so growth is always a violation. */
export function packShapedDomainFindings({ repoRoot, entries }) {
  const out = [];
  for (const entry of entries) {
    if (entry.rule !== "pack-shaped-core-domain") continue;
    const recorded = entry.files ?? {};
    const current = measurePackShapedDomain(repoRoot, entry.key);
    for (const [file, lines] of Object.entries(current)) {
      if (!(file in recorded)) {
        out.push(
          finding(
            "pack-shaped-core-domain",
            entry.key,
            1,
            `new file ${file}`,
            `a new file inside the pack-shaped core module ${entry.key}; the standing debt is shrink-only, a pack's flow belongs in the pack`,
          ),
        );
        continue;
      }
      if (lines > recorded[file]) {
        out.push(
          finding(
            "pack-shaped-core-domain",
            entry.key,
            1,
            `${file} grew to ${lines} lines (recorded ${recorded[file]})`,
            `the pack-shaped core module ${entry.key} grew; the standing debt is shrink-only`,
          ),
        );
      }
    }
  }
  return out;
}

export function loadPackUniverse(repoRoot, baselineEntries = []) {
  const packs = new Set();
  const DEV_LOCK = "cinatra-dev-extensions.lock.json";
  const locks = ["cinatra-required-extensions.lock.json", DEV_LOCK];
  const empty = [];
  let read = 0;
  for (const lock of locks) {
    const p = join(repoRoot, lock);
    if (!existsSync(p)) continue;
    read += 1;
    const doc = JSON.parse(readFileSync(p, "utf8"));
    let named = 0;
    for (const [i, row] of (Array.isArray(doc.packages) ? doc.packages : []).entries()) {
      // cinatra#5490: the product's loader's own row condition (packages/cli/src/cinatra-dev-extensions.mjs
      // readPinLock, `if (!p || typeof p !== "object" || typeof p.packageName !== "string")`): a row that
      // is not an object, or whose packageName is missing or not a string, is refused.
      if (!row || typeof row !== "object" || typeof row.packageName !== "string") {
        throw new Error(
          `[core-extension-border] cannot read the pack universe: no named package in ${lock} at packages[${i}] ` +
            "(not an object with a packageName string; the product's loader refuses such a row) — the gate fails closed",
        );
      }
      // The loader accepts an empty packageName (it checks only that it is a string). It names no
      // package, so it is skipped and is no pack or short name; loadDeclaredTypeIds and
      // loadSingleFamilyStepKinds skip it as well (`if (row?.packageName)`).
      if (!row.packageName) continue;
      packs.add(row.packageName);
      named += 1;
    }
    if (named === 0 && !(lock === DEV_LOCK && Array.isArray(doc.packages) && doc.packages.length === 0)) empty.push(lock);
  }
  // FAIL CLOSED. An absent lock — or one carrying no named package at all —
  // would thin the pack universe and quietly turn the type-id and passthrough
  // rules off, so such a tree is refused rather than reported clean. EACH lock
  // must answer, and the required lock must name a package; the development lock
  // may be empty, as the product's loader accepts it (packages/cli
  // loadDevExtensionPins) when the required lock covers every configured extension.
  if (read !== locks.length || empty.length || packs.size === 0) {
    throw new Error(
      `[core-extension-border] cannot read the pack universe (${read} of ${locks.length} committed locks, ` +
        `${packs.size} packages${empty.length ? `, no named package in ${empty.join(" and ")}` : ""}) — ` +
        "the gate fails closed rather than scanning with half its rules disabled",
    );
  }
  // The packages the two locks pin now, before the ledger adds any (cinatra#5354: the
  // pack-named-core-tool rule reads only these).
  const pinned = new Set(packs);
  // A pack the ledger already names stays in the universe even after it leaves
  // a lock. Acquisition membership changes; a recorded crossing may not become
  // invisible because the pack it names was unpinned. The host's own reserved
  // namespace is never a pack, also when a ledger key holds a host capability id.
  for (const e of baselineEntries) {
    for (const m of String(e?.key ?? "").matchAll(/(@cinatra-ai\/[a-z0-9][a-z0-9.-]*)/g)) {
      if (m[1] !== HOST_RESERVED_PACKAGE) packs.add(m[1]);
    }
  }
  const workspacePackages = new Set();
  // The directory of each workspace package (cinatra#4873), from the same manifests.
  const workspaceDirs = new Map();
  const pkgDir = join(repoRoot, "packages");
  if (existsSync(pkgDir)) {
    for (const d of readdirSync(pkgDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const manifest = join(pkgDir, d.name, "package.json");
      if (!existsSync(manifest)) continue;
      try {
        const name = JSON.parse(readFileSync(manifest, "utf8")).name;
        if (name) {
          workspacePackages.add(name);
          workspaceDirs.set(name, `packages/${d.name}`);
        }
      } catch {
        /* unreadable manifest — the package simply does not shield a name */
      }
    }
  }
  for (const w of workspacePackages) {
    packs.delete(w);
    pinned.delete(w);
  }
  return { packs, pinnedPacks: pinned, workspacePackages, workspaceDirs };
}

/** The object type ids the pinned extensions declare (cinatra#4531): every well-formed
 *  `cinatra.artifact.objectTypes[].type` of the manifest of each package the two locks name, read
 *  from the materialized tree at `extensions/<scope without @>/<name>/package.json` (the shape the
 *  pinned sync writes), as Map<type id, declaring package names (sorted)>. Nothing is listed by
 *  hand and nothing is asked of an extension: the names are the manifests' own. FAIL CLOSED: a lock
 *  package without a readable manifest, or a tree that yields no declared id, throws, because an
 *  empty map would turn the declared reading off without saying so. */
export function loadDeclaredTypeIds(repoRoot) {
  const names = new Set();
  for (const lock of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    const p = join(repoRoot, lock);
    if (!existsSync(p)) continue;
    for (const row of JSON.parse(readFileSync(p, "utf8")).packages ?? []) {
      if (row?.packageName) names.add(String(row.packageName));
    }
  }
  const ids = new Map();
  const missing = [];
  for (const name of [...names].sort()) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(join(repoRoot, "extensions", name.replace(/^@/, ""), "package.json"), "utf8"));
    } catch {
      missing.push(name);
      continue;
    }
    for (const id of readArtifactClaimIds(manifest)) ids.set(id, [...(ids.get(id) ?? []), name].sort());
  }
  if (names.size === 0 || missing.length || ids.size === 0) {
    throw new Error(
      `[core-extension-border] cannot read the declared object type ids (${names.size} locked packages, ` +
        `${missing.length} without a readable manifest under extensions/${missing.length ? `: ${missing.slice(0, 5).join(", ")}` : ""}, ` +
        `${ids.size} declared ids) — clone the extension tree first (scripts/ci/sync-dev-extensions.mjs --pinned; ` +
        "CI: the clone-extensions action); the gate fails closed rather than scanning with the declared reading off",
    );
  }
  return ids;
}

// ---------------------------------------------------------------------------------------------
// `vendor-short-name-in-core-name` (cinatra#5357, stage 1): core names no file, folder or route
// after one outside vendor's extension. See the section of the same name in
// docs/internals/contracts/core-extension-border.md.
// ---------------------------------------------------------------------------------------------
export const VENDOR_NAME_RULE = "vendor-short-name-in-core-name";

/** The domain names RFC 2606 and RFC 6761 reserve for examples, tests and local use. A host under
 *  one of them names no vendor (placeholders such as `plane.example.com`). */
const RESERVED_TOP_LEVEL = new Set(["example", "test", "invalid", "localhost", "local"]);
const RESERVED_REGISTRABLE = new Set(["example.com", "example.net", "example.org"]);
/** Folders of an extension that hold no product code of it, besides SKIP_DIRS. */
const EXTENSION_NON_PRODUCT_DIRS = new Set(["test", "fixtures", "mocks", "e2e"]);

function vendorReadFailure(what) {
  return new Error(`[core-extension-border] ${what} — the ${VENDOR_NAME_RULE} rule fails closed rather than read nothing`);
}

/** Is `abs` a real directory (not a symlink)? Checked with lstat, so a symlink is never followed. */
function isRealDirectory(abs) {
  return existsSync(abs) && lstatSync(abs).isDirectory();
}

/** The word parts of a name: split on `-`, `_`, `/`, `.`, `:`, spaces, brackets, camelCase and
 *  PascalCase borders and the borders between letters and digits, lower-cased
 *  (`nango-system` -> nango, system; `nango2Sync` -> nango, 2, sync). */
export function nameWordParts(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([A-Za-z])([0-9])/g, "$1 $2")
    .replace(/([0-9])([A-Za-z])/g, "$1 $2")
    .split(/[-_/.:\s[\]()@]+/)
    .filter(Boolean)
    .map((p) => p.toLowerCase());
}

/** True when a run of whole word parts of `parts`, joined, equals the short name's own word parts
 *  joined (nameWordParts on both sides, so `-`, `.` and `_` in a package name count the same as in a
 *  core name): `github` is carried by `GitHub` (git + hub) and by `skills-github-pat`, not by
 *  `githubs`; `acme_cloud` is carried by `acme-cloud-client`. */
export function carriesShortName(parts, shortName) {
  const want = nameWordParts(shortName).join("");
  if (!want) return false;
  for (let i = 0; i < parts.length; i += 1) {
    let run = "";
    for (let j = i; j < parts.length && run.length < want.length; j += 1) {
      run += parts[j];
      if (run === want) return true;
    }
  }
  return false;
}

/** The registrable name of a host, read as its last two labels (`api.nango.dev` -> `nango.dev`), or
 *  null for an IPv4 address or a name RFC 2606 / RFC 6761 reserves. */
export function registrableNameOf(host) {
  const labels = String(host).toLowerCase().split(".").filter(Boolean);
  if (labels.length < 2 || labels.every((l) => /^\d+$/.test(l))) return null;
  const registrable = labels.slice(-2).join(".");
  if (RESERVED_TOP_LEVEL.has(labels[labels.length - 1]) || RESERVED_REGISTRABLE.has(registrable)) return null;
  return registrable;
}

/** The endpoint host of a string literal (cinatra#5357), or null. The literal must contain no
 *  whitespace character (the platform's URL parser would accept spaces in a path, a query or a
 *  fragment, and drops tabs and newlines) and the platform's URL parser (WHATWG `URL`) must parse it
 *  as an `http:` or `https:` URL with a non-empty host. The host is the parser's `hostname`, whatever
 *  spelling the literal uses; nothing of the raw literal is read after the parse. */
export function endpointHostOf(text) {
  if (/\s/.test(text)) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.hostname === "" ? null : url.hostname;
}

/** The outside hosts an extension's code names: every plain string literal and template without a
 *  substitution of its code files whose endpoint host (endpointHostOf) has a registrable name
 *  (registrableNameOf: not an IP address, not a single label such as `localhost`, not a name RFC 2606
 *  / RFC 6761 reserves). A template with any substitution is not read in this stage, and neither
 *  are other schemes (`wss:`, `ws:` and others); both are a named next stage. Comments are not read. Tests, the SKIP_DIRS folders and the folders `test`,
 *  `fixtures`, `mocks` and `e2e` are left out; a symlink inside the package is not followed. The
 *  package directory itself must be a real directory, else the rule fails. Returns Map<host, file>. */
export function extensionOutsideHosts(packageDir) {
  if (!isRealDirectory(packageDir)) throw vendorReadFailure(`the pinned extension ${packageDir} is not a real directory`);
  const hosts = new Map();
  const files = [];
  const walkDir = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name) || EXTENSION_NON_PRODUCT_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walkDir(full);
      else if (e.isFile() && isProductFile(e.name)) files.push(full);
    }
  };
  walkDir(packageDir);
  for (const abs of files.sort()) {
    const sf = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, false);
    const visit = (n) => {
      const host = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? endpointHostOf(n.text) : null;
      if (host && registrableNameOf(host) && !hosts.has(host)) hosts.set(host, relative(packageDir, abs).split(sep).join("/"));
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return hosts;
}

/** The vendor short names (cinatra#5357): a pinned package counts as naming an outside vendor when
 *  its own code names an outside host whose registrable name, without its top-level label, carries
 *  the package's short name (its leaf without the kind suffix) as whole word parts. Derived from the
 *  pinned packages and the materialized extension tree; nothing is listed in core. `pinnedPacks` is
 *  the set of pinned package names the check's existing lock reading yields (loadPackUniverse's
 *  `pinnedPacks`); this rule reads no lock itself. Each package is read at
 *  `extensions/<scope without @>/<name>`; a pinned package without a real directory there fails.
 *  Returns Map<short name, { packages, host }>. */
export function deriveVendorShortNames(repoRoot, pinnedPacks) {
  const vendors = new Map();
  for (const name of pinnedPacks) {
    const leaf = name.replace(/^@[^/]+\//, "");
    if (!KIND_SUFFIX_RE.test(leaf)) continue;
    const shortName = leaf.replace(KIND_SUFFIX_RE, "");
    for (const host of extensionOutsideHosts(join(repoRoot, "extensions", name.replace(/^@/, ""))).keys()) {
      const registrable = registrableNameOf(host);
      if (!registrable || !carriesShortName(nameWordParts(registrable.split(".")[0]), shortName)) continue;
      const v = vendors.get(shortName) ?? { packages: [], host };
      if (!v.packages.includes(name)) v.packages.push(name);
      v.packages.sort();
      vendors.set(shortName, v);
      break;
    }
  }
  return vendors;
}

/** `vendor-provider-name-in-core` (cinatra#4517): the rule id of every vendor short-name finding
 *  that only the run with the declared provider names reports: a name only a manifest's provider
 *  declaration gives, or a declared name at a tag operand. */
export const VENDOR_PROVIDER_RULE = "vendor-provider-name-in-core";

/** The declared provider names: the `cinatra.llmProvider.provider` of each pinned package's manifest
 *  (loadManifestShortNames, which fails closed on an unreadable manifest), minus the short names of
 *  `vendors` (an empty map gives every declared name). A provider connector need not name an outside
 *  host in its own code, so its name would else be read nowhere. Returns deriveVendorShortNames'
 *  shape. */
export function deriveProviderShortNames(repoRoot, pinnedPacks, vendors) {
  const fields = MANIFEST_NAME_FIELDS.filter(([field]) => field === "cinatra.llmProvider.provider");
  return new Map(
    [...loadManifestShortNames(repoRoot, pinnedPacks, fields)]
      .filter(([name]) => !vendors.has(name))
      .map(([name, packages]) => [name, { packages, host: "the provider id it declares" }]),
  );
}

/** A finding of a short-name reading run with the declared provider names: filed under
 *  VENDOR_PROVIDER_RULE, the reading that found it in brackets, so two readings never share a key. */
const asProviderFinding = (f) => ({ ...f, rule: VENDOR_PROVIDER_RULE, detail: `${f.detail} [${f.rule}]` });

export const VENDOR_CONNECTION_KEY_RULE = "vendor-connection-key-name-in-core";

export function deriveConnectionKeyShortNames(repoRoot, pinnedPacks, known, workspacePackages) {
  const fields = [["cinatra.connectionKeys", (c) => Array.isArray(c.connectionKeys) ? c.connectionKeys : []]];
  const core = [...workspacePackages].map((pkg) => nameWordParts(pkg.replace(/^@[^/]+\//, "")));
  const knownNames = [...known.keys()];
  const names = new Map();
  for (const [name, packages] of loadManifestShortNames(repoRoot, pinnedPacks, fields)) {
    const parts = nameWordParts(name);
    if (core.some((words) => words.length && words.every((word, i) => parts[i] === word))) continue;
    const key = { packages, host: "the connection key it declares" };
    if (!known.has(name) && knownNames.some((s) => carriesShortName(parts, s))) key.literalOnly = true;
    names.set(name, key);
  }
  return names;
}

export const VENDOR_OUTSIDE_SYSTEM_RULE = "vendor-outside-system-name-in-core";

/** The names the pinned packages declare in `cinatra.outsideSystem`, as Map<name, { packages, host,
 *  outsideSystem }>. Only one lower-case word of letters and digits is read; any other name is not (next
 *  stage, cinatra#7328). A name is an ordinary word when every package that declares it says so; it
 *  counts as a whole string literal only (`literalOnly`). No package name of core takes one out. */
export function deriveOutsideSystemNames(repoRoot, pinnedPacks) {
  const read = (ordinary) => loadManifestShortNames(repoRoot, pinnedPacks, [["cinatra.outsideSystem", (c) => {
    const { name, ordinaryWord } = c.outsideSystem ?? {};
    return typeof name === "string" && /^(?=.*[a-z])[a-z0-9]+$/.test(name) && (ordinaryWord === true) === ordinary ? [name] : [];
  }]]);
  const names = new Map();
  for (const ordinary of [true, false]) {
    for (const [name, packages] of read(ordinary)) {
      const word = ordinary ? { ordinaryWord: true, literalOnly: true } : {};
      names.set(name, { packages, host: "the outside system it declares", outsideSystem: true, ...word });
    }
  }
  return names;
}

// Keep the matched literal available for filtering without changing the serialized finding.
function vendorFinding(name, ...args) {
  return Object.defineProperty(finding(...args), "shortName", { value: name });
}

const asConnectionKeyFinding = (f) => ({ ...asProviderFinding(f), rule: VENDOR_CONNECTION_KEY_RULE });
const asOutsideSystemFinding = (f) => ({ ...asProviderFinding(f), rule: VENDOR_OUTSIDE_SYSTEM_RULE });
/** A finding of an ordinary word. Core may use the word for a kind of its own, so the message says what to write then. */
const asOrdinaryWordFinding = (f, name) => ({
  ...asOutsideSystemFinding(f),
  message: `${f.message}; if "${name}" is a kind of core's own here and not that outside system, write a longer word, such as "core-${name}"`,
});
/** A finding of a rule that reads all vendor names together: one for a declared outside system goes
 *  to the rule of those names. `entry` is the entry of `name` in the set the rule reads. */
function filedByName(f, name, entry) {
  if (!entry.outsideSystem) return f;
  return entry.ordinaryWord ? asOrdinaryWordFinding(f, name) : asOutsideSystemFinding(f);
}

/** Whether `text` holds one of `names`, case and separators aside: a file without one holds no
 *  literal and no identifier of it. */
const holdsName = (text, names) => {
  const bare = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const all = bare(text);
  return [...names].some((name) => all.includes(bare(name)));
};

/** The file, folder and route names core defines, as { kind, name, file }: every file and folder
 *  under the roots `src/` and `packages/<name>/src`, whatever the file extension (a file's name
 *  without its last extension). A folder under `src/app` is a route segment (kind `route`). Left out:
 *  the SKIP_DIRS folders, GENERATED_PATHS, FIXTURE_PATHS and the file names of isTestOrToolingName.
 *  Every entry is checked with lstat before it is read: a symlink (file or folder), a root included,
 *  makes the rule fail, and so do a missing or non-directory `src/`, `src/app` or `packages/`. A
 *  package without `src/` has no names to read. */
export function coreDefinedNames(repoRoot) {
  const out = [];
  const rel = (abs) => relative(repoRoot, abs).split(sep).join("/");
  // lstat first: a symlink fails closed also when its target is missing (existsSync follows links).
  const lstatOrNull = (abs) => {
    try {
      return lstatSync(abs);
    } catch {
      return null;
    }
  };
  const requireRoot = (abs) => {
    const st = lstatOrNull(abs);
    if (!st) throw vendorReadFailure(`${rel(abs)}/ is missing`);
    if (st.isSymbolicLink()) throw vendorReadFailure(`${rel(abs)} is a symlink; a symlink is never followed`);
    if (!st.isDirectory()) throw vendorReadFailure(`${rel(abs)} is not a directory`);
  };
  const walkNames = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      const r = rel(full);
      if (e.isSymbolicLink()) throw vendorReadFailure(`${r} is a symlink; a symlink is never followed`);
      if (e.isDirectory()) {
        if (GENERATED_PATHS.has(r) || FIXTURE_PATHS.has(r)) continue;
        out.push({ kind: r.startsWith("src/app/") ? "route" : "folder", name: e.name, file: r });
        walkNames(full);
      } else if (e.isFile() && !isTestOrToolingName(e.name)) {
        // The last extension is cut, but never a leading dot: `.zorblax-rc` keeps its whole name.
        out.push({ kind: "file", name: e.name.replace(/(?<=.)\.[^.]+$/, ""), file: r });
      }
    }
  };
  requireRoot(join(repoRoot, "src"));
  requireRoot(join(repoRoot, "src", "app"));
  walkNames(join(repoRoot, "src"));
  const pkgRoot = join(repoRoot, "packages");
  requireRoot(pkgRoot);
  for (const e of readdirSync(pkgRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isSymbolicLink()) throw vendorReadFailure(`packages/${e.name} is a symlink; a symlink is never followed`);
    if (!e.isDirectory() || !lstatOrNull(join(pkgRoot, e.name, "src"))) continue;
    requireRoot(join(pkgRoot, e.name, "src"));
    walkNames(join(pkgRoot, e.name, "src"));
  }
  return out;
}

/** The findings of `vendor-short-name-in-core-name`: one per name core defines that carries a
 *  vendor short name as whole word parts. `vendors` is deriveVendorShortNames' map. */
export function vendorShortNameFindings({ names, vendors, known = [] }) {
  const out = [];
  const shorts = [...vendors.keys()].sort();
  for (const n of names) {
    const carried = shorts.filter((s) => carriesShortName(nameWordParts(n.name), s));
    if (!carried.length || known.some((s) => carriesShortName(nameWordParts(n.name), s))) continue;
    const by = carried.map((s) => `${vendors.get(s).packages.join(", ")} names ${vendors.get(s).host}`).join("; ");
    out.push(
      finding(
        VENDOR_NAME_RULE,
        n.file,
        1,
        `${n.kind} ${n.name} carries ${carried.join(", ")}`,
        `core defines a name after an outside vendor's extension (${by}); core never names an installed extension`,
      ),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// `core-page-imports-vendor-named-module` (cinatra#5361, stage 1): a route entry file of the app
// router imports a core module whose path `vendor-short-name-in-core-name` reports. See the section
// of the same name in docs/internals/contracts/core-extension-border.md.
// ---------------------------------------------------------------------------------------------
export const PAGE_IMPORT_RULE = "core-page-imports-vendor-named-module";

/** The served route entry files under `src/app`, repo-relative and sorted, as the repository's shared
 *  route reader defines them (scripts/audit/lib/app-entry-file.mjs, cinatra#5363): a file is one when
 *  `appEntryReading` reads it, and a folder is walked unless `appDirWalk` skips it, given whether this
 *  gate's own walk prunes it (SKIP_DIRS, GENERATED_PATHS, FIXTURE_PATHS). So a page under a folder
 *  named `dist` or `tests` is read, a test double folder is not. The shared reader decides by path
 *  only and says nothing about symlinks, so its decisions are applied first: a symlink fails closed
 *  only when it is itself a route entry file by `appEntryReading`, or points at a folder that
 *  `appDirWalk` would walk. Any other symlink (a helper, one in a skipped or test double folder) is
 *  not a subject of this rule and is left alone. */
export function routeEntryFiles(repoRoot) {
  const out = [];
  const walkDir = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      const pruned = SKIP_DIRS.has(e.name) || GENERATED_PATHS.has(r) || FIXTURE_PATHS.has(r);
      if (e.isSymbolicLink()) {
        let pointsAtFolder = false;
        try {
          pointsAtFolder = statSync(join(abs, e.name)).isDirectory();
        } catch {
          // a dangling symlink points at nothing
        }
        if (appEntryReading(r) === "read" || (pointsAtFolder && appDirWalk(r, pruned) !== "skip")) {
          throw vendorReadFailure(`${r} is a symlink; a symlink is never followed`);
        }
      } else if (e.isDirectory()) {
        if (appDirWalk(r, pruned) !== "skip") walkDir(join(abs, e.name), r);
      } else if (e.isFile() && appEntryReading(r) === "read") {
        out.push(r);
      }
    }
  };
  walkDir(join(repoRoot, "src", "app"), "src/app");
  return out.sort();
}

/** The module specifiers a file names in module syntax, as { specifier, line }: static
 *  `import … from` (type-only and side-effect imports included), `export … from` (type-only
 *  included), the import-equals declaration `import x = require("…")`, a dynamic `import(…)` (a
 *  keyword) whose first argument is a string literal or a template without a substitution, and an
 *  `import("…")` type node. A call of a function named `require` is not read: it is a call of an
 *  identifier, which a local binding can shadow, not module syntax. Only the file's syntax is
 *  visited: a type named inside a JSDoc comment is not read. A file the parser cannot read fails
 *  closed. With `compilerOptions`, each one also carries the compiler's resolution mode of its place. */
export function moduleSpecifiersOf({ file, text, compilerOptions }) {
  const sf = parseSource(file, text);
  const broken = (sf.parseDiagnostics ?? [])[0];
  if (broken) {
    throw new Error(
      `[core-extension-border] ${file} does not parse (${compact(ts.flattenDiagnosticMessageText(broken.messageText, " "))}) — ` +
        `the ${PAGE_IMPORT_RULE} rule fails closed rather than skipping the file`,
    );
  }
  if (compilerOptions) sf.impliedNodeFormat = ts.getImpliedNodeFormatForFile(file, undefined, ts.sys, compilerOptions);
  const out = [];
  const add = (lit) => {
    if (lit && (ts.isStringLiteral(lit) || ts.isNoSubstitutionTemplateLiteral(lit))) {
      out.push({
        specifier: lit.text,
        line: sf.getLineAndCharacterOfPosition(lit.getStart(sf)).line + 1,
        ...(compilerOptions && { mode: ts.getModeForUsageLocation(sf, lit, compilerOptions) }),
      });
    }
  };
  const visit = (n) => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) add(n.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) add(n.moduleReference.expression);
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) add(n.arguments[0]);
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) add(n.argument.literal);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// `core-page-imports-vendor-named-package-export` (cinatra#5361, stage 2): the same property as
// the rule above, for a bare import of a workspace package that has an `exports` map. It is a rule
// of its own because a rule on main only shrinks: a later stage of the same property is seeded once
// with what it finds. See the section of the rule above in
// docs/internals/contracts/core-extension-border.md.
export const PAGE_EXPORTS_IMPORT_RULE = "core-page-imports-vendor-named-package-export";

/** The targets the check reads for `subpath` (`.` or `./<rest>`) in a package's `exports` value. It
 *  reads only the two forms the workspace packages use today, under an EXACT subpath key of an
 *  `exports` object: a string target, and a one-level conditions object whose values are all strings,
 *  of which every value up to and including the first `default` is taken (a key after `default` is
 *  never reached). Condition names are not interpreted. A target is used as written when it starts
 *  with `./`. Returns the targets, or null for any other form: no workspace package uses one today,
 *  so it is a next stage, and an import through it is not judged. */
export function exportEntryTargets(exportsValue, subpath) {
  const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObject(exportsValue) || !Object.keys(exportsValue).every((k) => k.startsWith(".")) || !Object.hasOwn(exportsValue, subpath)) return null;
  const entry = exportsValue[subpath];
  let targets = null;
  if (typeof entry === "string") targets = [entry];
  else if (isObject(entry) && Object.values(entry).every((v) => typeof v === "string")) {
    const keys = Object.keys(entry);
    const upTo = keys.indexOf("default");
    targets = (upTo < 0 ? keys : keys.slice(0, upTo + 1)).map((k) => entry[k]);
  }
  return targets && targets.every((t) => t.startsWith("./")) ? targets : null;
}

/** The findings of `core-page-imports-vendor-named-module` and of
 *  `core-page-imports-vendor-named-package-export`: a route entry file (routeEntryFiles) names, in an
 *  import form of moduleSpecifiersOf, a module whose file, or a folder on that file's path, is a name
 *  `vendorFindings` reports. A relative or tsconfig-aliased specifier is resolved through the
 *  product's tsconfig paths (specifierPath) and completed to a file by the application's path
 *  completion (`Modules.tryFile`); its finding is the first rule's. A bare specifier that no alias
 *  maps and whose package name is a workspace package (`workspaceDirs`) with an `exports` map is read
 *  through that map, in the two forms exportEntryTargets reads, each target a finding of the second
 *  rule when it is vendor-named. An import through any other form is not judged. Each specifier
 *  takes exactly one of the two roads, so one import is reported once. A folder the page itself
 *  stands in is the page's own name and is left to `vendor-short-name-in-core-name`. One hop: what
 *  the imported module imports in turn is not read. */
export function pageVendorImportFindings({
  repoRoot,
  vendorFindings,
  knownPaths,
  aliases = [],
  workspaceDirs = new Map(),
  files = routeEntryFiles(repoRoot),
  rules = { direct: PAGE_IMPORT_RULE, exports: PAGE_EXPORTS_IMPORT_RULE },
  message = "a core page imports a module core names after an outside vendor's extension; core never names an installed extension",
}) {
  const reported = new Map(vendorFindings.map((f) => [f.file, f.detail]));
  const modules = new Modules(repoRoot);
  const manifests = new Map();
  const exportsOf = (dir) => {
    if (!manifests.has(dir)) {
      let value;
      try {
        value = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8")).exports;
      } catch {
        /* loadPackUniverse read this manifest already; an unreadable one shields no name there either */
      }
      manifests.set(dir, value);
    }
    return manifests.get(dir);
  };
  // The module paths a specifier reaches, with the rule its findings belong to.
  const reached = (specifier, file) => {
    const path = specifierPath(specifier, file, aliases);
    if (path !== null) return { rule: rules.direct, paths: [modules.tryFile(path) ?? path] };
    const segs = specifier.split("/");
    const nameParts = specifier.startsWith("@") ? 2 : 1;
    const dir = workspaceDirs.get(segs.slice(0, nameParts).join("/"));
    const exportsValue = dir === undefined ? undefined : exportsOf(dir);
    if (exportsValue === undefined) return null;
    const subpath = segs.length > nameParts ? `./${segs.slice(nameParts).join("/")}` : ".";
    const targets = exportEntryTargets(exportsValue, subpath);
    if (!targets) return null;
    return { rule: rules.exports, paths: [...new Set(targets.map((t) => posix.join(dir, t)))] };
  };
  const out = [];
  for (const file of files) {
    const own = posix.dirname(file);
    const counts = new Map();
    for (const { specifier, line } of moduleSpecifiersOf({ file, text: readFileSync(join(repoRoot, file), "utf8") })) {
      // A path no file completes is compared as written. Any other bare specifier is not read.
      const r = reached(specifier, file);
      if (!r) continue;
      for (const imported of r.paths) {
        const match = (paths) => {
          if (paths.has(imported)) return imported;
          for (let d = posix.dirname(imported); d !== "." && d !== "/" && d !== ""; d = posix.dirname(d)) {
            if (paths.has(d) && own !== d && !own.startsWith(`${d}/`)) return d;
          }
          return null;
        };
        if (knownPaths && match(knownPaths)) continue;
        const named = match(reported);
        if (!named) continue;
        out.push(
          finding(
            r.rule,
            file,
            line,
            occurrenceDetail(counts, r.rule, `imports ${imported} (${reported.get(named)})`),
            message,
          ),
        );
      }
    }
  }
  return out;
}

// `core-app-file-imports-vendor-named-module` (cinatra#5361, stage 3): a product code file under
// `src/app` that is no route entry file, read as the two page rules above read a route entry file.
// It is a rule of its own because a rule on main only shrinks: the new population is seeded once
// with what it finds. See the section of the same name in
// docs/internals/contracts/core-extension-border.md.
export const APP_FILE_IMPORT_RULE = "core-app-file-imports-vendor-named-module";

/** The product code files under `src/app` that are no route entry file, repo-relative and sorted:
 *  the files this gate's product walk takes there (walkProductFiles: isProductFile names, without the
 *  folders of SKIP_DIRS, GENERATED_PATHS and FIXTURE_PATHS; a symlink is not followed), less every
 *  file `appEntryReading` reads, which stays with the two page rules. */
export function appNonEntryFiles(repoRoot) {
  return walkProductFiles(join(repoRoot, "src", "app"), [], repoRoot)
    .map((abs) => relative(repoRoot, abs).split(sep).join("/"))
    .filter((r) => appEntryReading(r) !== "read")
    .sort();
}

/** The findings of `core-app-file-imports-vendor-named-module`: each file of appNonEntryFiles is read
 *  exactly as pageVendorImportFindings reads a route entry file (the import forms of
 *  moduleSpecifiersOf; a relative or tsconfig-aliased specifier, and a bare specifier through a
 *  workspace package's `exports` entry in the two forms exportEntryTargets reads; one hop), and every
 *  finding of both roads belongs to this one rule. */
export function appFileVendorImportFindings({ repoRoot, vendorFindings, knownPaths, aliases = [], workspaceDirs = new Map() }) {
  return pageVendorImportFindings({
    repoRoot,
    vendorFindings,
    knownPaths,
    aliases,
    workspaceDirs,
    files: appNonEntryFiles(repoRoot),
    rules: { direct: APP_FILE_IMPORT_RULE, exports: APP_FILE_IMPORT_RULE },
    message: "a core file under src/app imports a module core names after an outside vendor's extension; core never names an installed extension",
  });
}

// `vendor-short-name-in-core-table` and `vendor-short-name-in-core-job` (cinatra#5357, stage 2):
// core declares no table and no background job after one outside vendor's extension. Same vendor
// set and same word-part comparison as `vendor-short-name-in-core-name`. See the sections of the
// same names in docs/internals/contracts/core-extension-border.md.
export const VENDOR_TABLE_RULE = "vendor-short-name-in-core-table";
export const VENDOR_JOB_RULE = "vendor-short-name-in-core-job";
/** The module that declares core's background job names: the map whose values type the name
 *  parameter of `enqueueBackgroundJob` (`BackgroundJobName`), and the loop job ids. */
export const JOB_NAMES_FILE = "src/lib/background-jobs-names.ts";
const DRIZZLE_PG_MODULE = "drizzle-orm/pg-core";

/** The value of a plain string literal or a template without a substitution, after unwrap; else null. */
function plainStringValue(node) {
  const n = unwrap(node);
  return n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null;
}

/** The module-level `const` declarations of a source file with an identifier name (top-level
 *  `const` and `export const` statements, not `declare const`, which declares no value of the
 *  module), as { decl, exported } (`exported`: the statement carries an inline `export`). `await using`
 *  shares a flag bit with `const`, so the whole block-scope kind is compared. */
function moduleLevelConsts(sf) {
  const out = [];
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || (st.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const) continue;
    const mods = ts.getModifiers(st) ?? [];
    if (mods.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) continue;
    const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.push({ decl: d, exported });
  }
  return out;
}

/** The identifiers a binding name declares (an identifier, or every identifier of a destructuring
 *  pattern), as [identifier, declaring node] pairs; the declaring node of a pattern member is its
 *  BindingElement. */
function boundIdentifiers(name, decl, out = []) {
  if (ts.isIdentifier(name)) out.push([name, decl]);
  else for (const el of name.elements) if (!ts.isOmittedExpression(el)) boundIdentifiers(el.name, el, out);
  return out;
}

/** Every value name a file declares, at any depth, with each of its declarations, as
 *  Map<name, Array<{ kind, ... }>>: imports (`import` of a named binding: kind `import` with the
 *  module and the imported name; a default or namespace import, `import x = ...`), parameters,
 *  `var`, `let` and `const` names (a plain `const x = <init>`: kind `const` with its initializer;
 *  every other one, destructuring names included, kind `other`), catch variables, and the names of
 *  functions, classes, enums and namespaces. No scope is resolved. Not counted: a property, method,
 *  enum member or label name (none is a binding), and a type alias, interface or type parameter name
 *  (none is collected). Erased syntax is decided only by the parser's generic predicates and flags,
 *  never by a list of kinds:
 *  - a node with the `Ambient` node flag is not entered: everything the parser reads in a `declare`
 *    context (a `declare` declaration, every member of a `declare namespace`, `declare global` or
 *    `declare module` block);
 *  - a type node (`ts.isTypeNode`) is not entered, except the expression of a heritage clause
 *    (`extends B<T>`, the one type node that holds a value expression), whose type arguments are type
 *    nodes again;
 *  - parameters are value bindings only of a function-like node (`ts.isFunctionLike`) that has a body;
 *    a function-like node without a body (an overload, an abstract member or accessor, a call,
 *    construct, method or index signature, an accessor signature) is not entered at all;
 *  - an import clause or specifier is read only when the parser's own `isTypeOnly` flag is unset.
 *  The kinds of named value declarations (function, class, enum, namespace) stay a list: the API has
 *  no predicate for "declares a value name in its enclosing scope" (`ts.isDeclarationStatement` also
 *  holds type aliases, interfaces and exports, and leaves out function and class expressions).
 *  Direction of errors: an erased name wrongly counted as a value makes the file unread for that
 *  name, a silent wrong pass; a value binding wrongly not counted makes a same-named local look like
 *  the import, a wrong finding that fails loudly. When in doubt the code does not count a name, so
 *  that any error is a visible failure a reviewer sees in CI, never a crossing that passes in silence. */
export function valueDeclarationsOf(sf) {
  const names = new Map();
  const add = (name, entry) => {
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(entry);
  };
  const addBinding = (name, entry) => {
    for (const [id] of boundIdentifiers(name, null)) add(id.text, ts.isIdentifier(name) ? entry : { kind: "other" });
  };
  const visit = (n) => {
    if (n.flags & ts.NodeFlags.Ambient) return;
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isFunctionLike(n)) {
      if (n.body === undefined) return;
      for (const p of n.parameters) addBinding(p.name, { kind: "other" });
    }
    if (ts.isImportDeclaration(n)) {
      const c = n.importClause;
      if (c && !c.isTypeOnly) {
        const from = ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text : null;
        if (c.name) add(c.name.text, { kind: "other" });
        const nb = c.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) add(nb.name.text, { kind: "other" });
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) if (!el.isTypeOnly) add(el.name.text, { kind: "import", from, imported: (el.propertyName ?? el.name).text });
        }
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(n)) {
      if (!n.isTypeOnly) add(n.name.text, { kind: "other" });
      return;
    }
    if (ts.isVariableDeclarationList(n)) {
      const isConst = Boolean(n.flags & ts.NodeFlags.Const);
      for (const d of n.declarations) addBinding(d.name, isConst && d.initializer ? { kind: "const", init: d.initializer } : { kind: "other" });
    } else if (ts.isCatchClause(n) && n.variableDeclaration) {
      addBinding(n.variableDeclaration.name, { kind: "other" });
    } else if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isClassDeclaration(n) ||
        ts.isClassExpression(n) ||
        ts.isEnumDeclaration(n) ||
        ts.isModuleDeclaration(n)) &&
      n.name &&
      ts.isIdentifier(n.name)
    ) {
      add(n.name.text, { kind: "other" });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

/** The value names a code file declares (valueDeclarationsOf), sorted: for the test of the table
 *  reading's declaration count. */
export function valueDeclarationNames({ file, text }) {
  const sf = parseLiteralRuleFile(file, text);
  return sf ? [...valueDeclarationsOf(sf).keys()].sort() : [];
}

/** The tables one core file declares through drizzle, as { name, line }. The file is parsed by the
 *  check's literal-rule parser (parseLiteralRuleFile: a declaration file and a fixture or test helper
 *  module are not read; a file the parser cannot read fails). No scope is resolved: a local name
 *  counts only when the whole file declares it once (valueDeclarationsOf). A table declaration is a
 *  call, at any depth, with a plain string first argument, whose callee is (a) a name whose only
 *  declaration in the file is the import of the binding `pgTable` from `drizzle-orm/pg-core`, or
 *  (b) `<s>.table` where every declaration of `<s>` in the file is a `const` initialized by a call of
 *  a name whose only declaration is the import of `pgSchema` from there, or where `<s>` is such a
 *  call itself (`pgSchema("x").table(...)`). A file that declares one of these names a second time,
 *  anywhere, is not read for that name. */
export function drizzleDeclaredTables({ file, text }) {
  if (!text.includes(DRIZZLE_PG_MODULE)) return [];
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const decls = valueDeclarationsOf(sf);
  const onlyImportOf = (binding) =>
    new Set(
      [...decls]
        .filter(([, ds]) => ds.length === 1 && ds[0].kind === "import" && ds[0].from === DRIZZLE_PG_MODULE && ds[0].imported === binding)
        .map(([name]) => name),
    );
  const tableFns = onlyImportOf("pgTable");
  const schemaFns = onlyImportOf("pgSchema");
  if (!tableFns.size && !schemaFns.size) return [];
  const isSchemaCall = (node) => {
    const e = node ? unwrap(node) : null;
    return Boolean(e && ts.isCallExpression(e) && ts.isIdentifier(e.expression) && schemaFns.has(e.expression.text));
  };
  const schemaVars = new Set([...decls].filter(([, ds]) => ds.every((d) => d.kind === "const" && isSchemaCall(d.init))).map(([name]) => name));
  const out = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) && n.arguments.length) {
      const callee = n.expression;
      const declares =
        (ts.isIdentifier(callee) && tableFns.has(callee.text)) ||
        (ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "table" &&
          ((ts.isIdentifier(callee.expression) && schemaVars.has(callee.expression.text)) || isSchemaCall(callee.expression)));
      const name = declares ? plainStringValue(n.arguments[0]) : null;
      if (name !== null) out.push({ name, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The code roots of the stage 2 and 3 readings: `src/` and every `packages/<name>/src` that is a
 *  real directory (coreDefinedNames, which runs first, fails on a symlink there). */
function vendorReadCodeRoots(repoRoot) {
  const roots = [join(repoRoot, "src")];
  const pkgRoot = join(repoRoot, "packages");
  if (isRealDirectory(pkgRoot)) {
    for (const e of readdirSync(pkgRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && isRealDirectory(join(pkgRoot, e.name, "src"))) roots.push(join(pkgRoot, e.name, "src"));
    }
  }
  return roots;
}

/** The tables core declares through drizzle, as { kind: "table", name, file, line }, read from the
 *  code files under the roots of `vendor-short-name-in-core-name` (`src/` and `packages/<name>/src`),
 *  through the file walk of the literal rules (walkProductFiles) and their parser
 *  (parseLiteralRuleFile, in drizzleDeclaredTables). */
export function coreDeclaredTables(repoRoot) {
  const out = [];
  for (const dir of vendorReadCodeRoots(repoRoot)) {
    for (const abs of walkProductFiles(dir, [], repoRoot)) {
      const file = relative(repoRoot, abs).split(sep).join("/");
      for (const t of drizzleDeclaredTables({ file, text: readFileSync(abs, "utf8") })) out.push({ kind: "table", file, ...t });
    }
  }
  return out;
}

/** The `const` that holds core's background job names in JOB_NAMES_FILE, and the name suffix of its
 *  loop job id constants. */
export const JOB_NAMES_CONST = "BACKGROUND_JOB_NAMES";
const LOOP_JOB_ID_SUFFIX = "_LOOP_JOB_ID";

/** The background job names and job ids core declares, as { kind, name, file, line }, read from
 *  JOB_NAMES_FILE and nothing else in it: (i) the plain string values of the properties of the object
 *  literal that initializes the module-level `const` named BACKGROUND_JOB_NAMES (kind `job`); (ii) the
 *  plain string initializer of every module-level `const` whose name ends in `_LOOP_JOB_ID` and that
 *  the module exports, by an inline `export` or by an `export { ... }` list of the module itself
 *  (`export { X as Y }` exports X under any name; a type-only list `export type { X }` or specifier
 *  `export { type X }` exports no value and does not count) (kind `job id`). The module is parsed by
 *  the check's literal-rule parser (parseLiteralRuleFile). A tree without the module has no job
 *  names to read; a module without the `const` BACKGROUND_JOB_NAMES fails the check. */
export function coreDeclaredJobs(repoRoot) {
  const abs = join(repoRoot, JOB_NAMES_FILE);
  if (!existsSync(abs)) return [];
  if (lstatSync(abs).isSymbolicLink()) throw vendorReadFailure(`${JOB_NAMES_FILE} is a symlink; a symlink is never followed`);
  const sf = parseLiteralRuleFile(JOB_NAMES_FILE, readFileSync(abs, "utf8"));
  if (!sf) throw vendorReadFailure(`${JOB_NAMES_FILE} is not a file the literal rules read`);
  const out = [];
  const at = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  // The local names the module exports as values through its own `export { ... }` lists (no `from`).
  const listed = new Set();
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || st.isTypeOnly || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    for (const el of st.exportClause.elements) if (!el.isTypeOnly) listed.add((el.propertyName ?? el.name).text);
  }
  let namesConst = false;
  for (const { decl: d, exported } of moduleLevelConsts(sf)) {
    const name = d.name.text;
    const init = d.initializer ? unwrap(d.initializer) : null;
    if (name === JOB_NAMES_CONST) {
      namesConst = true;
      if (!init || !ts.isObjectLiteralExpression(init)) continue;
      for (const p of init.properties) {
        const value = ts.isPropertyAssignment(p) ? plainStringValue(p.initializer) : null;
        if (value !== null) out.push({ kind: "job", name: value, file: JOB_NAMES_FILE, line: at(p) });
      }
      continue;
    }
    if (!name.endsWith(LOOP_JOB_ID_SUFFIX)) continue;
    const id = init ? plainStringValue(init) : null;
    if ((exported || listed.has(name)) && id !== null) out.push({ kind: "job id", name: id, file: JOB_NAMES_FILE, line: at(d) });
  }
  if (!namesConst) throw vendorReadFailure(`${JOB_NAMES_FILE} declares no module-level const ${JOB_NAMES_CONST}`);
  return out;
}

// `vendor-short-name-in-core-export` (cinatra#5357, stage 3): core exports no name after one outside
// vendor's extension. Same vendor set and comparison; see the section of the same name in the doc.
export const VENDOR_EXPORT_RULE = "vendor-short-name-in-core-export";

/** The names one core module exports, as { name, line }, once per name (the first place): the
 *  names of its own exported declarations (`export function/const/let/var/class/type/interface/enum
 *  X`; every name a destructuring `export const { a, b } = ...` binds), and the exported name of each
 *  `export { X }` and `export { X as Y }` (Y), with or without `from "..."` (a re-export names the
 *  thing again). Not read: `export default`, `export { X as default }`, `export *` and
 *  `export * as ns`, `export =`, `export import`, and exported namespaces. A type export
 *  (`export type X`, `export interface X`, `export type { X }`, `export { type X }`) is an exported
 *  name and is read like a value export. The file is parsed by the check's literal-rule parser
 *  (parseLiteralRuleFile): a declaration file and a fixture or test helper module export nothing
 *  this reading reads. */
export function exportedNamesOf({ file, text }) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = new Map();
  const at = (n) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const add = (id) => {
    if (id.text !== "default" && !out.has(id.text)) out.set(id.text, { name: id.text, line: at(id) });
  };
  const addBinding = (b) => {
    if (ts.isIdentifier(b)) add(b);
    else for (const el of b.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st)) {
      if (st.exportClause && ts.isNamedExports(st.exportClause)) for (const el of st.exportClause.elements) add(el.name);
      continue;
    }
    const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
    if (!mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) || mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) addBinding(d.name);
    } else if (
      (ts.isFunctionDeclaration(st) ||
        ts.isClassDeclaration(st) ||
        ts.isInterfaceDeclaration(st) ||
        ts.isTypeAliasDeclaration(st) ||
        ts.isEnumDeclaration(st)) &&
      st.name
    ) {
      add(st.name);
    }
  }
  return [...out.values()];
}

/** The findings of `vendor-short-name-in-core-export`: one per name a core code file under
 *  `src/` or `packages/<name>/src` exports (exportedNamesOf) that carries a vendor short name as
 *  whole word parts, keyed `<path>::export <name> carries <short names>`. A file whose text, lower
 *  cased and without `_`, holds no vendor short name (its word parts joined) cannot export such a
 *  name and is not parsed. */
export function vendorExportFindings({ repoRoot, vendors, known }) {
  const shorts = [...vendors.keys()].sort();
  const wants = shorts.map((s) => nameWordParts(s).join("")).filter(Boolean);
  const declared = [];
  if (!wants.length) return [];
  for (const dir of vendorReadCodeRoots(repoRoot)) {
    for (const abs of walkProductFiles(dir, [], repoRoot)) {
      const text = readFileSync(abs, "utf8");
      const flat = text.toLowerCase().replaceAll("_", "");
      if (!wants.some((w) => flat.includes(w))) continue;
      const file = relative(repoRoot, abs).split(sep).join("/");
      for (const x of exportedNamesOf({ file, text })) declared.push({ kind: "export", file, ...x });
    }
  }
  return vendorDeclaredNameFindings({ rule: VENDOR_EXPORT_RULE, declared, vendors, known });
}

/** The findings of a declared-name reading of stage 2 (`rule`): one per declared table or job that
 *  carries a vendor short name as whole word parts, keyed `<kind> <name> carries <short names>`. */
export function vendorDeclaredNameFindings({ rule, declared, vendors, known = [] }) {
  const out = [];
  const counts = new Map();
  const shorts = [...vendors.keys()].sort();
  for (const d of declared) {
    const carried = shorts.filter((s) => carriesShortName(nameWordParts(d.name), s));
    if (!carried.length || known.some((s) => carriesShortName(nameWordParts(d.name), s))) continue;
    const by = carried.map((s) => `${vendors.get(s).packages.join(", ")} names ${vendors.get(s).host}`).join("; ");
    const detail = occurrenceDetail(counts, `${rule}::${d.file}`, `${d.kind} ${d.name} carries ${carried.join(", ")}`);
    out.push(
      finding(rule, d.file, d.line, detail, `core declares the ${d.kind} ${d.name} after an outside vendor's extension (${by}); core never names an installed extension`),
    );
  }
  return out;
}

// cinatra#7326, stage 1.
export const VENDOR_SDK_MEMBER_RULE = "vendor-name-in-sdk-member";
export const VENDOR_HOST_SERVICE_ID_RULE = "vendor-name-in-host-service-id";
export const VENDOR_PACKAGE_FOLDER_RULE = "vendor-name-in-package-folder";
export const VENDOR_MODULE_IMPORT_RULE = "vendor-named-module-import";
export const VENDOR_MODULE_CONSTANT_RULE = "vendor-name-in-module-constant";
export const VENDOR_CONSTANT_LINK_RULE = "vendor-name-in-constant-web-link";
export const VENDOR_LOCAL_FUNCTION_RULE = "vendor-name-in-local-function";
export const VENDOR_PERMITTED_VALUE_RULE = "vendor-name-in-permitted-value";
export const VENDOR_CALL_ARGUMENT_RULE = "vendor-name-in-call-argument";
export const VENDOR_CALL_OBJECT_RULE = "vendor-name-in-call-object";
export const VENDOR_CALL_LIST_RULE = "vendor-name-in-call-list";
export const VENDOR_JSX_ATTRIBUTE_RULE = "vendor-name-in-jsx-attribute";
export const VENDOR_JSX_ATTRIBUTE_NAME_RULE = "vendor-name-in-jsx-attribute-name";
export const VENDOR_FUNCTION_PROPERTY_RULE = "vendor-name-in-function-property";
export const VENDOR_SINGLE_TYPE_RULE = "vendor-name-in-single-string-type";
export const VENDOR_RAW_SQL_TABLE_RULE = "vendor-name-in-raw-sql-table";
export const VENDOR_RAW_SQL_COLUMN_RULE = "vendor-name-in-raw-sql-column";
export const VENDOR_STACK_RULE = "vendor-name-in-stack-file";

// A part that holds a dot is quoted, so two dotted keys never read alike.
const keyPart = (name) => (/[."]/.test(name) ? JSON.stringify(name) : name);

/** `value`: `name` is the whole value of a string, the one form an ordinary word is read in. `own`: the
 *  word parts of the file that uses the name; what they carry goes before the name a place stays with
 *  is chosen, so no name the caller drops can hide another one. A name with unknown parts is given as the
 *  list of its known pieces; no vendor name is joined over two of them. */
function positionMatches(name, combined, { value = false, own = [] } = {}) {
  const pieces = [name].flat().map(nameWordParts);
  const matches = [...combined.keys()].filter((short) => !carriesShortName(own, short) &&
    (combined.get(short).ordinaryWord ? value && name === short : pieces.some((parts) => carriesShortName(parts, short))));
  // A place that also carries another vendor name stays with that name.
  const others = matches.filter((short) => !combined.get(short).outsideSystem);
  return others.length ? others : matches;
}

function namesInText(text, combined) {
  const names = new Set();
  // Read shell escapes both literally and as separators.
  for (const reading of new Set([text, text.replace(/\\[abfnrtv]/g, " ")])) {
    for (const piece of reading.match(/[\p{L}\p{Nd}._-]+/gu) ?? []) {
      for (const name of positionMatches(piece, combined)) names.add(name);
    }
  }
  return names;
}

function positionFinding({ rule, file, line, label, message, suffix = "" }, names, combined, baselineKeys) {
  const candidates = names.map((name) => {
    const f = filedByName(finding(rule, file, line, `${label} carries ${name}${suffix}`, message), name, combined.get(name));
    return { f, name, recorded: baselineKeys.has(keyOf(f)), length: nameWordParts(name).join("").length };
  });
  candidates.sort((a, b) => Number(b.recorded) - Number(a.recorded) || b.length - a.length ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return candidates[0].f;
}

// With a scheme or without one: `https://…`, `wss://…`, `//…`.
const WEB_LINK_RE = /^(?:[a-z][a-z\d+.-]*:)?\/\//i;

/** A plain string that can be a name: no whitespace and no web link. Else null. */
function nameValue(node) {
  const value = plainStringValue(node);
  return value !== null && !/\s/.test(value) && !WEB_LINK_RE.test(value) ? value : null;
}

/** One finding for a constant's name and one for its value, whatever another rule reports there. */
function moduleConstantFindings(file, sf, combined, baselineKeys) {
  const out = [];
  for (const { decl } of moduleLevelConsts(sf)) {
    const init = unwrap(decl.initializer);
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) continue;
    const name = decl.name.text;
    const line = sf.getLineAndCharacterOfPosition(decl.name.getStart(sf)).line + 1;
    const add = (label, text, reading) => {
      const names = positionMatches(text, combined, reading);
      if (names.length) out.push(positionFinding({
        rule: VENDOR_MODULE_CONSTANT_RULE, file, line, label, message: "core names a constant after an outside vendor",
      }, names, combined, baselineKeys));
    };
    add(`constant ${name}`, name);
    const value = nameValue(init);
    if (value !== null) add(`value of constant ${name}`, value, { value: true });
  }
  return out;
}

/** The address of this product's own repository without `.git`, as the root `package.json` names it, or null. */
function ownRepositoryLink(repoRoot) {
  const path = join(repoRoot, "package.json");
  const repository = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).repository : null;
  const written = typeof repository === "string" ? repository : repository?.url;
  const link = typeof written === "string" ? written.replace(/^git\+/, "").replace(/\.git$/, "") : "";
  return URL.canParse(link) ? new URL(link) : null;
}

/** One finding for a constant whose value is an http or web socket address with a vendor's name in its host.
 *  An address of the product's own repository is no finding. */
function constantLinkFindings(file, sf, combined, baselineKeys, own) {
  const out = [];
  for (const { decl } of moduleLevelConsts(sf)) {
    const value = plainStringValue(unwrap(decl.initializer));
    if (value === null || /\s/.test(value) || !URL.canParse(value)) continue;
    const { protocol, host, hostname, pathname } = new URL(value);
    if (!/^(?:https?|wss?):$/.test(protocol)) continue;
    if (own && host === own.host && `${pathname}/`.replace(/\.git\/$/, "/").toLowerCase().startsWith(`${own.pathname}/`.toLowerCase())) continue;
    const names = positionMatches(hostname, combined);
    if (names.length) out.push(positionFinding({
      rule: VENDOR_CONSTANT_LINK_RULE, file, line: sf.getLineAndCharacterOfPosition(decl.name.getStart(sf)).line + 1,
      label: `web link of constant ${decl.name.text}`, message: "core writes an address of an outside vendor into a constant",
    }, names, combined, baselineKeys));
  }
  return out;
}

/** The parts of a migration that only give back what its `up` takes away: the exported `down` and what it
 *  reaches at the top of the file, without all that `up` or another part reaches. An export is no use. */
function restoringParts(sf) {
  const checker = nameCheckerOf(sf);
  const parts = new Map(sf.statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement)) return [];
    const nodes = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
    return nodes.map((node) => [node, new Set()]);
  }));
  const partsOf = (symbol) => (symbol?.declarations ?? []).map((decl) => ts.findAncestor(decl, (node) => parts.has(node))).filter(Boolean);
  const exported = (name) => {
    const symbol = checker.getSymbolAtLocation(sf)?.exports?.get(name);
    return partsOf(symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
  };
  const used = new Set();
  for (const [part, uses] of parts) {
    const visit = (node) => {
      if (ts.isIdentifier(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        for (const other of partsOf(symbol).filter((found) => found !== part)) {
          uses.add(other);
          used.add(other);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(part);
  }
  // A set gives the members that are added while it is read, too.
  const reach = (from) => {
    const reached = new Set(from);
    for (const part of reached) for (const other of parts.get(part)) reached.add(other);
    return reached;
  };
  const down = exported("down");
  const read = reach([...exported("up"), ...[...parts.keys()].filter((part) => !used.has(part) && !down.includes(part))]);
  return new Set([...reach(down)].filter((part) => !read.has(part)));
}

/** One finding for each table, column and index that raw SQL in the file names after an outside vendor. The
 *  place of a table is the table; the message says which vendors its name carries. In a migration, what only
 *  restores is not read. */
function rawSqlFindings(file, text, combined, baselineKeys) {
  const sf = /\b(?:table|index)\b/i.test(text) ? parseLiteralRuleFile(file, text) : null;
  if (!sf) return [];
  // The text of a name's own declaration in the file: a constant with a plain string. Any other one is unknown.
  const constantValue = (name) => {
    const decl = declarationsOfName(name, nameCheckerOf(sf)).find(ts.isVariableDeclaration);
    return decl && (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.BlockScoped) === ts.NodeFlags.Const ? plainStringValue(decl.initializer) : null;
  };
  // A constant or a plain string, alone or as the only argument of a call such as `quoteIdent(TABLE)`.
  const valueOf = (expression) => {
    const outer = unwrap(expression);
    const e = ts.isCallExpression(outer) && outer.arguments.length === 1 ? unwrap(outer.arguments[0]) : outer;
    return ts.isIdentifier(e) ? constantValue(e) : plainStringValue(e);
  };
  const unread = file.startsWith(`${OUTSIDE_ROOTS_MIGRATIONS_DIR}/`) ? restoringParts(sf) : new Set();
  const columns = rawSqlColumnsAndIndexes(sf, valueOf, unread).flatMap(({ label, known, line }) => {
    const names = positionMatches(known, combined);
    return names.length ? [positionFinding({
      rule: VENDOR_RAW_SQL_COLUMN_RULE, file, line, label, message: "core names a column or an index after an outside vendor",
    }, names, combined, baselineKeys)] : [];
  });
  const tables = rawSqlTables(sf, valueOf, unread).flatMap(({ name, known, line }) => {
    const names = positionMatches(known, combined).sort();
    if (!names.length) return [];
    const message = `core declares a table after an outside vendor (${names.join(", ")})`;
    return [filedByName(finding(VENDOR_RAW_SQL_TABLE_RULE, file, line, `table ${name}`, message), names[0], combined.get(names[0]))];
  });
  return [...tables, ...columns];
}

/** Is this the value of a variable that holds a function? A function as written, one inside
 *  `useCallback(…)`, and one that stands in after `??`, `||` or in a condition. */
function holdsFunction(node) {
  const n = unwrap(node);
  if (!n) return false;
  if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return true;
  if (ts.isConditionalExpression(n)) return holdsFunction(n.whenTrue) || holdsFunction(n.whenFalse);
  if (ts.isBinaryExpression(n)) {
    const fallback = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(n.operatorToken.kind);
    return fallback && (holdsFunction(n.left) || holdsFunction(n.right));
  }
  if (!ts.isCallExpression(n)) return false;
  let callee = unwrap(n.expression);
  if (ts.isPropertyAccessExpression(callee) && unwrap(callee.expression).getText() === "React") callee = callee.name;
  return ts.isIdentifier(callee) && callee.text === "useCallback" && holdsFunction(n.arguments[0]);
}

/** One finding per name of a function that the file declares at any depth and does not export under
 *  that name. The export rule reads an exported name. */
function localFunctionFindings(file, text, sf, combined, baselineKeys) {
  const out = [];
  const exported = new Set(exportedNamesOf({ file, text }).map((x) => x.name));
  const seen = new Set();
  const visit = (n) => {
    let statement = null;
    if (ts.isFunctionDeclaration(n)) statement = n;
    else if (ts.isVariableDeclaration(n) && holdsFunction(n.initializer)) statement = n.parent.parent;
    const id = statement && n.name;
    if (id && ts.isIdentifier(id) && !seen.has(id.text) && !(statement.parent === sf && exported.has(id.text))) {
      seen.add(id.text);
      const names = positionMatches(id.text, combined);
      if (names.length) out.push(positionFinding({
        rule: VENDOR_LOCAL_FUNCTION_RULE, file, line: sf.getLineAndCharacterOfPosition(id.getStart(sf)).line + 1,
        label: `function ${id.text}`, message: "core names a function after an outside vendor",
      }, names, combined, baselineKeys));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The members of a list as written: `[…]`, `new Set([…])` or `Object.freeze([…])`. */
function listMembers(node) {
  const n = unwrap(node);
  if (!n) return [];
  if (ts.isArrayLiteralExpression(n)) return n.elements;
  const callee = ts.isNewExpression(n) || ts.isCallExpression(n) ? n.expression.getText() : "";
  const holder = ts.isNewExpression(n) ? callee === "Set" : callee === "Object.freeze";
  return holder ? listMembers(n.arguments?.[0]) : [];
}

const SCHEMA_DATA = new Set(["examples", "default", "const", "enum"]);
const SCHEMA_PLACES = new Set(["items", "anyOf", "oneOf", "allOf"]);
const SCHEMA_MAPS = new Set(["properties", "$defs"]);

/** Is this object a JSON schema? It has a `type`, or it stands directly at a keyword that takes
 *  schemas. Example data, a default, `const` and the members of an `enum` are data, not schemas. */
function isJsonSchema(object) {
  const holder = (node) => {
    let n = node.parent;
    while (ts.isArrayLiteralExpression(n) || unwrap(n) !== n) n = n.parent;
    return ts.isPropertyAssignment(n) ? n : null;
  };
  // Under `properties` and `$defs` a key is a free name, no keyword.
  const named = (property) => SCHEMA_MAPS.has(holder(property.parent)?.name.text);
  for (let n = object.parent; n && !ts.isFunctionLike(n); n = n.parent) {
    if (ts.isPropertyAssignment(n) && SCHEMA_DATA.has(n.name.text) && !named(n)) return false;
  }
  if (object.properties.some((p) => p.name?.text === "type")) return true;
  const place = holder(object);
  return place !== null && (SCHEMA_PLACES.has(place.name.text) || named(place));
}

/** The method this call names on a schema that starts with `z`, or null. */
function schemaMethod(call) {
  const callee = ts.isCallExpression(call) ? unwrap(call.expression) : null;
  if (!callee || !ts.isPropertyAccessExpression(callee)) return null;
  let root = unwrap(callee.expression);
  while (ts.isCallExpression(root) || ts.isPropertyAccessExpression(root)) root = unwrap(root.expression);
  return ts.isIdentifier(root) && root.text === "z" ? callee.name.text : null;
}

/** One finding per name in a string that a schema or a top-level constant list permits. A schema that
 *  takes its list by name is covered at the list. */
function permittedValueFindings(file, sf, combined, baselineKeys) {
  const out = [];
  const seen = new Set();
  const add = (place, node) => {
    const value = nameValue(node);
    const label = `${place} value ${value}`;
    if (value === null || seen.has(label)) return;
    seen.add(label);
    const names = positionMatches(value, combined, { value: true });
    if (names.length) out.push(positionFinding({
      rule: VENDOR_PERMITTED_VALUE_RULE, file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      label, message: "core permits a value named after an outside vendor",
    }, names, combined, baselineKeys));
  };
  for (const { decl } of moduleLevelConsts(sf)) {
    for (const member of listMembers(decl.initializer)) add(`list ${decl.name.text}`, member);
  }
  const visit = (n) => {
    const method = schemaMethod(n);
    if (method !== null && n.arguments.length) {
      if (method === "literal" || method === "default") add("schema", n.arguments[0]);
      if (method === "literal" || method === "enum") for (const member of listMembers(n.arguments[0])) add("schema", member);
    } else if (ts.isPropertyAssignment(n) && n.name.text === "enum" && isJsonSchema(n.parent)) {
      for (const member of listMembers(n.initializer)) add("schema", member);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Is the first argument of this call no name that core hands over? It is the address of `import(…)`
 *  or of a loader call, which the import rule reads, the value of a `z` schema's `literal` or
 *  `default`, which the permitted value rule reads, or the text of its `describe`. */
function firstArgumentIsExempt(call) {
  return call.expression.kind === ts.SyntaxKind.ImportKeyword || isModuleLoaderCall(call, { ts, unwrap }) ||
    ["literal", "default", "describe"].includes(schemaMethod(call));
}

/** The name a call or a `new` is written with: the last part of a chain, else `a call`. */
function calledName(call) {
  const callee = unwrap(call.expression);
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "a call";
}

/** One finding per called name and plain string argument of a file, for calls and `new`. */
function callArgumentFindings(file, sf, combined, baselineKeys) {
  const out = [];
  const seen = new Set();
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const called = calledName(n);
      for (const arg of (n.arguments ?? []).slice(firstArgumentIsExempt(n) ? 1 : 0)) {
        const value = nameValue(arg);
        if (value === null) continue;
        const label = `argument ${value.replace(/\p{Cc}/gu, "")} of ${called}`;
        if (seen.has(label)) continue;
        seen.add(label);
        const names = positionMatches(value, combined);
        if (names.length) out.push(positionFinding({
          rule: VENDOR_CALL_ARGUMENT_RULE, file, line: sf.getLineAndCharacterOfPosition(arg.getStart(sf)).line + 1,
          label, message: "core hands a call a value named after an outside vendor",
        }, names, combined, baselineKeys));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** The property values in an object as written, also in the objects it holds. A list, a function and
 *  every other value end the reading. */
function objectValues(node) {
  const n = unwrap(node);
  if (!n || !ts.isObjectLiteralExpression(n)) return [];
  return n.properties.filter(ts.isPropertyAssignment).flatMap((p) => [p.initializer, ...objectValues(p.initializer)]);
}

/** The code of a node as written, with one space for each run of comments and white space. */
function writtenText(node, sf) {
  let text = "";
  const add = (n) => {
    if (ts.isJSDoc(n)) return; // A `/** */` comment is a node of its own.
    const parts = n.getChildren(sf);
    if (parts.length) return parts.forEach(add);
    if (text && n.getStart(sf) > n.pos) text += " ";
    text += n.getText(sf);
  };
  add(node);
  return text;
}

/** The name of what is called, for the place of an object or a list: the last part of a chain, also in brackets with
 *  a written string or number, `a call` for a function or class called where it stands, and the written
 *  text of every other kind. The border document's table has every kind. */
function objectCallName(node, sf) {
  const n = unwrap(node);
  if (ts.isIdentifier(n)) return n.text;
  if (ts.isPropertyAccessExpression(n)) return n.name.text;
  if (ts.isElementAccessExpression(n)) {
    const key = unwrap(n.argumentExpression);
    return plainStringValue(key) ?? (ts.isNumericLiteral(key) ? key.text : `[${writtenText(key, sf)}]`);
  }
  return ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isClassExpression(n) ? "a call" : writtenText(n, sf);
}

/** The values in a list as written, also in the lists and objects it holds, and in a list that stands in
 *  an object. A function, a spread and every other value end the reading. */
function listValues(node, inList = false) {
  const n = unwrap(node);
  if (n && ts.isArrayLiteralExpression(n)) return n.elements.flatMap((element) => listValues(element, true));
  if (n && ts.isObjectLiteralExpression(n)) return n.properties.filter(ts.isPropertyAssignment).flatMap((p) => listValues(p.initializer, inList));
  return n && inList ? [n] : [];
}

/** One finding per place and plain string among `values`, each with the text before and after the string in
 *  its place, in the order of the file, so that a place points to its first line. `piecesOf` splits a string
 *  into the parts over which no vendor name is joined. */
function writtenValueFindings({ rule, message, values, piecesOf = (value) => value }, file, sf, combined, baselineKeys) {
  const out = [];
  const seen = new Set();
  for (const { node, before, after } of values.sort((a, b) => a.node.pos - b.node.pos)) {
    const value = nameValue(node);
    if (value === null) continue;
    const label = `${before} value ${value} of ${after}`.replace(/\p{Cc}/gu, "");
    if (seen.has(label)) continue;
    seen.add(label);
    const names = positionMatches(piecesOf(value), combined);
    if (names.length) out.push(positionFinding({
      rule, file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, label, message,
    }, names, combined, baselineKeys));
  }
  return out;
}

/** One finding per called name and plain string among the values that `valuesOf` takes from an argument,
 *  for calls and `new`. */
function handedValueFindings({ rule, kind, holder, valuesOf }, file, sf, combined, baselineKeys) {
  const values = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      for (const node of (n.arguments ?? []).flatMap((argument) => valuesOf(argument))) {
        values.push({ node, before: kind, after: objectCallName(n.expression, sf) });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const message = `core hands a call ${holder} with a value named after an outside vendor`;
  return writtenValueFindings({ rule, message, values }, file, sf, combined, baselineKeys);
}

/** The parts of an attribute's value between the characters that stand in no name, such as `?`, `=` and `#`
 *  in `/run?kind=quill` and `url(#quill)`. The characters that `nameWordParts` splits at stay for it. */
const attributePieces = (value) => value.split(/[^\p{L}\p{Nd}\-_/.:\s[\]()@]+/u);

/** One finding per component, attribute and plain string: the value of the attribute, bare or in braces,
 *  and the values of an object or a list that is written there. */
function jsxAttributeFindings(file, sf, combined, baselineKeys) {
  const values = [];
  const visit = (n) => {
    if (ts.isJsxAttribute(n) && n.initializer) {
      const value = ts.isJsxExpression(n.initializer) ? n.initializer.expression : n.initializer;
      const place = { before: `attribute ${writtenText(n.name, sf)}`, after: objectCallName(n.parent.parent.tagName, sf) };
      if (value) for (const node of [value, ...objectValues(value), ...listValues(value)]) values.push({ node, ...place });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const message = "core gives a component an attribute with a value named after an outside vendor";
  return writtenValueFindings({ rule: VENDOR_JSX_ATTRIBUTE_RULE, message, values, piecesOf: attributePieces }, file, sf, combined, baselineKeys);
}

/** What a node names, for the three rules that read one name of its own: an attribute, a property or a
 *  method that is a function, and a declaration whose type is one written string. */
function ownNameOf(n, sf) {
  if (ts.isJsxAttribute(n)) {
    const name = writtenText(n.name, sf);
    const label = `attribute name ${name} of ${objectCallName(n.parent.parent.tagName, sf)}`;
    return { rule: VENDOR_JSX_ATTRIBUTE_NAME_RULE, label, name, message: "core names an attribute after an outside vendor" };
  }
  const key = n.name && (ts.isPrivateIdentifier(n.name) ? n.name.text.slice(1) : memberKey(n));
  const method = ts.isMethodDeclaration(n) || (ts.isAccessor(n) && !ts.isInterfaceDeclaration(n.parent) && !ts.isTypeLiteralNode(n.parent));
  if (key && (method || ((ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) && holdsFunction(n.initializer)))) {
    return { rule: VENDOR_FUNCTION_PROPERTY_RULE, label: `function property ${keyPart(key)}`, name: key, message: "core names a function after an outside vendor" };
  }
  const typed = ts.isPropertySignature(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n) || ts.isVariableDeclaration(n) || ts.isTypeAliasDeclaration(n);
  const name = typed ? literalTypeValue(n.type) : null;
  if (name === null || /\s/.test(name) || WEB_LINK_RE.test(name)) return null;
  const label = `single string type ${keyPart(name)} of ${key ?? writtenText(n.name, sf)}`;
  return { rule: VENDOR_SINGLE_TYPE_RULE, label, name, message: "core names a string type after an outside vendor" };
}

/** One finding per label of ownNameOf in a file. */
function ownNameFindings(file, sf, combined, baselineKeys) {
  const out = [];
  const seen = new Set();
  const visit = (n) => {
    const own = ownNameOf(n, sf);
    if (own && !seen.has(own.label)) {
      seen.add(own.label);
      const names = positionMatches(own.name, combined);
      const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
      if (names.length) out.push(positionFinding({ ...own, file, line }, names, combined, baselineKeys));
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const CALL_OBJECT = { rule: VENDOR_CALL_OBJECT_RULE, kind: "object", holder: "an object", valuesOf: objectValues };
const CALL_LIST = { rule: VENDOR_CALL_LIST_RULE, kind: "list", holder: "a list", valuesOf: listValues };

/** Read host ids throughout the file and SDK members in declarations and written types. */
function vendorCodePositions(file, text, combined, baselineKeys, ownRepository) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const sdk = /^packages\/sdk-[^/]+\/src\//.test(file);
  const out = moduleConstantFindings(file, sf, combined, baselineKeys);
  out.push(...constantLinkFindings(file, sf, combined, baselineKeys, ownRepository));
  out.push(...localFunctionFindings(file, text, sf, combined, baselineKeys));
  out.push(...permittedValueFindings(file, sf, combined, baselineKeys));
  out.push(...callArgumentFindings(file, sf, combined, baselineKeys));
  for (const handed of [CALL_OBJECT, CALL_LIST]) out.push(...handedValueFindings(handed, file, sf, combined, baselineKeys));
  out.push(...jsxAttributeFindings(file, sf, combined, baselineKeys));
  out.push(...ownNameFindings(file, sf, combined, baselineKeys));
  const seen = new Set();
  const add = (node, rule, kind, name) => {
    const label = kind + keyPart(name);
    if (seen.has(label)) return;
    seen.add(label);
    const names = positionMatches(name, combined);
    if (!names.length) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    out.push(positionFinding({
      rule, file, line, label, message: "core names a declaration after an outside vendor",
    }, names, combined, baselineKeys));
  };
  const host = HOST_RESERVED_PACKAGE + ":";
  const readDeclaration = (n, prefix = "") => {
    switch (n.kind) {
      case ts.SyntaxKind.InterfaceDeclaration:
      case ts.SyntaxKind.TypeAliasDeclaration:
      case ts.SyntaxKind.ClassDeclaration:
      case ts.SyntaxKind.EnumDeclaration:
      case ts.SyntaxKind.FunctionDeclaration:
        readMembers(n, prefix + (n.name?.text ?? "default"));
        break;
      case ts.SyntaxKind.VariableStatement:
        for (const decl of n.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name)) continue;
          const owner = prefix + decl.name.text;
          if (decl.type) readMembers(decl.type, owner);
          if (decl.initializer) readValue(decl.initializer, owner);
        }
        break;
      case ts.SyntaxKind.ExportAssignment:
        if (!n.isExportEquals) readValue(n.expression, prefix + "default");
        break;
      case ts.SyntaxKind.ModuleDeclaration: {
        const scope = prefix + keyPart(n.name.text) + ".";
        if (n.body && ts.isModuleBlock(n.body)) {
          for (const statement of n.body.statements) readDeclaration(statement, scope);
        } else if (n.body) readDeclaration(n.body, scope);
        break;
      }
    }
  };
  const readMembers = (n, owner) => {
    // An instantiation expression can also be a type node. Stay out of value positions.
    ts.forEachChild(n, (child) => {
      if (child === n.body || child === n.initializer || child === n.expression) return;
      if (ts.isParameter(child)) {
        if (ts.isConstructorDeclaration(n) && ts.isParameterPropertyDeclaration(child, n) && ts.isIdentifier(child.name)) {
          add(child.name, VENDOR_SDK_MEMBER_RULE, `member ${owner}.`, child.name.text);
        }
        if (child.type) readMembers(child.type, owner);
      } else if (ts.isTypeNode(child) || ts.isTypeParameterDeclaration(child) || ts.isHeritageClause(child)) {
        readMembers(child, owner);
      }
    });
    for (const member of n.members ?? []) {
      if (ts.isClassStaticBlockDeclaration(member) || ts.isSemicolonClassElement(member)) continue;
      let name = member.name;
      if (name && ts.isComputedPropertyName(name)) {
        name = ts.isStringLiteral(name.expression) ? name.expression : undefined;
      }
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
        add(name, VENDOR_SDK_MEMBER_RULE, `member ${owner}.`, name.text);
      }
      readMembers(member, owner);
      if (ts.isPropertyDeclaration(member) && member.initializer) readValue(member.initializer, owner);
    }
  };
  const readValue = (value, owner) => {
    while (ts.isParenthesizedExpression(value) || ts.isNonNullExpression(value) ||
      ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isTypeAssertionExpression(value)) {
      if (value.type) readMembers(value.type, owner);
      value = value.expression;
    }
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value)) {
      readMembers(value, owner);
    }
  };
  // Host ids still count inside bodies.
  const visit = (n) => {
    const literal = ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
    if (literal && n.text.startsWith(host) && n.text.length > host.length && !/\s/.test(n.text)) {
      add(n, VENDOR_HOST_SERVICE_ID_RULE, "host service id ", n.text.slice(host.length));
    }
    ts.forEachChild(n, visit);
  };
  for (const statement of sf.statements) {
    if (sdk) readDeclaration(statement);
    visit(statement);
  }
  return out;
}

export const VENDOR_TYPE_UNION_RULE = "vendor-name-in-type-union";

/** One finding per file for each string member of a type union that carries a vendor name. A member
 *  that `pack-short-name-set-in-core` reports in the same union stays with that rule. */
function typeUnionFindings(file, text, combined, shortNames, baselineKeys) {
  const sf = parseLiteralRuleFile(file, text);
  if (!sf) return [];
  const out = [];
  const seen = new Set();
  const nested = new Set();
  const members = (type) => {
    const t = unwrapType(type);
    if (!ts.isUnionTypeNode(t)) return [{ node: t, value: literalTypeValue(t) }];
    nested.add(t);
    return t.types.flatMap(members);
  };
  const visit = (n) => {
    if (ts.isUnionTypeNode(n) && !nested.has(n)) {
      const all = members(n);
      const set = shortNameSetMembers(all.map((m) => m.value), shortNames)?.found ?? [];
      for (const { node, value } of all) {
        if (value === null || seen.has(value) || set.includes(value) || /\s/.test(value) || WEB_LINK_RE.test(value)) continue;
        const names = positionMatches(value, combined, { value: true });
        if (!names.length) continue;
        seen.add(value);
        out.push(positionFinding({
          rule: VENDOR_TYPE_UNION_RULE, file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          label: `type union member ${keyPart(value)}`, message: "core names a member of a type union after an outside vendor",
        }, names, combined, baselineKeys));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** One finding per folder directly under `packages/` whose name carries a vendor name. */
function vendorPackageFolders(repoRoot, combined, baselineKeys) {
  const out = [];
  for (const e of readdirSync(join(repoRoot, "packages"), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const names = positionMatches(e.name, combined);
    if (names.length) out.push(positionFinding({
      rule: VENDOR_PACKAGE_FOLDER_RULE, file: `packages/${e.name}`, line: 1, label: `package folder ${e.name}`,
      message: "core names a package folder after an outside vendor",
    }, names, combined, baselineKeys));
  }
  return out;
}

function vendorImportsOf(file, text, compilerOptions) {
  const imports = moduleSpecifiersOf({ file, text, compilerOptions });
  if (compilerOptions) imports.push(...moduleLoaderCalls({ sf: parseSource(file, text), ts, unwrap }));
  return imports;
}

/** `importsByFile` holds every file this rule reads, with its imports and loader calls (vendorImportsOf).
 *  One is judged when the compiler, with the options of the product's tsconfig.json and the mode of its
 *  place, resolves it to one of these files. A tree without a tsconfig.json is a fixture tree and has no
 *  resolution. */
function vendorModuleImports({ repoRoot, options, importsByFile, definedNames, packageFolders, combined, baselineKeys }) {
  if (!options) return [];
  const root = realpathSync(repoRoot);
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  const named = new Map(definedNames.map((part) => [part.file, part]));
  for (const { file } of packageFolders) named.set(file, { kind: "package folder", name: posix.basename(file) });
  const out = [];
  for (const [file, imports] of importsByFile) {
    const own = nameWordParts(file);
    const seen = new Set();
    for (const { specifier, line, mode, madeLoader } of imports) {
      if (madeLoader) {
        out.push(finding(VENDOR_MODULE_IMPORT_RULE, file, line, "writes the name createRequire",
          "write `import` or `require(\"…\")` instead of a made loader, so the check can read what the file loads"));
        continue;
      }
      const resolved = ts.resolveModuleName(specifier, join(root, file), options, ts.sys, cache, undefined, mode).resolvedModule;
      if (!resolved) continue;
      const imported = relative(root, realpathSync(resolved.resolvedFileName)).split(sep).join("/");
      if (!importsByFile.has(imported) || seen.has(imported)) continue;
      seen.add(imported);
      // The nearest named part of the path, unless a part farther up is recorded.
      const candidates = [];
      for (let d = imported; d !== "."; d = posix.dirname(d)) {
        const part = named.get(d);
        const names = part ? positionMatches(part.name, combined, { own }) : [];
        if (names.length) candidates.push(positionFinding({
          rule: VENDOR_MODULE_IMPORT_RULE, file, line,
          label: `imports ${imported} (${part.kind} ${part.name}`, suffix: ")",
          message: "core imports a module named after an outside vendor",
        }, names, combined, baselineKeys));
      }
      const best = candidates.find((c) => baselineKeys.has(keyOf(c))) ?? candidates[0];
      if (best) out.push(best);
    }
  }
  return out;
}

function stackPart(value, id = false) {
  if (typeof value !== "string") return `(${value})`;
  if (id && /^\p{Nd}+$/u.test(value)) return JSON.stringify(value);
  return /^[\p{L}\p{Nd}_-]+$/u.test(value) ? value : JSON.stringify(value);
}

// Unlike the pack rules, this reading includes every directory and file name of these kinds,
// except JSON and pins.lock in a tests folder under docker/. buildTextFiles already collects Dockerfile.*.
function vendorStackDataFiles(repoRoot) {
  const files = [];
  collectFiles(repoRoot, CONFIG_JSON_DIR, (name) => name.endsWith(".json"), files);
  collectFiles(repoRoot, YAML_DIR, (name, file) =>
    YAML_NAME_RE.test(name) ||
    ((name.endsWith(".json") || name === "pins.lock") && !file.includes("/tests/")) ||
    (!DOCKERFILE_NAME_RE.test(name) && isStackBuildFile(file)), files);
  return files.sort();
}

function isStackBuildFile(file) {
  if (!file.startsWith("docker/")) return file === "Dockerfile" || file === "Makefile";
  const name = file.split("/").at(-1);
  return /^(?:Dockerfile(?:\..+)?|.+\.Dockerfile)$/.test(name) &&
    !/(?:\.(?:dockerignore|bak|backup|orig|rej|old|tmp|swp)|~)$/.test(name);
}

function stackItemIdentity(item) {
  if (isMap(item)) {
    for (const field of ["id", "name", "case", "alias", "package", "file"]) {
      const value = item.get(field);
      if (typeof value === "string") return stackPart(value, true);
    }
  }
  const text = isScalar(item) && typeof item.value === "string" ? item.value : JSON.stringify(item);
  return stackPart(text, true);
}

function vendorStackPositions(file, text, combined) {
  const pins = file.endsWith("/pins.lock");
  const rule = pins ? "vendor-name-in-docker-lock-file"
    : file.startsWith("docker/") || file.startsWith("config/")
    ? "vendor-name-in-docker-and-config-file"
    : VENDOR_STACK_RULE;
  const message = "core's stack file names an outside system of an extension; the extension brings its own service declaration";
  const counts = new Map();
  const out = [];
  if (isStackBuildFile(file)) {
    text.split(/\r?\n/).forEach((line, i) => {
      if (/^\s*#/.test(line)) return;
      for (const name of namesInText(line, combined)) {
        out.push(filedByName(finding(rule, file, i + 1, occurrenceDetail(counts, rule, `text carries ${name}`), message), name, combined.get(name)));
      }
    });
    return out;
  }

  const json = pins || file.endsWith(".json");
  const lineCounter = new LineCounter();
  const lineOf = (node) => node?.range ? lineCounter.linePos(node.range[0]).line : 1;
  const visit = (node, entry = "", line = 1, depth = 0, key = false, seen = new Set()) => {
    if (!node || isAlias(node)) return;
    if (isScalar(node)) {
      const value = node.value;
      if (typeof value === "string" && (key || !json || !/\s/.test(value))) {
        for (const name of namesInText(value, combined)) {
          const detail = `entry ${entry} carries ${name}`;
          if (seen.has(detail)) continue;
          seen.add(detail);
          out.push(filedByName(finding(rule, file, line, occurrenceDetail(counts, rule, detail), message), name, combined.get(name)));
        }
      }
    } else if (isMap(node)) {
      for (const pair of node.items) {
        const name = isScalar(pair.key) ? stackPart(pair.key.value) : `?${stackPart(JSON.stringify(pair.key))}`;
        const place = depth === 0 ? name : depth === 1 ? `${entry}.${name}` : entry;
        const at = depth < 2 ? lineOf(pair.key) : line;
        const names = depth < 2 ? new Set() : seen;
        visit(pair.key, place, at, depth + 1, true, names);
        visit(pair.value, place, at, depth + 1, false, names);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        if (depth < 2) visit(item, `${entry}[${stackItemIdentity(item)}]`, lineOf(item), depth + 1);
        else visit(item, entry, line, depth + 1, false, seen);
      }
    }
  };
  if (json) {
    const { doc, unread } = parseProductJson(file, text);
    if (unread !== null) return [finding(rule, file, 1, `form not read yet (the file does not parse as JSON: ${unread})`, message)];
    // Use the same node walk for the parsed JSON, with no source ranges.
    const document = new Document(doc);
    if (file === BUILD_CONFIG_MANIFEST_FILE) {
      for (const path of manifestCommentPaths(file, doc)) document.deleteIn(path);
    }
    visit(document.contents);
  } else {
    for (const doc of parseAllDocuments(text, { lineCounter })) {
      const error = doc.errors[0];
      if (error) return [finding(rule, file, 1, `form not read yet (the file does not parse as YAML: ${compact(error.message)})`, message)];
      visit(doc.contents);
    }
  }
  return out;
}

// The names of the packages that the allowed dependencies of core's own manifests bring, at any depth.
function packagesOfAllowedDependencies(repoRoot, allowed) {
  const { importers, snapshots } = parseYaml(readFileSync(join(repoRoot, YAML_EXCLUDED_ROOT_FILE), "utf8")) ?? {};
  const empty = (value) => Object.keys(value ?? {}).length === 0;
  if (empty(importers?.["."]?.dependencies) || empty(snapshots)) throw new Error(`[core-extension-border] cannot read the packages of ${YAML_EXCLUDED_ROOT_FILE}`);
  const open = [];
  for (const [folder, importer] of Object.entries(importers)) {
    if (folder !== "." && !folder.startsWith("packages/")) continue;
    for (const [name, { version }] of Object.entries(importer?.dependencies ?? {})) {
      if (Object.hasOwn(allowed, name)) open.push([name, version]);
    }
  }
  const names = new Set();
  const seen = new Set();
  while (open.length) {
    const [name, version] = open.pop();
    // An alias holds the whole key of the package it stands for.
    const key = Object.hasOwn(snapshots, version) ? version : `${name}@${version}`;
    if (!Object.hasOwn(snapshots, key)) continue;
    names.add(name);
    if (seen.has(key)) continue;
    seen.add(key);
    open.push(...Object.entries({ ...snapshots[key]?.dependencies, ...snapshots[key]?.optionalDependencies }));
  }
  return names;
}

function vendorBundleExternals(repoRoot, pinnedPacks, file, text) {
  const rule = "vendor-client-in-bundle-externals";
  const message = "core's hand-kept build list names the client package of an outside system. The connector that uses it declares it.";
  const items = parseProductJson(file, text).doc?.nextServerExternalPackages;
  if (!Array.isArray(items)) return [];
  const names = new Set();
  for (const item of items) {
    const name = item?.package;
    if (typeof name === "string" && name.trim()) names.add(name);
  }
  const dependencies = (list) => JSON.parse(readFileSync(
    join(repoRoot, `scripts/audit/core-outside-system-gate.${list}.json`), "utf8",
  )).dependencies;
  const allowed = dependencies("allow");
  const recorded = dependencies("recorded");
  if (!allowed || typeof allowed !== "object" || Array.isArray(allowed) ||
      !Array.isArray(recorded) || recorded.some((row) => typeof row?.name !== "string" || !row.name)) {
    throw new Error("[core-extension-border] cannot read the outside-system gate dependency lists");
  }
  const clients = new Set(recorded.map(({ name }) => name));
  const scopes = [...clients].filter((name) => !name.startsWith("@")).map((name) => `@${name}/`);
  for (const manifest of readPinnedManifests(repoRoot, pinnedPacks).values()) {
    if (manifest.cinatra?.kind !== "connector") continue;
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      if (!Object.hasOwn(allowed, name)) clients.add(name);
    }
  }

  const isClient = (name) => clients.has(name) || scopes.some((scope) => name.startsWith(scope));
  const unlisted = [...names].filter((name) => !isClient(name) && !Object.hasOwn(allowed, name));
  const brought = unlisted.length ? packagesOfAllowedDependencies(repoRoot, allowed) : new Set();
  const unlistedMessage = "core's hand-kept build list names a package that is not on the allow list of core's dependencies, and no package of that list brings it. The connector that uses it declares it; an entry that nothing installs is removed.";
  return [...names]
    .filter((name) => isClient(name) || (unlisted.includes(name) && !brought.has(name)))
    .map((name) => finding(rule, file, 1, `external package ${name}`, isClient(name) ? message : unlistedMessage));
}

export const KNOWN_RULES = new Set([
  // cinatra#5361, stage 1.
  "core-page-imports-vendor-named-module",
  // cinatra#5361, stage 2: the same property through a workspace package's `exports` map.
  "core-page-imports-vendor-named-package-export",
  // cinatra#5361, stage 3: the same property for the files under src/app that are no route entry.
  "core-app-file-imports-vendor-named-module",
  "pack-table-literal",
  "pack-type-id-in-core",
  "pack-package-name-branch",
  "pack-named-passthrough",
  "skill-legacy-exception",
  "materialized-extension-file",
  "pack-shaped-core-domain",
  "pack-step-kind-in-core",
  "single-family-step-kind-in-core",
  "unused-step-kind",
  "unbounded-port-member",
  "unbounded-host-service-member",
  "unbounded-injected-service-member",
  "unbounded-host-service-object-member",
  "port-shape",
  "pack-slug-in-core",
  "pack-slug-in-core-template-span",
  "pack-slug-in-core-regex",
  "pack-slug-in-core-json",
  "pack-slug-in-core-root-json",
  "pack-slug-in-core-config-json",
  "single-package-declaration-reader",
  "pack-short-name-set-in-core",
  "pack-named-core-tool",
  // cinatra#5357, stage 1.
  "vendor-short-name-in-core-name",
  // cinatra#5356, stage 2: one vendor short name compared with an identity value.
  "vendor-short-name-decision-in-core",
  // cinatra#5512.
  "pack-skill-name-set-in-core",
  // cinatra#5354: shape values that one extension family's flows name.
  "pack-flow-shape-in-core",
  "single-family-field-name-in-core",
  // cinatra#5354: the keys of core's tool tables.
  "pack-named-core-tool-table",
  // cinatra#4866: a job, tool or alias name of core that starts with a pack's name.
  "pack-named-value-in-core",
  "pack-identity-outside-product-roots",
  // cinatra#5364: tool-name sets of one pack's domain.
  "pack-named-tool-name-set",
  // cinatra#5364: reversed connector slugs and core readers of the hand catalog.
  "pack-slug-reversed-in-core",
  "hand-catalog-reader-in-core",
  // cinatra#8164: roles and finding sources made of the words of a package's name.
  "role-named-after-pack",
  "role-value-named-after-pack",
  // cinatra#5357, stage 2.
  "vendor-short-name-in-core-table",
  "vendor-short-name-in-core-job",
  // cinatra#5357, stage 3.
  "vendor-short-name-in-core-export",
  // cinatra#5360, stage 2: the build config manifest and the migration ledger fragments.
  "pack-slug-in-core-manifest-json",
  // cinatra#5360, stage 3: YAML files of the build, the boot and the deployment.
  "pack-slug-in-core-yaml",
  // cinatra#5360, stage 4: the Dockerfiles, the Python under docker/ and the root Makefile.
  "pack-slug-in-core-build-text",
  // cinatra#5481, stage 1: one vendor short name compared with any value in a core screen file.
  "vendor-short-name-decision-in-core-screen",
  // cinatra#5481, stage 2: the same reading in core .ts files, with the tag position check.
  "vendor-short-name-decision-in-core-code",
  // cinatra#5481, stage 3: one vendor short name as a lookup key (.includes on an array literal, element access).
  "vendor-short-name-lookup-in-core",
  // cinatra#5481, stage 4: one vendor short name as the argument of .includes on any receiver.
  "vendor-short-name-includes-in-core",
  // cinatra#5481, stage 5: one vendor short name in a .has, .indexOf or .some lookup.
  "vendor-short-name-call-in-core",
  // cinatra#5481, stage 6: one vendor short name as a key of an object literal that is a lookup table.
  "vendor-short-name-key-in-core",
  // cinatra#5481, stage 7: one vendor short name in a type position that picks one extension's entry.
  "vendor-short-name-type-in-core",
  // cinatra#7326: a string member of a type union.
  "vendor-name-in-type-union",
  // cinatra#4517: a vendor mark imported from a brand icon package.
  "brand-icon-import-in-core",
  // cinatra#7772: a connector short name in a core address.
  "connector-short-name-in-core-address",
  // cinatra#4517: the short-name readings, for the provider names only a manifest declares.
  "vendor-provider-name-in-core",
  "vendor-connection-key-name-in-core",
  // cinatra#7560: the same readings, for the outside system a connector declares.
  "vendor-outside-system-name-in-core",
  // cinatra#7326, stage 1.
  "vendor-name-in-sdk-member",
  "vendor-name-in-host-service-id",
  "vendor-name-in-package-folder",
  "vendor-named-module-import",
  "vendor-name-in-module-constant",
  "vendor-name-in-local-function",
  "vendor-name-in-permitted-value",
  "vendor-name-in-call-argument",
  // cinatra#7328, stages 1 through 5.
  "vendor-name-in-stack-file",
  "vendor-client-in-bundle-externals",
  "vendor-name-in-docker-and-config-file",
  "vendor-name-in-docker-lock-file",
  // cinatra#7997: a table row that gives a pinned extension a picture.
  "extension-picture-table-in-core",
  // cinatra#7326: a table that raw SQL declares.
  "vendor-name-in-raw-sql-table",
  // cinatra#7326: a value in an object that core hands to a call.
  "vendor-name-in-call-object",
  // cinatra#7326: a value in a list that core hands to a call.
  "vendor-name-in-call-list",
  // cinatra#7326: a value in an attribute that core gives to a component or an element.
  "vendor-name-in-jsx-attribute",
  // cinatra#7326: a column or an index that raw SQL names.
  "vendor-name-in-raw-sql-column",
  // cinatra#7326: the name of an attribute.
  "vendor-name-in-jsx-attribute-name",
  // cinatra#7326: a method, or a property that holds a function.
  "vendor-name-in-function-property",
  // cinatra#7326: a declaration whose type is one written string.
  "vendor-name-in-single-string-type",
  // cinatra#7326: a constant that holds an address of an outside vendor.
  "vendor-name-in-constant-web-link",
]);

/** Rules removed from the gate on purpose (cinatra#5060: the word-based rules). A base ledger that
 *  still ratchets one of them is no "rule gone at the head" failure; a head ledger entry or `rules`
 *  item that names one is still an unknown rule. Retiring a rule is a change to this set only. */
export const RETIRED_RULES = new Set([
  "registry-word-in-core",
  "registry-word-in-core-capability-id",
  "registry-word-in-core-capability-argument",
  "registry-word-in-core-capability-constant",
  "registry-word-in-core-capability-local-constant",
]);

/** The ledger's `rules` list (cinatra#4852): the rules it ratchets. When it
 *  is present it names every rule of the gate and no other; the committed
 *  ledger must carry it (`requireList`), because the base guard reads it. */
export function rulesListDefects(doc, { requireList = false } = {}) {
  const rules = doc?.rules;
  if (rules === undefined) return requireList ? ["the ledger has no `rules` array (the rules it ratchets)"] : [];
  if (!Array.isArray(rules)) return ["the ledger's `rules` is not an array"];
  const bad = [];
  for (const r of rules) if (!KNOWN_RULES.has(r)) bad.push(`unknown rule in \`rules\`: ${r}`);
  for (const r of KNOWN_RULES) if (!rules.includes(r)) bad.push(`a rule of the gate is not in \`rules\`: ${r}`);
  return bad;
}

/** Everything structurally wrong with a ledger, as messages. An unreadable or
 *  absent ledger is fatal: an empty ledger would silently re-admit every
 *  standing crossing as if it had been reviewed. */
export function baselineDefects(doc) {
  const bad = [];
  const entries = doc?.entries;
  if (!Array.isArray(entries)) return ["the ledger has no `entries` array"];
  bad.push(...rulesListDefects(doc));
  const seen = new Set();
  for (const e of entries) {
    const id = `${e?.rule}::${e?.key}`;
    if (!KNOWN_RULES.has(e?.rule)) bad.push(`unknown rule: ${id}`);
    if (typeof e?.key !== "string" || e.key.trim() === "") bad.push(`empty key: ${id}`);
    if (seen.has(id)) bad.push(`duplicate entry: ${id}`);
    seen.add(id);
    if (e?.rule !== "pack-shaped-core-domain") continue;
    const root = String(e?.key ?? "").split("/")[0];
    if (!PRODUCT_ROOTS.includes(root) || String(e.key).split("/").length < 2) {
      bad.push(`a pack-shaped module must name a path under ${PRODUCT_ROOTS.join(" or ")}: ${id}`);
    }
    const files = e?.files;
    if (!files || typeof files !== "object" || Array.isArray(files)) {
      bad.push(`no recorded line map: ${id}`);
      continue;
    }
    for (const [f, n] of Object.entries(files)) {
      if (!Number.isInteger(n) || n < 0) bad.push(`line count is not a whole number (${f}): ${id}`);
      if (!f.startsWith(`${e.key}/`) && f !== e.key) bad.push(`recorded file is outside the module (${f}): ${id}`);
    }
    if (Object.keys(files).length === 0) {
      bad.push(`stale entry, every recorded file is gone (an empty line map), run --write-baseline to drop it: ${id}`);
    }
  }
  return bad;
}

export function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    throw new Error(
      `[core-extension-border] the ledger ${baselinePath} is missing — the gate fails closed rather than treating an absent ledger as an empty one`,
    );
  }
  const entries = JSON.parse(readFileSync(baselinePath, "utf8")).entries ?? [];
  const keys = new Set();
  const reasons = new Map();
  for (const e of entries) {
    const k = `${e.rule}::${e.key}`;
    keys.add(k);
    reasons.set(k, e.reason ?? "");
  }
  return { entries, keys, reasons };
}

/** Baseline entries that carry no stated reason. Every entry is named and
 *  justified or the gate fails. */
export function unjustifiedBaselineEntries(doc) {
  const entries = doc?.entries ?? [];
  return entries
    .filter((e) => typeof e.reason !== "string" || e.reason.trim().length < 20)
    .map((e) => `${e.rule}::${e.key}`)
    .sort();
}

/** Baseline entries whose key holds a wildcard. The baseline names one file
 *  and one detail; it never matches a shape. */
export function wildcardBaselineEntries(doc) {
  const entries = doc?.entries ?? [];
  return entries.filter((e) => String(e.key).includes("*")).map((e) => `${e.rule}::${e.key}`).sort();
}

/** Keys the ledger GAINED against a previously committed copy of itself. The
 *  ledger is shrink-only: a crossing may leave it, none may enter. A domain
 *  entry that recorded a HIGHER line count, or a file it did not record, is
 *  growth too. */
/** The rules a ledger has ratcheted: its `rules` list, or, in a base ledger
 *  written before the list existed, EVERY rule the base copy of this script
 *  knows (attached by `checkFloorAgainstBase` as BASE_SCRIPT_RULES), so a
 *  zero-entry rule is ratcheted too. Neither present: fail closed. */
export const BASE_SCRIPT_RULES = Symbol("base-script-rules");

export function ledgerRules(doc) {
  if (Array.isArray(doc?.rules)) return new Set(doc.rules);
  if (doc?.[BASE_SCRIPT_RULES] instanceof Set) return doc[BASE_SCRIPT_RULES];
  throw new Error("[core-extension-border] the base ledger has no `rules` list and the base gate script's rules were not read — failing closed");
}

/** The rule ids of a copy of this script: its `KNOWN_RULES = new Set([...])`. */
export function scriptRuleIds(text) {
  const m = /\bKNOWN_RULES\s*=\s*new Set\(\[([^\]]*)\]\)/.exec(text);
  const ids = m ? [...m[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((x) => x[1] ?? x[2]) : [];
  if (ids.length === 0) throw new Error(`the base copy of ${GATE_FILE} names no rule list (KNOWN_RULES)`);
  return new Set(ids);
}

/** The base ledger, and for one written before the `rules` list the rules of
 *  the base copy of this script, read from the same base. */
function parseBaseLedger(text, { ref, repoRoot }) {
  const doc = JSON.parse(text);
  if (doc?.rules !== undefined) return doc;
  const script = readFileAtBase(repoRoot, ref, GATE_FILE);
  if (!script.ok) throw new Error(script.reason);
  doc[BASE_SCRIPT_RULES] = scriptRuleIds(script.text);
  return doc;
}

/** The rules whose entries record one closed set of names (cinatra#6513): the detail of an entry is
 *  `NAME, NAME, ... (POSITION)`, with ` (occurrence N)` after it for the second same set of a file on. */
export const SET_ENTRY_RULES = new Set([PACK_SHORT_NAME_SET_RULE, PACK_SKILL_NAME_SET_RULE]);

/** The positions closedSets reads a set at. */
const SET_POSITIONS = ["array literal", "object keys", "union type", "switch cases", "one condition"];
const SET_DETAIL_RE = new RegExp(`^(.+) \\((${SET_POSITIONS.join("|")})\\)(?: \\(occurrence \\d+\\))?$`);

/** The parts of a set entry's key `FILE::NAME, NAME (POSITION)[ (occurrence N)]`, or null for a key
 *  of another form. */
export function setEntryParts(key) {
  const text = String(key);
  const at = text.indexOf("::");
  if (at < 0) return null;
  const m = SET_DETAIL_RE.exec(text.slice(at + 2));
  if (!m) return null;
  return { file: text.slice(0, at), position: m[2], names: new Set(m[1].split(", ")) };
}

/** The set entries of `currentEntries` that are a shrink of an entry of `previousEntries`
 *  (cinatra#6513): a current entry of a set rule whose key the previous entries lack, matched to a
 *  previous entry of the same rule, file and position whose key the current entries lack and whose
 *  names are a strict superset of its names. The match is one to one (a bipartite matching, so the
 *  order of the entries does not decide it). Returns a Map from the current entry's `rule::key` to
 *  the previous entry it shrinks. */
export function shrunkSetEntries(previousEntries, currentEntries) {
  const idOf = (e) => `${e.rule}::${e.key}`;
  const setsOf = (entries, others) => {
    const otherIds = new Set((others ?? []).map(idOf));
    return (entries ?? [])
      .filter((e) => SET_ENTRY_RULES.has(e.rule) && !otherIds.has(idOf(e)))
      .map((e) => ({ entry: e, parts: setEntryParts(e.key) }))
      .filter((s) => s.parts)
      .sort((a, b) => idOf(a.entry).localeCompare(idOf(b.entry)));
  };
  const left = setsOf(previousEntries, currentEntries);
  const fresh = setsOf(currentEntries, previousEntries);
  const shrinks = (small, big) =>
    small.entry.rule === big.entry.rule &&
    small.parts.file === big.parts.file &&
    small.parts.position === big.parts.position &&
    small.parts.names.size < big.parts.names.size &&
    [...small.parts.names].every((n) => big.parts.names.has(n));
  const candidates = fresh.map((f) => left.flatMap((l, j) => (shrinks(f, l) ? [j] : [])));
  const owner = new Array(left.length).fill(-1);
  const assign = (i, seen) => {
    for (const j of candidates[i]) {
      if (seen.has(j)) continue;
      seen.add(j);
      if (owner[j] === -1 || assign(owner[j], seen)) {
        owner[j] = i;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < fresh.length; i += 1) assign(i, new Set());
  const out = new Map();
  owner.forEach((i, j) => {
    if (i !== -1) out.set(idOf(fresh[i].entry), left[j].entry);
  });
  return out;
}

export function baselineGrowth(previousDoc, currentDoc) {
  const shrunk = shrunkSetEntries(previousDoc?.entries, currentDoc?.entries);
  const previous = new Map();
  for (const e of previousDoc?.entries ?? []) previous.set(`${e.rule}::${e.key}`, e);
  // A rule the base ledger does not list yet is SEEDED in the pull request
  // that adds it (cinatra#4852): its standing crossings enter the ledger once,
  // the rule enters `rules`, and from the next base on it only shrinks. A rule
  // the base lists can never gain an entry, also after its last entry left.
  // The rule set is APPEND-ONLY against the base: every rule the base ratchets
  // must still be known at the head, in this script's KNOWN_RULES and in the
  // head ledger's `rules` list, or a rename (old rows dropped, new ones seeded)
  // would reset the floor. A rule is retired only by a change to this guard
  // (RETIRED_RULES).
  const ratcheted = ledgerRules(previousDoc);
  // The places of a declared outside system carry one rule for all positions, and the key ends with the
  // rule of the position in brackets (cinatra#7560). They are seeded with the rule of that position.
  const seeded = (e) => {
    const position = e.rule === VENDOR_OUTSIDE_SYSTEM_RULE ? /\[([^[\]]+)\]$/.exec(e.key)?.[1] : e.rule;
    return !ratcheted.has(e.rule) || (KNOWN_RULES.has(position) && !ratcheted.has(position));
  };
  const headList = Array.isArray(currentDoc?.rules) ? currentDoc.rules : null;
  const grown = [];
  for (const r of ratcheted) {
    if (RETIRED_RULES.has(r)) continue;
    if (!KNOWN_RULES.has(r) || (headList && !headList.includes(r))) {
      grown.push(`a rule of the base is gone at the head (the rule set is append-only): ${r}`);
    }
  }
  for (const e of currentDoc?.entries ?? []) {
    const id = `${e.rule}::${e.key}`;
    const was = previous.get(id);
    if (!was) {
      if (seeded(e)) continue;
      if (shrunk.has(id)) continue; // a recorded set that lost a member (cinatra#6513)
      grown.push(`new entry: ${id}`);
      continue;
    }
    for (const [f, n] of Object.entries(e.files ?? {})) {
      const before = (was.files ?? {})[f];
      if (before === undefined) grown.push(`new file recorded under ${id}: ${f}`);
      else if (n > before) grown.push(`raised allowance under ${id}: ${f} ${before} -> ${n}`);
    }
  }
  return grown.sort();
}

/** The ledger compared with its copy on the base branch (cinatra#3831). Growth
 *  is baselineGrowth's: a new entry, a new recorded file or a raised count. A
 *  base that cannot be read fails closed. */
export function checkFloorAgainstBase({ repoRoot = DEFAULT_REPO_ROOT, env = process.env, headFloor } = {}) {
  return compareFloorWithBase({
    gate: "core-extension-border",
    envVar: FLOOR_BASE_VAR,
    floorPath: FLOOR_FILE,
    baseFallbackPath: LEGACY_FLOOR_FILE,
    headFloor: headFloor ?? JSON.parse(readFileSync(join(repoRoot, FLOOR_FILE), "utf8")),
    parse: parseBaseLedger,
    grown: (base, head) => baselineGrowth(base, head),
    repoRoot,
    env,
  });
}

/** The verdict on the ledger entries whose crossing is gone: a stale entry
 *  fails, as in the sibling gates, until --write-baseline shrinks the ratchet. */
export function staleVerdict(stale) {
  if (stale.length === 0) return { ok: true, lines: [] };
  return {
    ok: false,
    lines: [
      `[core-extension-border] FAIL — ${stale.length} baseline entr${stale.length === 1 ? "y is" : "ies are"} gone; ` +
        "run --write-baseline to shrink the ratchet:",
      ...stale.map((k) => `  - ${k}`),
    ],
  };
}

export function violationsOf(findings, baselineKeys) {
  return findings.filter((f) => !baselineKeys.has(keyOf(f)));
}

/** Every crossing in the tree, the ones outside the baseline, and the baseline
 *  entries whose crossing is gone. */
export function scanRepository({
  repoRoot = DEFAULT_REPO_ROOT,
  baselinePath = DEFAULT_BASELINE,
  ports = true,
  declaredTypeIds = null,
  singleFamilyKinds = null,
  coreToolRegistrations = null,
  vendorShortNames = null,
  providerShortNames = null,
  connectionKeyShortNames = null,
  outsideSystemNames = null,
  connectorManifests = null,
  flowShapeRule = null,
  fieldNameRule = null,
  packNamedValueRule = null,
} = {}) {
  // `coreToolRegistrations` is passed only for a fixture tree without an authz inventory; the real run never sets it.
  const baseline = readBaseline(baselinePath);
  const ownRepository = ownRepositoryLink(repoRoot);
  const { packs, pinnedPacks, workspacePackages, workspaceDirs } = loadPackUniverse(repoRoot, baseline.entries);
  // `declaredTypeIds` is passed only for a fixture tree with no materialized extensions; the real run never sets it.
  const typeIds = declaredTypeIds ?? loadDeclaredTypeIds(repoRoot);
  // cinatra#5490: the names the pinned manifests declare, read where the extension tree is read (a
  // fixture tree that passes `declaredTypeIds` has none).
  const declaredNames = declaredTypeIds ? new Map() : loadManifestShortNames(repoRoot, pinnedPacks);
  // cinatra#7997: every name of a pinned extension that a table row in core may give a picture.
  const pictureNames = extensionPictureNames(pinnedPacks, declaredTypeIds ? new Map() : readPinnedManifests(repoRoot, pinnedPacks));
  // cinatra#5512: the capability skill names, by the same reader.
  const skillNames = declaredTypeIds ? new Map() : loadManifestSkillNames(repoRoot, pinnedPacks);
  // `singleFamilyKinds` likewise (cinatra#5364); the real run reads the manifests.
  // Fixtures supplying families bypass the manifest reading. Only the full reading knows shared kinds.
  const declaredKinds = singleFamilyKinds == null ? new Set() : undefined;
  const families = singleFamilyKinds ?? loadSingleFamilyStepKinds(repoRoot, declaredKinds);
  const aliases = productPathAliases(repoRoot);
  // cinatra#5354, `pack-flow-shape-in-core`: the shape values one extension family's flows name. It
  // runs where the vendor rule runs (the real run, and a fixture tree that passes neither `ports:
  // false` nor `declaredTypeIds`); a fixture tree of this rule passes `flowShapeRule: true`.
  const shapes = (flowShapeRule ?? (ports && !declaredTypeIds)) ? loadSingleFamilyShapes(repoRoot) : new Map();
  // Like the shape rule, run on full scans and on fixtures that supply this rule's inputs.
  const findings = (fieldNameRule ?? (ports && !declaredTypeIds)) ? fieldNameFindings(repoRoot) : [];
  let kindTables = 0;
  // cinatra#4866: the kinds come from the pinned manifests, read where the extension tree is read. A
  // fixture tree that passes `declaredTypeIds` has none, unless it passes `packNamedValueRule: true`.
  const packNamedValue = packNamedValueReader((packNamedValueRule ?? !declaredTypeIds) ? loadPackKinds(repoRoot, pinnedPacks) : new Map());
  const packNamedValues = [];
  // cinatra#5354, `pack-named-core-tool-table`: the core files that hold `registerTool`, whose
  // registration loops name the tool tables.
  const toolRegistrationFiles = new Map();
  // cinatra#5357 and cinatra#5356: the derived vendor set, read where the vendor rule runs (see below).
  const vendors = vendorShortNames || (ports && !declaredTypeIds) ? (vendorShortNames ?? deriveVendorShortNames(repoRoot, pinnedPacks)) : null;
  // cinatra#4517: the declared provider names. Every short-name reading runs with them a second time,
  // and there a tag operand (isTagOperand) is read like any other: `providerKind === "<provider>"`
  // decides on a provider. Only what the first run did not report is filed, under the providers' own
  // rule id, so no recorded key moves. A fixture tree that passes `vendorShortNames` passes these too;
  // the real run derives both.
  const declaredProviders = !vendors ? new Map() : (providerShortNames ?? (vendorShortNames ? new Map() : deriveProviderShortNames(repoRoot, pinnedPacks, new Map())));
  // The tree-wide readings (names, imports, exports) have no tag exemption: they run again only for the
  // providers the first run does not know.
  const providers = new Map([...declaredProviders].filter(([name]) => !vendors.has(name)));
  const nameSets = !vendors ? [] : [{ names: vendors, filed: (found) => found }];
  if (providers.size) nameSets.push({ names: providers, filed: (found) => found.map(asProviderFinding) });
  const knownNames = new Map([...(vendors ?? []), ...declaredProviders]);
  const declaredKeys = connectionKeyShortNames ?? (!vendors || vendorShortNames
    ? new Map()
    : deriveConnectionKeyShortNames(repoRoot, pinnedPacks, knownNames, workspacePackages));
  const hostKeys = new Map([...declaredKeys].filter(([name]) => vendors?.has(name) && !declaredProviders.has(name)));
  const literalKeys = new Map([...declaredKeys].filter(([name]) => !knownNames.has(name)));
  const keys = new Map([...literalKeys].filter(([, key]) => !key.literalOnly));
  // cinatra#7560: the declared outside systems, read where the connection keys are read. A name one of
  // the sets above holds stays with it.
  const namesBefore = new Map([...knownNames, ...declaredKeys]);
  const declaredSystems = outsideSystemNames ?? (!vendors || vendorShortNames
    ? new Map()
    : deriveOutsideSystemNames(repoRoot, pinnedPacks));
  const hostSystems = new Map([...declaredSystems].filter(([name]) => vendors?.has(name) && !declaredProviders.has(name) && !declaredKeys.has(name)));
  const systems = new Map([...declaredSystems].filter(([name]) => !namesBefore.has(name)));
  const ordinaryWords = new Map([...systems].filter(([, system]) => system.ordinaryWord));
  const plainSystems = new Map([...systems].filter(([, system]) => !system.ordinaryWord));
  const literals = new Map([...knownNames, ...literalKeys, ...systems]);
  const combined = new Map([...knownNames, ...keys, ...systems]);
  const positions = [];
  const knownPaths = new Set();
  const importsByFile = new Map();
  const compilerOptions = existsSync(join(repoRoot, "tsconfig.json")) ? productCompilerOptions(repoRoot) : undefined;
  const pictureModules = productModuleReader({ repoRoot, options: compilerOptions });
  if (keys.size) nameSets.push({ names: keys, known: [...knownNames.keys()], filed: (found) => found.map(asConnectionKeyFinding) });
  if (plainSystems.size) {
    nameSets.push({ names: plainSystems, known: [...knownNames.keys(), ...keys.keys()], filed: (found) => found.map(asOutsideSystemFinding) });
  }
  // cinatra#5481, stage 3: the short names `pack-short-name-set-in-core` reads, so a lookup on a set
  // that rule reports stays with it.
  const shortNames = packShortNames(packs, declaredNames);
  // cinatra#7772: read where the vendor rule runs. A fixture tree that passes `vendorShortNames` passes
  // these too; the real run reads the manifest of every pinned package, and a missing one fails closed.
  const manifests = connectorManifests ?? (!vendors || vendorShortNames ? new Map() : readPinnedManifests(repoRoot, pinnedPacks));
  const addresses = { names: connectorDeclaredNames(manifests), occurrenceDetail };
  const systemAddresses = {
    names: new Set([...declaredSystems].filter(([name, system]) => !system.ordinaryWord && !addresses.names.has(name)).map(([name]) => name)),
    occurrenceDetail,
  };
  // cinatra#5481, stage 5: the host port names the SDK declares, read where the vendor rule runs. A
  // fixture tree that passes `vendorShortNames` and holds no SDK file reads none; the real run never
  // sets `vendorShortNames`, so there a missing declaration fails closed.
  const portNames = !vendors
    ? null
    : vendorShortNames && !existsSync(join(repoRoot, HOST_PORT_NAMES_FILE))
      ? new Set()
      : loadHostPortNames(repoRoot);

  for (const root of PRODUCT_ROOTS) {
    for (const abs of walkProductFiles(join(repoRoot, root), [], repoRoot)) {
      const file = relative(repoRoot, abs).split(sep).join("/");
      const text = readFileSync(abs, "utf8");
      if (text.includes("registerTool")) toolRegistrationFiles.set(file, text);
      findings.push(...scanTextForCrossings({ file, text, packs, workspacePackages }));
      findings.push(...scanDeclaredTypeIds({ file, text, declaredTypeIds: typeIds, packs, workspacePackages }));
      findings.push(...scanScopedToolAdmissions({ file, text, packs }));
      findings.push(...scanPackLeafLiterals({ file, text, packs }));
      findings.push(...scanPackShortNameSets({ file, text, packs, declaredNames, skillNames }));
      findings.push(...scanSinglePackageDeclarationReaders({ file, text, workspaceDirs, aliases }));
      if (vendors) {
        findings.push(...scanAddressShortNames(parseSource(file, text), addresses));
        if (systemAddresses.names.size && holdsName(text, systemAddresses.names)) {
          findings.push(...scanAddressShortNames(parseSource(file, text), systemAddresses).map(asOutsideSystemFinding));
        }
        if (combined.size && (file.startsWith("src/") || /^packages\/[^/]+\/src\//.test(file))) {
          positions.push(...typeUnionFindings(file, text, combined, shortNames, baseline.keys));
          if (!DECLARATION_FILE_RE.test(file)) importsByFile.set(file, vendorImportsOf(file, text, compilerOptions));
          positions.push(...vendorCodePositions(file, text, combined, baseline.keys, ownRepository));
          positions.push(...rawSqlFindings(file, text, combined, baseline.keys));
        }
        const read = (names, readTags) => {
          const input = { file, text, vendors: names, portNames, shortNames, readTags };
          return [
            ...scanVendorIdentityDecisions(input),
            ...scanVendorScreenDecisions(input),
            ...scanVendorCodeDecisions(input),
            ...scanVendorLookups(input),
            ...scanVendorIncludesArguments(input),
            ...scanVendorCallLookups(input),
            ...scanVendorObjectKeys(input),
            ...scanVendorTypePositions(input),
          ];
        };
        const found = read(vendors, false);
        findings.push(...found);
        const additional = (names, readTags, filed) => {
          if (!names.size || !holdsName(text, names.keys())) return;
          const reported = new Set(found.map((f) => `${f.rule}::${f.detail}`));
          findings.push(...read(names, readTags).filter((f) => !reported.has(`${f.rule}::${f.detail}`)).map(filed));
        };
        additional(declaredProviders, true, asProviderFinding);
        additional(hostKeys, "connection", asConnectionKeyFinding);
        additional(hostSystems, "connection", asOutsideSystemFinding);
        // A mixed identity union needs the whole vocabulary. Only its connection keys and outside
        // systems belong here.
        if (holdsName(text, [...literalKeys.keys(), ...plainSystems.keys()])) {
          const all = read(literals, true);
          findings.push(...all.filter((f) => literalKeys.has(f.shortName)).map(asConnectionKeyFinding));
          findings.push(...all.filter((f) => plainSystems.has(f.shortName)).map(asOutsideSystemFinding));
        }
        // For an ordinary word a tag counts only when it names a connector or a connection.
        if (holdsName(text, ordinaryWords.keys())) {
          findings.push(...read(literals, "connection").filter((f) => ordinaryWords.has(f.shortName)).map((f) => asOrdinaryWordFinding(f, f.shortName)));
        }
      }
      findings.push(...scanRoleNames(parseSource(file, text), { packs: pinnedPacks, occurrenceDetail, checkerOf: nameCheckerOf }));
      findings.push(...scanFlowShapeLiterals({ file, text, shapes }));
      packNamedValues.push(...scanPackNamedValues({ file, text, reader: packNamedValue }));
      findings.push(...scanHandCatalogReaders({ file, text, workspaceDirs, aliases }));
      findings.push(...scanBrandIconImports({ file, text }));
      findings.push(...scanExtensionPictureTables({ file, text, names: pictureNames, modules: pictureModules }));
      const kinds = scanStepScreenKindTables({ file, text, packs, singleFamilyKinds: families, declaredKinds });
      findings.push(...kinds.findings);
      kindTables += kinds.tables;
    }
    // cinatra#4531, stage 4: core's own JSON files in the same directories, same exclusions.
    for (const abs of walkProductFiles(join(repoRoot, root), [], repoRoot, isProductJsonFile)) {
      const file = relative(repoRoot, abs).split(sep).join("/");
      findings.push(...scanPackLeafJson({ file, text: readFileSync(abs, "utf8"), packs }));
    }
  }
  // cinatra#4531, stage 5: core's own JSON files at the repository root, minus the exact exclusions.
  for (const file of rootJsonFiles(repoRoot)) {
    findings.push(
      ...scanPackLeafJson({
        file,
        text: readFileSync(join(repoRoot, file), "utf8"),
        packs,
        rule: PACK_LEAF_ROOT_JSON_RULE,
        excludedPointers: ROOT_JSON_EXCLUDED_POINTERS.get(file) ?? [],
      }),
    );
  }
  // cinatra#4531, stage 6: core's own JSON files under config/, minus the exact excluded paths.
  for (const file of configJsonFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    findings.push(
      ...scanPackLeafJson({
        file,
        text,
        packs,
        rule: PACK_LEAF_CONFIG_JSON_RULE,
      }),
    );
  }
  if (vendors && combined.size) {
    for (const file of vendorStackDataFiles(repoRoot)) {
      positions.push(...vendorStackPositions(file, readFileSync(join(repoRoot, file), "utf8"), combined));
    }
  }
  // cinatra#5354, stage 1: core's own tool registrations by `server.registerTool("<name>", ...)`.
  const readText = (file) => {
    const abs = join(repoRoot, file);
    return existsSync(abs) ? readFileSync(abs, "utf8") : null;
  };
  // Only the packages the locks pin now: a package an old ledger entry names but no lock pins
  // is no family of today.
  findings.push(
    ...scanCoreToolRegistrations({ rows: coreToolRegistrations ?? readCoreToolRegistrations(repoRoot), packs: pinnedPacks, readText }),
  );
  findings.push(...scanCoreToolTables({ files: toolRegistrationFiles, packs: pinnedPacks, readText, repoRoot }));
  // cinatra#4866: a name that an older pack rule reports in the same file (a tool name, a step kind) stays with it.
  const reported = new Set(findings.filter((f) => f.rule.startsWith("pack-")).map((f) => `${f.file}::${f.detail.split(" (")[0]}`));
  findings.push(...packNamedValues.filter((f) => !reported.has(`${f.file}::${f.detail}`)));
  // cinatra#5360, stage 1: the files outside src/ and packages/ the build, the boot and the migration runner load.
  for (const { file, json } of outsideRootsFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    findings.push(...scanOutsideRootsFile({ file, text, json, packs, workspacePackages, declaredTypeIds: typeIds }));
    if (vendors && combined.size && file.startsWith(`${OUTSIDE_ROOTS_MIGRATIONS_DIR}/`)) {
      positions.push(...rawSqlFindings(file, text, combined, baseline.keys));
    }
  }
  // cinatra#5360, stage 2: the build config manifest and the migration ledger fragments.
  for (const file of manifestJsonFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    findings.push(...scanManifestJson({ file, text, packs }));
    if (vendors && file === BUILD_CONFIG_MANIFEST_FILE) {
      findings.push(...vendorBundleExternals(repoRoot, pinnedPacks, file, text));
    }
  }
  // cinatra#5360, stage 3: core's own YAML files at the root and under docker/.
  for (const file of yamlFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    findings.push(...scanYamlFile({ file, text, packs }));
    if (vendors && combined.size && file.startsWith("docker-compose")) {
      positions.push(...vendorStackPositions(file, text, combined));
    }
  }
  // cinatra#5360, stage 4: the Dockerfiles, the Python under docker/ and the root Makefile, for the
  // names the rule reads from the two locks itself (buildTextLockNames).
  const buildTextNames = buildTextLockNames(repoRoot);
  for (const file of buildTextFiles(repoRoot)) {
    const text = readFileSync(join(repoRoot, file), "utf8");
    findings.push(...scanBuildTextFile({ file, text, lockNames: buildTextNames }));
    if (vendors && combined.size && isStackBuildFile(file)) {
      positions.push(...vendorStackPositions(file, text, combined));
    }
  }
  keepRecordedKindDetails(findings, baseline.entries);
  // FAIL CLOSED (cinatra#4852): a tree whose product code holds no step-screen
  // kind table would turn the rule off in silence, so it is refused.
  if (kindTables === 0) {
    throw new Error(
      "[core-extension-border] no step-screen kind table (`const <NAME>KIND_TABLE = { ... }`) in the product code — " +
        "the gate fails closed rather than passing the pack-step-kind-in-core rule unchecked",
    );
  }

  const legacyPath = join(repoRoot, "config", "skill-packaging-legacy-exceptions.json");
  if (existsSync(legacyPath)) {
    findings.push(
      ...legacyExceptionFindings({
        file: "config/skill-packaging-legacy-exceptions.json",
        doc: JSON.parse(readFileSync(legacyPath, "utf8")),
      }),
    );
  }

  // `ports: false` is only for a fixture tree of another rule that has no SDK package; the real run never sets it.
  if (ports) {
    findings.push(...unboundedHostServiceMemberFindings({ repoRoot }));
    const reading = readPortContract({ repoRoot });
    findings.push(...unboundedPortMemberFindings({ reading }), ...portShapeFindings({ reading }));
  }
  findings.push(...trackedExtensionFileFindings(repoRoot));
  // cinatra#5357, stage 1: file, folder and route names that carry a vendor extension's short name.
  // A fixture tree of another rule passes `ports: false` or `declaredTypeIds` and lacks the source
  // roots this rule requires: unless it passes `vendorShortNames` too, the rule does not run there.
  // The real run passes none of the three and derives the vendors from the pinned packages of the
  // universe read above and the extension tree.
  const definedNames = vendors ? coreDefinedNames(repoRoot) : [];
  for (const { names: set, filed, known } of nameSets) {
    const vendorFindings = vendorShortNameFindings({ names: definedNames, vendors: set, known });
    const imports = { repoRoot, vendorFindings, aliases, workspaceDirs, knownPaths: known ? knownPaths : undefined };
    findings.push(
      ...filed([
        ...vendorFindings,
        // cinatra#5361, stage 1: a route entry file that imports a module the line above reports.
        // cinatra#5361, stage 2: the same, for an import through a workspace package's `exports` map.
        ...pageVendorImportFindings(imports),
        // cinatra#5361, stage 3: the same reading for the files under src/app that are no route entry.
        ...appFileVendorImportFindings(imports),
        // cinatra#5357, stage 2: the tables and background jobs core declares, with the same vendors.
        ...vendorDeclaredNameFindings({ rule: VENDOR_TABLE_RULE, declared: coreDeclaredTables(repoRoot), vendors: set, known }),
        ...vendorDeclaredNameFindings({ rule: VENDOR_JOB_RULE, declared: coreDeclaredJobs(repoRoot), vendors: set, known }),
        // cinatra#5357, stage 3: the names core exports.
        ...vendorExportFindings({ repoRoot, vendors: set, known }),
      ]),
    );
    // An earlier set can name another segment of a path a later set reads.
    for (const f of vendorFindings) knownPaths.add(f.file);
  }
  if (vendors && combined.size) {
    const packageFolders = vendorPackageFolders(repoRoot, combined, baseline.keys);
    findings.push(...positions, ...packageFolders);
    findings.push(...vendorModuleImports({ repoRoot, options: compilerOptions, importsByFile, definedNames, packageFolders, combined, baselineKeys: baseline.keys }));
  }
  findings.push(...packShapedDomainFindings({ repoRoot, entries: baseline.entries }));

  const present = new Set(findings.map(keyOf));
  const stale = [...baseline.keys]
    .filter((k) => !k.startsWith("pack-shaped-core-domain::") && !present.has(k))
    .sort();
  // A recorded file that is GONE is spent allowance: left in the ledger it
  // would let the same path come back later carrying different pack code up to
  // the old line count. It is reported so the ratchet is shrunk.
  for (const entry of baseline.entries) {
    if (entry.rule !== "pack-shaped-core-domain") continue;
    const current = measurePackShapedDomain(repoRoot, entry.key);
    for (const f of Object.keys(entry.files ?? {})) {
      if (!(f in current)) stale.push(`pack-shaped-core-domain::${entry.key} :: ${f} is gone`);
    }
  }
  stale.sort();

  return { findings, violations: violationsOf(findings, baseline.keys), stale, baseline };
}

// The writer may only SHRINK a pack-shaped module. A recorded file that grew
// keeps its recorded allowance (so the growth stays a violation the author
// must answer for), a file that shrank records the smaller count, a file that
// is gone leaves the ledger, and a NEW file is never written in — otherwise
// `--write-baseline` would launder exactly the growth this gate exists to
// refuse. An entry whose module is gone leaves the ledger whole.
export function shrinkPackShapedEntries(repoRoot, previousEntries) {
  const entries = [];
  const refused = [];
  for (const e of previousEntries) {
    if (e.rule !== "pack-shaped-core-domain") continue;
    const current = measurePackShapedDomain(repoRoot, e.key);
    const files = {};
    for (const [f, recorded] of Object.entries(e.files ?? {})) {
      if (!(f in current)) continue;
      if (current[f] > recorded) refused.push(`${e.key} :: ${f} grew ${recorded} -> ${current[f]}`);
      files[f] = Math.min(recorded, current[f]);
    }
    for (const f of Object.keys(current)) {
      if (!(f in (e.files ?? {}))) refused.push(`${e.key} :: ${f} is a NEW file`);
    }
    if (Object.keys(current).length === 0) continue;
    entries.push({ ...e, files });
  }
  return { entries, refused };
}

function writeBaseline(repoRoot, baselinePath) {
  const previous = readBaseline(baselinePath);
  const { findings } = scanRepository({ repoRoot, baselinePath });
  const entries = [];
  for (const f of findings) {
    if (f.rule === "pack-shaped-core-domain") continue;
    const k = keyOf(f);
    entries.push({
      rule: f.rule,
      key: `${f.file}::${f.detail}`,
      reason: previous.reasons.get(k) ?? "",
    });
  }
  const { entries: domainEntries, refused } = shrinkPackShapedEntries(repoRoot, previous.entries);
  entries.push(...domainEntries);
  entries.sort((a, b) => a.rule.localeCompare(b.rule) || a.key.localeCompare(b.key));
  // A recorded set that lost a member keeps the reason of the set it shrinks (cinatra#6513).
  const shrunk = shrunkSetEntries(previous.entries, entries);
  for (const e of entries) {
    const was = shrunk.get(`${e.rule}::${e.key}`);
    if (was && !e.reason) e.reason = was.reason;
  }
  const doc = JSON.parse(readFileSync(baselinePath, "utf8"));
  doc.entries = entries;
  writeFileSync(baselinePath, JSON.stringify(doc, null, 2) + "\n");
  for (const [id, was] of shrunk) console.log(`[core-extension-border] a recorded set shrank: ${was.rule}::${was.key} -> ${id}`);
  const added = entries.filter((e) => !previous.keys.has(`${e.rule}::${e.key}`) && !shrunk.has(`${e.rule}::${e.key}`));
  console.log(`[core-extension-border] baseline written (${entries.length} entries).`);
  if (refused.length) {
    console.log(`[core-extension-border] ${refused.length} growth(s) NOT written into the ledger — the ratchet only shrinks:`);
    for (const r of refused) console.log(`  ! ${r}`);
  }
  if (added.length) {
    // A regenerated ledger may only shrink. Every entry it gained is printed
    // here and left without a reason, so the check run refuses the tree until a
    // reviewer either removes the crossing or states in the diff why it stands.
    console.log(`[core-extension-border] ${added.length} NEW entr${added.length === 1 ? "y" : "ies"} — each needs a stated reason before the gate passes:`);
    for (const e of added) console.log(`  + ${e.rule}::${e.key}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const repoRoot = DEFAULT_REPO_ROOT;
  if (args.includes("--write-baseline")) {
    writeBaseline(repoRoot, DEFAULT_BASELINE);
    return;
  }

  if (!existsSync(DEFAULT_BASELINE)) {
    console.error(`[core-extension-border] FAIL — the ledger ${relative(repoRoot, DEFAULT_BASELINE)} is missing; an absent ledger is not an empty one.`);
    process.exit(1);
  }
  const doc = JSON.parse(readFileSync(DEFAULT_BASELINE, "utf8"));
  const unjustified = unjustifiedBaselineEntries(doc);
  const wildcards = wildcardBaselineEntries(doc);
  const defects = [...baselineDefects(doc), ...(doc.rules === undefined ? rulesListDefects(doc, { requireList: true }) : [])];
  if (unjustified.length || wildcards.length || defects.length) {
    console.error("[core-extension-border] FAIL — the baseline is not a named, justified ledger:");
    for (const k of unjustified) console.error(`  + no stated reason: ${k}`);
    for (const k of wildcards) console.error(`  + wildcard key: ${k}`);
    for (const d of defects) console.error(`  + ${d}`);
    process.exit(1);
  }

  // The ledger itself is shrink-only. It is compared with its copy on the base
  // branch: any key it GAINED — or any raised allowance — fails, so a crossing
  // cannot be admitted by writing itself in; a base that cannot be read fails
  // closed.
  if (!reportFloorGuard(checkFloorAgainstBase({ headFloor: doc }))) process.exit(1);

  const { findings, violations, stale } = scanRepository({ repoRoot, baselinePath: DEFAULT_BASELINE });

  if (args.includes("--report")) {
    console.log(`[core-extension-border] ${findings.length} crossing(s) in the tree, baselined ones included:`);
    for (const f of findings.slice().sort((a, b) => keyOf(a).localeCompare(keyOf(b)))) {
      console.log(`  ${f.rule}  ${f.file}:${f.line}  ${f.detail}`);
    }
  }

  if (violations.length) {
    console.error(
      `[core-extension-border] FAIL — ${violations.length} crossing(s) outside the shrink-only baseline. ` +
        "A pack's table, type id, name or flow does not live in the host; see docs/internals/contracts/core-extension-border.md:",
    );
    for (const f of violations.slice().sort((a, b) => keyOf(a).localeCompare(keyOf(b)))) {
      console.error(`  + ${f.rule}  ${f.file}:${f.line}  ${f.detail}`);
      console.error(`      ${f.message}`);
    }
    process.exit(1);
  }

  const verdict = staleVerdict(stale);
  if (!verdict.ok) {
    for (const line of verdict.lines) console.error(line);
    process.exit(1);
  }

  console.log(
    `[core-extension-border] OK — ${findings.length} crossing(s), all inside the named shrink-only baseline.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (e) {
    // A fail-closed refusal of the gate (its message starts with the gate's tag) is printed as its
    // message, naming the file; anything else keeps its stack.
    console.error(e instanceof Error && e.message.startsWith("[core-extension-border]") ? e.message : e);
    process.exit(1);
  }
}
