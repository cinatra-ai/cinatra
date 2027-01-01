# The core/extension border

The border between this host and the extension packs is strictly upheld. Ten lines
fix it, each one anchored in a contract this repository already carries.

1. **Core owns the lifecycle table and its only writer.** `packages/extensions/src/lifecycle-primitive.ts` — "`transitionExtensionLifecycle` is the ONLY function permitted to write `installed_extension.status`. Every code path … must call this primitive", and "the canonical-gate reach test enforces this by scanning for any direct .status write outside this module."
2. **Core owns the manifest schema; a pack owns the values in it.** `packages/sdk-extensions/src/manifest.ts` — "Per-extension manifest field schema. STATUS: ABI FROZEN. These fields live under the `cinatra` key of an extension's package.json."
3. **Identity is self-declared by the pack, and core keeps no roster.** The same file — "Vendor identity lives WITH the extension… The SDK owns NO authoritative vendor roster… never in the SDK and never at the host loader (which has no cross-vendor roster to check against)."
4. **Presence is generator-assigned, never inferred by hand.** The same file — the classification is "assigned by `scripts/extensions/generate-extension-manifest.mjs` on every emitted record and loader-map entry, never inferred from source shape."
5. **Pixels are the pack's; the ABI is core's.** `docs/internals/contracts/artifact-renderer-rsc-contract.md` — "the ADR fixes which side owns the pixels; this contract fixes the ABI those pixels are loaded and rendered against." A host MIME handler is the "core-owned never-blank FLOOR" under a pack renderer, never a replacement for one.
6. **Every passthrough admission is by name and by scope, and the scope comes from the run.** `src/lib/extension-scoped-tools.ts` — "EACH SCOPE IS DERIVED FROM THE RUN, NEVER FROM THE REQUEST… A request that names a package, a table outside the declaration, or a type outside the declared dependencies is refused with a stated reason — never widened", and "Every new admission on the passthrough is by name and by scope, never by wildcard."
7. **Pack source is materialized read-only and pinned, never authored here.** `scripts/ci/sync-dev-extensions.mjs` — "The bundled `extensions/…` source tree is not committed to this tree — it lives in the companion per-extension repos", checked out detached at the committed pin.
8. **Companion drift crosses only as a reviewable lock bump.** `docs/internals/contracts/extension-clone-pinning.md` — "companion drift lands as a deliberate, reviewable bump PR — never as spontaneous red", and the two locks are "a disjoint partition — never duplicate a pin."
9. **Gates are whole-suite and fail closed, so joining a check is the default.** The canonical extension invariants job "runs the WHOLE package … every carve-out is an explicit `exclude` entry … with a written reason and a filed follow-up issue"; host-side rules "DERIVE … from the LIVE kind-gates" (`scripts/extensions/lib/conformance-rules.mjs`), and pack source may not reach the filesystem directly (`scripts/audit/extension-fs-import-ban.mjs`).
10. **Therefore exactly four crossings are legitimate:** the lock re-pin written by the updater script; the materializer's generated alias and renderer maps; the display map resolving a DECLARED type to a DECLARED renderer slot; and a passthrough tool admitted by name whose scope is the caller's own declared dependency or declared table. Everything else crosses — a package-name branch, a pack's type id or physical table spelled in the host, a host-invented duplicate of a pack's declaration, a host-authored renderer for a pack's type, growth of a shrink-only legacy list, and a materialized pack file committed into this tree.

## Family contracts stay in the SDK and are neutral

A family contract is the port that core offers to every provider of one family of connectors:
CRM, email, blog, social media, appointments and project management
(`packages/sdk-extensions/src/*-contract.ts`). Decided on 2026-11-29 (cinatra#4850): these
contracts stay in the SDK and become neutral. They do not move into the family's facade
connector, because a pack may not import another pack and the vendor connectors of the family
would lose the contract.

- **A family contract names no vendor.** A vendor connector depends on the SDK contract alone and
  never imports the family's facade package. Core reaches a family only through its capability,
  at call time, and names no vendor of it.
- **Core chooses the provider of a family by assignment, else the only eligible provider.** A
  configured provider that is registered wins; otherwise the only registered provider is used;
  several providers and no valid choice give no provider, the same as none registered. Core's
  chooser lets no provider win by the order of registration (the facades below still do).
- **No facade holds a fixed vendor id.** An id that a caller or a facade fixes would beat any
  configured choice.

Where the code holds it today:

- The chooser is `chooseCapabilityProvider` in `src/lib/pm-work-store-selection.ts`. The social
  media system (`src/lib/social-media-system-provider.ts`; its resolver has no caller outside
  tests) and the CRM pointer writer
  (`src/lib/crm-integration-providers.ts`) resolve their provider through it. Platform mail
  chooses per purpose in `src/lib/email-system.ts`: the assigned provider if it is connected and
  can send system mail; with no assignment, the only such provider. An assignment that is not
  eligible gives no provider; it does not fall back. The choice is stored in the connector
  config store under `capability_provider_choice:<capability id>`, one key per capability.
- An extension asks the host for the choice with `ctx.capabilities.resolveChosenProvider(capability)`
  (optional port method, SDK ABI 2.6.0, implemented in `src/lib/extension-host-context.ts`). The
  CRM connector's facade uses it and holds no vendor id at the commit the lock pins.
- `src/lib/__tests__/made-up-extension-border-proof.test.ts` has one point for the social
  media system and one for the email system, each with a made-up second provider. Neither
  point is on its expected-failure list.
- No check of the core/extension border enumerates families: the word list that found family
  modules was removed (cinatra#5060), and the application border floor no longer holds them. The
  check of the SDK's public surface (`scripts/audit/sdk-public-surface-ban.mjs`) still lists
  family contract modules by name.

Not done yet:

- The blog contract is not neutral (cinatra#5121). `blog-connector-contract.ts` still holds a
  draft payload shaped for one blog system (numeric author, categories, tags, sticky, ping status,
  featured media) and a flag named after one of its plugins, and `BlogSystemProvider` in
  `host-connector-services-contract.ts` still has an optional method named for one blog system.
  Core's guard asks only for `buildDraftPayload`, which core calls; core does not call the
  method named for one blog system.
- No screen sets the choice (cinatra#5122). Nothing in the product writes the
  `capability_provider_choice:` key yet; the design specification comes first.
- The CRM contract is not neutral either: `crm-connector-contract.ts` still has the fields
  `apolloPersonId` and `apolloOrganizationId`, named after one enrichment vendor (cinatra#5121).
  The comments of the CRM, email, social media and appointments contracts still name vendors as
  examples.
- Inside the social media and email facades the vendor connector is still the first registered one
  when no connector id or sender identity decides it; only the CRM facade asks the host for the
  choice. So the blog publish step, which passes no connector id, lands on that fallback
  (cinatra#5121). This is read at the commits the locks pin.

## How the border is enforced

`scripts/ci/core-extension-border-gate.mjs` scans the product code under `src/` and
`packages/` and reports each crossing with its file, its line and the rule it breaks.
Tests (also test helpers and stubs under `tests/` and `__stubs__/`), mocks, fixtures (the
`src/app/design-fixtures` tree included), generated maps and inventories, and type declarations
are outside the scan: a
pack name in a fixture is the fixture doing its job, and a pack name in a generated
map is the materializer crossing. Comments are masked before every scan, so a comment
that names a pack to explain a gap states knowledge without encoding it. The comments are
found by the TypeScript parser (also inside a template's `${ }`, after a regular expression and
between JSX attributes); a `//` inside a string or a template is text, not a comment. The
materialized `extensions/` tree is never walked; it is a pack's own source at a pin. Only the
manifest of each locked package is read there, for the declared type ids and the step kinds the
extensions use, and its flow file `cinatra/oas.json`, for the shape values the flows name (below).

`scripts/ci/core-extension-border-baseline.json` is the shrink-only ledger of the
crossings that stood when the gate landed. Each entry names one file and one detail
and states in one line why it stands; there is no wildcard, and an entry without a
stated reason fails the gate. A crossing outside the ledger fails immediately. A
`pack-shaped-core-domain` entry records the line count of every product file it
holds, so a new file inside it, or a recorded file above its recorded count, fails
too — the ledger may shrink and never grow. `config/skill-packaging-legacy-exceptions.json`
is held to the same rule: every entry it carries today is named in the ledger, so a
newly authored package cannot join it. The ledger is shrink-only as a FILE as well:
where the checkout can produce the ledger committed on the default branch, an entry it
gained, a recorded allowance it raised, or a file it newly recorded fails the gate, so a
crossing cannot be admitted by writing itself into the ledger alongside the code that
needs it. `--write-baseline` obeys the same rule: it lowers a recorded count, drops a
file that is gone and drops a spent entry, but it never raises a count and never writes
in a new file — it prints those instead, so growth stays a violation an author answers
for rather than a number that quietly moves.

A pack's identity is read from the two committed locks, widened two ways. A pack whose
package name carries a role suffix declares its types under the bare stem — the pack
`@cinatra-ai/email-artifacts` owns `@cinatra-ai/email:*` — so the type rule reads the
stem as well as the package name, and a restatement in core is not invisible merely
because the namespace is spelled shorter than the package. And a pack the ledger already
names stays in the universe after it leaves a lock, so a recorded crossing cannot be
silenced by unpinning the pack it names.

A lock row fails the check where the product's loader (`readPinLock` in
`packages/cli/src/cinatra-dev-extensions.mjs`) refuses it at its name step: a row that is "not an
object with a packageName" string; a row with an empty packageName is accepted, as the loader
accepts it, and names no pack (cinatra#5490).

The text reading of `pack-type-id-in-core` (cinatra#5399) reads parsed tokens, not raw
text: the whole value of a string literal in any quote, of a template literal without a
substitution, or of JSX text (trimmed) is a finding when it is an object type id by the
product's canonical grammar under one of these lock-derived namespaces. An id inside a longer
text, an id in a comment, and an id-like value with a `.` or `/` in its local part are not
type ids of this reading. Stated limits: the literal spans of a template with a
substitution, regular expressions and JSON are not read by it.

`pack-type-id-in-core` also reads the object type ids the pinned extensions DECLARE
(cinatra#4531): every `cinatra.artifact.objectTypes[].type` in the manifest of each package
the two locks name, read from the materialized tree. A whole string token of core product
code (a string literal, a template literal without a substitution, JSX text) whose value
equals a declared id is a finding, whatever the package name or namespace of the extension
that declares it. An id whose namespace the lock-derived reading above already covers is left
to that reading, so each place is reported once. The rule also reads the NAMESPACES of the
declared ids: a whole token of the same kinds whose value is an object type id
`@scope/name:local` by the product's canonical grammar (`CLAIMED_OBJECT_TYPE_ID_RE` of
`packages/objects/src/claims.ts`: letters, digits, `_` and `-` in each part) under a namespace in which a pinned extension declares at least one id is
a finding, also when that exact id is not declared (a new or retired id of the extension's
namespace). A namespace no extension declares ids in is not read by it. A locked package
without a readable manifest, or a tree that yields no declared id, fails the gate closed.
Stated limits: JSON, the literal spans of a template with a substitution and regular
expressions are not read for declared ids or namespaces (main holds none in them today).
Like every reading of the gate, these readings skip the folders the walk skips (`build/`,
`coverage/`, `__stubs__/`, `__snapshots__/` and the test folders, wherever they stand), and
like the other literal readings they skip declaration files and the modules named
`fixtures`, `conformance-fixtures` or `testing` and `*.fixture.*`, `*.mock.*`, `vitest.*`,
`vite.config.*` and `playwright.config.*`. No product file stands in them today.

### `pack-slug-in-core`, `pack-slug-in-core-template-span`, `pack-slug-in-core-regex`, `pack-slug-in-core-json`, `pack-slug-in-core-root-json` and `pack-slug-in-core-config-json` (cinatra#4531)

A pack is also named by its unscoped name, its leaf: `@cinatra-ai/openai-connector` is
`openai-connector`. Stage 1 of the rule reads the TypeScript and JavaScript source files of the
product tree (`.ts` `.tsx` `.mts` `.cts` `.js` `.jsx` `.mjs` `.cjs`) with the TypeScript parser and
takes the text of every string token: a `StringLiteral` in any quote (a JSX attribute value such
as `slug="openai-connector"` is one), a template literal without a substitution, and JSX text
trimmed. A declaration file (`.d.ts`, `.d.mts`, `.d.cts`) is not read, and neither is a fixture
or test helper module that stands in a product folder, by the names these modules have in the tree:
`fixtures.<ext>`, `conformance-fixtures.<ext>`, `testing.<ext>` and `test-host-context.<ext>` (`dev-fixtures.ts`, the SDK's
fixture contract, is read). Each text is split on the
characters that separate the parts of a package reference as the product writes and parses it,
and each part is trimmed: `/ ? # = &` of a path or URL; `@` before a version range
(`@cinatra-ai/openai-connector@^0.1.0`, parsed by `packages/extensions/src/required-in-prod.ts`);
`:` before the type of a type id (`@cinatra-ai/<pack>:<type>`, parsed by
`packages/objects/src/claims.ts`); and `,` in a list of package names (parsed by
`src/lib/extension-auto-update.ts`). Whitespace is not a separator. Every part equal to a leaf is a
finding: the whole value `"openai-connector"`, `"/connectors/cinatra-ai/openai-connector/setup"`,
`"?q=openai-connector"`, `"openai-connector/index"`, and the leaf of a scoped name,
`"@cinatra-ai/openai-connector"` or `"@cinatra-ai/openai-connector/register"`, in a string or an
import specifier. One string can so be a finding of two rules, each recorded in its own ledger
entry: a scoped pack name is also a `pack-package-name-branch` finding, and a type id whose
namespace is the full package name is also a `pack-type-id-in-core` finding. Comments, regular
expressions and escapes are the parser's: a comment and a regular expression literal are not
string tokens and are not read by stage 1 (stage 3 reads a regular expression literal, below). A file that does not parse fails the check with its name. The
vocabulary is the leaves of the pack universe above (the two committed locks, plus a pack the
ledger names); the check names no pack itself. A finding's detail is the leaf with its package,
`openai-connector (@cinatra-ai/openai-connector)`, and a repeated leaf in one file carries its
occurrence, as in the other text rules.

So that an ordinary word is never a finding, only a leaf that ends in a canonical kind suffix
is read, the suffixes the naming rule accepts
(`packages/extensions/src/__tests__/naming-conformance.test.ts`): `-agent`, `-assistant`,
`-connector`, `-artifact`, `-artifacts`, `-skill`, `-workflow`.

Stage 2 adds one position: the literal text spans of a template literal WITH a substitution, as
the parser gives them (the head, each middle and the tail, cooked), in an expression, a tagged
template or a template literal type. Its findings are recorded under their own rule id,
`pack-slug-in-core-template-span`, with the same detail and occurrence count: the ledger's base
guard never lets a rule it already ratchets gain an entry, so the wider reading enters as a new rule
seeded once, and the stage 1 entries stay shrink-only. Each span is split and judged as above, with
one difference: a span is a fragment, and its edge next to a substitution may continue into the
substituted value. A part of a span counts only when a separator of the rule or the outer end of
the whole template bounds it on both sides, never a substitution: `` `/api/${id}/openai-connector/run` ``
is a finding, `` `${prefix}openai-connector` `` and `` `openai-connector${suffix}` `` are not (a leaf
joined to a substitution is a stated limit). The tree held no finding of this position when it
landed, so the rule is seeded with no entry.

Stage 3 adds one position: the pattern of a regular expression literal (the parser's
`RegularExpressionLiteral`, the text between the slashes; the flags are not read), in the same
files with the same exclusions. Its findings are recorded under their own rule id,
`pack-slug-in-core-regex`, with the same detail and occurrence count, seeded once by the base guard
as stage 2 was. A backslash directly before a `-` is removed first (`openai\-connector` reads as
`openai-connector`); nothing else is unescaped. A leaf is a finding at each place where it stands as
a whole name: the character before it and the character after it (if any) are not a name
character, that is a Unicode letter or digit (any script, so `é`, `Ω` and `٣` count), `-` or `_`,
where a letter written as a regular expression escape (`\b`, `\s`: one backslash before it) is
syntax, not a name character. `/^\/api\/openai-connector\//`,
`/\bopenai-connector\b/` and `/^@cinatra-ai\/openai-connector$/` are findings;
`/xopenai-connector/`, `/éopenai-connector/` and `/openai-connector-v2/` are not. A `new RegExp("…")` argument is a string
and stays stage 1's. Stated limit: there is no character-class, alternation, group or case-folding
reasoning, so a name split by regular expression syntax (`openai-(connector|agent)`,
`openai[-]connector`) or written in another case under the `i` flag is not found. The tree held no
finding of this position when it landed, so the rule is seeded with no entry.

Stage 4 reads core's own JSON files under its own rule id, `pack-slug-in-core-json`: every `.json`
file in `src/` and `packages/`, with the same directory exclusions (the generated inventories under
`src/lib/authz/__generated__` and `src/lib/object-history/__generated__` and the design fixture
tree are not read) and no test, spec, mock, story or fixture file by name. A file is read with `JSON.parse`; a
`tsconfig*.json` or `jsconfig*.json` with TypeScript's config reader, which accepts comments and
trailing commas as tsc does. Every string value and every object key, at any depth, is split and
judged as stage 1 judges a string. A finding's detail carries the JSON Pointer of the token,
`openai-connector (@cinatra-ai/openai-connector) at /dependencies/@cinatra-ai~1openai-connector (key)`.
A file that does not parse is a finding, `form not read yet (...)`, never skipped. No lockfile
stands in these directories (the extension locks and `pnpm-lock.yaml` are at the repository root).
Stated limits: a number, a boolean, and the earlier copy of a key written twice in one object are
not read. The tree held no finding of this position when it landed, so the rule is seeded with no
entry.

Stage 5 reads core's own JSON files at the repository root under its own rule id,
`pack-slug-in-core-root-json`, with stage 4's reading and name filter: every `.json` file that is a
direct child of the root, from the directory listing at run time, so a new root JSON file is read by
default. Not read, by exact file name: `cinatra-required-extensions.lock.json` and
`cinatra-dev-extensions.lock.json` (their job is to name packs) and `design-select.json` (the
untracked plan the design selection job writes). Not read, by exact JSON Pointer: `package.json`'s
`/cinatra/extensions`, `/cinatra/systemExtensions` and `/cinatra/devExtensions` (the declared pack
lists) and `tsconfig.json`'s `/compilerOptions/paths` (written by
`scripts/config/generate-build-config.mjs`); the rest of both files is read. A root `.json` file with
comments, other than a tsconfig/jsconfig, does not parse and is a finding. The baseline has no remaining
entries for `package.json` after cinatra#5318 and cinatra#5320.

Stage 6 reads core's own JSON files under the root directory `config/`, at any depth, under its own
rule id, `pack-slug-in-core-config-json`, with stage 4's reading, name filter and directory walk.
The set read is the walk at run time minus exact repo-relative paths, so a new JSON file under
`config/` is read by default, and so is a file of an excluded base name in another directory. Not
read, by exact path: `config/build-config.manifest.json`, the hand-kept input of
`scripts/config/generate-build-config.mjs`: its lists name packs for the generator (crossing (2)) and
its comment and annotation fields may name packs; it is read by `pack-slug-in-core-manifest-json`
(cinatra#5360, stage 2, below). It landed with one entry: the embedded skill that
`config/skill-packaging-legacy-exceptions.json` names by its pack.

Outside `src/` and `packages/` (cinatra#5360, stage 1), the rule `pack-identity-outside-product-roots`
runs the same identity readings, unchanged, over the code files at the repository root, the code
files under `migrations/core/` and, through the JSON leaf reading, the JSON files under `docker/` at
any depth except in skipped folders such as `docker/wayflow/tests/`. The migration reading reports
the names of extensions the lock files pin (and the names the recorded list holds); a name no lock
pins (a retired extension) is outside this stage. For example, the retired workflow package that
`migrations/core/core__0051_dashboard-contribution-lineage-and-orphan-sweep.mjs` names is not
reported, and a new cleanup migration that writes the same literal is not reported either.
Measured on the tree of this stage: in the extensions' scope, the names that are no locked pack, no
workspace package and no declared dependency of a core `package.json` occur 3 times under
`migrations/core/`, 0 times in the root code files and under `docker/`, and 16 times in `src/` and
`packages/`. Of the 3 in `migrations/core/`, 2 are core's own reserved identity of the built-in
assistant (`@cinatra-ai/cinatra-assistant`, defined in `packages/agents`), which is no extension, so a
reading of every such name would fail fine work. Names no lock pins are not read, and no rule is built for them (decided on cinatra#5360): the only
such names in core are core's own identities (the built-in assistants and core's type prefixes),
declared data, history kept in one migration and dead strings, and telling them apart from a retired
extension would need a hand-kept list of core's reserved identities in the check, which the border
rules do not allow. Once an extension is pinned in a lock, the existing readings report its name.

Two hand-written manifests (cinatra#5360, stage 2, rule `pack-slug-in-core-manifest-json`). The JSON
leaf reading (the same tokens and leaves as stage 4) reads `config/build-config.manifest.json`, by
exact path, and every `.json` file that is a direct child of `migrations/manifest.d/`. The first is the
hand-written input of `scripts/config/generate-build-config.mjs`, which writes `tsconfig.json`'s
`compilerOptions.paths` and the two package lists of `next.config.ts` from it and fails CI on drift.
Since cinatra#5367 it names no extension package: `scripts/extensions/generate-extension-manifest.mjs`
writes the path alias of every extension specifier its generated maps import (the connector entries
and pages, an agent's renderer component) into `src/lib/generated/artifact-renderer-aliases.json`, and
the build config generator merges them into `tsconfig.json`. The second are the migration ledger fragments, read by
`migrations/manifest-reader.mjs` for the schema-migration gate and the upgrade proof; they are
hand-written, one per migration. Not read, as comments for people that no reader acts on: the
manifest's top-level `//` lines and the `comment` member of an item of a `next*Packages` list (the
generator writes it as a `//` line), and a fragment's `summary`. Every other place is read, a new key
by default. The key differs from stage 4's in one way: an array index is written `[]`, and a repeat of
the same leaf at the same place is numbered `(occurrence n)` in document order, so a line inserted
above a recorded one moves no key; a new line that names a pack adds an occurrence. A file that does
not parse is a finding. It landed with 358 entries, all in the build config manifest: 169 aliases and
169 targets of `tsconfigPaths` and 20 entries of `nextTranspilePackages`; the 11 artifact packs of the
transpile list name cinatra#5318, every other entry cinatra#5367 (the extension entries are generated
from the extension manifests). The fragments hold no finding today. Stated limits: the frozen legacy
ledger `migrations/manifest.json` (the schema-migration gate refuses new entries in it), a
subdirectory or a non-JSON file of `migrations/manifest.d/` (the ledger reader refuses them), a
number or a boolean, a leaf joined to other characters (`quill_rows`), and a pack named inside a
comment place are not read; an object key `[]` and an array index have the same key form. As in every
leaf rule, the package part of a type id (`@scope/<leaf>:x`, split at `:`) is a leaf and is reported;
the declared type id and namespace readings of `pack-type-id-in-core` do not run on these files.
The gates workflow starts the check on a pull request through its path filter, which names
`config/**/*.json`, `migrations/core/**` and `migrations/manifest.d/**`.

YAML (cinatra#5360, stage 3, rule `pack-slug-in-core-yaml`). The leaf reading reads every regular file
named `*.yml` or `*.yaml` directly at the repository root, except `pnpm-lock.yaml`, and every such file
anywhere under `docker/`. No file name is left out, and no folder under `docker/` except a
`node_modules` folder. Today that is `docker-compose.yml`, `docker-compose.dev.yml`,
`docker-compose.exec.yml`, `pnpm-workspace.yaml`, the graphiti and verdaccio configs and the wayflow
clone compose template. `pnpm-lock.yaml` is written by pnpm from `package.json` and
`pnpm-workspace.yaml` (the install runs with `--frozen-lockfile`, which fails on drift); its extension
names follow the root dependencies that stage 5 reads in `package.json`. The gates workflow's pull
request filter lines `*.{yml,yaml}` (root files only) and `docker/**/*.{yml,yaml}` match the same set,
and a test holds both directions. Every document of a file is parsed by the `yaml` package (YAML 1.2, a
root devDependency that the gates job installs) and read on its node tree: each string scalar and each
scalar map key, where it is written. An alias is a reference to a node that is read at its anchor: it
is never expanded, so a name inside an anchored node is reported once, at the anchor's path, and a merge
key `<<` adds no place of its own. A comment (`#` to the end of the line) is no node and is never read.
The key is that of stage 2: an array index is `[]` and a repeat at the same place is an occurrence. A
file the parser reports an error for is a finding. The rule landed with no entry: no YAML file it reads
names a pinned pack today (the compose service names are short names without a kind suffix,
cinatra#5356). `package.json` needs no new reading: stage 5 reads every place of it except the three
declared lists, which the lock tests hold equal to the locks (`cinatra.extensions` is a bijection with
the required lock, `cinatra.systemExtensions` the same set, and every key of `cinatra.devExtensions` is
pinned in one of the two locks, and the dev lock pins nothing else).
Artifact renderers resolve through generated path aliases (cinatra#5318). Stated limits: YAML
outside the root and `docker/` (under `.github/`, where workflows and actions are run by CI and 16
leaves stand in three workflows today, and under `scripts/`) is not read, nor a symbolic link, a
number, a boolean, a leaf joined to other characters or a short name without a kind suffix.

Build and boot text (cinatra#5360, stage 4, rule `pack-slug-in-core-build-text`). The rule reads every
regular file named `Dockerfile`, `Dockerfile.*` (`Dockerfile.` included) or `.dockerignore` directly at
the repository root or anywhere under `docker/`, every regular `*.py` file anywhere under `docker/`, and
the root `Makefile`; no folder under `docker/` is skipped, `node_modules` included. The Python includes
the tests of the wayflow image, which its Dockerfile copies into the image (`COPY tests/ ./tests/`).
These kinds have no parser here, so they are read whole, comments included, and nothing of their syntax
is interpreted; a name in a comment is a finding. (The JSON and YAML rules skip comments because a real
parser drops them.) The names looked for are exactly the package names the two lock files pin,
`cinatra-required-extensions.lock.json` and `cinatra-dev-extensions.lock.json`, which the rule reads
itself (`buildTextLockNames`) from the tree checked: every non-empty `packageName`, as it stands (118
today), with no filter (not by kind suffix, not by workspace package) and nothing added from the
recorded list; a retired package that only a recorded-list key names, and any name no lock pins, is not
looked for. The rule calls none of the check's shared name helpers, because each carries another rule's
filter or addition. The reader fails closed on its own: a missing lock, one that is not valid JSON, one
without a `packages` array, and a row that is not an object with a string `packageName` (both product
loaders refuse such a row) throw an error that names the rule and the lock. (In a full run the check's
pack universe reading runs first and already refuses such a tree.) A finding is an occurrence of one of those names as the lock
declares it, `@<scope>/<name>`, or the same without its leading `@` (`<scope>/<name>`, as in a path
`extensions/<scope>/<name>`), as a literal string whose neighbours on both sides are no letter, digit,
`.`, `_` or `-`; so a shell default `${a-b-agent}`, a subtraction or a longer package name never
matches. The key is the package name, and a repeat in the file is an occurrence, so an inserted line
moves no key. The rule landed with 14 entries, all in the tests of the wayflow image under
`docker/wayflow/tests/`, which name real agent packs as fixtures; each names cinatra#4853, which gives
those fixtures made-up names. One comment in `docker/wayflow/agent_loader.py` that pointed at a file
inside the OpenAI connector's source now names the provider connector's adapter instead. The gates
workflow's path filter names these files. Stated limits, not read: a bare name
without its scope (62 places in these files today, mostly fixture ids in `docker/wayflow/tests/`); the
PHP under `docker/wordpress/` and `docker/drupal/` (plugins and seed content of the development
WordPress and Drupal sites the connectors are tried against, not core's build or boot); shell scripts;
`.env.example` (an example the build does not load); `patches/` (a patch of a third-party package); SQL
migration bodies (the frozen legacy entries 0001 and 0002; every new migration is a module under
`migrations/core/`); code under `scripts/` (measured with the root code reading: 63 findings in 11 of
273 files, most of them the gates' own rule and carve-out data, such as
`scripts/extensions/lib/conformance-rules.mjs` and `scripts/ci/extension-suite-gate.mjs`); YAML under
`.github/` and `scripts/`; names no lock pins (above); and symbolic links.

Reversed connector slugs (cinatra#5364, rule `pack-slug-reversed-in-core`). In the stage 1 positions
(a string literal, a template without a substitution, JSX text), split by the same separators, a part
that equals `connector-<stem>` for a pinned connector `<stem>-connector` is a finding, recorded under
its own rule id. Only the connector kind is read: the reversed forms of the other kinds are ordinary
words of core today (`agent-planner`, `artifact-contract`). A reversed slug in a template span, a
regular expression or JSON is not read.

Core readers of the hand catalog (cinatra#5364, rule `hand-catalog-reader-in-core`). A core module
under `src/` or `packages/`, outside `packages/connectors-catalog` itself, gets one finding
at its first catalog read. The shared filename check skips mocks (`*.mock.*`) and test runner configuration
(`vitest.*`, `vite.config.*`, `playwright.config.*`).

The shared `moduleValueReads` function counts a specifier without its own `type`, a default or
namespace import, `export *`, a side-effect import `import "…"`, `import x = require("…")` and
dynamic `import()`. The rule skips `import type`, `export type`,
`import type x = require("…")`, and braces whose every specifier is `type` (`import { type X }`).
A namespace import used only in type positions counts as a read.

This rule also counts calls to the plain identifier `require`, whatever it is bound to.
Even a local function named `require` that loads nothing counts on purpose when called with
`"@cinatra-ai/connectors-catalog"`. For both `import()` and `require()`, the first argument
must be a string literal or a template without substitutions. The same ownership check as for
imports matches the package name, its subpaths and paths that resolve into the catalog package.

The key `<file>::reads the hand catalog` depends on the file alone. Adding, removing or reordering
reads in a file that still reads the catalog leaves the key unchanged. The message lists the
specifiers in sorted order. The rule flags a re-export only in the re-exporting file.

**Next stage** — The rule skips calls to `createRequire` results under other names or invoked
directly (`createRequire(import.meta.url)("…")`), aliases of `require` and property calls such
as `module.require()` and `require.resolve()`. Computed arguments stay unread.

Not read in this stage (next stages, tracked in the issue): stylesheets, YAML outside the files of
`pack-slug-in-core-yaml` (above),
JSON in root directories other than `src/`, `packages/` and
`config/` (`scripts/`, `migrations/`, `tests/`, `public/`, `.github/`; JSON under `docker/` is read by
`pack-identity-outside-product-roots` and `config/build-config.manifest.json` and
`migrations/manifest.d/` by `pack-slug-in-core-manifest-json`, above),
Markdown and other run-time text files; JSX element and attribute names; a leaf inside a sentence or joined to other characters (`"use <leaf> now"`,
`"<leaf>-v2"`, `"<leaf>.json"`) or to a substitution (`` `${x}<leaf>` ``). Not part of this rule yet: the
role-suffix stem (`blog-content` of `blog-content-skill`) and a tool or table name under a pack's
stem. A set of two or more stems is read by `pack-short-name-set-in-core`, below.

### `pack-short-name-set-in-core` (cinatra#5356, stage 1)

Core also decides by an extension's short name: its package leaf without the kind suffix, `quill`
of `@scope/quill-connector`. The short names come from the pack universe above; the check names no
pack itself. A short name that only artifact packs carry is not read: an artifact names a kind of
content (`text`, `image`), and core may name that kind as a concept of its own.

A short name is also a name an extension declares for itself in its manifest (cinatra#5490). For
every package the two locks pin, the check reads the extension's own `package.json` at
`extensions/<scope>/<name>` (the place the pinned sync writes and the vendor-name rule reads) with
`JSON.parse`, and takes the text of these fields of its `cinatra` block: `slug`,
`llmProvider.provider` (the provider id it registers as) and `widgetStream.agentSlug` (the route
slug of its widget agent, also in a list of `widgetStream` entries). An artifact pack (kind suffix
`-artifact` or `-artifacts`, or `cinatra.kind` `artifact`) is left out, for the reason above. A
pinned package whose manifest cannot be read or parsed fails the check with a message that names it.
One pack may so carry several short names; a set counts the packs that own its names, so a set of
names of one pack is not a finding.
On main today the fields add two names that no package name carries (`drupal-content-editor`,
`wordpress-content-editor`); the other declared values equal a package-derived short name, and no
recorded finding changes.

Stated limits of the manifest reading: a name an extension declares only at run time by its code,
display text (`displayName`, labels, descriptions), keys and ids that name something other than the
extension itself (`providerConfigKey`, `sourceTemplateId`, `roles`, `tools[].name`,
`devCliModules` keys, `vendor.key`), and a skill's name in its `SKILL.md` only are not read.

The skill names an extension declares (cinatra#5512), the string values of `cinatra.capabilities`
(the map from a capability key to the extension's own skill slug; a value that is not a non-empty
string is skipped, as the product's resolver skips it), are read by the same manifest reader for the
rule `pack-skill-name-set-in-core`. They are read from every pinned manifest that declares a
`cinatra.kind`, of any kind, an artifact included, because the product's resolver takes such a manifest
as a provider whenever a caller allows its kind (`allowKinds`, default `skill`); the exclusion of
artifact packs above applies to short names only. It reads the same closed sets as this rule, with the skill names
added, each name with all the packs that own it, and reports a set whose matched names are two or more
and belong to two or more different packs, unless this rule reported the same set with the same
matched names (then the set is already recorded and is not reported twice). It is a rule of its own because a finding of this rule cannot change its key: the
check's base guard refuses a changed key by design. The assistant's skill bundle array in
`src/lib/assistant-runtime/cinatra-assistant-sidecar.ts` is therefore recorded under both rules, and
cinatra#4524 removes both. Next stage: a skill name that exists only as a `SKILL.md` folder under
`skills/`, and the capabilities of manifests installed at run time and not pinned.

What the check reads: the product source files of stage 1 (same files, parser and exclusions). A
closed set whose string members are EXACTLY the short names of two or more different packs is a
finding, once per set, at the line where the set starts. A set is:

- the elements of an array literal, also inside `new Set([...])` and `z.enum([...])`;
- the members of a union type, flattened through parentheses and nested unions (`"a" | ("b" | "c")`
  is one set);
- the `case` labels of one switch;
- the compared strings of one condition. A condition is the outermost expression built from `&&`,
  `||`, `!`, wrappers and parentheses. Its members are the strings of every equality comparison
  (`===`, `==`, `!==`, `!=`) in it, at any depth of `!` and wrappers, so `p === "a" || p === "b"`,
  `!(p === "a") && !(p === "b")` and `!(p === "a" || p === "b")` are the same set. Every operand
  that is not a comparison, `&&`, `||` or `!` is a border: an array or object literal, a call, a
  ternary, an arrow function, a `??`. A border is read exactly as if it stood alone, so
  `enabled && ["a", "b"]` gives the same one finding as `["a", "b"]`, and a second condition inside a
  call argument is a condition of its own;
- the keys of an object literal: a property, a shorthand property (`{ quill }` writes the key
  `quill`), a method, a getter or a setter, named by an identifier, a string, or a bracketed string
  (`["quill"]`).

Every member is read after unwrap: parentheses, `as` (also `as const`), `satisfies`, `<T>` and the
non-null `!` do not change a value, so they do not change the finding. An object or array literal
that is an assignment target (`({ a, b } = x)`, `for ({ a } of list)`) is a pattern, not a set, and
is not read; neither is a destructuring declaration.

A finding's detail is the short names found, sorted, with the position:
`drupal, wordpress (union type)`. A second equal set in the same file carries its occurrence. Such a
set is a list of extensions written into core: the site systems, the LLM providers, the agent
lanes. The rule landed with 100 entries in 65 files, each with the issue that removes it.

Stated limits: a single comparison (`kind === "quill"`), a set with only one short name, a bracketed
key that is not a string (`[key]`, a template with a substitution), comparisons in separate statements (an if/else-if
chain, two `if`s on the same value), a ternary (`p === "a" ? 1 : p === "b" ? 2 : 0`), a call argument
(`list.includes("quill")`), a set built from spreads (`[...base, "quill"]` reads only its own
members), and a short name joined to other text are not read. Two short names in one set are read
also when both are everyday words. Three more set forms are not read, because no place in core holds
two short names in them today (a reading for them waits for a real place): a table built from
conditional spreads (`[...(x ? ["quill"] : []), "brisk"]`, `{ ...(x ? { quill: 1 } : {}), brisk: 2 }`);
an entry-tuple table (`new Map([["quill", a], ["brisk", b]])`, `Object.fromEntries([...])`); and a
tuple type, the keys of an object type literal or interface, and enum members.
`vendor-name-in-sdk-member` reads individual SDK member names separately.

Stage 2 (rule `vendor-short-name-decision-in-core`) reads a SINGLE short name used as a decision key,
where the short name is one of the derived vendor set of `vendor-short-name-in-core-name`
(cinatra#5357: a pinned extension whose own code names an `http:`/`https:` host carrying its short
name). It reads two positions: an equality comparison (`===`, `==`, `!==`, `!=`) of such a string
with an identity value, and a `case` label of such a string in a `switch` over an identity value. An
identity value is an identifier or a plain property chain whose last name ends with `provider`,
`connectorId`, `connectorKey`, `slug`, `vendor` or `packageName` (case ignored). It landed with the
comparisons core held on LLM providers, connector keys and plugin slugs, each recorded with its
removing issue.

Stated limits of stage 2: a short name outside the vendor set is not read (self-hosted systems such as
WordPress and Drupal, Gmail behind `googleapis`), so `connectedApps.includes("gmail")` is not read; a
comparison with any other operand (`selected`, `bound`, `stored`, `modal`, `providerRaw`, a call
result, `event.source`) is not read, nor a call argument (`.includes`, `.has`, `.startsWith`), an
optional chain or a ternary test; the same name used as an install source type (`source.type ===
"github"`) or a host port name is outside the read positions on purpose. A one-name constant
(`const AGENT_ID = "campaign-email-outreach"`) is not a decision position. The branches these limits
leave unread, and the names outside the vendor set, belong to cinatra#5481 (a value that carries an
extension's identity is declared as such).

Next stage: the declared property of cinatra#5481 that marks a value as an extension identity, so the
read positions follow the declaration instead of operand names.

Stage 3 (cinatra#5481, stage 1, rule `vendor-short-name-decision-in-core-screen`) reads the literal
instead of the operand: in a product file whose name ends in `.tsx`, an equality comparison (`===`,
`==`, `!==`, `!=`) of a vendor short name (the same derived set) with ANY other value (a local such as
`selected`, `modal` or `v`, a property, a call result, an optional chain), and a `case` label of such
a string in a `switch` over any expression. No author has to declare or name the value for the place
to be read. A place that stage 2 reports is left to stage 2, so a comparison is reported once. It
landed with the comparisons core's screens held on LLM providers and one connector, each recorded
with its removing issue.

Stated limits of stage 3: `.ts` files are not read, because there core compares the short name
`github` with the source kind of an installed package (`source.type`, `provenance.type`,
`sourceKind`: where a package came from, core's own value), and the literal alone cannot tell that
from a branch on the GitHub extension; `.includes(...)` and other call arguments, element access
(`x["name"]`), object keys and names outside the vendor set are not read either.

Next stage: the same reading in `.ts` files (core's branches on `stored`, `bound`, `providerRaw`, a
call result and `event.source`), once a property of the position separates the install source kind
from an extension identity without a word list. Stage 4 below does this.

Stage 4 (cinatra#5481, stage 2, rule `vendor-short-name-decision-in-core-code`) is the reading of
stage 3 in core product files whose name ends in `.ts` (not `.d.ts`): the same equality comparisons
and `case` labels, the same derived vendor set, and a place that stage 2 reports stays with stage 2.
One position check is added: a comparison whose other side is a TAG operand, and a `switch` over a
tag operand, are not read. A tag operand is an identifier or a chain of property accesses whose last
name is `type` or `kind`, or ends in the camelCase word part `Type` or `Kind` (`source.type`,
`provenance.type`, `sourceType`, `declaredType`, `sourceKind`). Such a comparison reads the variant of
a tagged value of core's own; on main it is the install source kind (`git` among `verdaccio`,
`local` and `bundled`). The check names no vendor and no source kind: the tag is read from the
position alone. It landed with the comparisons core's `.ts` files held on LLM providers and one
connector, each recorded with its removing issue; on main the tag position separates every
comparison with the install source kind and wrongly passes no comparison with a vendor identity.

Stated limits of stage 4: a value of extension identity that is named as a tag
(`connector.type === "<short name>"`, `providerKind`) is not read; that takes a name chosen against
the meaning of the value, so it is a stated limit and not a blocker. `.mts`, `.cts` and JavaScript
files, `.includes(...)` and other call arguments, element access (`x["name"]`), object keys and names
outside the vendor set are not read.

Next stage: `.includes(...)` on an array literal, element access and object keys in `.ts` and `.tsx`
files, and the declared identity property of cinatra#5481. Stage 5 below reads the first two, and the
other source kinds.

Stage 5 (cinatra#5481, stage 3) reads two more forms and the other source kinds.

- The comparisons and `case` labels of stages 3 and 4 are read in every product source kind: a file
  ending in `.jsx` with stage 3 (`vendor-short-name-decision-in-core-screen`, as a screen file), and
  a file ending in `.mts`, `.cts`, `.js`, `.mjs` or `.cjs` with stage 4
  (`vendor-short-name-decision-in-core-code`, with its tag position check). A declaration file is
  not read.
- The rule `vendor-short-name-lookup-in-core` reads a vendor short name (the same derived set) used
  as a lookup key, in a product file of any source kind, at two positions. The first is
  `.includes(<value>)` (also `?.includes`) called on an array literal (after unwrap) that holds such
  a string, one finding per short name. Not read: a call whose argument is a tag operand (the install
  source kind, as in stage 4), and an array that `pack-short-name-set-in-core` reports (two or more
  short names of two or more packs), which stays with that rule so it is recorded once. The second is
  an element access whose key (after unwrap) is such a string (`table["<name>"]`, also `?.[`).

Measured on main when it landed: no `.includes` on an array literal with one vendor short name (the
two such calls hold two, and `pack-short-name-set-in-core` records them), no element access with a
vendor short name key, and no comparison with a vendor short name in the 15 product files of the
other source kinds. The stage records no entry; it keeps an ordinary new branch of these forms out.

Stated limits of stage 5: `.includes` on anything but an array literal (a named list, or
`list.includes("<name>")`), other calls (`.has`, `.indexOf`, `.some`), object keys, and names
outside the vendor set are not read. A tag-named identity value stays a stated limit as in stage 4.

Next stage: object keys. On main 24 object literals hold a vendor short name as a key. The 14 with
two or more short names are recorded by `pack-short-name-set-in-core`. Of the 10 with one, 2 hold
per-vendor data of core (a provider's output schema policy, a connector's secret config fields).
8 do not decide on an extension: a share network's link and icon (3), the install source label
`github` (1) and the host's own `nango` member (4). No position rule found so far separates them
without a word list. Then the declared identity property of cinatra#5481.

Stage 6 (cinatra#5481, stage 4, rule `vendor-short-name-includes-in-core`) reads a vendor short name
(the same derived set) as the argument of `.includes`: in a product file of any source kind, a call
`<receiver>.includes(<name>)` (also `?.includes`) whose first argument (after unwrap) is such a
string or a template without a substitution, whatever the receiver is (a named list, a string, a
call result). Not read: a receiver that is a tag operand (the install source kind, as in stage 4).
It landed with the two places core held on main, each recorded with its removing issue: a core
screen picks one LLM provider's brand icon by testing the assistant handle for its short name.

Stated limits of stage 6: other calls with a short name as the argument (`.has`, `.indexOf`,
`.startsWith`, a lookup function such as `surfaceFor("<name>")`), the type position
(`T["<name>"]`), object keys and names outside the vendor set are not read. A string assembled at
run time is not a literal; that takes a disguise. A tag-named identity value stays a stated limit as
in stage 4.

Next stage, measured on main when stage 6 landed: `.has` with a short name holds one place, the
grant test of the host's own `nango` port, and the type position holds two, the same port's member
type; neither decides on an extension. No `.indexOf` holds a short name. A short name as the
argument of a lookup function (a provider surface or a saved connection by name) is the larger
population. Then object keys, and the declared identity property of cinatra#5481.

Stage 7 (cinatra#5481, stage 5, rule `vendor-short-name-call-in-core`) reads a vendor short name (the
same derived set) in a `.has`, `.indexOf` or `.some` lookup, in a product file of any source kind
(also `?.`), at two positions:

- as the argument of `.has` or `.indexOf` (a string or a template without a substitution, after
  unwrap), whatever the receiver is, a literal list included; not read: a receiver that is a tag
  operand, and a `.has` argument that is one of the host port names the SDK declares
  (`HOST_PORT_NAMES` in `packages/sdk-extensions/src/host-context.ts`, read from that declaration)
  on a receiver that is not a literal list, because that call is a port grant (it tests the granted
  port set, never a literal list);
- in a literal list (an array literal or `new Set([...])` over one) that is the receiver of `.has`,
  `.indexOf` or `.some`; not read: a call whose first argument is a tag operand, and a list that
  `pack-short-name-set-in-core` reports as a closed set.

The two positions are read independently, so one call can cross in both: a short name found in both
positions of one call is one finding, different short names one finding each. A tag operand in one
position skips the reading of the other, as a comparison with a tag is not read.

A short name compared inside a `.some` predicate is a comparison, read by the comparison rules of the
stages before. On the default branch the three forms find one place, the grant test of the host's
own port of that name, which is not a decision on an extension; with the declared port names not
read, the rule records nothing. It guards new code.

The callee, the receiver and the argument are each read after unwrap (parentheses, `as`,
`satisfies`, `!`, the angle-bracket cast), also through `?.` and `.has?.(...)`: `enabled.has!("x")`
and `(enabled.has)("x")` run the same lookup.

Stated limits of stage 7: a short name that is also a declared host port name is not read as the
argument of `.has` on a receiver that is not a literal list; the computed spelling of the method
(`enabled["has"]("<name>")`) is not read, as it is deliberately unusual; a method taken off its
receiver (`set.has.bind(set)`, `Set.prototype.has.call(set, "<name>")`) is not read; a string
assembled at run time (concatenation, a template with a substitution) is not a literal; a tag-named
identity value and names outside the vendor set stay limits as before.

Read since by later rules: a short name handed to any call, the wrapped callee
(`list.includes!("<name>")`) included, by `vendor-name-in-call-argument`; a list, a set or a constant
at the top level of a file with a short name in it, by `vendor-name-in-permitted-value` and
`vendor-name-in-module-constant`; object keys by stage 8 and the type position (`T["<name>"]`) by
stage 9. Next stage: a list, a set or a constant inside a function, and the declared identity
property of cinatra#5481.

Stage 8 (cinatra#5481, stage 6, rule `vendor-short-name-key-in-core`) reads a vendor short name (the
same derived set) as a key of an object literal that is a lookup table, in a product file of any
source kind. A key is a written key: a property, a shorthand, a method, a getter or a setter, named by
an identifier, a string or a bracketed string. The object is a lookup table at one of three positions:

- declared: a type declared on the object (`as T`, `satisfies T`, the angle-bracket cast, or the type
  of the `const` or class property it initializes, also through `Object.freeze(...)`) is a table type,
  `Record<K, V>` or an index signature (also inside `Readonly`, `Partial`, `Required`; every index
  signature of a type literal is read), whose key type admits an extension's identity: `string`, or a type whose name ends like an identity value
  (`provider`, `connectorId`, `connectorKey`, `slug`, `vendor`, `packageName`, case ignored, so
  `LlmProvider`), or a union holding one of these;
- looked up: no table type is declared on the object, it initializes a `const` or class property, and
  the same file reads that declaration by a computed key that is no string and no tag operand
  (`NAME[id]`, for a class property `this.NAME[id]`, also `?.[`). The TypeScript checker resolves the
  receiver to its declaration within the file, so a parameter or local that shadows the name reads
  its own declaration, not the table. A key that is one of the host port names the SDK declares is not read here, because an
  object of port builders is looked up by port name;
- looked up one member deep (cinatra#7325): the same file reads `NAME.inner[id]` or `NAME["inner"][id]`
  by a computed key. `NAME` is a variable without a declared type, and both its initializer and the
  member `inner` are object literals as written. The member has a plain identifier, string or number
  name. The table is called `NAME.inner` in the finding. Here one bare string or number literal is a
  fixed key and every other key is computed, a tag operand too. A plain write and a delete are no
  read. Host port names are not read here either.

Not read: an object that `pack-short-name-set-in-core` reports as a closed set, which stays with that
rule; an object whose declared key type is any other named type, which is core's own vocabulary (on
main a share network's link and icon, and the host port tier keyed by `HostPortName`); an object
without a declared table type that its file does not look up by a computed key (on main the host
context and its port members). The position is read from the code alone; the check names no vendor
and no word.

It landed with the three tables core held on main, each recorded with its removing issue: one LLM
provider's output schema policy and its skill delivery mechanism, and one connector's secret config
fields.

Stated limits of stage 8: an object returned or passed in place under a function's declared return or
parameter type, a table looked up in another file or through an alias, a table without a declared
table type that is a member of another object in any form but the one above (another declared type or
a wrapper on either object, a deeper level, a spread, an imported object, a computed member name, a computed destructuring, a value
assigned after the declaration), a key built at run time (`[QUILL]`, a template with a substitution) and names outside the
vendor set are not read. A table whose key type is named against its meaning takes a disguise.

Stage 9 reads the type position (`T["<name>"]`). Next stage: the declared identity property of
cinatra#5481.

Stage 9 (cinatra#5481, stage 7, rule `vendor-short-name-type-in-core`) reads a vendor short name (the
same derived set) in a type position that picks or names one extension's entry, in a product file of
any source kind. The name is a string literal type (a string or a template without a substitution,
also a member of a union, through parentheses) at one of four positions:

- the index of an indexed access type, `T["<name>"]`;
- the extends type of a conditional type, `P extends "<name>" ? A : B`;
- the second type argument of `Pick`, `Omit`, `Extract` or `Exclude`;
- the declared type of a declaration whose name ends like an identity value (`provider`,
  `connectorId`, `connectorKey`, `slug`, `vendor`, `packageName`, case ignored): a property
  signature, a class property, a parameter, a variable or a type alias, when every member of the
  type other than `null` and `undefined` is a short name (`provider: "<name>"`).

A fifth position (cinatra#7325) is a type argument that is one string, wherever a type argument can
stand: `ConnectionRow<"<name>">`, `Record<"<name>", V>`, `connectionFor<"<name>">()`, `new Row<"<name>">()`,
an `extends` clause or an element of a screen. A union there belongs to `vendor-name-in-type-union`. For an
outside system whose name is an ordinary word, the argument is not read beside a tag of core's own
(`RowOf<RowKind, "<name>">`, also `rows.RowKind` or an imported type) or on a type or call named for one
(`RowOfKind<"<name>">`), unless one of them names a connector or a connection.

In a JavaScript file the types are JSDoc type expressions, read at the same positions: the three picks
anywhere in a JSDoc type, and the identity position on `@param`, `@property`, `@typedef` and on `@type`
over a declaration of one name. A JSDoc comment in a TypeScript file declares no type and is not read.

Not read: a short name that is also a host port name the SDK declares (`ExtensionHostContext["<port>"]`
picks a port of the host's own port set, as in stages 7 and 8); a union that
`pack-short-name-set-in-core` reports as a closed set, which stays with that rule; a short name as one
member of a union anywhere else (a set member, as in core's share networks and install source kinds);
a declaration whose name does not end like an identity value (a tag such as `source: "<name>"`); the
property names of a type literal. The SDK member rule reads those names in SDK packages.
This type-position rule derives the position from the code alone.

It landed with the one place core held on main, recorded with its removing issue: a usage event type
that fixes the provider the knowledge graph service bills against to one LLM provider.

The same stage widens the reading of stage 8, from its review notes: a table type declared through a
name of the same file (`type M = Record<string, V>`, or an interface with an index signature, both
without type parameters), resolved to its own declaration in scope by the TypeScript checker over the
file alone, so an imported name is no same-file table and a local type reads its own declaration; the
key type `PropertyKey`; and an object that is the value of a member of a declared table, read with the
value type of the index signature that matches the member's key kind (a number key the `number`
signature, any other key the `string` one), so the inner table of `Record<string, Record<string, V>>`
is read too. Nothing new on main.

Stated limits of stage 9: a name inside an object or tuple type that is a type argument, the default of a
type parameter, a type predicate (`x is "<name>"`), a mapped type over a literal key, a template literal type with a
substitution, a literal type reached through another type name, a table type name imported from
another file, and names outside the vendor set are not read. An identity value declared under a name that does
not end like one takes a disguise.

Next stage: the declared identity property of cinatra#5481.

### `role-named-after-pack` (cinatra#8164)

Core finds an extension for a duty by a role that the extension claims in `cinatra.roles`. A role that
is made of the words of the package's name names the package again: `agent-maple-notes` for
`maple-notes-agent`. The same holds for the source of a review finding.

Files: the product code of the pack slug rule under `src/` and `packages/`, without tests and generated
files. The packages are those the two extension locks pin.

| Written form | Read |
| --- | --- |
| A string member of a type with the name `KnownAgentRole`, `OptionalExtensionRole`, `CoreFindingSource`, `ReviewFindingSource` or `ReviewLaneSource` | yes |
| The plain string handed over first to `requireAgentRole`, `findAgentRole`, `agentRoleDirSlug`, `requireExtensionRole`, `resolveExtensionRole` or `resolveExtensionRoleArtifactType`, also as a method | yes |
| The plain string handed over second to `restampLaneSource`, also as a method | yes |
| A plain string in the list that a variable holds whose name ends in the word `ROLES` or `SOURCES`, such as `CORE_REPAIRABLE_PRODUCED_ROLES`: `[…]`, `new Set([…])` or `Object.freeze([…])` | yes |
| A plain string in such a list as the value of a property `producedTypes` | yes |
| A plain string as the value of a property `source`, `source: "…"` | yes |
| `source` with a choice or a fallback, `source: given ?? "…"` | no |
| The same functions under another name, given by an import `{ findAgentRole as find }` or by a taken apart object `{ findAgentRole: find }` in the same file, each name in its own scope | yes |
| The same functions under a name given in any other way, such as `const find = findAgentRole` or a renamed export of another file | no |
| The same functions as a method in brackets, `roles["findAgentRole"](…)` | no |
| A template type such as `` `agent-${string}` `` in one of these types | no |
| The same functions with a name, a joined string or a template with a substitution | no |
| The generated role list `src/lib/generated/agent-bindings.ts` | no, it is written from the packages' own claims |
| Any other string, comments and tests | no |

A name in a list, as a source or in a call of `restampLaneSource` is a value. It has the rule id
`role-value-named-after-pack`, because the list of a rule that main has never grows.

Parentheses, `as`, `satisfies`, `<T>` and `!` around the string, the list or the function change nothing.

| Name in core | Package | Reported |
| --- | --- | --- |
| `agent-maple-notes`, every word of the short name, in any order | `maple-notes-agent` | yes |
| `agent-maple-notes-summary`, with further words | `maple-notes-agent` | yes |
| `agent-maple`, a short name of two words and no other word | `maple-agent` | yes |
| `agent-maple-summary`, a short name of two words and a further word | `maple-agent` | no, one ordinary word says too little |
| `maple-notes`, the short name without the word for its kind, in any order, and no other word: as a role, see below | `maple-notes-agent` | yes |
| `maple-notes-summary`, without the kind and with a further word | `maple-notes-agent` | no, the words may be plain ones |
| `maple-draft`, without an earlier word that is the same as the kind | `skill-maple-draft-skill` | no, only the last word is the kind |
| `maple`, one word without the kind | `maple-agent` | no, one ordinary word says too little |
| `skill-maple-draft`: a word that the short name holds twice has to stand once | `skill-maple-draft-skill` | yes |

Each place that stood on main is recorded with the issue that removes it.

A name without the kind is read where core names a role: in the five types, in a call of the first six
functions, in a list whose name ends in `ROLES` and in `producedTypes`. It is not read in a property
`source`, in a list whose name ends in `SOURCES` and in `restampLaneSource`. Such a value often says who
acted or where something came from, and plain words such as `web-research` are right there. The source of
a review finding is a member of one of the types, so it is read there.

The word for the kind is the last word of the short name: `agent`, `assistant`, `connector`, `artifact`,
`artifacts`, `skill` or `workflow`. Two of the package's own words have to be left without it, and
the name has no other word: such words are plain ones too, as `source: "external-mcp-server-use"` in core
shows, which is not named after a package `mcp-server-connector`.

Stated limits: one of the functions as a method in brackets, or under a name given in another way than
above; a name without the kind and with a further word, or of one word. No product code uses the first two
forms. Product code writes `source` with a choice or a fallback only for who acted
(`source: actor.source ?? "route"`), never for a finding.

### `unbounded-port-member` (cinatra#4872)

A host port member that takes a FREE NAME together with an UNTYPED PAYLOAD, the shape
`run(name: string, input: unknown)`, is a generic tunnel to any core behaviour. The rule
reads the type checker's resolved types, never how a type is written. A call signature has
the shape when one ordinary parameter is a free name and another ordinary parameter is untyped.
A free name is plain `string` (an optional `string | undefined`, `string & {}` and a type parameter
constrained to `string` count; a union of string literals does not) or an untyped parameter, which
is wider. Untyped is `any` or `unknown` (a union holding `unknown`, an unconstrained type parameter
and an implicit `any` count). So `run(a: unknown, b: unknown)` is reported, and a member with one
untyped parameter and no other free or untyped parameter, such as `emit(event: unknown)`, passes. Every overload is its own signature.

A finding is keyed `<context property>.<member>` (a member of an object member adds `.<sub>`):
the grant-visible port name the product itself uses (`HOST_PORT_NAMES`, `requestedHostPorts`),
for example `jobs.enqueue`. No type name is in a key and nothing is deduplicated: every context
property is walked on its own, so the same port type on two properties is two findings and two
ledger entries. A union context is walked per constituent; findings merge only when file and key
are string-equal. The anchor is the only place the rule names anything: the module
`packages/sdk-extensions/src/register.ts`, its export `ExtensionServerEntry`, the `register`
member, and the first parameter of its call signatures (the context). The program uses the
product's `tsconfig.json`. An unresolved type, a missing anchor, an untyped context and a context
written as a rest parameter ("the registration context is variadic; the border check cannot read
it") fail the check with a plain line.

A port member that needs a reported form is recorded with its reason.

Stated limits. Rest parameters are not read: a free name or an untyped payload passed through a
rest parameter (`...args`) is not found by this rule. A member typed `any` or `Function`, a name written as a template literal
(`` `job:${string}` ``) and an index signature are not this rule's business. A payload typed
`object`, `{}` or `Record<string, unknown>` is not untyped. Ports are read three levels deep (context
property, member, member of an object member); a port returned by a method, held in an array or
a `Map`, or found through an index signature on the context is not walked, and members declared in
the TypeScript library are skipped. The rule cannot tell a tunnel from a key-value store: `set<T>(key:
string, value: T)` is reported and recorded in the ledger. Hiding a tunnel on purpose behind
such a form is not blocked by this check.

### `unbounded-host-service-member` and `unbounded-injected-service-member` (cinatra#7329)

An extension receives host services through its capabilities. A member such as
`run(name: string, input: unknown): void` lets the caller choose both the operation
and its input. The rule reads the following syntax with the TypeScript parser.

- Product files under `packages/sdk-extensions/src` pass through `walkProductFiles`
  and `parseLiteralRuleFile`. Test files, test helpers and fixtures are never read. A parse error
  fails the check.
- In `host-connector-services-contract.ts`, the rule selects every top-level interface
  and object or function type alias with a named `export` on the declaration. The file
  must exist and contain a selected type. Elsewhere the declaration's own name must
  also match `/^Host.*Service$/` for `unbounded-host-service-member` to apply.
- For wired services, the rule uses `unbounded-injected-service-member`.
  If both rules select a type, only `unbounded-host-service-member` reports it.
- In an interface or object type literal, the rule reads direct method signatures
  (including optional methods and each overload separately), properties written
  with function types, and call signatures. Member names can be identifiers or
  string literals. A function type alias supplies its own signature.
- Both rules also read members one level inside a property written as an object
  type literal. The property can be optional and the literal can appear in a
  union with `null` or `undefined`. The key includes the property name, as in
  `HostQuillService.ink: run ( name : string , input : unknown ) : void`.
- Two different ordinary parameters in one signature must pair a plain `string`
  with `any`, `unknown`, or the plain name of a type parameter declared by that
  signature without `extends`. Parentheses around types are ignored throughout.
- The key holds the type's name and the whole written member, token by token, without
  comments and line breaks: `HostQuillService: run ( name : string , input : unknown ) : void`.
  A recorded entry covers that text only. Another overload, or a recorded signature that
  changes, is a new finding, and the old entry is then stale.

The rule finds a wired service only through a top-level `export function set…`
declaration whose name matches `/^set[A-Z]/`. For each parameter and each part
of a union written in it, the rule reads a function type written in place or a
plain name without type arguments. The name must refer to a top-level interface,
object type literal or function type declared in the same file, even a private one.
A type parameter of the function itself selects nothing.

#### `unbounded-host-service-object-member` (cinatra#7627)

For the host and wired signatures selected above, this rule asks the TypeScript
checker for the direct properties of each ordinary parameter. One union
alternative must contain both a plain `string` and an untyped value (`any`,
`unknown`, or an unconstrained type parameter declared by the signature).
The checker's program holds the SDK's source files, every declaration file (`.d.ts`,
`.d.mts`, `.d.cts`) that `tsconfig.json` lists, and what these files import. A member or a
type that a file outside this program adds with `declare module` or `declare global` is not
seen.
The checker follows constraints for object parameters, ignores `null` and
`undefined`, and compares type parameters by identity. A type that the rule reads and
the checker cannot resolve fails the check.

| Scope | Read | Not read |
|---|---|---|
| Object parameter | Literal, interface or alias of the same or another SDK file, optional union with `null`, intersection, the method's own type parameter passed as a type argument, wired service parameter | Nested properties, a pair split across union alternatives or between two parameters of a declared member, properties that a TypeScript library or an external package declares, arrays and tuples |
| Returned service | Literal, imported interface, one layer of `Promise`, function type, member with an object parameter | A class; a service returned by a returned member; a member that a mapped type computes; a member with more than one declaration; a member for which the checker does not keep the declaration's own symbol |

For each returned alternative, and each part of a returned intersection on its
own, the rule checks every call signature of the value and its direct
repository properties. A property is read only when one declaration makes it and the
property is that declaration's own symbol. The checker does not always keep that symbol: a
generic type given type arguments gets a new one for each named member, and so can an
interface that uses `this` or extends another type. Those members are not read. The pair can also
occupy two different ordinary parameters of a returned member. The returning signature's own unconstrained type parameters count here
too. Two places with the same key, such as the same method in two alternatives of one
returned union, are one record: a second one beside a recorded one passes.

The primary key uses the written member as above. A returned key uses
`<file of the returning member>::<name>: <returning member> => <declaring type>: <returned declaration>`
with both members written token by token. The returned declaration is the one
that stands in the returned type: a member that borrows its type, such as
`write: Ops["run"]`, is recorded under its own name. Each returning overload,
declaring type and file has its own key. The finding's file and line point to
the returned property, method or bare call signature.

#### Limits

Every other form passes without a word.

- A setter written as an arrow or a function expression, named in an export list,
  exported under another name or exported from another file.
- A setter parameter type that is imported, has type arguments, names a class, or is
  an alias of another name, a union or an intersection.
- An inline object type, an array or another composed setter parameter type.
- A free name and an untyped value in the parameters of an exported SDK function
  itself, such as `setExtensionConnectorConfig`. The rule reads service types,
  not the functions that wire them.

#### Next stage

A service with the same shape written in any of these forms passes today.

- A declaration in a `.d.ts` file.
- A private type, export list such as `export { X }`, or `export default interface`
  that no `set…` function takes.
- A service selected only by a re-export, a class, a type inside a namespace, or an ambient module.
- A contract an extension binds for itself, such as its own configuration store.
- An object member two levels down or typed by a name.
- A returned member that a mapped type or a generic type argument computes, such
  as a member of a `Record`, and a returned member with more than one
  declaration, such as an overloaded method.
- A returned member for which the type checker does not keep its declaration's own symbol, such
  as a named member of a generic type given type arguments, or some members of an interface that
  uses `this` or extends another type.
- An inherited member of a host or wired service.
- A library property that a mapped type makes without its declaration is not traced to its
  origin: it counts as the repository's own.
- A returned class, a second level of returned services, nested properties,
  members from external packages, or array and tuple element types.
- A member with a computed name, such as `["run"]`, or a numeric name.
- An index signature, a construct signature or an accessor.
- A rest parameter or a `this` parameter.
- A function property written as a union
  with `undefined` or `null`, a generic service whose default type argument is a function
  type, a value typed by the service's own type parameter, or a property typed by
  a named function type.
- For the two syntax rules, a name or value written as an alias, a union
  with `undefined`, a bounded type parameter, `object` or an omitted type.

A record covers the written signature. Changes inside a named type alone
leave that signature's key unchanged.

A later stage that moves the two syntax rules to the type checker must apply a
default type argument holding such a function when the caller omits it. No test
file or test declaration may reach the program that judges product code.

### `port-shape` (cinatra#4932, stage 1)

The context that `register(ctx)` hands to an extension, and each host port on it, is a CLOSED
SHAPE that the border check can read. The rule reads the type checker's resolved types only, never
how a type is written, and shares the program and the anchor of `unbounded-port-member`.

What stage 1 reads: the context (the first parameter of each call signature of
`ExtensionServerEntry.register`) and each property of the context whose resolved type holds an
object (a port). A property of plain data (a string, a number, a boolean, a union of literals, or
an array or tuple whose every element is plain data, such as `readonly string[]`) is no port and is
not read. After `null` and `undefined` are removed, the context and each port must be:

- a single object type, not a union;
- without an index signature;
- not callable and not constructable;
- made of members that are declared in the SDK package: the directory of the nearest
  `package.json` above the contract file, outside any `node_modules`. The TypeScript library is
  outside.

The forms:

- Refused: an index signature, a union, a callable or constructable subtype, and an inherited member
  whose base is declared outside the SDK package.
- Refused as an untyped port: a context property that is or holds `any`, `unknown` or the bare
  `object` type after `null` and `undefined` are removed (`jobs: any`, `jobs?: unknown`,
  `jobs: JobsPort & any`, `jobs: object`, `jobs: unknown[]`), also when the context is a type
  parameter read through its default. A type parameter without a constraint is untyped. `never` and
  an empty object type stay as they are.
- Refused as a list that holds an object: an array or tuple with an element that holds an object,
  also an array of a closed port type. A port is a named property of the context, never a list item,
  and an array has a number index signature and members from the TypeScript library.
- The same as the type written in place: a named function alias, a namespace name and an inline
  import type. They resolve to that type, so they are judged as that type.
- Accepted: an alias that only adds `null` or `undefined`, and an inherited member whose base is
  declared in the SDK package.

A finding is keyed by the grant name of the port (for example `jobs`), or `(context)` for the
context itself. One finding names every form of its port. On main the rule has no finding, and the
ledger holds no entry of it.

Stated limits. A member without a declaration (made by a mapped type such as `Record<"a", …>`) is
not judged by place. A private or protected member is not part of the surface. A context or port
whose type is a type parameter is read through its default or constraint. Hiding an open shape on
purpose behind a form the checker resolves differently is not blocked by this check.

Next stage: the parameter and return types of each member, and a member that is itself an object.
That reading has two findings today in the `objects` port (`registerType` and `resolveType` take or
return `HostObjectTypeDescriptor`, which has an index signature), and it overlaps
`unbounded-port-member` (cinatra#4872), so the two rules must first divide the cases.

### `single-package-declaration-reader` (cinatra#4873, stage 1)

A host reader of declarations takes them from the registry or from the manifests it iterates. A
module of core that value-imports one workspace package's per-primitive declaration array serves
that one package's domain. Stage 1 of the rule reads every product source file of the scan above
(a declaration file `.d.ts`, `.d.mts`, `.d.cts` imports nothing at run time and is not read, and
neither is a fixture or test helper module that stands in a product folder, by the names these
modules have in the tree, as for `pack-slug-in-core`: `fixtures.<ext>`, `conformance-fixtures.<ext>`
and `testing.<ext>`; `dev-fixtures.ts`, the SDK's fixture contract, is read) with
the TypeScript parser and takes each static import declaration with named imports,
`import { X } from "<specifier>"` and `import { X as Y } from "<specifier>"`. A named import is a
finding when the imported name (not the local name) ends with `PrimitiveMetadata`, the import is
not type-only (neither `import type { … }` nor an inline `type X`), and the package of the
specifier is not the package of the importing file. An import inside the declaring package is the
registering side and is allowed.

The package of a file is the directory `packages/<dir>` that holds it, or `src/` for the
application. The package of a specifier is decided from facts the tree states: a relative specifier
is resolved against the importing file and the package of the resolved path counts (so it stays
in the file's own package unless the path leaves it); a specifier that a path alias of the root
`tsconfig.json` matches is resolved through the alias's first target, an exact pattern before the
wildcard pattern with the longest prefix, as the compiler matches them (`@/x` is `src/`); a bare
specifier whose package name is a workspace package (the `name` of a `packages/<dir>/package.json`)
is that package; any other bare specifier is a package of its own. The rule names no package and no
primitive. A finding's detail is the imported name with the declaring package,
`xPrimitiveMetadata (@cinatra-ai/x)` (a workspace package's name, `src/`, or the bare package
name), and a repeated name in one file carries its occurrence. A file that does not parse fails the
check with its name. On the day the rule landed it had no finding, so its ledger holds no entry.

Not read in this stage (next stages, tracked in the issue): a re-export
(`export { xPrimitiveMetadata } from "…"`), a namespace import used by member access
(`import * as m` then `m.xPrimitiveMetadata`), a default import, a dynamic `import()`, `require`,
and an array re-exported under a name that does not end with `PrimitiveMetadata`. A reader that hides the import on
purpose behind one of these forms is not blocked by this stage.

### `unused-step-kind`

Every static key in the step-screen tables read by `pack-step-kind-in-core` must match
a `cinatra.fieldRenderers[].kind` string in a package manifest pinned by either the required
or development lock. The gate reads both sets of manifests from `extensions/` and fails closed
if a pinned manifest is unreadable. Direct registrations, bare aliases, flow references and
runtime installations do not count. The ledger tracks each occurrence by file and kind.
It has one entry (cinatra#5849): `wayflow-setup-form`, which agents installed at runtime
declare to identify setup forms.

### `single-family-step-kind-in-core` (cinatra#5364, stage 1)

`pack-step-kind-in-core` finds a step-screen kind whose name carries a pack's words. Some kinds
exist for one extension family but carry no such word (`list-picker`). This rule finds them
from what the pinned extensions declare, not from the name.

What the check reads: the entries of every step-screen kind table in core (the same tables as
`pack-step-kind-in-core`), and the manifest of each package the two locks name, read from the
materialized tree:

- the users of a kind: each package whose `cinatra.fieldRenderers` holds a binding of that kind,
  plus the packages that binding's `id` (`<package>:<local>`) and `declaredBy` name;
- the references of a package: each pinned package that a string of its `cinatra` block (a key or
  a value, at any depth) or a key of its dependency maps names, as the whole name or as the head of
  `<name>:<x>` or `<name>/<x>`.

The family of a kind is its users and every package that reaches a user through references. A
kind is a finding when one package of that family reaches every other member: one extension and
what it is built from. A kind that two unrelated extensions use is shared and passes; so does a
shared extension's kind that two unrelated families build on (the context selector). A kind that
the word rule already finds is reported there only. The key is the file and the kind: the crossing
is the kind in core's table. The finding's message names the kind's users, but they are not part of
the key, so a user that leaves the kind (unpinned, or no longer binding it) is a normal shrink with
no new key. A kind with no single-family user left is stale; a user that joins the same family is
the same entry, and a user from an unrelated family makes the kind shared, so its entry goes stale
and is removed. The rule landed with seven
entries, each naming the issue that removes it. A locked package without a readable manifest
fails the gate closed.

Stated limits: a kind that no pinned extension uses is not read by this rule (an older pack
version installed at run time may still use it); `unused-step-kind` covers it. A family is
seen only through what the manifests name, so two packages of one family that never name each
other count as unrelated.

Next stage: kinds registered outside a kind table (the direct registrations of builder ids in
the same module), and the renderer ids of the gate submit's special cases.

### `pack-named-core-tool` (cinatra#5354, stage 1)

Core does not register a tool for one extension family under that family's name. The tools of
one family belong to that family: it declares them, and the product reaches them through the
generic roads.

What the check reads. The candidates are the rows of the authz inventory
(`src/lib/authz/__generated__/inventory.json`) that are on the `mcp` road and whose file is not under
`extensions/`. `scripts/build-authz-inventory.mjs` writes that file, and a test that runs the builder
with `--check` keeps the file equal to the builder's reading at every merged head. The builder finds
these rows by matching text, so a row is only a candidate. It counts only when the file, parsed with
the TypeScript parser, holds a call of exactly this shape, with that name:

- The call has no `?.` and no type arguments.
- Its callee is a property access `.registerTool` with no `?.`.
- The object of that access is an identifier, or a chain of property accesses with no `?.` that
  ends in an identifier or `this`. The object's last name ends with `server` (`server`,
  `this.server`, `app.mcpserver`).
- The first argument is the tool name, written as a string literal or as a template without a
  substitution.

This shape is part of what the builder's first pattern (`server\s*\.\s*registerTool\s*\(`) matches
as text. A comment, a string or a template is not a call, so registration-looking text there never
counts. A tool name is a finding when it STARTS with two or more leading words of the name of one
package that the two locks pin now, joined by `_` (`packNameTokens`;
`@example-org/quill-ledger-agent` gives `quill_ledger` and `quill_ledger_agent`): the name is that
run, or the run followed by `_`. A package that only an older ledger entry still names, and that no
lock pins, is not used (the other rules keep such packages; this one does not). One finding per tool
name and file; the detail is the tool name. Every row's file is checked before any name is matched:
a row on a file that is not in the tree fails the check, because the inventory test keeps every row
on a file of the tree. A missing inventory, or one with no core row, fails the check too.

On the day the rule landed it had no finding on main, so its list holds no entry. The six tools
the first measurement named (four email tools in `packages/agents/src/mcp/schemas.ts`, two blog tools
in `src/lib/blog/mcp/registry.ts`) are keys of `*TOOL_META*` tables, a form this stage does not read.
A finding of this rule is reported even when `pack-named-passthrough` reports an admission of the
same name in the same file: the two rules read different places (a registration call here, an
admission set there), and each records its own.

Tool-name sets (cinatra#5364, rule `pack-named-tool-name-set`). `pack-named-passthrough` reads the
sets `const <NAME>TOOLS = new Set([...])` (also `...Tools`). The same reading, with the same word
rule (a run of two or more leading words of a package's name, anywhere at `_` borders), now also
reads a set whose name ends in `TOOL_NAMES` or `ToolNames` (core's `HIDDEN_TOOL_NAMES`), and records its findings under its own rule id. The set is read with the
TypeScript parser: a variable declaration with such a name whose value, through parentheses, `as`,
`as const`, `satisfies` and `!`, is an array literal or `new Set(...)` (type arguments allowed) of an
array literal, in any layout and with trailing commas. Core's plain-array lists are read the same
way: `RUN_START_TOOL_NAMES` in `packages/chat/src/run-start-tool-names.ts` and
`src/lib/lifecycle/lifecycle-run-outbox.ts`, `LIFECYCLE_SLOT_TOOL_NAMES` in
`packages/chat/src/assistant-parts.ts` and `RESERVED_HOST_TOOL_NAMES` in `src/lib/mcp-server.ts`;
their names are core's own (`agent_run`, `agent_named_start`, `system_screen_lookup`), so they have no
finding. Its names are the elements that are a string literal, a
template without a substitution, or an identifier bound only to a `const` of one such string. Text
in a string or a comment is never a declaration. Not read: spreads and other elements,
`Object.freeze([...])` under such a name (core has none), and names added later with `.add` or
`.push`. Other `*NAMES` sets (host names, header names, folder names) are not tool-name sets and are
not read. A name in such a set is
a finding also when nobody registers it; its entry says so.

Stated limits.

- The builder's `mcp` road reads only `.ts` and `.tsx` files and skips test files and test folders,
  so only those files have rows. Its `register_ctx` road (`ctx.mcp.registerTool({ name })` in
  `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.mjs` and `.cjs` files) is not read by this rule; core has no
  such row today.
- Any other form of registration is not read. Some of these forms still get an inventory row,
  because the builder matches text: for example `this?.server.registerTool(...)`,
  `getApp().server.registerTool(...)`, `list[i].server.registerTool(...)`,
  `(app as App).server.registerTool(...)`, `app!.server.registerTool(...)`, and a name written with
  an assertion (`server.registerTool("x" as const, ...)`). A tool name held in a variable is not read
  either (for example the tools the host derives from published agents, read from the database).
- A tool in a file that has no inventory row is not read: the inventory decides the registration
  sites.
- A name that holds a package's words only later (`invoice_quill_ledger_send`) and a name that starts
  with a single word (`quill_send`, a connector's vendor word included) are not read. So a
  generic-looking tool name used by one family is not read.
- The package words come from the locks. A newly pinned package whose first two words equal the
  start of a tool core already registers makes that tool a finding in the pull request that pins the
  package.
- Shape values (one of the two that core accepts today has no package run) and the three
  `@cinatra-ai/campaigns:*` type ids are not read.
- A set of tool names under another name, or in another form than `new Set([...])` (an array, a
  record, a `switch`), is not read.

Next stage.

- The keys of `*TOOL_META*` tables: read by `pack-named-core-tool-table` (below).
- The `register_ctx` road.
- Type ids in a namespace that no extension declares, and shape values. They need a property that
  does not fail when a generic name gets its first user. None is known yet. (Shape values that an
  extension's flow names are read by `pack-flow-shape-in-core`, below.)

### `pack-flow-shape-in-core` (cinatra#5354)

A flow step can ask the passthrough route to shape its input or its result with a named shape
(`_shape`, `result_shape`). A shape that exists for one extension family is that family's knowledge;
core compares the name to run family code. This rule finds such a name in core from what the pinned
flows name, not from a list.

What the check reads.

- The extensions' side: for each package the two locks name, its manifest
  (`extensions/<scope without @>/<name>/package.json`) and, when the package has one, its flow file
  `cinatra/oas.json` beside it (the file the product loads an agent's flow from). The flow file of any
  pinned package that has one is read, whatever its kind; an agent must have one (below). The flow is
  read with `JSON.parse`; its passthrough
  steps are read by the check's own step reader (`collectPassthroughSteps` in
  `scripts/ci/lib/passthrough-steps.mjs`): the nodes the product's own traversal reaches
  (`walkFlowComponents` of `packages/extensions/check/src/agent-flow.mjs`, mirrored:
  `$referenced_components`, a node's `subflow`, a ParallelFlowNode's `subflows`); a node's payload
  (`data`, `metadata`, `inputs`, `outputs`) is not entered. Of these, an `ApiNode` is a step when its
  `url` is exactly `{{CINATRA_BASE_URL}}/api/agents/passthrough`, the one form the product counts as
  the host's route (`checkPublishingCallRoutes` of `packages/agents/src/oas-compiler.ts`); another
  origin, a relative path, a trailing slash, a query or another case is a call WayFlow makes itself.
  Its `data` is an object or a string that parses to one, as the product reads it. The shape values are the string values of `data.input._shape` and `data.result_shape`.
- The users of a value are the packages whose flows name it. The family test is the one of
  `single-family-step-kind-in-core` (the users and every package that reaches one through its
  manifest's references; one family when one member reaches every other). Only values of one family
  are read.
- Core's side: the files the other literal rules read (product code under `src/` and `packages/`,
  the same walk and exclusions), parsed with the TypeScript parser. A whole string token (a string
  literal, a template without a substitution, JSX text) whose value equals such a value is a finding.
  No condition on where the literal stands: on main the two values match only the two shape
  comparisons in `src/app/api/agents/passthrough/route.ts`, nothing else.

The key is the file and the value (a repeat in one file carries its ordinal); the users are named in
the message only, so a user that leaves is a shrink with no new key. The rule landed with two entries,
`email_outreach_context_setup` (only the email outreach agent's flow names it) and
`test_delivery_send` (only the email test delivery agent's flow names it), both in the route;
cinatra#4513 removed both once no pinned flow named them.

Fails closed, with the file and the node: a flow file that does not parse, a shape field that is
present but is not a non-empty string or holds a template (`{{`), and a package of `cinatra.kind`
`agent` without a flow file. A locked package without a readable manifest fails as well. A package of another kind without a flow file
names no shape.

Stated limits.

- A shape built from pieces (a concatenation, a template with a substitution) is not read, in core
  or in a flow.
- A comparison in a file outside the scan (tests, fixtures, generated maps, declaration files,
  `scripts/`) is not read.
- A step whose `data` is text that is not a JSON object before WayFlow renders its templates can name
  a shape only after rendering; it is skipped, not failed, so fine work is not refused.
- A value that only prompt text names (a model step's `data.system`) or that only a shape field of
  another name carries is not read; a value that no pinned flow names is not read.
- A value that is a common word would match unrelated literals: the rule then needs a position
  condition (a literal compared with or assigned to a `_shape`, `result_shape` or `shape` property).
  No such value stands in a pinned flow today.

Next stage.

- The keys of the tool tables in `packages/agents/src/mcp/schemas.ts`: read by
  `pack-named-core-tool-table` (below).
- A shape value that core writes as an unquoted object key (`{ email_outreach_context_setup: f }`) or
  as a member name (`shapers.email_outreach_context_setup`): these are identifiers, not string tokens,
  and are not read yet.
- The three campaign type ids that only prompt text names (`@cinatra-ai/campaigns:recipients`,
  `:email-draft-bundle`, `:email-followup-bundle`): they have no exact reading on the extensions' side.

### `single-family-field-name-in-core`

The gate collects field names from the components of a pinned flow (the flow itself, its
`$referenced_components`, subflows and inline nodes), by position and never by a key name
found somewhere:

| Position | Read |
|---|---|
| Title of an entry of `inputs` or `outputs` | yes |
| `properties.<field>` and `items` of such an entry, of its `json_schema` and of its `schema` | yes |
| The same in `metadata.cinatra.inputMessageSchema` | yes |
| `properties.<field>` and `items` at any depth below these | yes |
| Any other schema keyword (`additionalProperties`, `allOf`, `$defs`, and so on) | no |
| A map called `properties` anywhere else in the file | no |

Components are found by the compiler's walk (`forEachNestedObject`): the gate
imports the key list `NESTING_KEYS` from
`packages/extensions/check/src/agent-flow.mjs`, as the compiler does, and enters each listed key, through lists of any nesting, and each entry of
`$referenced_components`. A key added to that list is read without a gate change.
A step's payload is not entered.

It skips names containing `{{` and keeps names declared by exactly one
family under the step-kind rule's dependency test.

One TypeScript program over the project as `tsconfig.json` defines it checks seven files. Under `packages/agents/src/` these are
`hitl-gate-submit.ts`, `review-task-actions.ts`, `run-resume-under-claim.ts`,
`wayflow-user-response-envelope.ts` and `mcp/resume-message.ts`. Under `src/app/api/`
they are `agents/passthrough/route.ts` and `lifecycle-views/decide/route.ts`.
A malformed flow, an agent without a flow, a missing checked file or an unresolved
import in a checked file fails the check.

The gate reads dotted and optional property access except an access that the compiler
classifies as a write only, and the operand of `delete`. It also reads identifier keys in top-level object bindings
of variables (also `for of` variables) and parameters, including renamed bindings and
excluding rest elements.
It asks TypeScript for the symbol at the property name or, for bindings, the property
on the non-nullable type of the pattern. The symbol needs at least one declaration.
Only members of type literals inside the receiver, the binding initializer or the list
of a `for of` are excluded. Reads from `any`, `unknown` or an index signature alone fail.

Here `ink` belongs to one family, `x` is `any`, `raw` is `unknown` and `bag` has only a
string index signature. `Note` declares `ink: number`, `note` is a `Note` and `maybe` is
a nullable `Note`.

| Form | Refused example | Accepted example |
|---|---|---|
| Property access | `bag.ink` | `note.ink` |
| Optional access | `x?.ink` | `maybe?.ink` |
| Compound assignment | `x.ink += 1` | `note.ink += 1` |
| Increment | `++x.ink` | `note.ink--` |
| Plain write | None | `bag.ink = 1` |
| Delete | None | `delete x.ink` |
| Inline receiver type | `(raw as { ink: number }).ink` | `(raw as Note).ink` |
| Variable binding | `const { ink } = x` | `const { ink } = note` |
| Parameter binding | `function f({ ink: n }: any) {}` | `function g({ ink: n }: Note) {}` |
| Initializer type | `const { ink } = raw as { ink: number }` | `const { ink } = raw as Note` |
| `for of` binding | `for (const { ink } of rows) {}` | `for (const { ink } of notes) {}` |
| `for of` list type | `for (const { ink } of raw as { ink: number }[]) {}` | `for (const { ink } of raw as Note[]) {}` |
| Parenthesized write | None | `(bag.ink) = 1` |
| Parenthesized delete | None | `delete (bag.ink)` |
| Inline method type | `(raw as { ink(): number }).ink()` | `(raw as Writer).ink()` |
| `for of` target | None | `for (bag.ink of rows) {}` |
| `for in` target | None | `for (bag.ink in x) {}` |
| Array pattern target | None | `[bag.ink] = rows` |
| Object pattern target | None | `({ key: bag.ink } = x)` |
| Pattern target with default | None | `[bag.ink = 1] = rows` |
| Type wrapped write | `(bag.ink as any) = 1` | None |
| Non-null write | `bag.ink! = 1` | None |
| Rest target | `[...bag.ink] = rows` | None |

In the same files the gate reads a string whose whole text is such a name, in quotes or in
backticks without a placeholder. There are two questions.

Where the string is a key of a value, the question is the one above: is that property declared
anywhere else than in an inline type at the read itself? For `in` on a union, one member that
declares it is enough. In every other position of the table the question is whether a literal
type names the string at that place: the type the compiler expects there or, for a comparison
and a `case`, the type of the other side. A name of the platform's own protocol has such a type
and passes. The cure for a refused platform name is that type.

The string is read directly in the position or through parentheses, a type wrapper, a branch of
a conditional and an operand of `??`, `||` or `&&`. In the table `name` is a `string`, `part` is
a nullable `Part`, `Part` is `"ink" | "lid"`, `own` takes a `string` and `pick` takes a `Part`.

| Position of the string | Refused example | Accepted example |
|---|---|---|
| Element access | `bag["ink"]` | `note["ink"]` |
| Optional element access | `x?.["ink"]` | `maybe?.["ink"]` |
| Compound assignment to an element | `x["ink"] += 1` | `note["ink"] += 1` |
| Plain write to an element | None | `bag["ink"] = 1` |
| Delete of an element | None | `delete bag["ink"]` |
| Inline type under an element access | `(x as { ink: number })["ink"]` | `(x as Note)["ink"]` |
| `in` | `"ink" in bag` | `"ink" in note` |
| `in` on a union | `"ink" in (x as { ink: number } \| { lid: number })` | `"ink" in either`, one member is `Note` |
| Quoted key of a binding | `const { "ink": n } = x` | `const { "ink": n } = note` |
| Call argument | `own("ink")` | `pick("ink")` |
| Argument of a generic call | `free("ink")` with `K extends string` | `keyed("ink")` with `K extends keyof Note` |
| List element | `["ink", "lid"]` | `["ink", "lid"] satisfies Part[]` |
| List element of a set | `new Set(["ink"])` | `new Set<Part>(["ink"])` |
| List under a const assertion | `["ink"] as const` | `["ink"] as const satisfies readonly Part[]` |
| Initializer of a variable | `const field = "ink"` | `const field: Part = "ink"` |
| Default of a parameter | `function f(field = "ink") {}` | `function g(field: Part = "ink") {}` |
| Default of a binding | `const { field = "ink" } = x` | `const { field = "ink" } = x as { field?: Part }` |
| Comparison (`===`, `!==`, `==`, `!=`), either side | `name === "ink"` | `part === "ink"` |
| Comparison with the tag of a union | `x.part === "ink"` | `kind.part === "ink"` |
| `case` | `switch (name) { case "ink": }` | `switch (part) { case "ink": }` |
| Fallback | `own(name \|\| "ink")` | `pick(part ?? "ink")` |
| Logical and | `own((flag && "ink") \|\| name)` | `pick((flag && "ink") \|\| "lid")` |
| Conditional | `const field = flag ? "ink" : name` | `const field: Part = flag ? "ink" : "lid"` |
| Parentheses and a type wrapper | `own(("ink" as string))` | `own(("ink" as Part))` |
| Template without a placeholder | `` own(`ink`) `` | `` pick(`ink`) `` |
| Key of a generic call, as a key of its value | None | `take(note, "ink")` with `K extends keyof T` |
| A value, parameter or other side typed `any`, `unknown`, `string` or by an index signature | `x["ink"]`, `"ink" in x`, `raw === "ink"`, `own("ink")`, `bag["ink"]`, `name === "ink"` | None |
| Any position whose type holds a type parameter from around the string | None, but see the limit on a constraint that is a union | `"ink" in v`, `v["ink"]`, `const { "ink": n } = v`, `v === "ink"`, `v("ink")`, see the next table |
| Property value | None | `({ code: "ink" })` |
| Return value | None | `return "ink"` |
| Constructor argument | None | `new Error("ink")` |
| Assignment | None | `x.name = "ink"` |
| Quoted or bracketed key of an object | None | `({ "ink": 1 })`, `({ ["ink"]: 1 })` |
| Key of a type | None | `type Drawn = { "ink": number }` |
| Part of a longer string | None | `own("ink pot")` |
| Template with a placeholder | None | `` own(`ink${name}`) `` |

The type that judges a string has one of these forms. `T` and `K extends string` are type parameters
around the string, `Lid` is an interface without `ink`, and `v` has the type of the row.

| Type of the value in `"ink" in v`, `v["ink"]` or `const { "ink": n } = v` | Outcome |
|---|---|
| `any`, `object` | Refused |
| `Record<string, unknown>`, `{ [key: string]: unknown }`, `Record<string, Record<string, unknown>>` | Refused |
| `Note`, `Note \| Lid` (`in` only), `Lid & Note`, `Partial<Note>` | Accepted |
| `Lid`, `{ lid: number }`, `Lid \| Record<string, unknown>`, `Lid & Record<string, unknown>`, `Partial<Lid>` | Refused |
| A mapped type over written names: `Record<Part, number>`, `Record<"lid", number>` | Refused |
| `Lid[]`, `Lid[] & Record<"lid", unknown>`, `Row<any>`, a function, a type that holds itself | Refused |
| A type whose only type parameters are its own: `{ get<Q>(value: Q): Q }` | Refused |
| `T & Lid`, `(T & object) \| Lid`, `T[keyof T]`, `this` | Accepted |
| `Record<string, T>`, `Record<K, unknown>`, `{ [key: string]: T }`, `{ [P in K]: 1 }`, `T[]`, `[T, number]` | Accepted |
| `Row<T>`, `Props<T>`, `{ lid: { value: T } }`, `(value: T) => void`, `{ get<Q>(value: Q): T }` | Accepted |
| An interface or class declared inside the generic function; an alias declared there that uses `T` or `K` | Accepted |
| An alias declared inside the generic function that uses no type parameter, such as `type Local = { lid: number }` | Refused |

| Type of the other side in `v === "ink"`, or of the parameter in `v("ink")` | Outcome |
|---|---|
| `any`, `unknown`, `string`, `string \| null \| undefined`, `string \| number \| symbol` | Refused |
| `string \| Lid`, `string \| string[] \| undefined`, a type that holds itself | Refused |
| `Part`, `Part \| null \| undefined`, `Part \| number`, `Part \| ((before: Part) => Part)`, `Names[number]` | Accepted |
| `"ink" \| (string & {})`, `` `${string}_run` \| "ink" `` | Accepted |
| `"lid" \| (string & {})`, `` `${string}k` \| "lid" `` | Refused |
| A template type or a changed spelling without a type parameter: `` `${string}k` ``, `Lowercase<string>` | Refused |
| `K`, `K \| null`, `keyof T`, `` `${K}k` ``, `Lowercase<K>`, a conditional type on `T`, `Record<Part, string>[K & Part]` | Accepted |

Stated limits.

- The gate skips a string in any position the table does not list, a bracketed key in a binding,
  and the names inside assignment and nested patterns.
- A property value and a constructor argument are where the checked files write states, error
  codes and message kinds, so the gate does not read them.
- A literal type passes wherever it is written. After a comparison has narrowed a value to the
  string, a second comparison in that branch passes; the first one is refused.
- The gate does not judge a string by a type that holds a type parameter from around it, also when
  the parameter stands in a part of the type that has nothing to do with the string.
- At an element access and at a quoted key of a binding with an initializer, the compiler gives a
  type parameter whose constraint is a union (also with `null` or `undefined`) as that constraint.
  The gate judges the string by it, so `v?.["ink"]` with `T extends Record<string, unknown> | undefined`
  is refused.
- It refuses a platform name that is compared with, or passed to, a plain `string`.
- A write behind a type wrapper or `!`, and a rest target of a pattern, are judged like a read.
- It refuses even valid properties without declarations, such as those created by mapped types.
- An inline type written elsewhere passes (`const a = raw as { name: string }; a.name`).
- A name declared by two unrelated families passes.
- Next stage: every other schema keyword, and the field of an input message that the
  compiler derives from an output's id when it has no title.

### `pack-named-core-tool-table` (cinatra#5354)

Most core tools are registered from a table. The registry module loops over a handler map, looks
each handler name up in a `TOOL_META` object literal whose keys are the tool names and whose values
hold each tool's description and input schema, and calls `server.registerTool` with the variable
name (for example `packages/agents/src/mcp/registry.ts`, whose
loop reads `AGENTS_TOOL_META` and `AGENT_BUILDER_TOOL_META` from `schemas.ts`).
`pack-named-core-tool` reads only a call with the name written in it, so it does not see these. This
rule reads the tables.

What the check reads. Every core product file (the files the check reads under `src/` and
`packages/`) that holds the text `registerTool` is parsed with the TypeScript parser. A registration
is a `server.registerTool(...)` call of the shape `pack-named-core-tool` reads whose first argument
is an identifier. Its function is the nearest function-like node around the call (or the file). In
that same function, outside every function nested in it, each element access `T[x]` whose object is
an identifier and whose index is an identifier with the name of the call's argument (through `as`,
`satisfies` and `!`) is a table lookup; a callback inside the loop, even one with a parameter of that
name, is not read. `T` is followed to its declaration in the file: a `const` of the file, or a named
import, followed to the top-level `const` of that name in the module that TypeScript's own module
resolution (`ts.resolveModuleName`, with the compiler options of the repository's `tsconfig.json`)
resolves the specifier to: with or without an extension, `.ts` written out, an index file or a path
alias. Through parentheses, `as`, `satisfies`, `<T>` and `!`, an identifier is
followed again; an object literal whose members are all spreads of identifiers is a merge, and each
spread is followed; any other non-empty object literal is a tool table. The empty object and every
other value (a call, such as a handler map that a function builds) is no table. An object that no
registration loop looks up is not read, whatever it holds. The keys of a tool table are its top-level
property names, in any quote style: an identifier, a string literal with single or double quotes, or a
template without a substitution; nested keys are not tool names. The name rule is that of
`pack-named-core-tool` (the key starts with two or more leading words of a package the locks pin now),
applied to the keys directly; the authz inventory is not read. A key that the table's own file also
registers by an explicit `server.registerTool("<key>", ...)` call is reported by
`pack-named-core-tool` only. One finding per key and file, at the key's line; the detail is the key.

Fails closed: a member of a tool table that is not a property with a literal key and an object
literal value (a spread, a computed key, a shorthand property, a method or an accessor, a numeric key,
a value held in a variable) stops the check with the file, the line and the member. A table lookup
whose identifier is not a `const` the check can follow (a parameter, a `let` or `var`, a destructured
name, a default or namespace import, an import that TypeScript does not resolve to a file of the
repository, such as a package or a missing module, a name with no declaration) also stops the check,
with the file, the line and the specifier.

The rule landed with six entries: the four email tools of `packages/agents/src/mcp/schemas.ts`
(the test send, its parse, the drafts update and `email_outreach_recipients_update`; cinatra#4513
has removed all four with their passthrough admissions) and the two blog tools of
`src/lib/blog/mcp/registry.ts` (`blog_post_update`, `blog_wordpress_content_convert`; both removed
since, cinatra#4862). When the rule landed, 12 registration loops of core
looked up 13 tables in 12 files, with 154 keys; no other key started with a package's words.
(The other seven files with a `TOOL_META` object register each tool by an explicit call with the name
written in it, which `pack-named-core-tool` reads.)

Stated limits.

- A key written with a computed spelling (`["quill_ledger_send"]`) stops the check as a computed
  key; it is not read as a name.
- A loop that iterates a table itself (`Object.entries(TOOL_META)`) without a lookup `T[name]` is not
  read; none stands on main.
- A registration whose name is not an identifier, or a lookup whose index is not one, is not read.
  One stands on main: `packages/dashboards/src/mcp-cubes/registry.ts` registers `def.name` from the
  drizzle-cube definitions and looks the description up as `CUBE_TOOL_META[def.name]`.
- A block-level redeclaration of the name inside the same function is not told apart from the
  registration's own name.
- A receiver whose name does not end in `server` (`mcp.registerTool(name, ...)`) is not read, as in
  `pack-named-core-tool`.
- A tool registered through a helper call (a function that takes the name and calls
  `server.registerTool` itself, outside a loop or function that looks the name up) is not read.
- A pack-named core tool name that core writes outside a registration (in a comparison, a lookup or
  an argument) is not read by this rule. `pack-named-value-in-core` (below) reads it.
- The limits of `pack-named-core-tool` on the name rule hold here too.

Next stage.

- The `register_ctx` registrations, and table-backed registrations outside the roads named above.

### `pack-named-value-in-core` (cinatra#4866)

Core writes no name after an installed agent, artifact or skill: no job, tool, alias, purpose or
settings key that starts with the complete short name of its package. `"blog-post-wordpress-draft-creation"` in
core is a name of the blog family; the family declares it, and core reads the declaration.

The rule covers the pinned packages whose manifest declares the kind `agent`, `artifact` or `skill`, and no
other. A connector, a workflow, a package that declares no kind and a kind that is added later are not
covered.

The words come from the two extension locks: the complete short name of a package, with or without
its kind, when that name has two or more words (`blog-post-artifact` gives `blog post` and
`blog post artifact`). The kind is the one the package's manifest declares (`cinatra.kind`), never one
read from the package's name; a locked package without a readable manifest stops the check. Two readings of `pack-named-core-tool` are left out here, because core uses
such words for things of its own: the first words of a longer name (`email body` of
`email-body-matcher-skill`), and a name of one word with its kind (`image artifact`).

The complete short name counts also when its words are ordinary: `"web-research-status"` in core
reads as a name of the web research agent. Core has no such text when this rule lands.

What the check reads. The files of the leaf rule (`scanPackLeafLiterals`). A name counts when it
starts with those words, joined by `_` or `-`, and goes on with another `_` or `-`. One finding per
name and file.

| Written form, for a package `maple-notes-agent` | Read |
| --- | --- |
| `"maple_notes_sync"`, `'maple-notes-sync'` or the same between backticks, at any place | yes |
| `{ maple_notes_sync: 1 }` and `{ "maple-notes-sync": 1 }` | yes |
| `` `maple-notes-sync-${id}` `` and `` `maple-notes-${id}` ``, by the piece before the first `${` | yes |
| `"maple-draft-count"` for a package `maple-draft-matcher-skill`, its first words only | no |
| `"maple-artifact-preview"` for a package `maple-artifact`, one word and the kind | no |
| `"maple-notes"`, exactly the words | no; exact skill names are cinatra#7327 |
| `"maple-notes-agent"`, the whole package name | no; `pack-slug-in-core` reads it |
| `"run_maple_notes_sync"`, the words later in the name | no |
| `"maplenotes_sync"`, `"maple_notesbook"`, `"mapleNotesSync"`, `"MAPLE_NOTES_SYNC"` | no |
| `"maple-notes:sync"`, another sign after the words | no |
| A text with a space, for example a message or a statement in SQL | no |
| Text between JSX tags, a comment, an identifier, an unquoted member of a type | no |
| A name of a package of any other kind, for example `quill-mail-connector` or `willow-task-workflow`, however the package is named | no |
| A longer short name of such a package over the agent's: `"maple_notes_hub_sync"` for `maple-notes-hub-connector` | no |

Connectors are named after an outside system, which the vendor rules read, or with ordinary words such as
`mcp-server`. This rule adds no check of the recorded reasons; the general check of the list asks for a text
of at least 20 characters. A name that an older pack rule reports in the same file
(a tool name of `pack-named-core-tool-table`, a step kind of `pack-step-kind-in-core`) stays with
that rule. A quoted member of a type or of a type union is a string literal and is read.

Next stage.

- The first words of a longer package name, and a name of one word with its kind. Five places on main
  have such a name: `media_feed_podcast_list` and `media_feed_youtube_list` in core's access table,
  the boot phases `dashboard-artifact-twin-backfill` and `dashboard-artifact-twin-writer-wiring`, and
  the settings key `wordpress_widget_auth`. This needs a way to tell them from ordinary words.
- A name after a connector or a workflow package whose words are no ordinary words.
- A check for the whole recorded list: each entry names the issue that removes it, or says why it stays.
- The words later in a name, names in upper case, and another sign after the words.
- The keys and values of core's own JSON files.
- A name written with an escape for one of its letters or signs.
- A registered background job that nothing queues.

### `vendor-short-name-in-core-name` (cinatra#5357, stage 1)

Core never names an installed extension. This rule finds file, folder and route names in core
that are named after an extension which talks to one outside vendor.

The pinned extensions are the ones the check's existing lock reading yields; this rule reads no lock itself.

What the check reads: every file and folder name under `src/` and `packages/<name>/src` (route
segments are the folders under `src/app`), except the test and tooling file names of the gate's
shared predicate (`*.test.*`, `*.spec.*`, `*.mock.*`, `*.fixture.*`, `*.stories.*`, `vitest.*`,
`vite.config.*`, `playwright.config.*`), the folders the gate's walk skips (`node_modules`, `.git`, `.next`, `.turbo`,
`dist`, `build`, `coverage`, `__tests__`, `tests`, `__stubs__`, `__mocks__`, `__fixtures__`,
`__snapshots__`), the generated map folders (`src/lib/generated`, `src/lib/authz/__generated__`,
`src/lib/object-history/__generated__`) and the design fixture folder (`src/app/design-fixtures`),
as every reading of this gate leaves them out; and it fails on each name that carries, as whole word
parts, the short name of a pinned extension whose own code names, in a plain `http:` or `https:`
string literal (a string or a template without a substitution), an outside host carrying that
short name. An endpoint is read only from a string literal that contains no whitespace and that the platform's URL parser (WHATWG `URL`) parses as an `http:` or `https:` URL; the host is the parser's `hostname`, whatever spelling the literal uses. An endpoint written as a template with a substitution, and endpoint
literals with any other scheme (`wss:`, `ws:` and others), are not read in this stage.

In detail:

- The vendor short names. A short name is a pinned package's name without its scope and its kind
  suffix (`-agent`, `-assistant`, `-connector`, `-artifact(s)`, `-skill`, `-workflow`). A package
  counts as a vendor when its own code names an outside host whose registrable name carries its
  short name. The rule reads the code files of each pinned package in the materialized
  `extensions/` tree, at `extensions/<scope without @>/<name>`. It leaves out tests, the `SKIP_DIRS` folders and the folders `test`,
  `fixtures`, `mocks` and `e2e`. It parses every string literal and template without a
  substitution, but no comment; a template with any substitution is not read. A literal is read as an
  endpoint as stated above, and nothing of its own text is read after the parse: the host is the
  parser's `hostname`. The registrable name is the host's last two
  labels, and its first label must carry the short name as whole word parts (`api.nango.dev`
  carries `nango`). A host without a registrable name is dropped: an IPv4 or IPv6 address, a
  single-label host (`localhost` among them), and a host under the names that RFC 2606 and RFC 6761
  reserve: `example.com`, `example.net`, `example.org`, and the top-level names `example`, `test`,
  `invalid`, `localhost` and `local`. A host with non-ASCII letters is read in the parser's
  punycode form (`xn--...`). Core lists no vendor. On main today the reading derives eight short names.
- The names core defines: every file and folder under `src/` and `packages/<name>/src`, whatever
  the file extension. A file's name is read without its last extension; a name that starts with a
  dot keeps its whole name. Every folder under `src/app` counts as a route segment. Left out: the
  `SKIP_DIRS` folders (`__tests__`, `tests`, `__fixtures__`, `__mocks__`, `__stubs__`,
  `__snapshots__`, `build`, `dist`, `coverage`, `node_modules` and the like), the generated map
  folders, the design fixture folder, and file names that mark a test, spec, mock, fixture, story or
  test runner config (`*.test.*`, `*.spec.*`, `*.mock.*`, `*.fixture.*`, `*.stories.*`, `vitest.*`,
  `vite.config.*`, `playwright.config.*`).
- The matching. One splitter serves all three kinds of names and the short name itself. It splits on
  `-`, `_`, `/`, `.`, `:`, spaces and brackets, on camelCase and PascalCase borders, and on borders
  between letters and digits, so a short name written with `.` or `_` (`acme_cloud`) matches as one
  written with `-`. A run of parts may join, so `GitHub` carries `github`. Each name gives one finding, keyed
  `<path>::<kind> <name> carries <short name>`.

A missing anchor fails the check; it never reads nothing in silence:

- `src/`, `src/app` or `packages/` missing, or not a directory;
- a symlink anywhere the walk goes, roots included (`src/`, `packages/`, `packages/<name>`,
  `packages/<name>/src`, and any file or folder below them). The walk checks each entry with
  lstat first and never follows a symlink, so a symlink whose target is missing fails too;
- a pinned package without a real directory at `extensions/<scope without @>/<name>`.

The rule had 37 findings when it was seeded: 32 files and 5 routes. Each one stands in the ledger
with the issue that removes it.

Stated limits:

- The rule finds only vendors whose extension code holds a fixed outside URL. A self-hosted system
  that the admin gives a URL for (WordPress, Drupal, Plane, Twenty) has no such host, so names after
  it are not read. A Google service whose host label is `googleapis` is not read either.
- Only `http:` and `https:` endpoint literals are read. An extension that names its vendor's host
  only with another scheme (for example a `wss:` or `ws:` endpoint) is not derived as a vendor, so
  names after it are not read.
- A string with whitespace is not read, so an endpoint embedded in a sentence is not read.
- A string without whitespace that is a URL but is not used as an endpoint is read: a
  documentation or console link, a schema or namespace id, an OAuth scope, an example URL. On the
  pinned extensions today these are links to the vendor's own site (`github.com/settings/developers`,
  `login.tailscale.com/admin/...`), which name the vendor's host as the rule intends; Google scope
  and console URLs, an XML namespace (`www.omg.org`), a docs link to another site and placeholders,
  none of which carries the extension's own short name. A link to a third party's site derives a
  vendor only when that site's name carries the extension's own short name (an extension named
  after a standard whose site it links, for example).
- An endpoint written as a template with a substitution is not read. One pinned connector writes a
  host that way today (`tailscale-connector/src/tailscale-hostname.mjs:612`,
  `https://${host}.${net}.ts.net`); its vendor is derived anyway from a plain literal in the same
  package (`"https://api.tailscale.com/api/v2"`, `src/tailscale-api.mjs:27`).
- The registrable name is read as the last two labels, without the public suffix list, so a host
  under a two-part suffix such as `co.uk` reads the suffix.
- In an extension, only code files are read (not JSON or other data), and a symlink inside the
  package is not followed.
- A pinned package whose name has no kind suffix has no short name and is not read.
- This rule leaves out package names and files outside a package's `src/`.
  `vendor-name-in-package-folder` reads the folder itself.
- A name that carries the short name only as part of a longer word (`githubs`) is not a finding.
- The name splitter does not treat `+` as a word border, so `zorblax+sync` does not carry
  `zorblax`.

Next stage:

- endpoint templates with a substitution in the vendor derivation;
- endpoint literals with schemes other than `http:` and `https:` (`wss:`, `ws:` and others) in the
  vendor derivation;
- a field in the extension manifest that names the outside system, so the self-hosted systems
  become readable too;
- table names and background job names: read by the two rules of stage 2 below;
- exported names (SDK exports included): read by the rule of stage 3 below;
- the same derived vendor set can serve the single-short-name reading of cinatra#5356;
- an extension checked out at a custom path (`path` in its `cinatra.devExtensions` entry): today
  only `extensions/<scope without @>/<name>` is read.

### `core-page-imports-vendor-named-module` (cinatra#5361, stage 1) and `core-page-imports-vendor-named-package-export` (stage 2)

A core page reaches a vendor also when it imports a core module that is named after one. This rule
finds a route entry file of the app router that imports such a module. It derives no vendor and
lists no name: it follows the findings of `vendor-short-name-in-core-name` in the same scan, recorded
or not, and that rule alone decides whether a module is named after a vendor.

What the check reads:

- The subject files: the served route entry files under `src/app`, as the repository's shared route
  reader `scripts/audit/lib/app-entry-file.mjs` (cinatra#5363) defines them; this rule has no list
  of its own. A file is one when `appEntryReading` reads it (today: `page`, `route`, `layout`,
  `template`, `loading`, `error`, `global-error`, `not-found` and `default`, with the framework's
  served extensions `.ts`, `.tsx`, `.js` and `.jsx`, outside a test double folder). A folder is
  walked unless `appDirWalk` skips it, given whether this gate's own walk prunes it: so a page under
  a folder named `dist`, `tests` or `design-fixtures` is read, and `node_modules`, `.next` and the
  test double folders are not. A `page.mts` or `route.mjs` is a helper, not an entry file. Other
  files next to the entry files (client components, server actions) are read by stage 3 below. The
  shared reader decides by path only, so its decisions come first, and a symlink fails the check
  only when it is itself a route entry file or points at a folder the walk would enter; any other
  symlink is left alone.
- The import forms: module syntax only, read with the TypeScript parser over the file's syntax
  (not its comments), each a keyword form that no name in the file can shadow: an import
  declaration `import … from "…"` (with or without import attributes) and a side-effect
  `import "…"`; an export declaration `export … from "…"` and `export * as … from "…"`; an
  import-equals declaration `import x = require("…")` (exported or not); a dynamic `import(…)`
  whose first argument is a string or a template without a substitution; and an `import("…")` type
  node in TypeScript syntax. Type-only imports are read too: a type import still names the module.
  A `.js`,
  `.mjs` or `.cjs` file is parsed as JSX, as Next.js reads it. A file the parser cannot read fails
  the check with a message that names the file.
- The resolution: a relative specifier is joined to the page's folder; a specifier that a path alias
  of the root `tsconfig.json` matches (`@/*` -> `./src/*` and the others) goes through the alias's
  first target, as the check's other import reading (`single-package-declaration-reader`) resolves
  it. The path is completed to a file by the application's own module reading
  (`Modules.tryFile` in `scripts/audit/connector-artifact-road-gate.mjs`, reused, not copied), in
  this order, the first file that exists:
  1. the path as written, when it ends in a code extension (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`,
     `.jsx`, `.mjs`, `.cjs`);
  2. the path with each of those extensions appended, in that order;
  3. a JS extension replaced by its TypeScript counterpart: `.js` -> `.ts`, `.mjs` -> `.mts`,
     `.cjs` -> `.cts`, `.jsx` -> `.tsx`; then `.js` -> `.tsx`;
  4. the path as a folder with `index.<ext>`, each code extension in the order above.
  A path none of these completes is compared as written. None of the specifiers of core's route
  entry files ends in a JS extension today.
- A workspace package whose root or subpath a `tsconfig.json` alias maps (for example
  `@cinatra-ai/sdk-ui` -> `./packages/sdk-ui/src/index.ts`) is read through that alias, as above.
- Stage 2, rule `core-page-imports-vendor-named-package-export`: a bare specifier that no alias
  matches, whose package name (`@scope/name`, before any subpath) is a package under `packages/` (by
  its `package.json` name) and whose `package.json` has an `exports` field. The check reads only
  the two export forms the workspace packages use today, under an EXACT subpath key of an `exports`
  object (the package root is the key `.`, a subpath is `./<rest>`):
  1. a string target: that file;
  2. a one-level conditions object whose values are all strings: every value up to and including
     the first `default` (a key after `default` is never reached). The condition names are not
     interpreted.
  A target starting with `./` is a path inside the package, judged as written, whatever its kind
  (code, declaration file, stylesheet). No resolver is asked which target a tool picks: the page
  reaches a vendor-named module under at least one condition. Every other form is not judged (see
  "Not judged (next stage)" below): an import through it is no finding.
- The recorded list follows the check's ordinary rule: a recorded entry whose import no longer
  yields a finding, for whatever reason (the import is gone, the target is no longer vendor-named,
  or the package's entry changed to a form that is not judged), is stale and must be removed from
  the list, exactly like every other rule of this check.
- Any other specifier is not read: a bare package name or a package subpath of an npm dependency.
- A finding: the module file, or a folder on its path, is a name `vendor-short-name-in-core-name`
  reports. Each specifier takes exactly one road: a relative or aliased one gives findings of
  `core-page-imports-vendor-named-module`, a bare workspace one read through an `exports` map
  findings of `core-page-imports-vendor-named-package-export`, so one
  import is reported once. Stage 2 is a rule of its own because a rule on main only shrinks: a later
  stage of the same property is seeded once with what it finds. A folder that the page itself stands
  in is the page's own name and is left to that rule. Each import gives one finding, keyed
  `<page>::imports <module file> (<the vendor-name rule's detail>)`; a second import of the same
  module in the same page carries `(occurrence 2)`.

The rule had 10 findings when it was seeded: 5 API routes and 5 imports of 3 pages. Stage 2 had one
when it was seeded: `src/app/configuration/skills/page.tsx` imports `@cinatra-ai/sdk-ui/nango`,
whose export entry is the single target `packages/sdk-ui/src/nango.ts`. Each finding stands in the
ledger with the issue that removes it. Measured on main when this stage landed: the `exports` maps
of the packages under `packages/` hold 372 exact keys, 371 with a string target and one with a
conditions object (`types` and `default`); no other form. The 20 imports of the route entry files
through an `exports` map all use an exact key with a string target.

Stated limits:

- One hop only: a page that imports an extension-neutral module which re-exports from, or imports, a
  vendor-named one is not read.
- A specifier built at run time (a dynamic `import()` with a variable or a template with a
  substitution) is not read.
- A specifier with a trailing slash (a folder import such as `@/lib/x/`) is not completed to the
  folder's index file the way the walk compares names, so it is not read.
- Stage 2 reads a target as written: a target that names no existing file is still compared by its
  path, and a target is not completed with an extension.
- A bare specifier of a workspace package without an `exports` field, and no alias, is not read.
- A package under `extensions/` is not a workspace package of `packages/`, so an import of it is not
  read here.
- A bare specifier of a package outside `packages/` (an npm dependency) is not read.
- A CommonJS `require()` call is not read (route entry files are ES modules; count of `require(`
  calls in the 253 route entry files today: 0). A call of a function named `require` is a call of
  an identifier that a local binding can shadow, not module syntax, and this check does no scope
  resolution.
- `import()` type nodes in TypeScript syntax are read; a type named only inside a JSDoc comment of a
  JavaScript file (`@type`, `@param`, `@typedef` and the other tags) is not read. TypeScript's
  public API reaches the type expressions of some tags (`getJSDocCommentsAndTags`: `@type`,
  `@param`, `@returns`, `@satisfies`) but not of `@typedef`, `@callback`, `@template` or `@import`,
  and comment text is never matched by a pattern. No JavaScript route entry file exists under
  `src/app` today (0 of the 253 route entry files is a `.js` or `.jsx` file).
- A page that imports a module whose name carries no vendor name is never a finding.

Next stage:

- re-export and import chains past the first hop;
- an extensionless type import that resolves only to a declaration file (`.d.ts`, `.d.mts`);
- types named in JSDoc comments of JavaScript route files, once a public compiler function reaches
  every tag's type expression;
- Not judged (next stage), the export forms stage 2 does not judge: an `exports` value that is not
  an object of subpath keys (the root sugar: a string, an array, a conditions object), a pattern key
  (`*`), a folder key, a subpath that matches no exact key, an array target, a nested conditions
  object, a `null` target or branch, a value that is not a string, and a target that does not start
  with `./`. No workspace package uses one of them today; when one does, the rule is extended with
  that form;
- the tool-table rule (`pack-named-core-tool-table`) asks `ts.resolveModuleName` for one file without
  the import's resolution mode; the three reviews of pull request 5595 showed that asking a resolver
  for one file can give the wrong file, so that rule's resolution is to be checked the same way.

### `core-app-file-imports-vendor-named-module` (cinatra#5361, stage 3)

A route ships more than its entry file: the helpers, client components and server actions beside it.
This rule reads those files as the two page rules above read a route entry file. The review of pull
request 5583 named two of them: `src/app/configuration/llm/apis-page.tsx` and
`src/app/setup/model/actions.ts`.

What the check reads:

- The subject files: every product code file under `src/app` that this gate's product walk takes
  (`walkProductFiles`: the names `isProductFile` accepts, without the folders of `SKIP_DIRS`,
  `GENERATED_PATHS` and `FIXTURE_PATHS`), less every file `appEntryReading` reads. A route entry file
  stays with the two page rules and is never reported under this rule; a file of this rule is never
  reported under the page rules. A file under `__tests__` or a test double folder is not read.
- The import forms, the resolution and the finding: those of the two page rules, by the same
  function (`pageVendorImportFindings`): a relative or tsconfig-aliased specifier, and a bare
  specifier of a workspace package through its `exports` entry in the two forms stage 2 reads. Both
  roads give findings of this one rule. Each finding is keyed
  `<file>::imports <module file> (<the vendor-name rule's detail>)`.

The rule had 15 findings in 8 files when it was seeded: 7 in three helpers beside a page, 6 in three
server action files and 2 in two other components. Two of them are vendor-named files that import a
vendor-named sibling; they are recorded like the others. Each finding stands in the ledger with the
issue that removes the imported module.

Not judged (next stage):

- files outside `src/app`;
- transitive imports: what an imported module imports in turn;
- a plain `require()` call.

Stated limits (two of the page rules' limits, which hold here the same way):

- one hop only: a file that imports a neutral module which re-exports a vendor-named one is not read;
- a folder the file itself stands in is the file's own name and is left to
  `vendor-short-name-in-core-name`.

### `vendor-short-name-in-core-table` and `vendor-short-name-in-core-job` (cinatra#5357, stage 2)

Core declares no table and no background job after an extension that talks to one outside vendor.
Both rules use the vendor short names of `vendor-short-name-in-core-name` (derived from the pinned
extensions, never listed in core) and its word-part comparison: one splitter for the declared name
and the short name, so `anthropic_skill_sync`, `AnthropicSkillSync` and `anthropic-skill-sync` all
carry `anthropic`. Each finding is keyed `<path>::<kind> <name> carries <short name>`; a second
declaration of the same name in one file gets ` (occurrence 2)`.

#### `vendor-short-name-in-core-table`

What the check reads: the code files under `src/` and `packages/<name>/src`, chosen by the file walk
of the gate's literal rules (`walkProductFiles`: no test, spec, story or test runner file, no
`SKIP_DIRS` folder, no generated map folder, no design fixture folder) and parsed by their parser
(`parseLiteralRuleFile`: no declaration file, no fixture or test helper module such as
`fixtures.ts`, `conformance-fixtures.ts` or `testing.ts`; a file the parser cannot read fails).
No scope is resolved. The reading collects, once per file, every value name the file declares
anywhere (imports other than `import type`, parameters, `var`, `let` and `const` names, catch
variables, and the names of functions, classes, enums and namespaces; a property, method, enum
member or label name is no binding). Erased syntax is decided by the parser's generic predicates,
not by a list of kinds: a node with the `Ambient` flag (everything in a `declare` context, members
of `declare namespace` and `declare global` included) and a type node (`ts.isTypeNode`; the
expression of an `extends` clause is entered, its type arguments are not) are not entered;
parameters count only for a function-like node (`ts.isFunctionLike`) that has a body, so no
overload, abstract member or accessor, call, construct, method, index or accessor signature, and no
function or constructor type declares a name; an import counts only without the parser's
`isTypeOnly` flag. So `type F = (pgTable: unknown) => void` and `abstract set v(pgTable: unknown)`
declare no `pgTable`. When in doubt a name is not counted: a missed value binding can only make a
same-named local look like the import (a wrong finding that fails visibly), while a counted erased
name would leave the file unread (a wrong pass). A table
declaration is a call, at any depth, with a plain string first argument, whose callee is:

- a name whose ONLY declaration in the file is the import of the binding `pgTable` from
  `drizzle-orm/pg-core` (the only module core imports `pgTable` and `pgSchema` from), under any
  local name (`pgTable("user", {...})`, and `t("user", {...})` after `import { pgTable as t }`);
- `<s>.table`, where EVERY declaration of `<s>` in the file is a `const` whose initializer is a call
  of a name whose only declaration is the import of `pgSchema` (`const schema =
  pgSchema(schemaName)` inside the table factory of `src/lib/drizzle-store.ts`, then
  `schema.table("metadata", {...})`), or where `<s>` is such a call itself
  (`pgSchema("x").table("name", {...})`).

On main the reading reads all 118 drizzle table declarations; two carry a vendor short name.

Stated limits:

- A file that declares the local name of `pgTable` or `pgSchema`, or a `.table` receiver, a second
  time anywhere (a parameter, a local, a `var` in a namespace or static block) is not read for that
  name at all; every drizzle table declaration on main is still read.
- Redundant parentheses around the callee or the receiver (`(pgTable)("x", {})`,
  `(schema).table("x", {})`) are not read.

- A schema object that reaches a call through a parameter, an import from another module or an
  object property is not followed; on main every `.table` receiver is a `const` of the same file.
- A table name built at run time or passed through a variable (`pgTable(NAME, ...)`) is not read.
- A table declared in raw SQL is read by `vendor-name-in-raw-sql-table`.
- A namespace import of drizzle (`import * as pg from "drizzle-orm/pg-core"`) is not read; main has
  none.

#### `vendor-short-name-in-core-job`

What the check reads: the module `src/lib/background-jobs-names.ts`, where core declares its
background job names: the map whose values type the name parameter of `enqueueBackgroundJob`
(`BackgroundJobName`), so the type checker refuses a job name this map does not declare, and the loop
job ids the boot seed uses. Parsed by the parser of the gate's literal rules (`parseLiteralRuleFile`),
it reads exactly two things in that module and nothing else:

- the plain string values of the properties of the object literal that initializes the module-level
  `const` named `BACKGROUND_JOB_NAMES` (kind `job`);
- the plain string initializer of every module-level `const` whose name ends in `_LOOP_JOB_ID` and
  that the module exports as a value, by an inline `export` or by an `export { ... }` list of the
  module itself; in `export { X as Y }` the constant X counts, whatever name it is exported under; a
  type-only list `export type { X }` and a type-only specifier `export { type X }` export no value
  and do not count, and neither does a `declare const` (kind `job id`, for example
  `ANTHROPIC_SKILL_UPLOAD_RECONCILE_SWEEP_LOOP_JOB_ID`).

Wrappers such as `as const` are read through. A symlink at the module path, and a module without a
module-level `const` named `BACKGROUND_JOB_NAMES`, fail the check. On main the reading reads 34 job
names and 16 job ids; four carry a vendor short name.

Stated limits:

- A job name or job id passed through a variable or built at run time (`` `agent-builder-${id}` ``,
  the per-call job ids of the enqueue sites) is not read.
- A job name declared in another module is not read; the type of `enqueueBackgroundJob` keeps core's
  job names in this one module, and the jobs an extension registers belong to the extension.
- A tree without the module has no job names to read (a fixture tree of another rule). On main the
  module is also required by `scripts/audit/perpetual-system-loops-gate.mjs`, and this rule's
  real-tree test requires its findings, so a move of the module does not pass in silence.
- Any other declaration of the module is not read: another exported string or object, a `let`, a
  loop job id `const` that is not exported, a number, and a key of the map (the key is an export
  member name, the next stage).

Next stage: none for jobs; the exported names are read by stage 3 below.

### `vendor-short-name-in-core-export` (cinatra#5357, stage 3)

Core exports no name after an extension that talks to one outside vendor. Same vendor short names
and same word-part comparison as the rules above.

What the check reads: the code files under `src/` and `packages/<name>/src`, chosen by the file walk
of the gate's literal rules (`walkProductFiles`) and parsed by their parser (`parseLiteralRuleFile`:
no declaration file, no fixture or test helper module), the same as the table reading. These
exported names are read at the top level of the module:

- the name of each own exported declaration: `export function X`, `export const X`, `export let X`,
  `export var X`, `export class X`, `export type X`, `export interface X`, `export enum X`, and
  every name that a destructuring `export const { a, b } = ...` binds;
- the exported name of each `export { X }` and `export { X as Y }` (the name `Y`, under which other
  modules import it), with or without `from "..."`: a re-export names the thing again in a second
  public place, so a barrel such as `packages/sdk-extensions/src/index.ts` has its own entries.

A type export is an exported name: `export type X`, `export interface X`, `export type { X }` and
`export { type X }` are read like value exports. (The job reading differs on purpose: it asks
whether a constant is exported as a value, so a type-only export does not count there.)

A name is read once per file (an overloaded function or a type and a value of the same name give
one entry). Each finding is keyed `<path>::export <name> carries <short name>`, with no line
number, so an edit that keeps the name keeps the key. A file whose text, lower-cased and without
`_`, does not hold a vendor short name cannot export such a name and is not parsed.

The recorded list holds one ordinary entry per exported name, written by `--write-baseline`. On
main the rule had 390 findings in 84 files when it was seeded. A NEW vendor-named export fails,
also in a file that already has entries, because its key is new; an export that is removed or
renamed away from the vendor leaves a stale entry, which fails until `--write-baseline` shrinks
the list.

Stated limits:

- A name built at run time is not read (`export const api = makeApi("...")` exports `api`; the
  string is not read).
- `export default`, `export { X as default }`, `export *` (which names nothing), `export * as ns`,
  `export =`, `export import X = ...` and exported namespaces are not read.
- This rule reads only the module's own exported names. Nested namespace declarations are
  outside its scope. `vendor-name-in-sdk-member` reads SDK type members.

### `brand-icon-import-in-core` (cinatra#4517)

Core holds no extension's logo: each extension declares its own (`cinatra.logo`). `pack-slug-in-core`
finds a table that keys an icon by an extension's slug; this rule finds the vendor mark itself, where
core imports it from a brand icon package, whatever core does with it.

What it reads:

- The code files under `src/` and `packages/` that the literal rules read (`walkProductFiles` and
  `parseLiteralRuleFile`: no test, mock, story, fixture, generated map, declaration file or test helper).
- Four import forms, with the module named by a string literal: a static `import`, `export … from`, a
  dynamic `import("…")`, and `require("…")` (also `import x = require("…")`; the two calls also take a
  template without a substitution). A type-only import or export (`import type`, `{ type X }`,
  `typeof import("…")`) is erased by the build and passes, and so does a package named in a comment.
- Three packages. Every import of `@icons-pack/react-simple-icons` and of `simple-icons` (no dependency
  today), at any path, is a vendor mark, and so is every import of `react-icons/si`. In the two Font
  Awesome entries, `react-icons/fa` and `react-icons/fa6`, only a brand icon is one: `FaLinkedin` is a
  finding, `FaArrowRight` is not.
- Line Awesome, `react-icons/lia`, which draws Font Awesome again under the same names: an icon with
  the name of one of Font Awesome's brands is one (`LiaLinkedin`), every other icon of it passes.

How a Font Awesome brand is told from a generic icon: react-icons marks no icon as a brand, but writes
each entry folder by folder, Font Awesome's `brands` first. The check reads that first block from the
installed package, without a network call, so an update of react-icons brings its new brands along and
no list is kept by hand. The order is not a documented property, so the block is verified whenever it
is read (no icon in it but Font Awesome's own logo may exist in the regular style, well-known brands
and generic icons must stand on their own side, and a name that both Font Awesome entries have must
stand on the same side in both); a block that does not hold, or a missing
package, fails the gate closed. The block is Font Awesome's own brands set, so it also holds marks such as `FaBluetooth` and
`FaMarkdown`.

Each finding is keyed `<path>::<icon> (<package or entry>)`, with no line number. So another mark in a
file that already imports one is a new key and fails, and the same mark imported by its per-icon path
or from the package's root keeps its key. An import that names no icon (`import * as x`, `export *`, a
side-effect or dynamic import, `require`, and empty braces, `import {} from` and `export {} from`,
which load the module) is `whole set (<package or entry>)`; `import type {} from` passes. That holds for the Font
Awesome entries too: the whole set brings every brand with it, so a generic icon is imported by name in
a static import.

The rule landed with the 15 imports core held in three files, each recorded with its removing issue:
`src/components/connector-brand-icons.tsx` (11), `packages/connectors/src/connectors-client.tsx` (2) and
`packages/chat/src/chat-messages-view.tsx` (2). The list only shrinks: a removed import leaves a stale
entry, which fails until `--write-baseline` drops it.

Stated limits, each of which takes a disguise: a package name built at run time or written with an
escape (the file's raw text is searched for the name first), `require` under
another name (`createRequire`, `module.require`), a brand package installed under an alias, a mark
re-exported by another dependency or read from `node_modules` by path, and a mark copied into core as
an image or an SVG file. One limit is no disguise: an update of react-icons that moves a brand out of
the first block passes unseen when the brand is none of the well-known ones and either stands in one
entry only or moves in both.

Next stage:

- Vendor marks in the other react-icons entries, for example `FcGoogle` in `react-icons/fc`,
  `BsGithub` in `react-icons/bs`, the marks of Remix, Ant Design and css.gg, and in Line Awesome every
  mark under another name than one of Font Awesome's brands. Core imports none of them today.
- Marks of outside products that are no connector, drawn by hand as inline SVG: an import rule cannot read
  them. A connector's mark drawn by hand is read by its name (`vendor-name-in-local-function`,
  `vendor-short-name-in-core-export` and the other name rules) and in a table by
  `extension-picture-table-in-core`.
- Files outside `src/` and `packages/`.

### `extension-picture-table-in-core` (cinatra#7997)

An extension declares its own logo (`cinatra.logo`) and core draws the declared one. So core holds no
table that says which extension gets which picture. `pack-slug-in-core` finds such a table when its key
is a package's slug, and `brand-icon-import-in-core` when its mark is imported from a brand icon
package. This rule reads the row itself, so it also finds a `Map` keyed by a short name and a table
keyed by a display name. It was built for a table that is being removed (cinatra#4517) and must not
come back.

What it reads: the code files under `src/` and `packages/` that the literal rules read
(`walkProductFiles` and `parseLiteralRuleFile`). In them, a place that names a pinned extension beside a
picture:

- an object key: `{ linkedin: <Mark /> }`
- the first member of a pair, the row of a `Map`: `["linkedin", <Mark />]`
- a property beside the picture: `{ name: "LinkedIn", logo: "/marks/x.svg" }`
- a property of a JSX element, with the picture in another property of it:
  `<Tile name="LinkedIn" logo="/marks/x.svg" />`
- a condition that asks for the name with `===` or `==`, alone or joined by `&&` and `||`, and gives a
  picture: `name === "LinkedIn" ? <Mark /> : null`, `name === "LinkedIn" && <Mark />`,
  `if (name === "LinkedIn") return <Mark />`. Only a name with a capital letter in it is read here;
  the vendor short-name rules read short names in a condition. Of an `if`, three things are read:
  what it returns, what it assigns with `=`, `??=` or `||=` (`icon = <Mark />`, `row.icon = Mark`), and what it
  hands to a call that is a statement of its own (`rows.push({ icon: <Mark /> })`, `setIcon(<Mark />)`), except to
  one of `console`. Arguments that are spread are read too: `rows.push(...icons)`. A function written inside the `if` is not read, wherever it stands in what is
  assigned or handed over: `register({ render: () => <Mark /> })` and `row.render = () => <Mark />` pass.
  A picture that is only asked for is not given, so
  `if (name === "LinkedIn" && mark.blurDataURL) return "available"` and
  `(name === "LinkedIn" ? mark.src : null) === undefined` pass. Only asked for means: in the condition of
  an `if`, a choice, `&&` or a loop, under `!` or `typeof`, beside `===`, `!==`, `==` or `!=`, or in
  `Boolean(…)`. A property picked from such a condition is not read (see the stated limits).

The names are compared exactly, never by a part of a word, and come from every package the two locks pin,
whatever its name ends in. Read for each: its package name. For a package whose manifest says
`kind: "connector"` also: the package name without the scope, the short name, the names the manifest
declares (`MANIFEST_NAME_FIELDS`), the display name and the paired brand (`cinatra.pairedBrand`, as
written and in lower case). Any other package is read without its scope only when its name ends in a kind
(`planner-agent`).

A picture is one of these, written beside the name or behind a name there:

- JSX, an inline `<svg>` included, and a text or a link too: the check cannot see what JSX draws
- an image address: `data:image/…`, or a text that ends in an image file extension
- SVG path data: `{ linkedin: "M22 12a10 …" }`, read by the grammar of path data
  (`scripts/ci/lib/svg-path-data.mjs`): a move first, the right count of numbers behind every command, at
  least one line or curve, and nothing else
- a name imported from an image file (`import mark from "./quill.svg"`)
- a name imported from an icon package: `lucide-react`, `react-icons`, `@icons-pack/react-simple-icons`
- a call that gives a picture: `createElement(…)` of React, a call of an icon package such as
  `createLucideIcon(…)`, and a call of a product function that returns a picture, with `await` or without
- a call of `memo(…)`, `forwardRef(…)` or `useMemo(…)` of React whose first argument is, or returns, one of these
- a component that `lazy(…)` of React or `dynamic(…)` of `next/dynamic` makes, whatever it draws

It is also read inside a nested object, an array, a list that is spread into one (`[...icons]`), a condition (`a ? b : c`, `a && b`, `a || b`,
`a ?? b`), and a function, method or getter that returns it. Of `a && b` only `b` is read, because a
picture on the left is only the condition there.

A name and a property are followed to what they stand for, so `{ twenty: TwentyLogo }` and
`{ icon: domainIcons.desk }` are findings when `TwentyLogo` and the member `desk` are pictures. How a name is
spelled decides nothing. TypeScript's own checker finds the declaration in the scopes of the file:

| Written form | Followed |
| --- | --- |
| A `const` | yes, to its value |
| A function declaration | yes, to what it returns |
| An import from another product file, through the path alias and from a workspace package too | yes, to what that file exports |
| A name that a file passes on: `export { a } from`, `export * from`, `export * as` | yes |
| A property of an object literal or of a whole module (`import * as`), `marks.site`, `marks["site"]`, `marks.sites.quill` | yes, to that member |
| A property of what `await`, a getter or a call of a product function gives, `(await readLogo()).src` | yes, to that member (not through a condition, see the limits) |
| A parameter, a `let` or `var`, a caught error, a destructured name, a class | no |
| A property of an imported image | its address only: `mark.src`, `mark.blurDataURL` |
| A property of an icon, a member of the `icons` object of `lucide-react` included | no |
| A name that `export *` passes on both from an icon package, directly or through another file, and from a product file | to the product file |
| A member that a spread brings, or one under a name of the program, `marks[kind]` | no |
| An import from a file outside the product code, a test or a generated file | no |

What passes on purpose:

- Common words. Some connectors are named after a thing and not after a vendor, and core may draw a
  generic icon for that thing: `email`, `crm`, `blog`, `social-media`, `media-feeds`, `mcp-client`,
  `mcp-server`, `a2a-server` and their display names (`GENERIC_CONNECTOR_NAMES`). `resend` and `Resend`
  are on the list too, because core has a button to send something again. The package names of all these
  connectors are read like all others.
- The short and display names of agents, skills and artifacts, which are common words too (`planner`).
- A logo read from a record at run time (`logo: connector.logo`): it holds no name.
- The row `linkedin` in the table `SHARE_NETWORK_PATHS` of
  `src/components/svg-icons/share-network-icons.tsx` (`SHARE_ROW` in the check): the approved design draws the marks of the share row of the extension detail
  (`specs/app-extensions.html`), and there the mark stands for a link to share a page, not for the
  connector. Another connector in that table, and `linkedin` in any other table or file, is refused.

Each finding is keyed `<path>::<name> (<place>)`, with no line number. The rule landed with the 18 rows
of `src/components/connector-brand-icons.tsx`, each recorded with cinatra#4517, which removes them. The
list only shrinks.

Stated limits: a name, an image address or path data put together at run time, an extension that no lock
pins, and the mark of an outside product that no pinned connector declares as one of the names above. A
drawing that stands in no row is not read here: the name rules read a function, a constant of the module,
an export and a file that carry a connector's name, but no rule reads a `const` inside a function
(`const apifyIcon = <svg />`).

Stated costs: the icon of a share network written as JSX beside `linkedin` is refused as well, because the
check cannot tell the network from the connector. So is an icon beside `Google` on a button to sign in:
that is the display name of a pinned connector. A component or a function of core that returns JSX is
refused beside a name whatever it draws, a whole page too, and so is a constant that holds a picture
somewhere inside. A condition that gives a picture to a name or to a function is refused as well, even when
that name or function only asks for it: `const has = name === "LinkedIn" && mark.src`. So is one whose result
is compared with `<` or `>`. In an `if` on a name, a text written as JSX
is refused where it is assigned or handed over, as it is where it is returned, and so is a picture handed to a
call that only loads, checks or logs it: `preload(mark.src);`, `logger.debug(mark.src);`. A call of `console` under a name of the program is taken
for such a call: `console[level](mark.src)`, `console["debug"](mark.src)`. And `createElement`, `lazy` or `dynamic` beside a name counts as a
picture also where it is not called: `{ name: "LinkedIn", load: lazy }`.

Path data as text (`"M4.98 3.5…"`) is not read either. The one table that core holds in this form is the
row of share buttons (`src/components/svg-icons/share-network-icons.tsx`). It draws the networks a page can
be shared on, `linkedin` among them, and gives no extension a logo.

Stated limits. In product code no extension's name stands beside a picture in one of these forms (searched by
syntax in all files this rule reads):

- An image address in a JSON file, a picture from a `.cjs` module, or one from `require(…)`, `import(…)` (outside
  `lazy(…)` and `dynamic(…)`) or `new URL(…)`. No product code file takes an image in one of these ways today.
- A picture that another library function hands on: `useCallback(…)`, `Object.freeze(…)`,
  `React.cloneElement(…)`, `Promise.all(…)`, `Promise.resolve(…)`, `.then(…)`, `list.map(…)`. And one behind a comma, `(log(), <Mark />)`.
- Next stage: a property picked from an expression with a condition (a choice, `&&`, `||` or `??`):
  `(name === "LinkedIn" ? { icon: <Mark /> } : other).icon`. It needs the property in the branch of that name.
  Also when the condition stands behind a name, `const m = dark ? a : b; m.src`, or in what a called function
  returns, `return stored ?? mark` with `(await readLogo()).src`.
- A text method on an image address: `(name === "LinkedIn" ? "/marks/x.svg" : "").trim()`.
- A picture as a child of a component that has the name as a property: `<Tile name="LinkedIn"><Mark /></Tile>`.
  The one such element of product code is the settings dialog of a model provider; it holds a form, no picture.
- A name that two `export *` of one file both pass on: the first product file is read. One from a file that this
  rule does not read counts as an icon when an icon package stands beside it.
- The source of an SVG as text (`"<svg …>"`), or an image address put together in a template (`${name}.png`).
- A picture put into a table later (`.set("linkedin", …)`, `LOGOS.linkedin = …`) or an object spread
  into a row (`{ name: "LinkedIn", ...marks }`).
- A `switch` on a display name that returns a picture.
- A property of what `useMemo(…)` gives, `useMemo(() => marks, []).site`.
- In an `if` on a display name: a picture that a function written there gives (`setRows((all) => [...all, <Mark />])`),
  one that a call hands on whose result is used (`rows = add(rows, <Mark />)`), and one put somewhere after `&&`
  (`name === "LinkedIn" && rows.push(<Mark />)`) or in a choice (`name === "LinkedIn" ? setIcon(<Mark />) : clear()`).
  Nor one handed to a call that is returned (`return setIcon(<Mark />)`) or has another call behind it
  (`save(mark.src).catch(log)`), one inside `new …(…)`, and one assigned with `&&=` or as a default.
- A getter of an object literal that has a setter of the same name before it.
- A condition that asks for the name inside a call: `Boolean(name === "LinkedIn") && <Mark />`.
- A condition with `!==`, `!` or a list (`["LinkedIn"].includes(name)`), and the picture in its other branch.
- An extension's name that a constant holds (`const SLUG = "linkedin"; [SLUG, <svg />]`).
- An image file or a hand-drawn mark in core with no extension's name beside it: nothing says whose it is.

### `vendor-provider-name-in-core` (cinatra#4517)

The vendor short-name readings take their names from the pinned packages whose code names an outside
host with that name. A provider connector need not name one (the Gemini connector names none), so this
rule runs the same readings with the provider names the manifests declare.

What it reads:

- The names: `cinatra.llmProvider.provider` of every pinned package that is no artifact. A manifest
  that cannot be read fails the gate closed. What a `vendor-short-name-*` rule already reports stays
  with that rule.
- A tag position is read too: those rules leave out a value whose name is `type` or `kind`, or ends in
  `Type` or `Kind`; for a declared provider name `providerKind === "<provider>"` is a finding here.
- The positions and files: every one the `vendor-short-name-*` rules read (comparisons, `.includes`,
  `.has`, `.indexOf` and `.some` lookups, object keys, type positions, file, folder, route, table, job
  and export names, and the imports of a module so named).

A finding's key ends with the reading that found it, in brackets. The rule landed with six places, among
them the chat view's third handle test (`h.includes("gemini")`), each recorded with its removing issue.

Stated limits: a model or product name that no manifest declares as a provider is not read (the same
chat tests also name `claude`, `gpt` and `google`), and neither is the provider of a connector that no
lock file pins.

### `vendor-connection-key-name-in-core` (cinatra#7325)

The rule takes the nonempty strings in the `cinatra.connectionKeys` array of every pinned
non-artifact package. The gate fails if it cannot read a pinned manifest or parse its JSON.
It skips keys whose first words spell the entire unscoped name of a core workspace package.
For example, `@example/relay-server` excludes `relayServerLogin`. An exact declared provider
name stays with the provider and host readings.

For a key equal to a host-derived name alone, the rule adds only findings the host reading
skips because of a type or kind tag. The tag operand must contain `connector` or `connection`,
ignoring case, as in `row.connectorKind`, `connector.type` or `connection.kind`. This applies
to comparisons, switch cases, computed table lookups and the argument or receiver wherever
`.includes`, `.has`, `.indexOf` or `.some` exempts a tag. Plain tags such as `source.type`,
`v.type`, `sourceKind` and `kind` stay exempt.

All other keys, including a longer key such as `quillLogin` alongside `quill`, are read by
exact spelling in identity, screen and code decisions, lookups, `.includes` arguments, call
lookups, object keys and type positions, including tags. The literal scan recognizes identity
unions mixing all three sets of names but files findings only for these keys.

If a key carries a host or provider name as consecutive whole word parts joined without
regard to case, all name positions stay with that earlier name. This includes files, folders,
routes, exports, tables, jobs, imports, SDK members, host service ids, package folders and
stack files. For example, only `quill` counts in the file name `quillLogin.ts`.

File, folder, route, table, job and export names use the whole-word comparison. A name carrying
a host or provider name gets no additional finding. Several matching keys share one detail,
such as `export QuillPlume carries plume, quill`. The three import readings cover route entries
importing directly or through workspace package exports, and other product files under `src/app`
importing either way. An existing host or provider finding for the same importing file and
target module takes precedence, even when it names a different folder on the path.

The SDK member, host service id, package folder, import, module constant, local function and stack
file rules read these names too. A place they find stands under the id of that rule.

The ledger stores the rule id separately. The key is `<path>::<detail> [<original reading>]`,
including any occurrence number in the detail.

Not read: whatever the reading in use does not read, as its stage above states. Among them are:

- a name held in a named list or set that is asked with a variable (`NAMES.includes(id)`);
- a longer key that carries a host or provider name, as an object key without quotes
  (`{ quillLogin: 1 }`).

A connector without a connection key names its outside system in `cinatra.outsideSystem`; see
the next section.

### `vendor-outside-system-name-in-core` (cinatra#7560)

The rule takes `cinatra.outsideSystem.name` of every pinned non-artifact package. A manifest
that cannot be read or parsed fails the gate.

Read is a name that is one lower-case word: the letters `a` to `z` and digits, with at least one
letter, such as `quill` or `quill2`. Stated limit: any other declared name is not read at all, such
as `North Star`, `Quill`, `quill-box` or `Q&A`. The check does not report such a declaration.

A name without `ordinaryWord: true` goes through the readings of connection keys, with the same
comparison and the same limits:

- decisions, lookups, quoted and unquoted object keys, types and tags compare the exact name:
  `stored === "quill"`, not `stored === "Quill"`
- file, folder, route, table, job and export names, and the imports of modules so named, carry the name
  as whole word parts
- so do the positions of the next sections: SDK members, host service ids, package folders, module
  imports, module constants, local functions, permitted values, call arguments, objects and lists of a
  call, type unions, tables in raw SQL and stack files
- an address in core names it as a segment

Stated limit: a plain name that is also an English word, such as `twenty`, is reported in these places
too: `TWENTY_MINUTES` and `["ten", "twenty"]` are findings. Write such a name another way.

A string value with a space, in code or in a JSON file, is no finding: `"Quill %"`, `"quill is up"`.
A JSON value without a space is read by its words, so `"Quill%"` is a finding.
YAML texts, the lines of build files, JSON keys and the names of tables, jobs and SDK members are read
word by word. One difference to connection keys: no package name of core takes a declared name out, so a
core package `packages/quill` is a finding for a declared `quill`.

A name with `ordinaryWord: true` is a word core uses itself, as in `execution plane`. The rule
reads it only as a whole string literal:

| Position | Example | Result |
| --- | --- | --- |
| A decision, a lookup, a quoted object key, a type | `provider === "plane"` | finding |
| The whole value of a module constant | `const SYSTEM = "plane"` | finding |
| A value that a schema or a top-level constant list permits | `z.enum(["plane"])` | finding |
| A member of a type union | `type System = "plane" \| "none"` | finding |
| A type or kind that names a connector or a connection | `row.connectorKind === "plane"` | finding |
| Any other type or kind, compared in a `.ts` or a `.tsx` file | `row.kind === "plane"`, `rows[0].kind`, `getRow().kind`, `rowKind()`, `ROW_KIND`, `kindOf(row)`, `ROW_KINDS.includes("plane")` | none |
| One value picked from such a type or kind | `Extract<Row["kind"], "plane">`, `Extract<typeof row.kind, "plane">`, `Extract<(typeof ROW_KINDS)[number], "plane">` | none |
| A declaration of such a type or kind (stated limit) | `type RowKind = "plane" \| "run"`, `ROW_KINDS = ["plane"]`, `rowKindSchema = z.enum(["plane"])` | finding |
| An object key without quotes | `{ plane: 1 }` | none |
| The word inside a longer name or text | `execution-plane.ts`, `planeParts` | none |
| Stack files and addresses | `services.plane` | none |
| A string in another place, such as a call argument or an attribute of a component | `open("plane")` | not read |

A type or kind belongs to a connector or a connection when the compared expression or the picked type says
so: `connectorKind`, `connection.kind`, `ConnectorRow["kind"]`. Stated limit: a name around it does not count.
`kind === "plane"` in `function openConnector(kind: string)` or after `const { kind } = connector`, and
`row.kind === "plane"` with `row: ConnectorRow`, are no findings. A kind of anything else, `providerKind` too,
is core's own. A name is one of a kind when it
ends in the word `type` or `kind`, such as `rowKind`, `actor_kind` or `ROW_KIND`, not `rowkind` or
`mimetype`; also in the plural or with `Of`, `Enum`, `Set`, `List` or `Order` after it. Any other
name is judged like the rest: `ROW_KIND_VALUES`, and a name that says what stands behind a kind, with `By`,
`For` or `Per` before it, such as `SystemByKind`, `system_by_kind` or `labelForKind(row.kind)`. So is a kind
that is changed before the comparison, such as `(row.kind ?? "run") === "plane"`.

Stated limit: the rule does not follow a string to the name it is declared under. A kind of core's own that
is declared with the ordinary word is a finding, as every other declaration is, and so is a pick of several
values, `Extract<Row["kind"], "plane" | "run">`. Core declares no such kind today. Write a longer word, such
as `type RowKind = "core-plane" | "run"`: it is accepted in every position, and the message of the finding
says so.

When several connectors declare one name, it is an ordinary word only if all of them say so.

A place that also carries a host, provider or connection key name stays with that name. The
module import rule leaves out the names on the importer's own path first: `plume.ts` importing `quill-plume.ts` is a finding
for `quill`. For a name that
is itself a host-derived name, the rule adds only the tags of connectors and connections, and addresses. The findings of
all positions carry this rule id, also where the position has a rule of its own; the key ends with the
reading that found it, in brackets. The record gains such a place only in the pull request that adds the rule
of that position.

Next stage (cinatra#7328): declared names that are not one lower-case word; an ordinary word that core
declares as a kind of its own; an ordinary word as the whole name of a service, a volume, a network or a
profile in a stack file.

### `vendor-name-in-type-union` (cinatra#7326)

In the product code files under `src/` and `packages/<name>/src/`, the gate reads the string
members of every type union. The vendor names are those of the section below, compared by whole
word parts.

| Written form | Read |
| --- | --- |
| `type Mode = "inline" \| "quill_shell"` | yes |
| A union in any other place where a type stands: a member, a parameter, a type argument, a cast, a type inside a function | yes |
| A template without a substitution as a member | yes |
| A member in parentheses or in a nested union | yes |
| The name as whole word parts, in any writing | yes |
| A longer word that only holds the letters | no |
| A member with whitespace or a web link | no |
| A single string type outside a union | no |
| A template with a substitution | no |
| A member that is a name | no |
| A member that is an intersection | no |
| An enum member | no |
| A value in code | no |
| A comment, also a JSDoc type | no |

The rule `vendor-name-in-single-string-type` reads a single string type at a declaration.

A value counts once per file, at its first line. When `pack-short-name-set-in-core` reports the
union as a closed set of extensions, the plain names of that set stay with that rule, and this rule
reads the other members. Any other place that a second rule also records stands in both lists, and
goes from both when it is removed.

The rule cannot tell an outside system's name in a decision from the same word as an origin, a theme
of a library or a share network. Six such places are recorded and stay in core. A new file uses the
type that exists and does not write the union again; a new value of that kind in core is refused.

cinatra#9131 tracks a template with a substitution, an intersection and an enum member.

### Three more positions of a vendor name (cinatra#7326, stage 1)

These rules use one set of host-derived names, declared provider names and the connection
keys retained for name positions above. They compare consecutive whole word parts joined together, ignoring
case. Each name matches independently, even when it contains another name in the set.

Each position's own rule records one name per place. A match already recorded for that
place in the ledger takes priority. Among equally ranked matches the longest name wins,
measured after joining its word parts. Ties go to the first original spelling in plain
string order.

A place consists of the rule, file and named item, plus the owner for a member. A name that
holds a dot is quoted, so owner and member stay apart. Repetitions share a place. The code roots are `src/` and `packages/<name>/src/`.

- `vendor-name-in-sdk-member` reads top-level declarations in product files under
  `packages/sdk-*/src/`, whether exported or local. Interfaces, type aliases, classes,
  enums and functions own their members. Anonymous default classes and functions and
  default export expressions use `default`. Each identifier in a `const`, `let` or `var`
  declaration owns members from its annotation and value. Namespace and module blocks,
  including `declare module` and `declare global`, prefix inner owners with their name
  and a dot. Imports, re-exports and destructured variables are outside the rule.
  In interfaces, type literals and classes it counts property, method, getter and setter
  names. It also counts enum member names and constructor
  parameters marked `public`, `protected`, `private`, `readonly` or `override`. It counts each
  name once per owner per file. Identifiers, string literals and computed string literals
  count. Private `#` names, numeric names, other computed names and mapped keys are out of scope.
  It follows nested types through type parameters, parameter and return types, call,
  construct and index signatures, and `extends` and `implements` type arguments. This includes
  type literals in unions, arrays, generic arguments, function types, conditional types
  and mapped values. For variable, class property and default export values, it unwraps
  parentheses, non-null assertions (`x!`), `as`, `satisfies` and angle bracket assertions
  (`<T>x`) in any nesting. It reads each wrapper's written type under the same owner,
  whatever the wrapped value is. It then reads arrow and function expression signatures
  and class expression members. It skips bodies (including concise
  arrows and static blocks), empty class elements, parameter defaults and enum initializers.
- `vendor-name-in-host-service-id` reads a whole `@cinatra-ai/host:<id>` string literal
  or a template literal without substitutions.
  The id is one or more non-whitespace characters and may include a version such as `/v1`.
  It records each literal id once per file.
- `vendor-name-in-package-folder` reads each folder directly under `packages/`.
  The finding belongs to `packages/<folder>`.

### `vendor-named-module-import` (cinatra#7326)

The rule judges an import when TypeScript resolves it to product code in `src/` or
`packages/<name>/src/` with the options of `tsconfig.json`. The product walk excludes tests,
tooling, declaration files, generated maps and skipped folders. A file outside the walk is neither
an importer nor a target.

It takes the import forms the app rules read: `import … from`, `import type`, an import without
names, `import x = require("…")`, `export … from`, and `import("…")` with a string or a template
without a substitution, also as a type.
The compiler chooses the package branch for each of these forms.

The rule also reads the calls of the CommonJS loader. Only the written form counts: the rule follows
no name to its declaration. The first argument is a string or a template without a substitution, and
it resolves from the file it stands in, in the compiler's CommonJS mode. Parentheses, `as`,
`satisfies`, `<T>` and `!` around a part change nothing.

| Written form | Result |
| --- | --- |
| `require("…")` | judged |
| `module.require("…")` | judged |
| `require.resolve("…")` | judged |
| `module.require.resolve("…")` | judged |
| One of these four in a file that declares `require` or `module` | judged |
| The name `createRequire` in any place of the code | refused |
| `require` or `module` under another name | not read |
| `require` as a member of anything but `module` | not read |
| A member in square brackets | not read |
| A computed address | not read |

A loader made with `createRequire` may start in another folder and take any name, so the rule does
not read its calls. It refuses the name instead, once for each file. No file that this rule reads
writes it today.

A file records an imported file once. The rule checks the imported file, its folders and the
core package folder for the same whole word parts as above and skips names on the importer's
own path. A recorded match anywhere on the path wins, then the part nearest the file, then the
longest name, then plain string order. A place that another rule also records stands in both
lists, and goes from both when it is removed.

Unresolved addresses are outside the rule. cinatra#9131 tracks a loader under another name,
`import.meta.resolve`, `new URL`, an address of `import(…)` in brackets, `declare module`,
triple-slash references, JSDoc imports, imports past the first step, and the route entries that
Next.js serves from a folder the walk skips. The other rows that are not read are stated limits.

### `vendor-name-in-raw-sql-table` (cinatra#7326)

Core declares no table after an outside vendor in raw SQL either. The rule uses the names and the
whole word comparison of the positions above. It reads every string and every template, tagged ones
and nested ones included, in two groups of files:

- the product code under `src/` and `packages/<name>/src/`
- the code files under `migrations/core/`

The product walk leaves out tests, tooling, fixtures, declaration files and generated maps. Only the
written form of a statement counts. Upper and lower case, line breaks and quotes around a name
change nothing. `${…}` stands for a substitution.

| Written form | Example | Result |
| --- | --- | --- |
| A new table with a column list | `CREATE TABLE IF NOT EXISTS "${schema}".quill_notes (id int)` | finding |
| A new temporary or unlogged table | `CREATE TEMP TABLE quill_notes (id int)` | finding |
| A new table with `AS` and a query, `PARTITION OF` or `ON COMMIT` | `CREATE TABLE quill_notes AS SELECT 1` | finding |
| A new table with a substitution as its definition | `CREATE TABLE quill_notes ${columns}` | finding |
| A new name for a table | `ALTER TABLE notes RENAME TO quill_notes` | finding |
| A name from a plain string or a constant with one in the same file, alone or as the only argument of a call | `CREATE TABLE ${quoteIdent(TABLE)} (id int)` | finding |
| A name from any other substitution | `CREATE TABLE ${names.notes} (id int)` | not read |
| A statement in a comment, a body or a string of the SQL | `DO $$ BEGIN CREATE TABLE quill_notes (id int); END $$` | finding |
| The vendor's name as a whole word beside a substitution | `CREATE TABLE quill_${kind} (id int)` | finding |
| A substitution that touches the vendor's name | `CREATE TABLE quill${kind} (id int)` | none |
| A longer word | `CREATE TABLE quilled_notes (id int)` | none |
| The vendor's name in the schema, a column or a constraint only | `CREATE TABLE quill.notes (quill_id int)` | none, the rule below reads the column |
| A statement that only uses, changes or drops a table | `ALTER TABLE quill_notes ADD id int` | none |
| A sentence about a table | `Create table quill first` | none |
| A sentence with the form of a statement | `Create table quill (first)` | finding |
| `CREATE FOREIGN TABLE`, `SELECT INTO`, or a substitution between `TABLE` and the name | `CREATE FOREIGN TABLE quill_notes (id int)` | not read |
| A definition behind a comment, or `OF`, `USING` or `WITH` behind the name | `CREATE TABLE quill_notes USING heap AS SELECT 1` | not read |
| A statement put together from separate texts | `"CREATE TABLE " + "quill_notes (id int)"` | not read |
| Spaces around the dot behind a schema | `CREATE TABLE app . quill_notes (id int)` | not read |

A constant or a plain string counts with its text in any part of a name. The nearest declaration of a
name decides: a parameter, a `let` and an import are unknown parts, also beside a constant of the
same name. A schema in such a text is left out as well; a dot inside quotes belongs to the table.
Two known parts with an unknown one between them are compared apart from each other, and a word
that touches an unknown part does not count.

In a migration, this rule and the next one read what `up` brings in. The exported `down` is not read, because it
gives back what `up` took away, as `migrations/README.md` asks. A function or a variable at the top of the file
that only `down` reaches is not read either. All that `up` or another part of the file reaches is read, and so
is a part that nothing uses. So an object that holds the texts for both ways is read as a whole: write the texts
of `down` into `down` or into a declaration of their own. An `up` that makes a table, a column or an index again
under a vendor's name is refused: it takes a neutral name then.

A place is `<file>::table <name>`, with the complete table name. A name counts once for each file, also
when it carries several vendors; the message names them all, but an outside system only when no other
vendor stands in the name.

A name from any other substitution is a stated limit. cinatra#9131 tracks the other rows that are not read,
the names of constraints, triggers, functions, types, views and sequences in raw SQL, and `.sql` files.

### `vendor-name-in-raw-sql-column` (cinatra#7326)

Core names no column and no index after an outside vendor in raw SQL. The rule reads the same texts in the same
files as the rule above, with the same names. It reads four statements: a new table, a change of a table, a new
index and a new name for an index.

| Written form | Example | Result |
| --- | --- | --- |
| A column of a new table | `CREATE TABLE notes (id int, quill_id text)` | finding |
| A new column of a table, also one of several changes | `ALTER TABLE notes ADD COLUMN IF NOT EXISTS quill_id text` | finding |
| A new name for a column | `ALTER TABLE notes RENAME COLUMN id TO quill_id` | finding |
| A new index | `CREATE INDEX IF NOT EXISTS quill_notes_idx ON notes (id)` | finding |
| A new name for an index | `ALTER INDEX notes_idx RENAME TO quill_notes_idx` | finding |
| A name or a list of columns from a plain string or a constant with one in the same file, alone or as the only argument of a call | `ALTER TABLE notes ADD COLUMN ${COLUMN} text` | finding |
| A statement in a body or a string of the SQL | `DO $$ BEGIN ALTER TABLE notes ADD COLUMN quill_id text; END $$` | finding |
| The vendor's name as a whole word beside a substitution | `ALTER TABLE notes ADD COLUMN quill_${kind} text` | finding |
| A substitution that touches the vendor's name | `ALTER TABLE notes ADD COLUMN quill${kind} text` | none |
| A longer word | `CREATE TABLE notes (quilled_at date)` | none |
| The vendor's name in a type, a default, a check, a key or a constraint | `CREATE TABLE notes (kind text DEFAULT 'quill', CONSTRAINT quill_key UNIQUE (kind))` | none |
| The vendor's name in the table only | `CREATE TABLE quill_notes (id int)` | none, the rule above reads the table |
| A statement that only uses, changes or drops a column or an index | `ALTER TABLE notes DROP COLUMN quill_id, ALTER COLUMN quill_id SET NOT NULL` | none |
| A comment of the SQL | `CREATE TABLE notes (id int -- quill_id text` | none |
| A column without a type, as before `AS` and a query | `CREATE TABLE notes (quill_id) AS SELECT 1` | not read |
| A column behind a substitution without a comma between them | `CREATE TABLE notes (${shared} quill_id text)` | not read |
| A column of a view, of a type or of the result of a function | `CREATE VIEW notes_view (quill_id) AS SELECT 1` | not read |
| A statement put together from separate texts | `"ALTER TABLE notes " + "ADD COLUMN quill_id text"` | not read |

A place is `<file>::column <name> of <table>` or `<file>::index <name>`, each once for a file, with the vendor
it carries. The statement that creates a column and the one that adds it to an older table share one place. A
change that gives a recorded table a new name also gives its recorded columns a neutral name. What
the rule above says about unknown parts of a name holds here as well.

This rule looks at no other rule: a name that `vendor-name-in-call-argument` reads in a call such as
`text("quill_id")` is a place of its own. A spaced dot behind a schema and the rare forms of a new table are
not read, as above. Stated limits are also a substitution inside the keywords of a statement, as in
`CREATE ${unique}INDEX`, a column that only a query names, as in `AS SELECT id AS quill_id`, and a name declared
as an ordinary word. Two tables of a file whose names are both unknown share one place for the same column.

### `vendor-name-in-module-constant`

In the same product code roots, the gate reads each top-level `const` with an identifier
name, exported or not. It skips `declare const`, `using`, `await using`, destructuring, arrows
and function expressions. It reads the name, and the value when it is a plain string or a
template without substitutions after removing wrappers. It skips values with whitespace, web
links (`https://…`, `wss://…`, `//…`) and strings inside objects or arrays. A bare host name
such as `api.quill.example` counts.

The name and the value each give at most one finding, with the whole word and ledger rules
above. Both point to the name's line. This rule looks at no other rule: a place that another
rule also records stands in both lists, and goes from both when it is removed.

The rule below reads a web link. The rules for raw SQL read the tables, columns and indexes.

### `vendor-name-in-constant-web-link` (cinatra#7326)

Core writes no address of an outside vendor into a constant. In the same product code roots, the gate reads the
constants of the rule above whose value is an address with `http`, `https`, `ws` or `wss`. It compares the host
of the address with the vendor names, as whole words.

| Written form | Example | Result |
| --- | --- | --- |
| An address whose host carries the vendor's name | `const API_URL = "https://api.quill.example/v1"` | finding |
| An address of a web socket | `const FEED_URL = "wss://quill.example/feed"` | finding |
| A page that a person opens | `const KEYS_URL = "https://console.quill.example/keys"` | finding |
| An address of the product's own repository | `const DOCS_URL = "https://quill.example/example-org/product/docs"` | none |
| Another repository at the same host | `const TOOL_URL = "https://quill.example/example-org/tool"` | finding |
| The vendor's name behind the host only | `const PAGE_URL = "https://example.org/quill"` | none |
| A longer word | `const API_URL = "https://quilling.example"` | none |
| A text that holds an address | `const HELP = "See https://quill.example"` | none |
| A constant in a function, or a value in an object or a list | `const LINKS = { docs: "https://quill.example" }` | not read |
| A template with a substitution, a joined string or `new URL(…)` | `const API_URL = new URL("https://quill.example")` | not read |
| An address without a scheme | `const CDN_URL = "//cdn.quill.example/x.js"` | not read |

The own repository is the one that the `repository` field of the root `package.json` names: the same host, and a
path that starts with its owner and name. A place is `<file>::web link of constant <name>`, once for each
constant. This rule looks at no other rule: the name of the constant is a place of its own. The rows that are not
read are stated limits, and so are an address behind a fallback or a condition and a name declared as an ordinary
word.

### `vendor-name-in-local-function`

In the same product code roots, the gate reads the name of each function that a file declares and
does not export under that name. The rule `vendor-short-name-in-core-export` reads an exported name.
Whole word parts count, and a name gives one place per file, with the ledger rules above.

| Written form | Read |
| --- | --- |
| `function quillRun() {}` in a file, a function or a block, also `async` and a generator | yes |
| A variable that holds an arrow function or a `function` | yes |
| A variable that holds a function inside `useCallback(…)` or `React.useCallback(…)` | yes |
| A variable whose function stands after `??` or `\|\|`, or in a condition | yes |
| `export default function quillRun() {}` | yes |
| A function exported under another name | yes |
| A function exported under its own name | no, the export rule reads it |
| A variable that holds something else, also the result of a call | no |
| A method, or a property that holds a function | no, the rule below reads it |
| A parameter or a destructured name with a function as default | no |
| A variable that gets its function in a later assignment | no |

Parentheses, `as`, `satisfies` and `!` around a value change nothing.

### `vendor-name-in-function-property` (cinatra#7326)

In the same product code roots, the gate reads the name of each method, and of each property that holds a
function, in an object or a class. What holds a function is decided as in the rule above.

| Written form | Example | Result |
| --- | --- | --- |
| A method of an object or a class | `({ saveQuill() {} })` | finding |
| A getter or a setter | `({ get quill() { return 1; } })` | finding |
| A property of an object that holds a function | `({ saveQuill: () => 1 })` | finding |
| A property of a class that holds a function | `class Port { saveQuill = () => 1 }` | finding |
| A name in quotes, also in brackets | `({ "quill-connector": () => 1 })` | finding |
| A longer word | `({ quilling() {} })` | none |
| A property that holds something else | `({ saveQuill: save })` | none |
| A property without a value of its own | `({ saveQuill })` | none |
| A member of a type | `interface Port { saveQuill(): void }` | not read |
| A name from code, or a later assignment | `port.saveQuill = () => 1` | not read |

A place is `<file>::function property <name>`, once for each file. This rule looks at no other rule: a name that
a rule for object keys also records stands in both lists. Two recorded places stay in core. They belong to the
tool that installs skills from a repository that a person chooses, which is core's own function.

### `vendor-name-in-single-string-type` (cinatra#7326)

In the same product code roots, the gate reads a declaration whose type is one written string. A string in a
union belongs to `vendor-name-in-type-union`.

| Written form | Example | Result |
| --- | --- | --- |
| The type of a property in a type or an interface | `type Field = { kind: "quill-connect" }` | finding |
| The type of a property of a class | `class Field { kind: "quill-connect" }` | finding |
| The type of a parameter | `function open(kind: "quill-connect") {}` | finding |
| The type of a variable | `let kind: "quill-connect"` | finding |
| A type with a name | `type Kind = "quill-connect"` | finding |
| A longer word | `type Kind = "quilling"` | none |
| A text with whitespace or a web link | `type Kind = "Use quill"` | none |
| A member of a union | `type Kind = "quill-connect" \| "local"` | none, the rule for unions reads it |
| The name of the declaration only | `type Quill = "local"` | none |
| A string in a list, a type argument, an index or a result type | `type Kinds = ["quill-connect"]` | not read |
| A template with a substitution | ``type Kind = `quill-${string}` `` | not read |

Parentheses around the string and a template without a substitution change nothing. A place is
`<file>::single string type <string> of <declaration>`, once for each file.

### `vendor-name-in-permitted-value`

In the same product code roots, the gate reads the strings that a schema or a top-level constant
list permits. A schema that takes its list by name, also from another file, is covered where the
list stands. A `const` counts as in the rule above.

| Written form | Read |
| --- | --- |
| `z.literal("quill")` and `z.literal(["quill"])` | yes |
| `z.enum(["quill"])` | yes |
| `.default("quill")` on a schema that starts with `z.` | yes |
| `enum: ["quill"]` in a JSON schema: an object with a `type`, or one directly under `properties`, `$defs`, `items`, `anyOf`, `oneOf` or `allOf` | yes |
| `enum` in the data under `examples`, `default`, `const` or `enum`, or in another object | no |
| `const KINDS = ["quill"]` at the top level | yes |
| `const KINDS = new Set(["quill"])` or `Object.freeze(["quill"])` at the top level | yes |
| A list in a function or behind another call | no |
| `let`, `var` and `declare const` | no |
| An object or a list inside a list | no |
| A template with a substitution, or a name in place of the string | no |
| A text with whitespace or a web link | no |
| `.describe("…")` and other texts of a schema | no |
| A schema in parentheses, as in `(z.string()).default("quill")` | yes |
| A schema in a `.json` file | no |

Parentheses, `as`, `satisfies`, `<T>` and `!` around a value or any part of a schema that starts with
`z.` change nothing. A value gives one place per list and file, and one per file for all its schemas,
with the whole word and ledger rules above.
Limit: lists between a keyword and its object do not count, so the object in
`items: [[{ enum: ["quill"] }]]` is read as if it stood directly under `items`.


### `vendor-name-in-call-argument`

In the same product code roots, the gate reads the plain strings that core hands to a call.

| Written form | Read |
| --- | --- |
| `getSurface("quill")`, at any depth of the file and in any position of the arguments | yes |
| `port.read("quill")` and `port?.read?.("quill")` | yes |
| `new QuotaError("quill")` | yes |
| ``getSurface(`quill`)`` without a substitution | yes |
| `text("quill_id")` and other names of tables, columns and indexes in the query builder | yes |
| A string in an object that is handed over | no, `vendor-name-in-call-object` reads it |
| A string in a list that is handed over | no, `vendor-name-in-call-list` reads it |
| A template with a substitution, a joined string, or a name in place of the string | no |
| A text with whitespace or a web link | no |
| The address, the first argument, of `import("…")`, `require("…")` and `require.resolve("…")`, also written `module.require` | no, that is an import |
| A call behind a loaded module, such as `require("./parts").getSurface("quill")` | yes |
| The first argument of `literal` and `default` on a schema that starts with `z.` | no, the permitted value rule reads it |
| The first argument of `describe` on such a schema | no, that is a text |
| Any other call on such a schema, such as `z.string().startsWith("quill")` | yes |
| An attribute of a component | no, `vendor-name-in-jsx-attribute` reads it |
| A tagged template | no |

Parentheses, `as`, `satisfies`, `<T>` and `!` around a value or any part of the call change nothing.
Each value gives one place per called name and file, with the whole word and ledger rules above.
Control characters are left out of the recorded name.

### `vendor-name-in-call-object` (cinatra#7326)

In the same product code roots, the gate reads the property values in an object that is written directly
as an argument of a call or of `new`, and in the objects written inside it. Only a value that is a plain
string counts.

| Written form | Example | Result |
| --- | --- | --- |
| A property value of the object | `connect({ provider: "quill" })` | finding |
| The object in any position of the arguments, at any depth of the file | `connect(1, { provider: "quill" })` | finding |
| A call of a member, also in a chain | `port?.connect?.({ provider: "quill" })` | finding |
| An object handed to `new` | `new connect({ provider: "quill" })` | finding |
| An object inside the object | `connect({ from: { provider: "quill" } })` | finding |
| A template without a substitution | ``connect({ provider: `quill` })`` | finding |
| The name as whole word parts, in any writing | `connect({ code: "quill-not-ready" })` | finding |
| A longer word that only holds the letters | `connect({ provider: "quilling" })` | none |
| A text with whitespace or a web link | `connect({ title: "Use quill" })` | none |
| The name of a property | `connect({ quill: 1 })` | none |
| An object that is not written in the call | `const a = { provider: "quill" }; connect(a)` | none |
| A string in a function inside the object | `connect({ run() { return "quill"; } })` | none |
| A string in a list, also in a list inside the object | `connect({ providers: ["quill"] })` | none, `vendor-name-in-call-list` reads it |
| An object in a list | `connect([{ provider: "quill" }])` | none, `vendor-name-in-call-list` reads it |
| An attribute of a component | `<Connect provider="quill" />` | none, `vendor-name-in-jsx-attribute` reads it |
| A spread, a condition, a joined string or a template with a substitution as the value | `connect({ provider: on ? "quill" : "" })` | not read |

Parentheses, `as`, `satisfies`, `<T>` and `!` around a value, an object or any part of the call change
nothing. A call inside the object is read as a call of its own. Each value gives one place per called name
and file, with the whole word and ledger rules above; the names of the properties are not part of it.

The called name comes from what stands in front of the arguments. The table decides it for every kind of
expression that the parser has:

- A name, and the last part of a chain, are the called name. A key in brackets that is written as a string
  or a number counts like such a part; any other key gives its text in brackets.
- Parentheses, `as`, `satisfies`, `<T>` and `!` around the whole of it are left out.
- Every other kind has its whole written text. Each run of comments, spaces and line breaks between two parts
  of the code counts as one space, and control characters are left out. An edit of that text gives a new
  place, as a new name does.
- A function or a class that is called where it stands has the name `a call`: it has no name, and its text
  would change the recorded place with every edit of its body.

| Kind of the parser | Written in front of the arguments | Called name |
| --- | --- | --- |
| Identifier | `connect` | `connect` |
| PropertyAccessExpression | `port?.connect` | `connect` |
| ElementAccessExpression | `handlers["grant"]` | `grant` |
| ElementAccessExpression | `handlers[0]` | `0` |
| ElementAccessExpression | `handlers[key]` | `[key]` |
| ParenthesizedExpression | `(connect)` | `connect` |
| AsExpression | `(connect as Run)` | `connect` |
| SatisfiesExpression | `(connect satisfies Run)` | `connect` |
| TypeAssertionExpression | `(<Run>connect)` | `connect` |
| NonNullExpression | `connect!` | `connect` |
| CallExpression | `load(kind)` | `load(kind)` |
| NewExpression | `(new Loader(kind))` | `new Loader(kind)` |
| AwaitExpression | `(await load())` | `await load()` |
| YieldExpression | `(yield load)` | `yield load` |
| BinaryExpression | `(deps.load ?? load)` | `deps.load ?? load` |
| ConditionalExpression | `(strict ? load : save)` | `strict ? load : save` |
| ExpressionWithTypeArguments | `(load<Kind>)` | `load<Kind>` |
| TaggedTemplateExpression | `` load`kind` `` | `` load`kind` `` |
| SuperKeyword | `super` | `super` |
| ImportKeyword | `import` | `import` |
| ThisKeyword | `this` | `this` |
| MetaProperty | `import.meta` | `import.meta` |
| DeleteExpression | `(delete port.load)` | `delete port.load` |
| TypeOfExpression | `(typeof load)` | `typeof load` |
| VoidExpression | `(void load)` | `void load` |
| PrefixUnaryExpression | `(!load)` | `!load` |
| PostfixUnaryExpression | `(count++)` | `count++` |
| ArrayLiteralExpression | `[load]` | `[load]` |
| ObjectLiteralExpression | `({ load })` | `{ load }` |
| TemplateExpression | `` `load${kind}` `` | `` `load${kind}` `` |
| NoSubstitutionTemplateLiteral | `` `load` `` | `` `load` `` |
| StringLiteral | `"load"` | `"load"` |
| NumericLiteral | `1` | `1` |
| BigIntLiteral | `1n` | `1n` |
| RegularExpressionLiteral | `/load/` | `/load/` |
| TrueKeyword | `true` | `true` |
| FalseKeyword | `false` | `false` |
| NullKeyword | `null` | `null` |
| JsxElement | `(<Load></Load>)` | `<Load></Load>` |
| JsxSelfClosingElement | `(<Load />)` | `<Load />` |
| JsxFragment | `(<></>)` | `<></>` |
| ArrowFunction | `(() => load())` | `a call` |
| FunctionExpression | `(function () { load(); })` | `a call` |
| ClassExpression | `(class {})` | `a call` |
| PrivateIdentifier | never | none |
| SpreadElement | never | none |
| OmittedExpression | never | none |
| CommaListExpression | never | none |
| MissingDeclaration | never | none |
| PartiallyEmittedExpression | never | none |

Stated limits: calls with the same called name in one file share the place of a value. So `new`, type
arguments and what stands in front of the last part of a chain tell no calls apart (`port.connect` and
`other.connect`), and neither do two functions or classes that are called where they stand. The six kinds
at the end of the table stand in front of arguments in no valid source: they stand only inside another
expression or a list, or the compiler makes them itself.

This rule looks at no other rule: a place that another rule also records stands in both lists, and goes from
both when it is removed. Two recorded places name the origin of an imported agent and stay in core.

Spreads, conditions, joined strings and templates
with a substitution are stated limits, and so is an object behind a condition or a fallback, such as
`connect(on ? { provider: "quill" } : {})`.

### `vendor-name-in-call-list` (cinatra#7326)

In the same product code roots, the gate reads the values in a list that is written in an argument of a call
or of `new`: directly as the argument, or inside an object or another list there. An object in such a list
counts with its property values. Only a value that is a plain string counts.

| Written form | Example | Result |
| --- | --- | --- |
| A value of the list | `connect(["quill"])` | finding |
| The list in any position of the arguments, at any depth of the file | `connect(1, ["quill"])` | finding |
| A call of a member, also in a chain | `port?.connect?.(["quill"])` | finding |
| A list handed to `new` | `new connect(["quill"])` | finding |
| A list in a list | `connect([["quill", 1]])` | finding |
| A list in an object | `connect({ providers: ["quill"] })` | finding |
| An object in a list | `connect([{ provider: "quill" }])` | finding |
| A template without a substitution | ``connect([`quill`])`` | finding |
| The name as whole word parts, in any writing | `connect(["quill-not-ready"])` | finding |
| A longer word that only holds the letters | `connect(["quilling"])` | none |
| A text with whitespace or a web link | `connect(["Use quill"])` | none |
| The name of a property, or a name in place of the string | `connect([{ quill: 1 }, quill])` | none |
| A list that is not written in the call | `const a = ["quill"]; connect(a)` | none |
| A list that is itself asked | `["quill"].includes(kind)` | none |
| A string in a function inside the list | `connect([() => "quill"])` | none |
| A value of an object outside every list | `connect({ provider: "quill" })` | none, `vendor-name-in-call-object` reads it |
| An attribute of a component | `<Connect providers={["quill"]} />` | none, `vendor-name-in-jsx-attribute` reads it |
| A spread, a condition, a joined string or a template with a substitution in the list | `connect([on ? "quill" : ""])` | not read |
| A list behind a spread, a condition, a fallback or a method | `connect(on ? ["quill"] : [])` | not read |

Parentheses, `as`, `satisfies`, `<T>` and `!` around a value, a list, an object or any part of the call change
nothing. A call inside the list is read as a call of its own. Each value gives one place per called name and
file, with the whole word and ledger rules above. The called name is the one of `vendor-name-in-call-object`,
with its table and its limits: two calls of `new Set` in one file share the place of a value.

This rule looks at no other rule. A list that `vendor-name-in-permitted-value` or
`pack-short-name-set-in-core` also records, such as `const KINDS = new Set(["quill"])` or
`z.enum(["quill"])`, stands in both lists, and goes from both when it is removed. Seven recorded places stay in
core: folders that core skips when it reads a repository, the host of public archives and two color themes of a
library.

The two rows with a spread or a condition are stated limits, and so is a list with a method called on it,
such as `connect(["quill"].filter(Boolean))`.

### `vendor-name-in-jsx-attribute` (cinatra#7326)

In the same product code roots, the gate reads the attributes that core gives to a component or to an element
of the page. It reads the value of the attribute, bare or in braces, and the values in an object or a list that
is written there, at any depth. Only a value that is a plain string counts.

| Written form | Example | Result |
| --- | --- | --- |
| The value of an attribute | `<Connect provider="quill" />` | finding |
| The value in braces, also as a template without a substitution | `<Connect provider={"quill"} />` | finding |
| A component with content, or at any depth of the file | `<Connect provider="quill">Local</Connect>` | finding |
| A component that is a member | `<ui.Connect provider="quill" />` | finding |
| A property value of an object | `<Connect provider={{ from: "quill" }} />` | finding |
| A value of a list | `<Connect provider={["quill"]} />` | finding |
| The name as whole word parts, in any writing | `<Connect provider="quill-not-ready" />` | finding |
| The name beside any other character, as in an address or a reference | `<Connect provider="/run?kind=quill" />` | finding |
| A longer word that only holds the letters | `<Connect provider="quilling" />` | none |
| A text with whitespace or a web link | `<Connect provider="Use quill" />` | none |
| A name in place of the string, or the name of a property | `<Connect provider={quill} />` | none |
| A string in a function | `<Connect provider={() => "quill"} />` | none |
| A string that is handed to a call | `<Connect provider={pick("quill")} />` | none, the rules for calls read it |
| The content of a component | `<Connect>quill</Connect>` | not read |
| The name of an attribute or of a component | `<Connect quillReady />` | none, the rule below reads the attribute |
| A spread, a condition, a fallback, a joined string or a template with a substitution | `<Connect provider={on ? "quill" : ""} />` | not read |
| A character reference | `<Connect provider="&#113;uill" />` | not read |

Parentheses, `as`, `satisfies` and `!` around a value, an object or a list change nothing. A component inside
an attribute is read as a component of its own. A place is the name of the attribute, the value and the name of
the component, once per file, with the whole word and ledger rules above. Two buttons with the same attribute
and value in one file share a place, which leaves the record when both are gone. The name of the component is
the one that `vendor-name-in-call-object` gives to what is called: the last part of a chain.

This rule looks at no other rule: a place that another rule also records stands in both lists, and goes from
both when it is removed. Eight recorded places stay in core. They belong to the form that takes an extension
from a repository that a person chooses, which is core's own function.

The rows that are not read are stated limits, and so is a name declared as an ordinary word.

### `vendor-name-in-jsx-attribute-name` (cinatra#7326)

In the same product code roots, the gate reads the name of each attribute that core writes at a component or at
an element of the page, whatever its value is.

| Written form | Example | Result |
| --- | --- | --- |
| The name of an attribute with a value | `<Connect quillReady={ready} />` | finding |
| The name of an attribute without a value | `<Connect quillReady />` | finding |
| An attribute of an element of the page | `<p data-quill="1" />` | finding |
| A longer word | `<Connect quilling />` | none |
| The value of an attribute | `<Connect provider="quill" />` | none, the rule above reads it |
| The name of a component | `<Quill ready />` | none |
| A spread | `<Connect {...{ quillReady: true }} />` | not read |

A place is `<file>::attribute name <name> of <component>`, once for each file, with the component named as in
the rule above. The rules for attribute names, for functions in properties and for single string types do not
read a name declared as an ordinary word.

### Vendor names in stack files (cinatra#7328, stages 1 and 3–5)

An extension brings its own service declaration. Stage 1 keeps `vendor-name-in-stack-file`
for root Compose files, the root `Dockerfile` and the `Makefile`.
The `vendor-name-in-docker-and-config-file` rule covers Dockerfiles, YAML and
JSON under `docker/` and all JSON under `config/`, including the upgrade matrix.
Stage 5 adds `vendor-name-in-docker-lock-file` for files named exactly `pins.lock`.

All three rules use the same combined names and whole word comparison as the three positions above.

- In root `docker-compose*.yml` and `docker-compose*.yaml` files and every `.yml`
  and `.yaml` file at any depth under `docker/`, it reads all string
  keys and values in each YAML document. It reads anchored content where it is written
  and leaves aliases unexpanded.
- In every `.json` file at any depth under `config/`, including the upgrade matrix,
  it reads every key and each string value without whitespace. In
  `config/build-config.manifest.json` it skips the top-level `//` member and
  the `comment` members of items in `next*Packages` lists.
- At any depth under `docker/`, outside folders named `tests`, the rules read
  `.json` files and `pins.lock` as JSON. Both use the same entry keys and parse
  error findings and read every key and each string value without whitespace.
  Other `.lock` files are outside the lock rule.

Each rule splits each string or build line at every character except Unicode letters,
decimal digits, `.`, `_` and `-`. It reads the text as written and again with
`\a`, `\b`, `\f`, `\n`, `\r`, `\t` and `\v` treated as spaces. Each matching
name gets its own ledger entry. For example, `quill-login` carries both `quill` and
`quillLogin`.

In YAML and JSON, a place is the first two levels of a path, such as
`services.worker`. A top-level scalar has its own entry. Each name counts once
per entry, including everything below it. The key is `<file>::entry <entry> carries <vendor>`.
When separate entries produce the same key, even across YAML documents, the
second and later findings append ` (occurrence 2)`, ` (occurrence 3)` and so on.
Unrelated entries and empty documents do not affect the count.

- A nonempty string key made only of Unicode letters, decimal digits, `_` and `-`
  appears as written. Other strings use JSON quoting, including `""`. Numbers,
  booleans and null use parentheses, as in `(1)`. A list, map or alias key uses
  `?` followed by its quoted JSON text.
- A list item uses the first string field in this order — `id`, `name`, `case`,
  `alias`, `package`, `file`. Otherwise it uses the string itself for a string
  item or the item's JSON text. The identity goes in brackets under the same
  quoting rules, with digits alone always quoted, as in `services["0"]`.

The finding points to the entry line in YAML and line 1 in JSON. A parse error in
either format produces a finding, including a duplicate service key in one YAML map.

At any depth under `docker/`, `vendor-name-in-docker-and-config-file` reads
`Dockerfile`, `Dockerfile.<name>` and `<name>.Dockerfile` with a nonempty name.
It reads a file matching both patterns, such as `Dockerfile.dev.Dockerfile`, once.
It skips filenames ending in `.dockerignore`, `.bak`, `.backup`, `.orig`,
`.rej`, `.old`, `.tmp`, `.swp` or `~`. In these Dockerfiles and the root `Dockerfile` and
`Makefile`, the applicable rule reads each line except those whose first nonblank
character is `#`. This includes host names in download addresses.
Each line is a place. A name counts once per line. Its first matching line gets
`<file>::text carries <vendor>`. Later matching lines append ` (occurrence 2)`,
` (occurrence 3)` and so on.

The next stage covers Python and PHP source files under `docker/`, read with a
parser of the language. These rules also skip patches and README files.

### `vendor-client-in-bundle-externals` (cinatra#7328, stage 2)

The build generates the `serverExternalPackages` list in `next.config.ts` from
core's hand-kept list and the pinned connectors' declarations. This rule checks
only the hand-kept list, `nextServerExternalPackages` in
`config/build-config.manifest.json`. It reads only nonblank string values of
`package` and ignores all other fields. An absent manifest, invalid JSON, or
a missing or non-array list gives this rule nothing to read. The generator
in `scripts/config/generate-build-config.mjs` validates the manifest.

The rule reports a package when one of these conditions holds.

- A pinned extension with `cinatra.kind` equal to `connector` lists it in
  `dependencies` and the `dependencies` map in
  `scripts/audit/core-outside-system-gate.allow.json` omits it. Development
  and peer dependencies do not count.
- It appears in `dependencies[].name` in
  `scripts/audit/core-outside-system-gate.recorded.json` or belongs to the npm
  scope of an unscoped name recorded there. For example, `quill` covers `@quill/core`.
- It is not in the `dependencies` map of the allow list, and no package of that map
  brings it. `pnpm-lock.yaml` gives what they bring: the rule starts at the
  `dependencies` of the root and of `packages/*` that the map holds, and follows
  `dependencies` and `optionalDependencies` of `snapshots` at any depth. It reads the
  lockfile only when a name is not in the map, and stops when the lockfile gives no
  `dependencies` for the root or no `snapshots`.

This rule starts with no recorded places. The gate fails closed on unreadable
pinned manifests or either unreadable list.
Each reported package has one key,
`config/build-config.manifest.json::external package <name>`, at line 1.
**Stated limit.** A package that an allowed dependency brings and no connector
names produces no finding.

### `connector-short-name-in-core-address` (cinatra#7772)

Core reads a connector's address from the registry or the connector's declaration.
The gate reads every string and template in the vendor rules' product files that starts with one
slash:

| What stands in core | Example | Result |
| --- | --- | --- |
| A string in any place of the code | `open("/connectors/quill")` | finding |
| A string as a JSX attribute | `<a href="/connectors/quill" />` | finding |
| A string as a type | `type Link = "/connectors/quill"` | finding |
| A string as a module name or as the argument of a loader | `require.resolve("/connectors/quill")` | finding |
| The name as a whole path segment | `"/connectors/quill/setup"` | finding |
| The name as a whole query value | `"/tools?tool=quill"` | finding |
| A longer segment or value | `"/connectors/quill-pen"` | none |
| The name as a query name | `"/tools?quill=on"` | none |
| The name after `#` | `"/tools#/quill"` | none |
| A text that starts with two slashes or with none | `"//host/quill"` | none |
| A template with the name as a whole segment or value of its fixed parts | `` `/connectors/quill/${tab}` `` | finding |
| A template with a substitution that touches the name | `` `/connectors/quill${tab}` `` | none |
| A template that starts with a substitution | `` `${base}/connectors/quill` `` | not read |
| JSX text | `<code>/connectors/quill</code>` | not read |

A connector is a pinned package whose manifest says `cinatra.kind: "connector"`. Its names are what
the same manifest declares: `cinatra.slug`, `cinatra.llmProvider.provider` and each of
`cinatra.connectionKeys`. The spelling must be the same. A package name says neither that a package
is a connector nor what it is called. An address that core serves itself is a finding too.
A recorded place holds the complete address, with `${…}` for a substitution. Another address of the
same connector is a new finding, and the recorded one is stale.

The next stage covers templates that start with a substitution, JSX text, addresses put together from
separate texts, addresses in JSON and Markdown, and a short name that no manifest declares, such as
`a2a-server`.

### Retired word rules (cinatra#5060)

The five `registry-word-in-core*` rules (host job names, host capability ids, capability id
arguments, exported and local capability constants) matched names against a list of border words.
They are removed: an extension may have any name, so a list of words cannot be the border. Their
ledger entries are gone and the rule ids stand in `RETIRED_RULES` of the gate, so a base ledger that
still ratchets them does not fail; a head ledger cannot name them. The vendor and domain modules
those words found in core are tracked by their clean-up issues
(cinatra#4513 to cinatra#4530), not by a check.

### The tool-name check (cinatra#4531, cinatra#5355)

`src/lib/__tests__/extension-border-tool-names.test.ts` fails when core names a tool that an
extension registers, read from the host's own registration, as a string token, an unquoted
property name or a prefix of such names; its shrink-only list is
`extension-border-tool-names.recorded.json`. The `json-key` reading adds the object keys of the JSON
files the JSON rules above read (`src/`, `packages/`, the root's direct children, `config/`), at any
depth, as `JSON.parse` gives them; a file that does not parse fails the check with its name. A
string value in a JSON file is not read.

### `connector.starts-agent` and `connector.calls-chat-route` (cinatra#7330, stage 1)

A connector talks to an outside system. It starts no agent and calls no chat route. The two rules
belong to the shared extension check (`packages/extensions/check`), not to the border gate, and
judge packages of the kind connector only.

- `connector.starts-agent` refuses the capability id `@cinatra-ai/host:content-editor-dispatch` as a
  whole string, and `contentEditorDispatch` as a name or a whole string, whatever the file imports. The
  cost: a connector's own thing of exactly this name is refused too. No pinned connector has one.
- `connector.calls-chat-route` refuses `/api/chat` or `/api/assistants/chat` as the first argument of
  `fetch`, `x.fetch` or `x["fetch"]`. Parentheses, `x as T`, `<T>x`, `x satisfies T` and `x!` around the
  route, the called function or the key `"fetch"` change nothing.

The check of a file list reads all code in the list. The check of a package folder reads all code under
`src/`, all published code, and the declared server entry (`cinatra.serverEntry`), published or not. Both
leave out files named `*.test.*` or `*.spec.*`, files under a `__tests__` folder, type declarations and
`node_modules`. The install of an extension does not run the two rules.

#### Limits

Not read in any file: a route or an id built from parts or taken from a constant, a longer route such as
`/api/chat/undo-candidate`, an escaped spelling, a call of `fetch` in any other form, and a comment.
A link in a package folder is not read.

#### Next stage

The check of a package folder does not follow imports: a file outside `src/` that is not published and
that other code of the package loads is not read. No pinned connector loads such a file.

## What the gate does not see

A text scan reads what is written, so the border rules find a crossing through the
thing that names a pack: a physical table prefix, a declared type id, a package name,
a tool name or a vendor name. Review still has to catch a copied constant whose name
and value carry no such clue. A name assembled at run time rather than written —
`"ext_" + "cinatra_ai_" + suffix`, or a package name built by concatenation — is not a
written name and is not caught; the rules read literals. A comment written inside a
template expression is kept rather than masked, which can only ever report a crossing
that is not one, never hide one. The line-count ratchet on a pack-shaped core module
is a size ratchet, not a content one: a module may be edited inside its recorded size,
and the text rules still run over every file inside it. A tree missing either committed
lock is refused rather than scanned, because an empty pack universe would turn the type
id and passthrough rules off without saying so. An empty development lock is accepted when
the required lock names a package (the product's loader accepts it too); an empty required
lock, a missing lock, or two locks that together name no package fail. A missing ledger is refused for
the same reason: an absent ledger is not an empty one. The ledger-growth check needs the
default branch in the checkout; where a shallow clone cannot produce it, the check is
skipped and the named-and-justified rules still stand.

The gate runs as part of the packages/extensions suite
(`packages/extensions/src/__tests__/core-extension-border.test.ts`), which the
canonical extension invariants job runs whole — so a border regression fails a
required check. Run it directly with
`node scripts/ci/core-extension-border-gate.mjs` (add `--report` to list every
crossing, ledger entries included).
