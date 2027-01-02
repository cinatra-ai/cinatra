# Extension-coupling audit gates — classification, exemption policy, end-state

This document is the reference the extension-coupling gates point at. It
defines the shared reference taxonomy, the strict exemption policy, and the
**zero-floor end-state** (cinatra#151 Stage 7 — the close of the zero-floor
IoC epic, built on the zero-tolerance flip cinatra-ai/cinatra#36 that closed
the IoC Runtime Cutover epic #24 — completed in BOTH directions by the
cinatra#172 flip).

These gates pin a **LEXEME** — a concrete extension package NAME
(`@scope/ext`) or an `extensions/<scope>/<name>` path/import — not extension
**IDENTITY**. Under that lexeme reading the zero-floor end-state holds: no
hand-written host code imports or names a concrete extension package *lexeme*,
no extension imports host `@/` modules / other extensions / non-SDK
first-party packages, and the gates are pinned so none ever can again.

What the lexeme gates do NOT cover is the **identity surface**: the parallel
slug / route / env-var / capability-id strings by which producer and consumer
match each other BY NAME. The owner ruled (the identity-surface ruling,
"the middle path") that the unavoidable identity references are a documented
**exempt class** (see [Identity-surface exempt class](#identity-surface-exempt-class)
below), and that the two genuinely DANGEROUS identity-coupling kinds are FIXED
and guarded by the stateless `identity-coupling-gate.mjs`. So the strict
statements in this document are precise under the lexeme reading and are
EXPLICITLY bounded that way wherever an identity reading would over-claim.

## The six properties of the border and the check that holds each

The border between core and the extensions has six properties. Each one is
stated here in one sentence, with the checks that hold it today, the recorded
list each check keeps (named by file, so its size is read from the file) with
the rule that guards the list, and what is not held yet. The epic is
cinatra#5056. A comparison of a list with the base runs only when the run
names a base; a run that names none compares nothing.

Which jobs are required. Branch protection on main requires the jobs `gates`
and `gates-pnpm` of the jobs named below. Every other job named below is
listed as an expected check in `.github/merge-readiness.json`, which the merge
road reads. It is not in the branch protection list. That includes the job
"Extension conformance gate (materialized tree)" of
`.github/workflows/extension-conformance-gate.yml` (cinatra#3968).

Where the two checks of cinatra#3968 run (read on main at bde721622):

- `scripts/audit/application-border-gate.mjs` (class 4, `setup`) runs in the
  required job `gates-pnpm`, step "Border floors — base guard". On a pull
  request the job runs only when a changed path matches the filter of the job
  "Detect changed paths (gates-pnpm)" (`.github/workflows/gates.yml`; it names
  `src/**`, `packages/**`, `scripts/audit/**` and the gate's other inputs);
  otherwise it reports `skipped`, which branch protection and the merge road
  (an expected check marked `skippable`) accept.
- `scripts/extensions/conformance-gate.mjs` (rule
  `imports.sharing-panels-in-extension`) scans the pinned extensions in the job
  "Extension conformance gate (materialized tree)" of
  `.github/workflows/extension-conformance-gate.yml`. That workflow triggers
  on `push` and `pull_request` with a `paths` list and on `merge_group`. The
  lists name the root `package.json` (its `cinatra.devExtensions` list is the
  set of repositories that are cloned) and
  `packages/cli/src/cinatra-dev-extensions.mjs` and
  `packages/cli/src/dev-repo-sync.mjs`, which clone them. The step scans
  the scan set: every package the required lock pins and every declared dev
  extension, of any scope, where the product clones it (`destDirForExtension`,
  an entry's own `path` included). `node scripts/ci/sync-dev-extensions.mjs
  --destinations-file <file>` writes the folders to a file and prints their
  count, and fails by name when one cannot be scanned (a package the required
  lock pins with no dev mapping is not materialized by this job); the step
  fails unless the file's folders, that count and the scan set's own count
  (`--count-scan-set`) agree and it scanned each folder. The lists also name
  `packages/cli/src/prod-extension-acquisition.mjs`, whose reader of the
  required lock the scan set uses, and `scripts/ci/merge-group-path-select.mjs`,
  which compares both paths of a rename. GitHub applies no
  `paths` filter to `merge_group`, so the job "Extension conformance queue
  path selection" (`scripts/ci/merge-group-path-select.mjs`) answers the path
  question for a queue candidate against the `pull_request` list. The scan is
  an expected check of the merge road, marked `skippable`: a red or missing
  scan on a pull request whose paths match holds the merge, and a pull
  request whose paths do not match does not wait for it. It is not in the
  branch protection list. The rule's own tests
  (`scripts/extensions/__tests__/conformance-role-rules.test.mjs`) run in the
  job "Perpetual core invariants (loops, ratchets, unit tiers)", an expected
  check of the merge road.

1. **Core contains no identifier an installed extension declares.**
   - `scripts/ci/core-extension-border-gate.mjs`, job `gates-pnpm`, step
     "Core/extension border — base guard". The job runs on every event other
     than a pull request and, on a pull request, when a changed path matches the
     filter of the job "Detect changed paths (gates-pnpm)" in
     `.github/workflows/gates.yml` (not for a pull request from a branch of
     this repository named `merge-queue/` or `merge-batch/`). The gate
     reads core's product code (`src/` and `packages/`) and its JSON. Its rules
     include: a short name of a pinned extension (its package name without the
     scope, taken from the two lock files); an object type id, or a namespace of
     one, that a pinned manifest claims; and a name in a core step-screen kind
     table or in a core `…TOOLS` set that carries a word run of a pinned
     package name. The `unused-step-kind` rule refuses any step-screen table key
     absent from every pinned manifest’s `cinatra.fieldRenderers[].kind`.
     For names and values that core holds for one extension family
     (cinatra#5354), it has four more rules: `single-family-step-kind-in-core`
     (a kind of a core step-screen kind table that only one extension family
     uses, read from the pinned manifests), `pack-named-core-tool` (a tool that
     core registers by a `server.registerTool("<name>", ...)` call under a name
     that starts with two or more words of a pinned package name),
     `pack-named-core-tool-table` (the same name rule for a key, in any quote
     style, of a table that a core registration loop looks its tool names up
     in), `pack-named-value-in-core` (a longer name in core, for example of a job,
     that starts with the complete short name, of two or more words, of an agent,
     artifact or skill package)
     and `pack-flow-shape-in-core` (a string in core that equals a shape
     value, `_shape` or `result_shape` of a passthrough step, that only the flow
     files of one extension family name). For a core page (cinatra#5361),
     `core-page-imports-vendor-named-module` reads a route entry file's
     relative or aliased import of a vendor-named module, and
     `core-page-imports-vendor-named-package-export` a bare import of a
     workspace package through the two export forms the packages use (an
     exact key with a string target or a one-level conditions object of
     strings); any other form is not judged; it is a rule of its own because a later stage of a rule on main
     is seeded once. `core-app-file-imports-vendor-named-module` reads, the
     same way, the product code files under `src/app` that are no route entry
     file.

     `vendor-short-name-key-in-core` reads vendor keys in declared identity
     tables. Without a declared table type, it looks for a computed read in
     the same file, such as `NAME[id]` or `this.table[id]`, and for one member
     level: the element access `NAME.inner[id]` or `NAME["inner"][id]` in reading
     position, where NAME is a variable without a declared type, its initializer
     is an object literal as written, and the member is written there under a
     plain identifier, string or number name as an object literal as written. Every
     declaration of NAME that is so written is read. The
     table is named `NAME.inner`. On a table read by its own name, string
     literal indices and tag operands do not establish a vendor lookup. On the
     member form only what is written at the place counts: one bare string or
     number literal is a fixed key, every other key (a tag operand, a name of a
     number or literal type, an asserted literal, a negative number, a
     calculation) is computed. A
     plain write and a delete are no read; `+=` and `++` are. Host port names stay
     exempt on this path. `vendor-connection-key-name-in-core` reuses this
     reading for connection keys with its own tag handling, and
     `vendor-outside-system-name-in-core` for the outside system a connector
     declares (cinatra#7560).
     Next stage (cinatra#7325): a declared type or a wrapper on either object,
     deeper levels, spreads, imported objects, aliases, computed destructuring
     (`const { [id]: value } = NAME.inner`) and computed member names
     (`["inner"]`, `[-1]`), and a value assigned after the declaration.

     Its tests run in the job "Canonical
     extension invariants".
     List: `scripts/ci/core-extension-border-baseline.json`. Against the base, a
     new entry, a new recorded file or a raised count fails (a new rule is
     seeded once).
   - `src/lib/__tests__/extension-border-tool-names.test.ts`. It starts the
     host's own registration, reads the tools the pinned extensions register,
     and fails when a string in core's code, or an unquoted property name of
     an object literal there, is exactly one of those names, or a prefix of
     them (such as `gmail_`, also at the head of a template with a
     substitution), and is not on the list. It runs in the root unit
     suite, job "Perpetual core invariants (loops, ratchets, unit tiers)",
     which clones the extensions; its repository case is skipped when the
     extension tree is not on disk (`CINATRA_REQUIRE_EXTENSIONS=1` makes that a
     failure), and the prefix reading is judged only with every pinned
     extension on disk. List:
     `src/lib/__tests__/extension-border-tool-names.recorded.json`. Against the
     base, an entry of a reading the base list names, or a raised count, fails;
     a reading the base list does not name may be seeded once by the change
     that adds it.
   - `scripts/audit/core-extension-instance-coupling-ban.mjs` (core names no
     extension package name and no `extensions/` path outside comments, tests
     and the generated manifest files) and
     `scripts/audit/core-extension-import-ban.mjs` (core imports no extension
     package in `src/` and `packages/*/src/`, outside tests and the generated
     files), job "Perpetual core invariants (loops, ratchets, unit tiers)".
     Both lists are pinned empty: a non-empty list fails.
   - `scripts/audit/core-pack-pin-gate.mjs`: a string in a core test or fixture
     that holds a pinned package name, its `extensions/` path or the start of a
     pinned commit (the module specifier of a type-only import and the files the
     manifest generator writes are not read). It
     runs as a unit test in the same job. List:
     `scripts/audit/core-pack-pin-gate.baseline.json`; a raised count fails and
     the list is compared with the base.
   - `scripts/audit/core-pack-tree-gate.mjs`: a core test or test helper that
     builds a path into the `extensions/` folder, and a flow in a JSON fixture
     without the marker of a made-up flow. It runs as a unit test in the same
     job. List: `scripts/audit/core-pack-tree-gate.baseline.json`; a new
     finding fails and the list is compared with the base.
   - `scripts/audit/application-border-gate.mjs`, job `gates-pnpm`, step
     "Border floors — base guard". It reads application code for an object type
     id that an extension claims, for growth of a listed module and for screen
     elements placed into a connector's setup page. List:
     `scripts/audit/application-border-gate.baseline.json`; against the base, a
     grown list fails, except a new object type key (and the ceiling its module
     then needs) whose file is byte-identical at the base; a section the base
     list does not hold yet is not compared.
   - `scripts/audit/core-domain-keyed-rule-gate.mjs` (cinatra#5849). It reads,
     by structure and from core alone, the field renderer conditions that read
     the field name or compare with a literal (strict-id conditions excepted),
     the keys of the drawing tables (typed with `FieldRendererProps`,
     `FieldRendererCondition` or `MidRunTranslator`) that are not components of
     the surface reader's catalogue, the enrichers that select a schema
     property by its name, and the string literals that name such a kind
     outside the tables or stand in a table's value. It runs as a unit test in the job "Perpetual core
     invariants (loops, ratchets, unit tiers)"; it has no workflow step of its
     own. List: `scripts/audit/core-domain-keyed-rule-gate.recorded.json`; an
     unlisted item, a gone or narrowed entry and a widened rule fail, and the
     list is compared with the base. Not held yet: the limits stated in
     `scripts/audit/core-domain-keyed-rule-gate.md`.
   - `scripts/audit/capability-lookup-gate.mjs` (cinatra#7808). The root
     Vitest suite checks SDK capability ids against core and pinned pack
     code. The recorded list may only shrink within a stage. See
     `scripts/audit/capability-lookup-gate.md` for scope and limits.
   - `scripts/audit/core-app-address-gate.mjs` (cinatra#8996). The root
     Vitest suite checks that the lists of app addresses in core name only
     addresses the app serves. The recorded list may only shrink. See
     `scripts/audit/core-app-address-gate.md` for scope and limits.
   - `scripts/audit/core-declared-value-gate.mjs` (cinatra#7327). It reads
     model ids, skill names and tool prefixes from pinned extensions.
     For skills it skips names made of letters and digits alone and exact
     job names from `BACKGROUND_JOB_NAMES`. It checks model ids as whole
     words in source text, the fixed parts of templates included, JSON keys and JSON string values. Ids made
     of letters and digits alone must fill the trimmed text. Skill names
     must fill a whole source string. The inventory supplies tool names. It runs
     as a unit test in the job "Perpetual core invariants (loops, ratchets,
     unit tiers)". The list lives in
     `scripts/audit/core-declared-value-gate.recorded.json`. An unlisted
     item, a changed count or a missing item fails. The base comparison
     rejects raised counts and new tool entries. A new model id or skill
     name needs at least as many matches in the same file at the base.
     Every declaring pack needs a new or moved pin. A skill name must
     also be absent from the base jobs. The list requires stage 6.
     A base list of an earlier stage is not compared. In screen texts of `.tsx`
     files and under text keys of `.ts` files it also refuses a word for a kind
     of record that only an extension declares (cinatra#8997).
     See `scripts/audit/core-declared-value-gate.md` for pin rules and limits.
   - `scripts/audit/core-own-scope-gate.mjs` (cinatra#7871). It reads the
     string literals, template pieces and regular expressions in core's product
     code that are core's own package scope or an open name in it, and the uses
     of a constant that holds one. It runs as a unit test in the job
     "Perpetual core invariants (loops, ratchets, unit tiers)"; it has no
     workflow step of its own. List:
     `scripts/audit/core-own-scope-gate.recorded.json`, with a reason for each
     place. See
     [core-own-scope-gate.md](core-own-scope-gate.md) for what it reads and
     its limits.
   - `scripts/audit/identity-coupling-gate.mjs`, job "Perpetual core
     invariants (loops, ratchets, unit tiers)". It reads public-route
     exemptions that name an extension and capability id literals that core
     re-declares. It has no list.
   - Type ids are recorded in one place: the rule `pack-type-id-in-core` of
     `scripts/ci/core-extension-border-gate.mjs`, with its ledger
     `scripts/ci/core-extension-border-baseline.json`. The application border
     check keeps no type id list of its own; its ceilings are derived from that
     ledger.
   - Not held yet: the short names come from the lock files, not from the
     manifests. The tool-name test reads a name built at run time only from
     its fixed head: the head of a template with a substitution
     (`` `gmail_${verb}` ``) and a string literal of a `+` chain
     (`"gmail_" + verb`), when that head is a prefix of extension tool names.
     It does not read a head held in a variable, a prefix built from two
     parts, a separator inside the substitution, a fixed part after a
     substitution, or a name assembled by `concat()`, `join()` or `+=`.
2. **Connectors own outside hosts, connected systems' paths and vendor SDKs.**
   - `scripts/audit/core-outside-system-gate.mjs`. It reads the dependencies of
     core's package manifests against an allow list, and the fixed outside
     URLs in network calls in core's code. It also checks direct `fetch` calls
     under `scripts/` (`fixed-outside-host-in-script`), fixed outside addresses
     in `.sh` files there (`fixed-outside-host-in-shell-script`) and selected install
     commands by exact text (`install-script-text`). It runs as a unit test in the job
     "Perpetual core invariants (loops, ratchets, unit tiers)"; it has no
     workflow step of its own. List:
     `scripts/audit/core-outside-system-gate.recorded.json`; each entry names
     the issue that removes it, and the list is compared with the base.
   - The `connected-address-path` rule checks untagged templates, `+` chains and
     `new URL` expressions for paths on `instanceUrl`, `serverUrl` or `siteUrl`.
     See “Connected system addresses” in
     [core-outside-system-gate.md](core-outside-system-gate.md).
   - See [the gate page](core-outside-system-gate.md) for the files, calls,
     address forms and install commands covered by each rule.
3. **Every extension point works for an extension core does not know.**
   - `src/lib/__tests__/made-up-extension-border-proof.test.ts`. It installs
     made-up packages of four kinds through the install road and asks, for each
     extension point, whether the contribution reaches its consumer in core. A
     point that does not work stands on the expected-failure list inside the
     test (today the made-up LLM provider points, with cinatra#5115 and
     cinatra#5116). It runs in the root unit suite, job "Perpetual core invariants
     (loops, ratchets, unit tiers)". Against the base, an entry for a point the
     base already has fails; the entry of a point new in the change is its seed.
   - `tests/e2e/extensions-upload/upload-any-kind.spec.ts`, job "Extensions
     upload browser e2e" (`extensions-upload-e2e`) of
     `.github/workflows/e2e-app-suites.yml`. The job builds the production
     application, starts it, and uploads a made-up connector, agent, artifact
     and skill through the Upload Extension screen. The job is listed as an
     expected check in `.github/merge-readiness.json`; it is not in the branch
     protection list.
   - `tests/e2e/extensions-upload/made-up-agent-run.spec.ts`, same job, with
     the job's flow runtime container over the upload mount (cinatra#5380). A
     made-up agent built from scratch is uploaded through the screen and the
     runtime serves its card; it is started from its declared start input, its
     trigger is chosen on the run page, its schema-only gate is drawn by the
     generic form and answered, and the run completes with its end outputs
     stored with the run. Not proven there: the made-up tool offered to a run
     and called (cinatra#5560). The stored object of a bound output is proven in
     the made-up extension proof (`agent.uploaded-bound-output-stored`).
   - `tests/e2e/extensions-upload/source-tools-agent-run.spec.ts`, same job and
     the same flow runtime, with a package registry the test starts itself
     (cinatra#5568). On an instance with a namespace of its own, a made-up agent
     is written, checked, compiled and published with the `agent_source_*` tools
     through `/api/mcp`, and then started from `/agents` and run to its end,
     each read under the instance's namespace. The tool calls carry the
     administrator's browser session beside the token; a client with only the
     token is not proven there.
   - `tests/e2e/extensions-upload/source-tools-agent-after-restart.spec.ts`,
     same job, after the job stops the server, empties the extension data
     folder (the store and the agent runtime mount) and removes the agent's
     source working copy, then starts the server again (cinatra#6316). The agent
     the source-tools walk published is back on the runtime mount through the
     boot rebuild (its folder is newer than the wipe), and it is started and
     run to its end with its stored output read.
   - cinatra#5057 closed with pull request 5628. Not proven yet: a port an
     uploaded connector asks for, granted by the operator (cinatra#5546);
     and the made-up tool offered to a run and called (cinatra#5560).
4. **Core's own tests and boot pass with only the required extensions
   present.**
   - `scripts/ci/required-only-root-suite.mjs`, run by the jobs
     "Presence-degraded root unit suite, shard 1 of 2 (required-only
     universe)" and "Presence-degraded root unit suite, shard 2 of 2
     (required-only universe)" (the job "Presence-degraded root unit suite
     (required-only universe)" gathers both) and "Presence-degraded agents
     unit suite, shard 1 of 2 (required-only universe)" and "Presence-degraded
     agents unit suite, shard 2 of 2 (required-only universe)" (gathered by
     "Presence-degraded agents unit suite (required-only universe)").
     `scripts/ci/prune-extensions-to-required.mjs` removes the other
     extensions in those jobs and in "Presence-degraded build (required-only
     universe)", which also builds.
   - Six lists, each read by that script (`--suite`):
     `required-only-root-suite.list.json` (`pnpm test:root`, the two root
     shard jobs); `required-only-agents-suite.list.json` (the agents unit
     suite in both agents shards) and `required-only-packages-suite.list.json`
     (the separate Presence-degraded package unit suites job);
     `required-only-agents-integration-suite.list.json` (the agents
     integration suite, "Presence-degraded agents integration suite", with the
     gated job's disposable registry); `required-only-root-integration-suite.list.json`
     (the root integration tiers it names) and
     `required-only-root-integration-files.list.json` (the root test files a
     full-tree step runs one by one, each with the environment of the step it
     declares). Each sorted list alternates between "Presence-degraded root
     integration suites, shard 1 of 2 (required-only universe)" and
     "Presence-degraded root integration suites, shard 2 of 2 (required-only
     universe)". "Presence-degraded root integration suites (required-only
     universe)" gathers both. A file
     added to a list, or to a package, tier or test file that the base
     already lists, fails, and a listed file that passes fails; a package or
     tier the base lists cannot leave. A package, tier or test file that the
     base does not list yet may arrive with its files. All under `scripts/ci/`.
     `scripts/ci/required-only-tiers-not-yet-run.list.json` is empty: every
     root tier a workflow runs is run here.
   - `scripts/ci/prod-boot-e2e.sh`, step "Prod-boot e2e — boot the core
     without private extensions" of the job `image` in `build-image.yml`. It
     boots the image that carries only the required extensions on a fresh
     database, reads the start log for an extension import that fails
     (`scripts/ci/boot-log-extension-imports.mjs`) and every row the boot wrote
     for the name of an extension that is not installed, and the database
     objects (tables, columns, constraints, triggers, schemas, roles and the
     like) that the boot created with such a name, read from the catalog of
     the same database
     (`scripts/ci/boot-rows-absent-extensions.mjs`). List:
     `scripts/ci/boot-rows-absent-extensions.list.json`; a key added against
     the base fails.
   - Not held yet: a row the boot writes after its dump (a later request, a
     timer) is not read. The files on the lists stand there with the issue
     that moves each proof into the extension (cinatra#4853, cinatra#5325).
     No required-only run exists for the flow runtime's pytest
     (`validate-agents.yml`, which mounts every extension) or for the browser
     suites (`e2e-rbac`, the chat Playwright run, `steps-browser`,
     `e2e-app-suites`, `dashboard-live-verify`, `dev-hmr-smoke`). The a2a and
     dashboards integration suites run in no tree (cinatra#5606,
     cinatra#5607), nor do the 86 test files of cinatra#5610. A new single
     root test file that a step pins directly, with no list entry, does not
     fail CI. The thirteen variables of the root integration job's own `env`
     that no full-tree step sets stand in `envBeyondFullTree` with their
     reason.
   - Where these jobs count. GitHub itself enforces on `main` the 20 contexts
     of the classic branch protection and the 4 of the active ruleset
     `baseline-protection`; none is a Presence-degraded context, and
     `merge-readiness / merge-readiness` is not among them. The ruleset
     `main-merge-queue`, which names `merge-readiness / merge-readiness`,
     exists but is disabled. (GitHub settings read on 2026-12-05.)
     `merge-readiness / merge-readiness` (`scripts/ci/merge-readiness.mjs`)
     waits for every context of `.github/merge-readiness.json` whose paths
     match the change; the Presence-degraded contexts match every path.
     A failed, cancelled, timed-out or missing context fails it. `skippable`
     (all of them) accepts one other conclusion: `skipped`, which their `if:`
     guard gives on every pull request or when the change needs no runtime jobs.
   - The merge road holds a merge on them, not GitHub: the DevOps merge
     waiter merges only on the CI controller's `GREEN`, and the controller
     answers `BLOCKED` for a failed or missing `merge-readiness /
     merge-readiness` (DevOps `ci-controller.sh`, `waiters/merge-when-green.sh`).
     Limit: a merge made outside that road, by hand in GitHub, is not held by
     these jobs.
5. **The rules for extensions run where every extension meets them: its own CI
   and the install road.**
   - `scripts/extensions/conformance-gate.mjs` with its rules in
     `scripts/extensions/lib/conformance-rules.mjs`. An extension repository
     runs it once it has a job that calls the reusable workflow
     `.github/workflows/extension-conformance-gate-reusable.yml` at a pinned
     commit of core (cinatra#3828 adds a caller
     `.github/workflows/extension-conformance-gate.yml` with `enforce: true` to
     each repository). It then runs the rules of that pinned commit, not those
     of core's main. Read on 2026-12-05: `linkedin-connector`,
     `github-connector` and `gmail-connector` call it at core commit
     7ac1f2bb5c8f, which holds the sharing panels rule in its first form (the
     SDK path only); `blog-pipeline-agent` has no caller yet. The count of
     pinned extensions without a caller at their pinned commit is in the list
     named below. Core runs it over the pinned extensions through
     `.github/workflows/extension-conformance-gate.yml`, job "Extension
     conformance gate (materialized tree)", which fails on a blocking finding
     that neither the list nor a floor in `conformance-rules.mjs` records; an
     advisory finding only warns (`CONFORMANCE_ENFORCE` is "1"). List:
     `scripts/audit/extension-conformance-known-findings.json`; a recorded
     finding that is gone fails, and the step "Border floors — base guard" of
     the job `gates-pnpm` fails a list that grew against the base. An
     extension repository's own run reads no list.
   - `scripts/ci/extension-suite-gate.mjs`, job "Perpetual extension suites
     (discovery gate shard)". It reads each pinned extension's own workflow
     files at its pinned commit and counts the pinned extensions that have no
     calling job and, for the best caller of each, those whose caller does not
     enforce and those whose caller is too old: the shared rules at the commit
     it pins lack a rule that core has had for more than 30 days. The age of the
     pinned commit alone does not count. The day of each rule is in `RULE_DAYS`
     of `packages/extensions/check/src/conformance-rules.mjs`. A rule without a
     readable day fails. An unreadable caller pin or rule file fails the pack
     unless another caller passes.
     Not caught here: a correction inside a rule the pinned commit already has,
     and a changed list in the SDK. Core's own run over the pinned extensions
     catches both, because it applies core's current rules.

     The gate checks for a job-level `if:` key on the job that calls the
     shared conformance workflow. Only a caller job without that key can
     enforce. Any `if:` key on that job gives it the `not-enforcing` gap,
     even if the value is `true` or empty. The gate counts only jobs in
     workflows that run on every pull request and every push to the default
     branch (`main`). Neither trigger may have `paths` or `paths-ignore`.
     `pull_request` must omit `branches` and `branches-ignore` regardless of
     value, and any `types` list must include `opened`, `synchronize` and
     `reopened`. Any `push` branch filter must cover main. A `push` with
     `tags` or `tags-ignore` alone does not cover main. A package passes if
     at least one such caller job has no `if:` key, sets `enforce: true`
     (boolean), and uses a current pin, even if another caller job has an
     `if:` key. If all counted callers are readable and none passes,
     the gate reports the gaps of the caller with the fewest gaps.

     A caller workflow whose `on:` lacks `pull_request` or `push`
     to the default branch (for example only `workflow_dispatch` or a
     schedule) is read already: it has no caller (`no-caller`). The gate does
     not read `needs` or a matrix. Checking a condition on a job the caller
     needs is a next stage. One pack that gains a gap while another loses one
     in the same change passes, because each count is a number (a stated
     limit); core keeps no list that names a pack. Each count must equal the
     recorded number, and the recorded numbers may not grow against the base.
     List: `scripts/ci/extension-conformance-caller-baseline.json`.
   - The install road, `src/lib/extension-kind-role-install-gate.ts`, called by
     `src/lib/extension-install-pipeline.ts`. It refuses a package that breaks
     one of the seven kind role rules of `checkKindRoles` in
     `scripts/extensions/lib/conformance-rules.mjs` (artifact display, artifact
     claim, dashboard contribution, setup surface, setup page files, setup page
     exports, step screen component). A store directory without `package.json`
     is left to the
     skill-packaging verdict. It is a run-time refusal, not a CI job. It also
     runs the agent role rules (`checkAgentKindRoles`, cinatra#3828) and reads
     no list of known findings. It judges the kind the product treats the
     package as: the install's expected kind, else the manifest's, which the
     store has accepted (it refuses a contradicting or missing kind first).
     An agent's tool module and its renderer component are refused (a connector
     brings the tool; the shared fields draw a step's form). Only a package installed while the app runs
     meets it; the pinned extensions are built into the image and activated
     at boot without it. It also runs the UI imports rule and the program file
     rule over every file of the package, with the TypeScript parser the
     application already runs.
     It also runs the sharing panels rule and, of the five more role rules below
     (`checkMoreRoleRules`), the three for a HITL declaration, a primitive copy
     and a screen file (cinatra#5421, cinatra#3828), and the `extension_tool`
     step rule, which at install reads only the agent's definition file, the one
     flow the compiler reads.
     All of these run through one function of the check package,
     `packageFindings`, which the gate (`runConformanceGate`) and the check of a
     submission (`checkExtensionFiles`) call too (cinatra#7013). A rule added there
     runs in the gate and at a submission; an installation runs only the parts that
     hold a rule that refuses it. What a road does not refuse or does not report
     stands in one list for each, with the reason of each group: the installation
     has `RULES_THAT_REFUSE_NO_INSTALL` in that file, the gate
     `RULES_LEFT_OUT_IN_A_REPOSITORY`, and a submission
     `RULES_LEFT_OUT_AT_A_SUBMISSION` in `packages/extensions/check/src/index.mjs`.
     The rule on unknown sign-in methods is the application's own, because only the
     application has the list of them: the installation adds it beside that function.
     An installation says nothing about what the rules in its list would find: that is
     the matter of the check in the repository of the extension and of the one at a
     submission to the marketplace.
     The reading of a package runs in one thread
     (`src/lib/extension-install-check-worker.mjs`) that is ended after 20 seconds
     and has 512 MB. When it is not at its end by then, or the thread fails before,
     the installation is refused with one sentence: a package that was not read is
     not installed.
     Installations run one at a time (`withGlobalExtensionLifecycleLock`), so they have
     one such thread together. Reinstall reads the new package before it removes the
     installed one (`src/lib/extension-reinstall-check.ts`), and the installation that
     follows does not read the same content again. A proposed package
     (`src/lib/extension-creation-request-files.ts`) is read the same way: one proposal
     at a time in a server process, and one that waits 60 seconds is refused.
   - The step screen component rule (`roles.step-screen-component-declared`,
     cinatra#5649, `stepScreenComponentFindings`) is the seventh kind role rule.
     An agent's step is never drawn by a screen component an extension ships:
     core draws it from the data the step emits. It reads the manifest's
     `cinatra.fieldRenderers` array, the entries that carry a `component` (the
     product's own test, `component !== undefined`), through the reader the
     agent rule uses, and reports each as a finding keyed by the renderer's id
     (`cinatra.fieldRenderers["<id>"]`); a `cinatra.fieldRenderers` that is
     present and is not an array is a form not read yet, a finding. It reads a
     package of every kind. Kind `agent` keeps its own rule
     (`roles.host-run-code-declared-in-agent`), which reads the same entries
     with findings and keys unchanged; this rule gives no second finding for
     it. Kind `artifact` (second stage) reports under a rule id of its own,
     `roles.step-screen-component-in-artifact`: the list of known findings
     takes entries of a new rule once, in the change that brings the rule, and
     only shrinks for a rule the base already names, so the artifact
     components that exist today are recorded there with that rule. Of the 118
     pinned packages on 2026-12-16, 12 entries with a component exist: 3 in two
     packages of kind agent (recorded under the agent rule) and 9 in one
     package of kind artifact (recorded under the artifact rule, removed by the
     A2UI work, cinatra#5290 and cinatra#5291); no connector or skill package
     holds one (no workflow package is pinned). Where each reading blocks: core's
     run over the pinned packs reads the list, so a recorded entry is known and
     anything else fails; an extension repository's own run reads no list, so
     there a finding blocks where its caller sets `enforce: true` and is
     reported where it does not (the shared rules' only report mode); the
     install road reads no list and refuses every finding, so a run-time
     install or update of an artifact package version that still declares
     such a component is refused (the pinned one is built into the image and
     is not met there). It does not read `cinatra.artifact.ui` (the
     views of an artifact), a flow's reference to a component, or a file. Core
     keeps no second copy of this rule (cinatra#3828).
   - The program file rule (`roles.program-file-in-agent`, cinatra#3828,
     `programFileInAgentFindings`): an agent ships no program file, declared or
     not. It reads the names of every file under `cinatra/`, `src/` or
     `skills/`, published or not (the product's publish walk and its
     materializer carry them), and of every other file npm publishes. A shipped
     file is a finding unless it is of a content kind (the closed list
     `CONTENT`; the license files `COPYING` and `.spdx` count at the root and beside
     `cinatra/oas.json`, where the product reads them), a TypeScript
     declaration file or a test file by its base name; a link is a finding, and
     a link at the definition's folder makes the package an agent. A
     repository's own tooling outside these three folders that npm does not
     publish is no finding. Limit: the content of a file is not read, so a
     program named like content or like a test passes.
   - Five more role rules (cinatra#3828, `checkMoreRoleRules`): a flow step calls no `extension_tool`
     (`roles.extension-tool-step`, any kind; a step it cannot read is a
     finding); an agent, a skill or a workflow declares no UI dependency
     (`roles.ui-dependency-in-agent-skill-or-workflow`); a skill, a workflow or
     a connector that holds no agent definition declares no
     `cinatra.fieldRenderers` entry (`roles.hitl-declaration-outside-agent`);
     an agent, a skill or a workflow keeps no file under `src/components/ui/`
     (`roles.primitive-copy-in-agent-skill-or-workflow`); a skill or a workflow
     that holds no agent definition keeps no `.tsx` or `.jsx` file
     (`roles.screen-file-in-skill-or-workflow`). They have this one copy.
   - The connector skill rule (`connector.undeclared-skill`, cinatra#7999,
     `connectorSkillFindings`, run by `checkMoreRoleRules`): a connector ships no
     `SKILL.md` unless it is `skills/<name>/SKILL.md` and a value of
     `cinatra.capabilities` is that `<name>`. It reads file paths only, outside
     `node_modules`, `__tests__` and `__fixtures__`. It runs in CI and at the
     installation; no pinned package breaks it. A submission refuses a declared
     `SKILL.md` of a connector too (`manifest.skill-in-another-kind`), because the
     installation does.
   - The connector model rule (`connector.asks-model`, cinatra#7999,
     `connectorModelFindings`): a connector asks no model unless its manifest
     declares `cinatra.llmProvider`. `checkMoreRoleRules` runs it over one
     package, on the command line, for a submitted package and at the
     installation, with the libraries and hosts of the model providers that core
     pins and the ids of the two host services that reach a model. The list ships
     with the check (`model-provider-facts.mjs`), a plain committed file. A test
     (`connector-model-rule.test.mjs`) compares it with the commits that the locks
     pin, never with the working tree, and fails when a checkout or a commit is
     missing or a provider's code does not parse. Only in the required-only run
     (`requiredOnlyTree()`) may an optional package be absent; what the packages
     there name must still stand in the list. A pin that changes a provider's
     libraries or hosts turns that test red until the list is edited; the test
     prints the right values. Core's tests also run the rule over all pinned
     extensions together.
     The rule holds no name of a provider: the libraries are what the declared
     providers list in `cinatra.serverExternalPackages` and depend on, the hosts
     are the addresses in their code.
     What it reads: a library as a key of `dependencies`,
     `optionalDependencies` or `peerDependencies`; in code, a static `import` or
     `export ... from` of a library or
     a subpath (not of types only), the same by `import()` of a plain string, a
     string or the start of a template that is as a whole an address with a model
     host and holds no blank, a model host as a whole string (not a word without
     a dot, not digits and dots only), and the ids of the two services. With the
     TypeScript parser every such file is parsed, also in a connector that declares a
     model provider: only the question who asks a model leaves that one out. Without it (the product and both
     workflows have it) only one that writes a service id is parsed, and that run
     fails closed; libraries and hosts in code are not read there, and a library is
     refused as a dependency.
     Which code: the code under `src/`, always, and the published code. The
     conformance gate asks npm what is published and counts the start file that
     `cinatra.serverEntry` names too (cinatra#8725). Every other caller, the
     installation among them, goes by `files`: there an entry that starts with
     `!` is dropped, also a pattern like `!(...)`, an empty `files` list
     publishes nothing, and no `files` everything.
     Not read are the plain quoted value of an attribute of a page element and the
     name of a class field without a value. A published CommonJS file with an old
     form that the TypeScript parser rejects (an octal number or escape) does not
     parse, so it is an error.
     The next stage and the limits stand at the rule. No pinned package breaks it.
   - The assistant chat rule (`assistant.chat-port`, `assistant.chat-provider`,
     `assistant.chat-manifest-field`, cinatra#8000, `assistantChatFindings`, run by
     `checkMoreRoleRules`): what is the same for every assistant is built once, in
     core's chat. A package with `cinatra.llmProvider`, `cinatra.widgetStream` or an
     `assistant` block requests none of the host ports `db`, `jobs`, `notifications`
     and `objects`, declares no `cinatra.views` and no renderer component, and
     makes no call `x.registerProvider("chat-user-context", ...)`, with the id
     written whole, as a `const` of the file whose value is the text written whole, as
     such an `export const` of another file of the package, imported by name over a
     relative path that names exactly one file or over the package's own name, or as
     the SDK's constant imported by name. Any other form of the call, and everything else, passes. The lists with their reasons and the limits stand at the rule. It runs
     in CI and at the installation; no pinned package breaks it.
   - The agent flow rules (cinatra#7020, `agentFlowFindings`): what an
     installation refuses in `cinatra/oas.json` of a package of kind `agent`.
     `flow.environment-placeholder` (OAS-RUNTIME-017) reads the
     text and the parsed document; `flow.catch-node-or-reserved-name`
     (OAS-RUNTIME-018) reads every component; `flow.model-step-not-read`
     (OAS-RUNTIME-016) reads where a model step stands; `flow.visible-input-not-asked`
     (visible_input_setup_omission) reads the inputs and the start step of the
     root flow; `flow.review-targets-not-supplied` (OAS-RUNTIME-013, its review
     step part) reads the steps marked for artifact review. The install roads call
     the same functions (`packages/extensions/check/src/agent-flow.mjs`,
     `agent-flow-inputs.mjs` and `agent-flow-review.mjs`) and refuse.
     `flow.compile-refused` (cinatra#7704) names what the compile of an
     installation refuses about the shape and the steps of the flow: the shape of
     the document (`flowShapeErrors`), another form of the passthrough path, no end
     step, a wait for a trigger and an `InputMessageNode` without outputs; and
     what it refuses about the steps that file an artifact or save a list
     (`artifactStepRefusals`: `artifact_materialize`, `list_bind`, the list form of
     `objects_save_many`, and a passthrough `data.tool` that is no literal text). The
     compiler calls these functions (`compileOasAgentJson`,
     `packages/agents/src/oas-compiler.ts`); it asks them one after another, and the
     check lists every one once the shape passes. A submission and the check of a
     repository refuse by this rule, by the five above and by the rules named below
     (cinatra#7019), except where the text of a rule says that it warns. No installation refuses by them; it does not run them and refuses
     by itself. The other refusals of the compile are
     not read. The same
     reading compares `cinatra.llmRequirements` with the flow (cinatra#7022):
     `manifest.agent-llm-requirements-differs` is an error, and
     `manifest.agent-llm-requirements-missing` is a warning in a repository check and
     an error in a submission, until core's pin of the author agent states its need
     (cinatra#6409). `flow.model-step-data-as-text`
     names each model step whose `data` is a text with `{{`, `{%`
     or `{#`, since a need stated there is not read. Three more rules (cinatra#7021)
     name what no installation refuses, only the roads on which an agent is written
     (`agent-flow-model-steps.mjs`): `flow.model-step-without-model` (OAS-RUNTIME-006)
     and `flow.model-step-without-toolboxes` (OAS-RUNTIME-007) read the `data` of each
     model step when the flow states a model or toolboxes for the whole agent;
     `flow.step-tools-invalid` (OAS-RUNTIME-015) reads `metadata.cinatra.tools` of
     each component, one written in place in `nodes` too. A model step written in
     place is left to `flow.model-step-not-read`. None of these rules reads a model
     step of a flow written in place under `flows` or `context_providers`.
     Six more rules (cinatra#7021, `agent-flow-structure.mjs`) name the faults in the
     build of `cinatra/oas.json` by which those roads refuse, whatever kind of
     document its root is. The rules stop no installation; the compile that follows
     there refuses some of these flows by itself, for example one without an end step.
     In CI all rules of `agentFlowFindings` read the file only when the package
     publishes it, so a draft beside an assistant gives no finding. Of each of these rules
     the check lists the first 100 findings of a flow and then one with the number of the
     others. A sentence is cut after 4,000 characters, one on the build of the flow after
     1,000, and a place after 1,000. The roads on which an agent is written name every fault.
     `flow.old-field` reads `componentType` at the root and eight
     old fields in `metadata.cinatra`; `flow.agent-step-field-invalid` reads
     `hitlOwnedBy`, `a2uiSurfaceIdOverride` and `requiresApproval` of each AgentNode in
     the `$referenced_components` at the top; `flow.reference-without-target` reads
     each object with a text `$component_ref`, but neither what stands beside it in the
     same object nor the `$component_ref` of a `Flow` with its own
     `$referenced_components`, because those roads accept both; `flow.node-listed-twice` reads the `nodes`
     of the root; `flow.start-step-not-one` and `flow.end-step-not-one` count the
     StartNodes and EndNodes in the `$referenced_components` at the top. They judge as
     those roads do. So they do not read the old fields, the agent steps, the `nodes` or
     the count of start and end steps of an inner flow, and they report some flows
     that the flow service may take: a start or end step written in place, a second end
     step, a reference of an inner flow with its own `$referenced_components` to a
     component of the flow around it, a reference from a component that is no `Flow` but holds its own
     `$referenced_components`, and an object in the data of a step that looks like a
     reference.
     Three more (cinatra#7021, `agent-flow-runtime.mjs`) name what the flow service
     does not load or run, and what only the roads on which an agent is written refuse
     before that. `flow.step-inputs-not-as-used` (OAS-RUNTIME-001) reads the root flow
     and each flow below it, in `$referenced_components` or `subflow`: it compares the
     declared inputs of each ApiNode in the flow's own `$referenced_components` with
     the names of its plain placeholders, in each text and key of its `url`,
     `http_method`, `api_spec_uri`, `data`, `query_params` and `headers`. It takes
     placeholders in quoted texts, comments and raw blocks too, as the flow service
     does. `flow.placeholder-condition-form` (OAS-RUNTIME-002) reads each text and key
     of the document. A question mark or a colon in a quoted text, a comment or a raw
     block is no part of a condition. A condition is also found when it holds braces
     or a quoted brace, as in `{{ ready ? {} : fallback }}`.
     `flow.number-default-whole` (OAS-RUNTIME-003) reads each object with a title and
     a type. Limits: an ApiNode without a list of inputs is right by itself; one
     written in place, one in a flow that a step written in place in `nodes` holds,
     and one in a flow of another type than `Flow` are not compared (a later stage); a
     title that stands twice in a list is not named. `{{CINATRA_BASE_URL}}` written
     with a JSON escape for one of its letters passes, although the loader does not
     fill it in. A condition whose text between backticks holds further backticks is
     not always found, nor one behind a part of the template that never ends or that
     holds an apostrophe or quote sign outside a quoted text; one in a statement (`{%
     … %}`) is not looked for. They report some flows that the flow service may
     take: an ApiNode that no flow lists in its `nodes`, a condition in a text that no
     step fills in, such as a description, an object in a payload that has the form of
     such a property, and a default written `10.0`, which is read as the whole number
     10.
     Two more (cinatra#7021, `agent-flow-runtime.mjs`) follow the values through each
     of these flows. `flow.run-id-not-supplied` (OAS-RUNTIME-004) reads the ApiNodes
     that the flow lists in its `nodes`, also one that stands with a flow around it,
     and all its own when it has no such list. A call that uses the placeholder
     `agent_run_id` has to declare it and to get it by a DataFlowEdge from the start
     step, or to give it a default. Each edge into it has to come from the output
     `cinatra_run_id` or `agent_run_id` of the start step, also beside a sound one or a
     default. `flow.output-without-source` (OAS-RUNTIME-005) reads each
     end step that the flow lists in its `nodes`, else all of its own, since the flow
     service needs the sources of each, whichever way a run takes. Each of its inputs and outputs needs an edge, a default, or an input of the flow with
     the same name that the start step takes. Each edge into it has to name a step that
     the flow lists, no end step, and an output that this step has: one that it
     declares, or, without `outputs`, the inputs of a start step or the one that the
     flow service gives an ApiNode, InputMessageNode or LlmNode. An edge from a step of
     another type without `outputs`, and one from a step written in place, is taken as
     good. A start step gives a value only when the flow lists it and it has that
     output. Limits: an edge into a name that the end step does not have is not read.
     When the end step stands with a flow around it, only the first output without a
     source is named, and of such end steps a flow's first 20 are read. An end step
     or a call that is written in place in `nodes` is not read, and is not taken for a
     component of the same id. A name in
     `$referenced_components` that holds only a reference to another one is not followed,
     by this rule, by OAS-RUNTIME-004 or by OAS-RUNTIME-010: a step that is listed under
     such a second name is not judged, and an edge to it counts for no step. A step that
     is written out whole under two names counts as two: an edge to one gives nothing to
     the other. Not judged is
     whether the source of an edge runs before the step that takes the value, whether
     the types at both ends fit, and whether a list has a title twice. They report
     some flows that the flow service may take: a value from a start step that is written in place, a flow
     without any data edge, which the flow service connects by the names, an edge from
     one end step to another, and a step
     whose `agent_run_id` has no edge and stands under that name in the start step.
     Four more (cinatra#7021) follow rules by which only the roads on which an agent is
     written refuse. `flow.address-outside`
     (`agent-flow-structure.mjs`) reads the `agent_url` of each A2AAgent and the `url`
     of each MCPToolBox in the `$referenced_components` at the top: a text that is not
     empty and starts neither with `{{CINATRA_BASE_URL}}` nor with `/` is named.
     `flow.model-step-without-agent-id` (the same file) reads each ApiNode whose
     `url` ends with `/api/llm-bridge`, in the `$referenced_components` at the top and in
     those of each flow inside the flow (the `subflow` of a step, the `subflows` of a
     ParallelFlowNode, at any depth; `walkFlowComponents`): one of `data`, `body` and
     `config` has to be an object with a text `agent_id` that is not empty. A step written
     in place in `nodes` is not read by this rule; `flow.model-step-not-read` names it.
     `flow.input-step-form`
     (OAS-RUNTIME-013, its input step part, `agent-flow-runtime.mjs`) reads each object
     of the document with the `component_type` InputMessageNode or
     PluginInputMessageNode, at any depth. An InputMessageNode has one output, an
     object of the type `string` where it says a type; with inputs it has no `message_template`, and
     each input has its own title, a plain name. The form PluginInputMessageNode, which
     only the loader writes, is named too. `flow.hidden-input-not-supplied`
     (OAS-RUNTIME-014, `agent-flow-inputs.mjs`) reads the inputs of the root flow that
     `metadata.cinatra.hidden` of its start step names: each needs a `default` in the
     `inputs` of the flow, or is `cinatra_run_id` or `agent_run_id`, or is recorded for
     the package in `OAS_RUNTIME_014_EXEMPTIONS`, by the package name that the document
     states. The gate, the installation and the
     import of an archive give that record to the check; a run of the package by itself, the
     check of a submission among them, does not have it and gives the input as a warning. Not read: an address in a flow below the
     root or written in place, a model step written in place, an address in another
     field, as in the transport of a
     toolbox, and a model step whose `url` has something behind the path; an
     InputMessageNode without a list of outputs; a start step written in place; outside
     an input step, an entry of a list of inputs or outputs that is no object. They report
     some flows that the flow service may take: a component that no step uses, and an
     object in the data of a step that has the form of an input step.
     Three more (cinatra#7021) end the list. `flow.model-settings-form`
     (`agent-flow-structure.mjs`) reads `metadata.cinatra.llm` of the root: an object
     with `preferredProvider` (one of the SDK's `LLM_PROVIDERS` where the caller gives them,
     as the gate and the import of an agent file do; else only its form is judged, a name of
     1 to 64 characters in lowercase kebab case), `preferredModel` (a text
     that is not empty) and `capabilityRequired` (one of its `LLM_CAPABILITIES`), and no
     other field; a model, and the capability `media_input`, need a provider beside them.
     `flow.agent-called-over-a2a` (OAS-RUNTIME-008, the same file) reads each object of
     the document with the `component_type` A2AAgent, at any depth: an `agent_url` with
     `{{CINATRA_BASE_URL}}`, with a host of the machine itself or with the path
     `/api/a2a/agents/` is named. `flow.optional-step-form` (`agent-flow-optional.mjs`)
     reads `metadata.cinatra.optional` of each component below the root. Not read:
     `cinatra_llm` in the data of a step; whether the provider offers the model and has
     media input; where an optional step may stand, its defaults beside its outputs, and
     whether it only reads. They report an object in the data of a step that has the
     form of such an A2AAgent. What of the validator stays in the application, and
     why, is named in `scripts/extensions/__tests__/agent-flow-parts-in-the-app.test.mjs`.
   - The rules on review and publish steps (cinatra#7909, `flowStepFindings`):
     `flow.publish-list-row`, `flow.step-reached-again`, `flow.two-steps-of-one-kind`,
     `flow.publish-step-without-item`, `flow.publish-item-not-sent`,
     `flow.publish-item-not-filled` and `flow.name-defined-twice`. They read every `cinatra/*.json` whose root is
     a Flow, less what `scripts/audit/lifecycle-content-gate.recorded.json` records for
     the package; where that file is missing, as in an extension's own repository today,
     the findings are warnings, except the last two. The product's import does not run them. What they read and
     their limits: `scripts/audit/lifecycle-content-gate.md`.
   - The seven kind role rules have one copy: `checkKindRoles`. Core's CI runs
     them over the pinned extensions in the enforcing workflow
     `.github/workflows/extension-conformance-gate.yml`, which a change to
     either lock file or to the root `package.json` starts. Their core-only
     copies and lists are removed (cinatra#3828). The setup page files rule
     reads every regular file of the package tree, published or not, and a
     folder at one of the three page paths (`src/setup-page.tsx`,
     `src/settings-page.tsx`, `src/skills-settings-page.tsx`) that holds an
     entry; the setup page exports rule reads the three subpath keys
     `./setup-page`, `./settings-page` and `./skills-settings-page` (the
     first two are the SDK's export contract, the third is the one the
     manifest generator loads that the contract does not list; a test
     compares the rule's list with the subpaths `emitConnectorSetupPages`
     loads). The rule does not read an `exports` value with a reading of its
     own: it runs a PORT of Node's own steps, `nodePackageExportsResolve` in
     `conformance-rules.mjs`, function for function and in Node's order from
     `lib/internal/modules/esm/resolve.js` of Node 24.20.0 (the copy inside
     the binary; the same functions are in Node 22.23.2): the two
     invalid-segment patterns, `resolvePackageTargetString` (the `./` start,
     the forbidden `.`, `..` and `node_modules` segments in any case and in
     their percent-encoded forms, the URL that must stay under the package),
     `resolvePackageTarget` (a string; an array with its last-exception and
     null rules: it skips an `ERR_INVALID_PACKAGE_TARGET` and rethrows every
     other error, so an object with an integer-like key, which throws
     `ERR_INVALID_PACKAGE_CONFIG` before any of its conditions are read, ends
     the whole resolution; an object, whose first key that is `default` or a
     matching condition decides unless it gives no match; `null`), then
     `patternKeyCompare` and `packageExportsResolve` (an exact key wins; else
     the best pattern). It answers, for a request and a set of conditions: a
     target is named, nothing is exported (Node's null and undefined), or the
     error code Node throws. It leaves out what exports never use (`internal`,
     the bare-specifier branch), the deprecation warnings (Node goes on after
     them, the port too), and the files of a target (Node looks for the file
     after this; the rule reads the manifest). The conditions are Node's:
     `node`, `import`, `module-sync`, `node-addons` for `import()`, and `node`,
     `require`, `module-sync`, `node-addons` for `require.resolve`; a page is
     served when either reaches a target. A key whose value serves nothing is
     not a finding, because nothing is exported. A forbidden segment follows
     Node (it is refused: `./node_modules/a.js`, `./../a.js` and their
     case and percent-encoded forms serve nothing); the rule is not stricter
     there.
     The rule reads only a value whose every condition key it knows
     (`import`, `require`, `node`, `default`, `module-sync`, `node-addons`,
     `types`, and an integer-like key, which Node refuses); for such a value it
     equals Node. A value that holds any other condition key (`browser`,
     `module`, `webpack`, `development`, `unused` ...), at any depth and inside
     an array too, is not resolved at all: it is a form not read yet (never a
     pass). The page is a literal import that the host's bundler resolves, and
     a bundler is not Node: which of its conditions are active, and so which
     key it takes, is not something the rule can model (`{"unused": null,
     "webpack": "./page.js"}` gives no target if every unknown key is taken as
     active, and a target if only `webpack` is). This is the next stage, below.
     The rule differs from Node in one more named way, for keys Node never
     selects: a key with more than one `*` matches no path in Node, and Node 17
     and later does not read a folder mapping (`"./"`, `"./lib/"`); an older or
     another bundler may. Such a key whose value may serve (the port run on it
     as on an exact key; a value with an unknown condition may) stays a form
     not read yet, as before; a folder mapping counts only when a page path
     starts with it. A test generates
     3000 values from a grammar with a fixed seed (3828; strings: valid
     targets and targets with each forbidden segment, bare names and empty;
     `null`, booleans, numbers; arrays and objects to depth 3; object keys from
     the known conditions, `types`, `default`, unknown conditions and
     integer-like keys, in every order), puts each as an exact page key and as
     a selected pattern, and compares the port's outcome with real Node's
     `import()` and `require.resolve` on every one: they are equal. Where the
     value holds only known conditions the rule gives a finding if and only if
     Node serves the path; where it holds an unknown condition the rule always
     gives a form not read yet finding. It reads
     `exports` that is `null`, a string or an array as the package root only
     (no subpath key), and reports a number or a boolean, a pattern that could
     match one of the three keys, and a folder mapping that could match one, as
     a form not read yet while their value may serve. Only a connector package
     passes either rule.
     Stated limits: a link at a page path is not read (whether the product
     takes it depends on its target); a page made at build time (a file the
     package's build writes, not in the pinned tree) is not read; an empty
     folder at a page path is not read: git tracks no empty folder, so it can
     be in a scan only as a submodule entry of the pinned commit that is not
     checked out (the clone does not update submodules), and the generator
     loads a page for a connector only (`generate-extension-manifest.mjs`,
     `emitConnectorSetupPages`), so such a folder in another kind makes no
     page the product loads (it sets the `hasSetupPage` field of the
     generated record, which no product code reads).
     The rule asks the question per page path, because only all keys of
     `exports` together decide what Node serves at a path. It reads the
     top-level subpath keys of `exports` (no other position holds one). For
     each of the three page paths the port selects the key (an exact key wins
     over every pattern; among patterns the longest text before the `*`, then
     the longest key) and resolves its value, unless the value holds an
     unknown condition (a form not read yet). When it names a target the
     finding is an item for an exact key
     and a form not read yet for a pattern; otherwise nothing is exported and
     there is no finding, whatever other key also could match
     (`{"./*": "./dist/*.js", "./*-page": null}` exports no page). A pattern
     that Node selects for no page path gives no finding. Tests also hold
     explicit tables: every value form alone, in combination (as an item of an
     array before and after a valid target, under `import`, `default`,
     `require` and `node` beside a valid sibling), and packages of several
     keys (broad and specific patterns in both key orders, an exact key beside
     a pattern, equal prefixes with different suffixes, a pattern that matches
     no page path).
     Next stage (not read yet): a value with a condition the rule does not
     know (`browser`, `module`, `webpack`): which bundler conditions are
     active and whether the value then serves a page; the files of a target (a
     `./` string whose file the package does not hold); the exports of a path
     other than the three page paths; what a bundler does with a key Node
     never selects.
   - Core keeps no copy of these rules, no list of its own for them, and no line
     count or digest of an extension's file (cinatra#3828). See "Agent
     extensions ship no program code" below.
   - The UI imports of an agent, a skill or a workflow are read by one check
     only, the conformance gate's rule `roles.ui-import-in-agent-skill-or-workflow`:
     core runs it over the pinned packs (workflow `extension-conformance-gate.yml`,
     its recorded findings in `extension-conformance-known-findings.json`), and
     each extension repository runs it on itself. Core's own copy of it is gone.
     The conformance gate also runs rules on host-run code declared in an
     agent's manifest (`roles.host-run-code-declared-in-agent`,
     `roles.migrations-dir-declared-in-agent`).
   - Not held yet: cinatra#3828 (open) for enforcement in every repository of
     every kind: the counts in the caller list are not zero.
6. **Run-time refusals read what a tool declares, not a list of tool names kept
   in core.**
   - `scripts/audit/outward-tool-name-list-gate.mjs` (cinatra#6473, first
     stage). It reads the source files under `src/lib/authz/`,
     `packages/mcp-server/src/` and `packages/agents/src/` for a list of tool
     names (string literals in an array, a Set, a Map or an object literal)
     that decides whether a call writes to an outside system: a lookup beside
     a reading of the tool's marking, a lookup that gives a marking its value,
     or a lookup in the condition of a branch that holds the call. It runs as
     a unit test in the root suite; it has no workflow step of its own. List:
     `scripts/audit/outward-tool-name-list-gate.recorded.json` (empty since
     cinatra#6473: what a tool's registration states decides); a new entry
     fails, and the list is compared with the base. A list of tools
     refused on a run frame whatever a person decides
     (`NEVER_ADMITTED_ON_RUN_FRAME`) is a different rule and not read. Not
     held yet: the limits stated in
     `scripts/audit/outward-tool-name-list-gate.md`.
   - The run-time refusal of a primitive call that the package did not
     declare is product code in `src/lib/extension-declared-consumes.ts`.
   - Not held yet: core still names extension tools; each place is recorded
     with its issue in
     `src/lib/__tests__/extension-border-tool-names.recorded.json` (today
     cinatra#4515, #4520, #5102, #5317 and #5365).

## The gates

| Gate | Direction | Unit | Baseline |
| --- | --- | --- | --- |
| `core-extension-instance-coupling-ban.mjs` | core (`src/` + `packages/`) naming a specific extension (string/JSX/prompt/metadata literal, path literal, or import) | `file :: kind :: value -> count` occurrences | `core-extension-instance-coupling-ban.baseline.json` — **PINNED EMPTY** |
| `core-extension-import-ban.mjs` | core (`src/`) importing an extension package | `file -> extension` edges | `core-extension-import-ban.baseline.json` — **PINNED EMPTY** |
| `extension-import-ban.mjs` | extensions importing host `@/` modules, other extensions, or non-SDK first-party packages | `extension -> module` edges in 3 dimensions | `extension-import-ban.baseline.json` — **PINNED EMPTY** |
| `required-extensions-cover-host-imports.mjs` | the prod bootable DECLARATION vs the live code surface | packages | live-derived (no baseline) + the **declaration equality guard** |
| `identity-coupling-gate.mjs` | IDENTITY surface — auth-route-guard public-route exemptions naming a concrete extension; host `src/` re-declaring an SDK-owned capability id literal | dangerous-class findings | **stateless** (no baseline; every finding is a hard fail) |
| `application-border-gate.mjs` | application code (`src/` + `packages/*/src`) written for one artifact type, agent or connector — growth of a module the core border ledger records under `pack-type-id-in-core` (class 3), an SDK setup-page element it gives setup content, also through a component of another module, and a setup page it draws without the SDK (class 4, cinatra#3968, cinatra#6004); the type ids themselves are recorded once, by the core and extension border gate | a per-module ceiling, and `file :: setup :: export` counts | `application-border-gate.baseline.json` — **shrink-only floor**, every entry naming its owner (cinatra#3821; see the dedicated section below) |
| `connector-artifact-road-gate.mjs` | a road from a module that faces connectors (the connector handler, a capability the application publishes) to a module that creates an artifact (class 6) | `capability id :: creating module` roads, plus the declaration of every published capability | `connector-artifact-road-gate.baseline.json` — **shrink-only floor**, every road naming the item that removes it (cinatra#3821; see the dedicated section below) |
| `extension-rendering-gate.mjs` | an artifact extension that claims a pinnable artifact-writable type and is not drawn — neither by its own display (a `<package>::detail` entry in the generated display map) nor by a required content-type display that serves every form its manifest declares | claiming extensions | `extension-rendering-gate.baseline.json` — **PINNED EMPTY**, BLOCKING mode since cinatra#3092 (cinatra#3871; see the dedicated section below) |
| `run-step-field-registry-gate.mjs` | a screen in core (`src/` + `packages/*/src`) that draws an input the agent asks for through the field renderer registry instead of the surface renderer; core's own lifecycle cards resolve nothing there and are not items; and (rule `mounts`) a JSX mount, in another file, of a component whose own code resolves through it, imported plainly by a relative or `@/` path that names exactly one file of the kinds the scan reads (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`), or by a package specifier through an exact string entry of `exports`, also through named re-exports, mounted by its name or a same-file const alias, every name declared once in its file (the other forms are the next stage), the components derived from the code; and (rule `floor`, cinatra#5943) a JSX mount of the surface renderer not written in the one form (`floor` an arrow written in place returning core's Continue element, `disabled` written on the mount, no spread), recorded nowhere | `file -> <scope>#<n>` resolution calls; `file -> <scope>:<component>#<n>` mounts | `run-step-field-registry-gate.baseline.json` — **shrink-only items**, 8 in 5 files on main, each naming cinatra#5851, and **shrink-only mounts**, 10 in 9 files, each naming cinatra#5649 (see `run-step-field-registry-gate.md`) |

`discovery-dispatcher-bypass-ban.mjs` guards the runtime-discovery dispatcher
(its documented `SANCTIONED_READERS` allowlist is "sanctioned, never counted" —
distinct from the baseline, which is pinned EMPTY since the flip — cinatra#36).
`host-peer-value-import-ban.mjs` holds every serverEntry graph at 0 host-peer
value imports (SDK peers stay type-only). `identity-coupling-gate.mjs` is the
NEW identity-surface guard — it pins extension
IDENTITY where the others pin only the lexeme; see the dedicated section below.

## Enforcement model — the zero-floor end-state (cinatra#151 Stage 7 + the cinatra#172 flip)

FOUR baselines are PINNED EMPTY — zero is the floor AND the ceiling, in BOTH
directions of the IoC rule:

- **`core-extension-instance-coupling-ban`** (the Stage 7 flip): any
  non-comment occurrence of an extension package name or
  `extensions/<scope>/<name>/` path literal in core source fails CI
  immediately; a non-empty committed baseline is itself a failure;
  `--write-baseline` refuses non-empty output. The frozen `SCANNER_EPOCH`
  (=2) and the `CORE_EXT_INSTANCE_BAN_BASE` monotonic guard survive purely as
  tamper checks (fail-closed on unresolvable refs / any epoch mismatch).
- **`core-extension-import-ban`** (the Stage 3 honest-zero flip, landed WITH
  the shared-lexer adoption + the last transport edges' removal): any
  core->extension import edge fails immediately; same non-empty-baseline and
  `--write-baseline` refusals; `CORE_EXT_BAN_BASE` kept as a tamper check.
- **`discovery-dispatcher-bypass-ban`** (the #36 flip): any non-sanctioned
  direct native-reader reference fails immediately.
- **`extension-import-ban`** (the cinatra#172 flip — the extension→host
  direction, completing the IoC rule's zero floor in both directions): any
  current `hostInternal`, `crossExtension`, or `sdkOnly` edge fails
  immediately (the committed baseline is no longer consulted for violation
  detection); a committed baseline with any non-empty dimension is itself a
  failure; `--write-baseline` refuses non-empty output; `--strict-sdk-only`
  is retained as an accepted no-op (the `sdkOnly` dimension is
  unconditionally zero-tolerance — neither passing nor omitting the flag can
  weaken enforcement); the owner-ruled `STRICT_SDK_ONLY_ALLOWLIST` (EMPTY,
  self-policing via the stale-carve-out hard failure) is the only carve-out
  mechanism, scoped to the `sdkOnly` dimension exclusively; `IMPORT_BAN_BASE`
  survives purely as a fail-closed tamper check.

On top of the pinned-empty gates:
- the cover gate enforces the **declaration equality**
  `extensions == systemExtensions == lock` (cinatra#151 Stage 7) ON
  TOP of its live bootable-coverage derivation: the prod bootable declaration
  may not grow beyond the system set without an owner ruling that also
  declares the package a systemExtension. The equality pins the DECLARATIONS
  only — regrowth of hard-coded extension names in code is caught by the two
  pinned-empty coupling gates, and an undeclared hard import is caught by the
  live coverage derivation, not by the equality.

Changing any of this requires editing the gate code and its tests in a
reviewed PR — there is no data path (baseline, epoch, seed, regenerate) that
can raise a floor.

## Reference classification (shared taxonomy)

Defined in `scripts/audit/lib/extension-reference-classification.mjs` and used
by the coupling gates:

- **runtime-coupling** — core selects/loads/branches on a specific extension
  at runtime (named imports, loader maps, provider registration,
  prompt/dispatch literals). The default class; ZERO occurrences remain — any
  reappearance fails the pinned-empty gates.
- **mechanical** — re-export facades, hand-written inventories/catalogs, and
  dev-name lists. Counted exactly like runtime-coupling — never exempt. Every
  counted *lexeme* (a concrete extension package name) is at ZERO since the
  mechanical-cleanup phase (#35): the classified mechanical files
  (`packages/extensions/src/system-extension-inventory.ts`,
  `src/lib/objects/surface-inventory.ts`,
  `packages/connectors-catalog/src/descriptors.mjs`) carry no pinned
  extension-name literal and would hard-fail the pinned-empty gates if one
  reappeared. NOTE under the IDENTITY reading: `descriptors.mjs` IS a live,
  hand-maintained slug→packageId catalog (the connector identity surface) —
  "ZERO" is the count of pinned package-name *lexemes*, not "no hand catalog
  exists". The catalog is a SANCTIONED identity surface (see the
  Identity-surface exempt class) and pins no lexeme because every packageId is
  DERIVED from its slug via `packageIdForSlug`.
- **permanent-exempt** — never counted. Strict, owner-ruled set; see below.

## Strict exemption policy

Permanently exempt are ONLY:

1. **The generator-emitted file list** — the exact files
   `scripts/extensions/generate-extension-manifest.mjs` emits (the shared
   `GENERATED_MANIFEST_FILES` list in
   `scripts/extensions/generated-manifest-files.mjs`, today 16 files:
   `extensions.server.ts`, `connector-setup-pages.ts`,
   `extensions.client.tsx`, `agent-bindings.ts`,
   `widget-stream-public-paths.ts`, `webhooks.server.ts`,
   `webhook-public-paths.ts`, `webhook-registry-meta.ts`,
   `streams.server.ts`, `stream-public-paths.ts`, `artifact-renderers.ts`,
   `artifact-kind-labels.ts`, `extension-short-names.ts`,
   `field-renderer-components.ts` and
   `chat-views.ts` under `src/lib/generated/`, and the generated test
   `src/lib/generated/__tests__/guarded-optional-loaders.test.ts`; the
   exempt class is the EMITTED LIST, not a directory). Names there
   are generator output — the legitimate data-driven install list, not
   hand-coupling. The owner ruling on #36 made the generator-emitted set
   the ONE permanent-exempt class (the sibling generated maps are part of it,
   not a separate concession), unifying the instance-coupling and import-ban
   exempt sets. Two integrity guards keep the exemption honest:
   - the exemption is an EXPLICIT file list, never a directory prefix — a
     hand-added extra file under `src/lib/generated/` (or any `generated/`
     dir) is counted (default class runtime-coupling → hard fail);
   - the listed files are pinned to the generator's byte-exact output by the
     FAIL-CLOSED `generate-extension-manifest.mjs --check` CI step (drift,
     missing file, or catalog-parity break fails CI).
2. **The documented data-contract-ID allowlist**
   (`DATA_CONTRACT_ID_ALLOWLIST`) — stable string identifiers that embed an
   extension name as a frozen serialization/compatibility contract, NOT as
   runtime selection. Every entry must carry a written justification (the gate
   hard-fails on an unjustified entry), entries are added only with an owner
   ruling, stale entries hard-fail until removed, and allowlisted occurrences
   are reported separately from counted ones. IDs may contain ONLY the
   boundary alphabet `[A-Za-z0-9_.:/@-]` (`DATA_CONTRACT_ID_ALPHABET_RE`) —
   enforced as a structural defect — so the exact-ID masking can never
   prefix-mask a longer ID past a non-alphabet character. **Holds no entry**
   since cinatra#4849: its one entry, the dashboard twin's persisted
   object-type key (owner ruling 2026-07-22, PR #1971), went stale when core
   began reading that key from the pack's declaration. It grows only when an
   owner ruling mints an entry.
3. Test files (`*.test.*`, `*.spec.*`, `__tests__/`, `__mocks__/`, `tests/`)
   and the `extensions/` tree itself (an extension naming itself is fine). A
   route, page or other framework entry file under `src/app` (`.ts`, `.tsx`,
   `.js`, `.jsx`) is never left out because of its folder's name (`test`,
   `vendor` and `dist` included): only a `__tests__`, `__fixtures__`,
   `__mocks__` or `__stubs__` folder leaves it out
   (`scripts/audit/lib/app-entry-file.mjs`; cinatra#5363; instance-coupling
   ban, identity-coupling gate, required-extensions cover).

No facades, no inventories, no dev-name lists are exempt — they are counted
(`mechanical`) and hard-fail if they ever reappear.

## Identity-surface exempt class

The lexeme gates above pin a concrete extension package NAME / path. They do
NOT see the parallel **identity surface** — the slug / route / env-var /
capability-id strings by which a producer and a consumer match each other by
name. The owner ruled (the identity-surface ruling, "the middle path") that the unavoidable
identity references are SANCTIONED and that only the genuinely dangerous kinds
get fixed + guarded. The **sanctioned (exempt) identity surfaces** are:

- **Env-var names** (e.g. `NANGO_SECRET_KEY`, `CINATRA_*`). Referring to an
  environment variable by its stable name is intrinsic; these are sanctioned
  and not guarded.
- **Role-typed capability ids shared via a single SDK constant** (e.g.
  `email-send`, `llm-toolbox`). The SDK (`packages/sdk-extensions`) is the
  single authority — it exports each id as a `*_CAPABILITY` / `*_CAPABILITY_ID`
  constant. The capability id STRING is the sanctioned shared identity.
  CONSUMER side (HOST, `src/`): the host MUST import the SDK constant — what is
  FORBIDDEN (and guarded by `identity-coupling-gate.mjs`) is a host file
  RE-DECLARING that literal instead of importing it (precedent:
  `src/lib/llm-toolbox-providers.ts`, `src/lib/email-send-providers.ts`).
  PRODUCER side (EXTENSION `serverEntry`): an extension registers the capability
  via `ctx.capabilities.registerProvider("<id>", …)` using the id LITERAL — by
  design, NOT a regression. Extension serverEntry graphs keep their
  `@cinatra-ai/sdk-extensions` imports TYPE-ONLY (held at 0 host-peer VALUE
  imports by `host-peer-value-import-ban`), so a producer cannot import the
  VALUE constant without breaking that gate / its compile-against-older-host
  contract. The id literal at the producer is the frozen serialization contract;
  the gate scope is therefore HOST `src/` only (the consumer side the SDK
  constant exists for), not the extension producer side.
- **The connector slug catalog** (`packages/connectors-catalog/src/descriptors.mjs`):
  the single sanctioned hand-maintained slug→packageId catalog. It pins no
  package-name lexeme (every `packageId` is DERIVED from its slug via
  `packageIdForSlug`, and the org scope is the single `CONNECTOR_PACKAGE_SCOPE`
  constant), so a rename resolves away rather than re-pinning.
- **Namespaced object-type ids** (`@cinatra-ai/<ns>:<id>` map KEYS in the
  taxonomy / retention / new-url maps, e.g. `@cinatra-ai/agent-builder:agent-template`).
  These are persisted serialization-contract keys, not runtime extension
  selection; the `@cinatra-ai/agent-builder:*` ids routed WITHIN
  `packages/agents` are additionally centralized in
  `packages/agents/src/agent-builder-ids.ts` (the single id authority), so a
  producer/consumer mismatch is a build error, not a silent string mismatch.

The two DANGEROUS identity-coupling kinds are FIXED and guarded by the
stateless `identity-coupling-gate.mjs`:

1. **auth-route-guard public-route allowlist naming a concrete extension** — a
   per-extension public-route exemption is security-adjacent dangling state.
   The legitimate path is the GENERATED, manifest-derived
   `GENERATED_WIDGET_STREAM_PUBLIC_PATHS` list (no extension name in the guard
   source); the gate fails on any hand-pinned literal whose path segment equals
   a real extension short-name or embeds an extension package id.
2. **re-declared SDK capability constants** — a host `src/` file that
   re-declares an SDK-owned capability id literal (or passes it as a string
   literal to a capability-registry call) instead of importing the SDK
   `*_CAPABILITY` / `*_CAPABILITY_ID` constant. The gate fails on any such
   re-declaration (precedent: `src/lib/llm-toolbox-providers.ts` and
   `src/lib/email-send-providers.ts` both import the SDK constant).

The `DATA_CONTRACT_ID_ALLOWLIST` holds no entry since cinatra#4849 (its one
entry, the dashboard twin's persisted key from owner ruling 2026-07-22, PR
#1971, went stale when core stopped spelling it): it is the mechanism for a
frozen contract id that embeds a REAL extension package name. The identity surfaces above embed virtual scopes / object-type namespaces
(not real extension dirs), so they are neither counted by the lexeme gates nor
allowlist candidates.

Known, documented residual lexer limitation: JSX TEXT is not modeled by
`lib/strip-comments.mjs` (that needs a JSX-aware parser), so a named-extension
reference appearing in JSX text AFTER a bare non-URL `//` on the same line
would be under-counted. No such case exists in the tree. There is no
epoch-recompute path: if a future JSX-aware lexer reveals references, they
must be fixed in the same PR that lands the lexer (the floor cannot rise).
That policy was exercised by the import-ban scanner itself: its legacy regex
stripper (blind after a line comment containing a literal `/*`) was replaced
by the shared lexer in the SAME PR that removed the four transport-DI edges
it had been hiding (cinatra#151 Stage 3) — every CORE-side coupling scanner
(instance-coupling, import-ban, the cover gate's hard-import scan) now runs
the shared lexer. (`extension-import-ban` — the reverse direction — still
strips comments via its own inventory tooling; its floors are PINNED EMPTY
since the cinatra#172 flip, so a stripper correction there that reveals
edges must land WITH those edges' removal in the same PR — the identical
fix-with-the-reveal policy, with no floor that can rise.)

## Retired word checks (cinatra#5060)

Core once found vendor and domain code by words: the vendor gate read vendor
words in file paths, import specifiers and the SDK's exported names, class 2
of the application border gate read domain words in module paths, the border
gate's `registry-word-in-core*` rules read job names and capability ids, the
produces gate's `core-domain-*` classes read tool names and registering paths,
and the declared-text check matched user-facing texts. The words came from
the extensions' own word declarations and a hand-kept bridge list. All of
that is removed (cinatra#5060, epic cinatra#5056): an extension may have any
name, so a list of words cannot be the border, and a pin advance needs no
declaration from an extension.

The vendor and domain modules the word lists found in core are tracked by
their clean-up issues (cinatra#4513 to cinatra#4530), not by a check. The entry `node scripts/audit/vendor-token-core-gate.mjs`,
which the "Vendor-token core gate" step of `build-image.yml` and the closeout
suite still call, prints that its word rules are retired and exits 0 until a
workflow change removes the step.

## Application border gates — the shrink-only floors (cinatra#3821)

**The rule.** The application offers the same roads to every extension. What
an artifact holds is the work of the agent extension whose flow creates it. A
connector gives an agent its connection and its tools, and it never creates an
artifact. An artifact extension declares the type and draws it from its
content. The application gains no function for one artifact type, one agent or
one connector. The lexeme and identity gates above do not see that
line; these two gates hold it.

### What they refuse

`application-border-gate.mjs` scans application code (`src/` and every
`packages/*/src`; `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`)
with the TypeScript compiler API and refuses a new occurrence of:

1. **Class 1 (`types`)** — removed (cinatra#4531). The check keeps no list of
   type ids and reads none. A type id spelled in application code is recorded
   once, by the rule `pack-type-id-in-core` of the core and extension border
   gate (`scripts/ci/core-extension-border-gate.mjs`).
2. **Class 2 (`names`)** — removed (cinatra#5060). It read domain words in
   module paths; see "Known domain modules" above.
3. **Class 3 (`ceilings`)** — growth of a module the core border ledger
   (`scripts/ci/core-extension-border-baseline.json`) records under
   `pack-type-id-in-core`. Each such module carries a ceiling: its count of
   top-level value declarations (the names of top-level functions, classes,
   enums and variables, exported or not; a `declare` or `const enum`
   declaration is not counted). The set of ceilings is derived from that
   ledger, not listed: every file it records under that rule which is
   application code in scope, not exempt and present. The floor holds exactly
   those keys. A missing key fails at any count (a module that measures 0 needs
   its key too), a key outside the set is stale, a count above the ceiling is
   refused and a count below it is a stale entry. A new top-level function in
   `src/lib/artifacts/page-capture-policy.ts` is refused; a fix inside
   an existing declaration adds no name, so a listed module stays maintainable
   while its surface cannot widen.
4. **Class 4 (`setup`, cinatra#3968)** — application code that draws a
   connector's setup page. A connector draws its own setup page; the
   application supplies only Sharing. A JSX element whose tag is bound by a
   static import (named, aliased or through a namespace) from one of the SDK
   modules a connector draws that page with (`CONNECTOR_SETUP_PAGE_MODULES`:
   the setup page shell and the setup columns) is a finding when the
   application gives it setup content through a prop the SDK renders: the
   page shell's `children` (attribute or nested children) and `actions`, the
   columns' `fields` and `aside` (the status column). Header text and state
   copy are not read. The value of such a prop is a finding exactly when it,
   directly or through a same-module constant, a parenthesis, a cast (`as`,
   `satisfies`, `!`; a `<T>` cast is read through too, but it is TypeScript
   syntax a file holding JSX cannot use), a conditional (`a ? b : c`), a logical (`&&`,
   `||`, `??`) or comma expression (its right operand), an array literal and
   its spread elements (`[...nodes]`), a fragment, an element's children, or
   a direct call of a function of the module (stage 2: a function
   declaration or a `const` arrow function; what it returns, its expression
   body or the `return` statements that belong to it, as the compiler's
   `forEachReturnStatement` visits them, never a nested function's; the
   schema-config form's `renderGroup(...)`),
   contains a JSX element whose tag is (i) a lower-case HTML tag,
   (ii) a component imported from application code (`@/`, a relative path, a
   workspace package) or declared in the module, also through a one-level
   object-literal registry (a member may be a value, a function or a method),
   or (iii) a component made by a call given a loader with a literal
   application import path (inline, or through same-module constants or a
   function declaration); a component reached through a conditional, logical
   or comma expression is read in the same way. Names are resolved by the
   TypeScript compiler (a program of the one file, no library, no type
   check), so every shadowing form of the language (a static block, a named
   function or class expression, a catch clause, a loop head, a parameter and
   its default, a hoisted declaration, a local over an import) binds as
   JavaScript binds it. A name is followed only when its symbol has exactly
   one value declaration (type names and overload signatures do not count)
   and that declaration is an import, a function or class declaration, or a
   `const` with an initializer; a `let` or `var` binding, a destructured name,
   a parameter, a catch variable, a global and a value name declared more
   than once give no finding, because the gate cannot tell their value, with
   one exception, the wrapper component below. The bookkeeping of followed constants only stops a
   cycle: a binding read as a bare value is still judged as a JSX tag
   (`fields={MaybeForm && <MaybeForm />}`).
   **A wrapper component of the module** (stage 3, cinatra#6004), the one
   form read: a name in any of those positions that is bound by a property
   of the destructured props pattern that is the first parameter of a
   component (`{ status }`, renamed `{ status: s }`, quoted `{ "status": s }`,
   or a computed key that is a string literal or a template without
   substitution, `{ ["status"]: s }`; each bound name is followed, also when
   the same prop is bound twice; a default on the property does not stop the
   reading of the uses, and the default itself is the next stage; a leading
   TypeScript `this` parameter is skipped), and that the function never
   writes again (no assignment, compound or logical assignment, `++`, `--`,
   destructuring assignment or `for…in`/`for…of` head targets it anywhere in
   the function, nested closures included; told by the compiler's symbol, so
   a shadowing inner parameter or `catch` variable of the same name is
   neither a use nor a write), is read at every JSX use of that component in
   the module whose tag is an identifier bound to the component (a function
   declaration, also inside its own body; a `const` whose initializer is the
   arrow function or function expression, through parentheses and casts; and
   the inner name of a named function expression, so
   `const Outer = function Inner() {}` is used through both names). At the
   use, the last attribute of that prop name is read, as JavaScript builds
   the props; a boolean attribute has no value and a string is no element,
   so neither is a finding. A numeric key (`{ 0: s }`) names no prop, because
   a JSX attribute name is never numeric, so it gives no finding; its sibling
   properties are read. The value is judged by the same content reading:

   | the parameter is written | the last attribute of that prop name at a JSX use | nested children at a JSX use (prop `children`) |
   |---|---|---|
   | first parameter destructured, `{ status }`, `{ status: s }`, `{ "status": s }`, `{ ["status"]: s }` (also after a `this` parameter), a binding the function never writes again | read | read |

   A value there that is itself such a prop of the component around the use
   is followed the same way (a chain of components in the module; a
   component that uses itself is read once, the cycle guard ends it). Each such
   JSX use whose value contains an application element is one crossing.
   Stage 4 (cinatra#6004) also reads `p.status` and `p["status"]` of a plain
   first parameter the function never writes again, and a component reached
   through a `const` alias or wrapped in a call that is given it
   (`memo(Shell)`, `forwardRef(...)`).
   **Across modules** (stage 4): the same forwarded prop is read at every JSX
   use of the component in another application module that names it by a
   static import (named, aliased, default or through a namespace import),
   also through modules that export it again (`export { X } from`,
   `export * from`, an import exported again by `export { X }`) and through a
   chain of components across modules; an `export *` does not pass a name the
   module exports itself by name (an exported function, class, enum or
   variable declaration that is not `export default`, `declare` or a
   `const enum`; a name of an export list; an `export * as`), as in ESM. A
   specifier is resolved only as the `@/` alias or a relative path (`.`, `..`,
   `./`, `../`): a path that names a folder (a trailing slash, `.` or `..`) to
   the folder's `index`; any other first to a listed file (a `.js` spelling as
   its TypeScript source, then as written, each with or without an added
   extension), and only when there is none, to a folder's `index`. The value
   is judged in the module of the use.
   **Without the SDK's page components** (stage 4), one reading, not over the
   SDK package itself: a JSX element, not bound to an SDK setup module, that
   carries one of the setup page's surface ids of the pinned design manifest
   (`connector-setup`, `connector-multi-setup`, `connector-connections`,
   `connector-config-tab`) as `data-conformance-id`: a string, through a
   conditional, a logical expression or a same-module constant.

   Every JavaScript file is read with
   JSX, as Next's build reads it (`.js`, `.jsx`, `.mjs`, `.cjs`); a `.ts` file
   holds no JSX. Nothing else is a finding.
   Key `file :: setup :: name`, with its count. For an SDK export: one for
   each element given application content in place, plus one for each JSX use
   in this file of a wrapper component that gives it application content (a
   second ordinary use raises the count; the file of the use holds the
   crossing, not the file of the SDK element). For a surface id: one for each
   element.
   The floor holds the generic schema setup form
   (cinatra#5468): its page shell, its columns, its custom tab, the route that
   gives the page shell its content, and the two design fixtures that give the
   form a status card. A design fixture is
   application code that draws a setup page, so it is recorded, not exempt.
   Sharing has no exemption by name: it passes beside the SDK element or in a
   tab panel of its own, and its surface ids are not read. Sharing (or the
   breadcrumb publisher) given into the page shell through an application
   component is part of an application-drawn setup page and is reported with
   it.
   **Next stage** (not read): every default (a property's default
   and a whole-parameter default); a direct call of the component, an
   object-literal argument and its members; a positional parameter; a binding
   the function assigns again; props destructured in the function's body; a
   value written as `undefined`; any
   other value that is not a JSX element (strings, numbers, calls of imported
   functions such as a factory, imported values, string concatenation); an
   awaited call; `createElement` calls; a component loaded by a dynamic
   import (`lazy`, `next/dynamic`); a schema reached through another module's
   result (`chooseConnectorUiRender`); a specifier of a workspace package (its
   `exports` or `main`) or a path alias of `tsconfig.json` other than `@/`;
   a component that draws from a connector's declared settings schema (its
   parsed `surface`, or a component typed with the schema's types); an element
   with a setup surface id whose tag is a `const` alias of an SDK setup
   component; and a base guard for keys found across modules (the admission
   below reads only the file of the use, so a new key whose wrapper, barrel or
   resolution changed while the file of the use did not is admitted).
   **Stated limits:** of the wrapper component, a name bound inside a nested
   pattern, a rest element, a computed key that is not a string literal or a
   template without substitution (`{ [k]: s }`), a class component,
   `export * as ns`, a namespaced tag, and spread attributes at its use are
   not read. The modules that import a wrapper are found by the text
   `from "…"`: a comment between `from` and the specifier hides the import. A binding the function writes again is not read in either
   direction: a wrapper that sets it to `null` gives no finding, and one that
   sets it to application content is not found (next stage). A function
   declaration the module assigns again (`Shell = Other`) is not followed. Of a call, only a direct call of a function
   declaration or a `const` arrow function of the module is read (a `const`
   function expression, a function reached through an alias or held in a
   property or a parameter, and an array method such as `.map`, `.flatMap`
   or `[].concat` are not), and a call that leads back into a function
   already on the call path (recursion) gives no finding from that edge (a
   call inside a returned value is not read: the reading is one level
   deep); an
   alias of an SDK component, spread attributes (also
   `{...{ fields: <Form /> }}`; an object literal and its spread are not
   read), a
   dynamic import or `require` of the SDK modules, a `let` or `var` binding, and an SDK module path spelled
   with an escaped character (the gate searches the module text for the plain
   path before parsing it), and a registry reached through an alias (a
   registry base must be a `const` initialized directly to an object literal;
   `const Parts = Registry;` then `<Parts.Form />` is not read).
   **Admitted growth:** the floor admits one growth against the base (the
   base guard, and `--write-baseline` with `APPLICATION_BORDER_BASE` set): a
   new `setup` key whose file is byte-identical at the base and whose
   scanning context is unchanged (the workspace packages the classification
   reads, each `packages/<dir>/package.json` path with its name, are the same
   at the base), because then only a wider reading of the gate can make it
   appear, while a change that adds a setup crossing changes the file or the
   packages, so its key is not admitted (a raised count, a changed file and a
   file absent at the base stay refused); the other inputs of the
   classification are the gate's own scripts, whose change is the wider
   reading itself.

`connector-artifact-road-gate.mjs` refuses a new **class 6 road**: from a
module that faces connectors to a module that creates an artifact.

- The connector-facing modules are `packages/extensions/src/connector-handler.ts`
  and every capability the application publishes: a
  `registerCapabilityProvider` call (or a call of a local wrapper that forwards
  its first parameter to it) in a module under `src/` whose provider identity
  is the application's own (`HOST_PROVIDER_PACKAGE`). Its capability id is
  resolved from an inline literal, a same-module constant, a member of
  `HOST_CONNECTOR_SERVICE_CAPABILITIES` or an imported SDK constant; an id the
  gate cannot resolve, and a direct call whose options are neither an object
  literal nor a constant bound to one, is a scanner error (exit 2), never a
  pass. A
  capability's roots are the modules that define its impl members, plus the
  modules its declaration names as `entries`.
- A creating module calls a builder of `src/lib/artifacts/artifact-writer-witness.ts`
  (the witness every host writer that mints an artifact emits), also through a
  module that re-exports it, or passes a claimed type id as the value of a
  `typeHint` property. The gate reads a string literal, a same-file `const`
  bound to a string literal (also shorthand), or a member (property access)
  of a same-file `const` bound to an object literal whose member value is a
  string literal. An object literal is read when nothing after the member can
  replace it, that is no spread and no computed key after it; with one of them
  the member is not read. The gate looks through parentheses, `as`, `satisfies`,
  type assertions and non-null assertions on the value, the object before
  the property access, the `const` initializer and the member value.
  Optional property access reads like plain access. The gate reads only an
  object that supplies values, not a destructuring assignment target (left
  of `=`, `for ... of` or `for ... in` target, nested patterns included).
  A member assigned to after the object literal is still
  read as the literal writes it.
- The reach follows value-import edges only (static imports and re-exports,
  side-effect imports, literal dynamic `import()`, `require()`; `import type`
  and `export type` are skipped), resolved through `@/`, relative paths and
  workspace packages by their `exports` or `src/<subpath>`. A package root
  barrel (`packages/<name>/src/index.*`) is not traversed, and a road is at
  most six edges long: through the barrels every root reaches the whole run
  machinery, which is no truthful floor.
- **The declaration** (the `capabilities` section of the baseline) is the one
  place the gate reads whether a capability can create an artifact: every
  published id with `createsArtifact` (true or false) and, where the impl
  reaches its work through a `globalThis` slot, `entries` (the modules that
  bind the slot). A published id missing from it, a declared id no longer
  published, a `createsArtifact` that disagrees with the reach, and an impl
  that reads a `globalThis` property with no `entries` each fail.
- When `packages/sdk-extensions/src/artifact-contract.ts` exports
  `ARTIFACT_CREATING_ROADS`, its members under the application's provider
  identity must equal the ids declared `createsArtifact: true`; while it is
  absent the OK line says `SDK roads list absent` and the declaration governs.

### The vocabulary is derived, never typed

The connector artifact road gate reads the claimed type ids from
`scripts/audit/lib/claimed-type-vocabulary.mjs` (the application border gate
reads no vocabulary; it takes only the namespace helper from that file). The
module reads the well-formed
`cinatra.artifact.objectTypes[].type` claims of the extension packages the two
locks name from the materialized tree (`extensions/<scope>/<name>`, with the
produces gate's own `discoverExtensionDirs` and `readArtifactClaimIds`). It
names no extension package. An absent tree, fewer packages than
`cinatra.devExtensions` declares, a package whose manifest is unreadable or
names no package, or a tree that claims no id throws a named
error, which the road gate maps to exit 2 (scanner error, never a vacuous pass).
The namespaces of the claims matter as much as the ids: five claimed
namespaces (the email artifacts pack's `@cinatra-ai/email` among them) are no
package name, so the instance-coupling ban cannot see them.

### Exemptions, each with its reason

| Exemption | Classes | Why |
| --- | --- | --- |
| the generator-emitted files (`PERMANENT_EXEMPT_FILES`, an explicit list) | all | generator output from the manifests, byte-pinned by `generate-extension-manifest.mjs --check`; a hand-added file under `src/lib/generated/` is still counted |
| tests and specs, `__tests__/`, `__fixtures__/`, `__mocks__/` (the test doubles), `test/` and `tests/`, stories, `.d.ts` declarations; a route, page or other framework entry file under `src/app` (`.ts`, `.tsx`, `.js`, `.jsx`) is read whatever its folder is called (`dist` included), and left out only in `__tests__/`, `__fixtures__/`, `__mocks__/` or `__stubs__/` (`lib/app-entry-file.mjs`; cinatra#5363) | all | the surfaces that police the boundary or declare types only |
| documents (`*.md`) | all | they document the boundary |

### How the floors move

Both floors only shrink, with the mechanics of the sibling gates:

- a new key or a grown count fails; a key whose count fell is **stale** and
  fails until `--write-baseline` ratchets the floor down;
- `--write-baseline` refuses to write a grown floor;
- the base guards (`APPLICATION_BORDER_BASE`, `CONNECTOR_ARTIFACT_ROAD_BASE`)
  fail closed on a flag-like or unresolvable reference and refuse a committed
  floor that grew against the base (no constraint when the base holds no
  floor); when the base moved after the change branched off and the change does
  not touch the floor file, the floor is compared with the merge base, so the
  base's own shrink is not reported as this change's growth ("A base that
  moved" below, `floorComparisonBase` in `lib/floor-base-guard.mjs`; the
  host display floor gate follows the same rule, its step kinds included);
- growth is refused by the plain run, by `--write-baseline` and by the base
  guard: a new key (also at count 0) or a raised count fails, and no growth is
  admitted for any reason;
- the application border floor holds the sections `ceilings` and `setup` only;
  a floor with another section (a `types` section, for example) fails;
- every entry of the application border floor names its `owner`, the
  extension that will own the code, and every road names `removedBy`, the item
  that removes it; `--write-baseline` writes a new entry as `UNASSIGNED`, and
  the check fails on an `UNASSIGNED` or empty value.

The application border floor holds the ceilings and the setup entries; the
road floor holds
one road, `@cinatra-ai/host:email-routing` to its own registering module
(`src/lib/register-email-providers.ts`). The item that removes it is filed
apart. The baseline files are the authoritative current content.

**Enforcement.** The tests of record in
`scripts/audit/__tests__/application-border-gate.test.mjs` and
`scripts/audit/__tests__/connector-artifact-road-gate.test.mjs` run each gate's
own scan and diff over the whole tree in the root suite (`pnpm test:root`), so
every pull request of the application runs them beside the sibling gates; they
fail, never skip, when the extension tree is not cloned back; the application
border gate needs no extension tree (it reads the core ledger), so its test is
not on the required-only list. A change that
adds a violation and adds its entry to the committed floor in the same pull
request stays green until the base-branch guard of the floors runs in CI,
which is a later change; the floor file's diff shows such an entry to the
reviewer.

### What they cannot see

- a module written for one domain that the core border ledger does not record
  under `pack-type-id-in-core` (class 2 is removed; known ones are tracked by
  cinatra#4513 to cinatra#4530); which type ids the ledger records is the
  limit of the core and extension border gate, not of this check;
- growth inside an existing declaration, a nested function, a new branch, an
  interface or a type alias;
- a road through a package root barrel, a registry or a slot that is not
  declared (a slot is looked for in the registering module only: in the impl
  it registers and the same-module functions that impl names), or a road
  longer than six edges;
- an application MCP tool a connector calls.

The connector's own side, classes 4 and 5, belongs to the conformance checker
(`scripts/extensions/lib/conformance-rules.mjs`), not to these gates: its rules
for a package of kind connector refuse a declared produced type or a claimed
object type (class 4), and connector code that calls a road that creates an
artifact or writes an object through the objects provider (class 5). Those rules are the sibling change of cinatra#3821 and run
in each connector's repository and over the materialized tree on the
application's pull requests.

**The object write rule** (`border.connector-writes-object`, cinatra#4529)
refuses a connector that writes an object through the provider the host serves
as `@cinatra-ai/host:objects-integration`.

- *Which packages.* A package of kind connector whose published source names the
  provider: the capability id, the SDK constant `objectsIntegration`, the type
  `ObjectsProvider`, or `getObjectsProvider`, `requireObjectsProvider` or
  `getObjectsProviderOrNull`.
- *Which files.* Every published source file of that package that the other
  source rules of the checker read, also one that does not name the provider
  itself.
- *Which positions.* `saveObject` taken off a value: a member access (plain,
  optional or with a quoted name), called or not, and a destructured name, in a
  declaration, a parameter or an assignment.
- *What passes.* `registerObjectType` and `registerSyncAdapter`; a `saveObject`
  on `this` or `super`; and a call whose request is an object literal, in place
  or a `const` of the same file that gets none later, without `typeHint` (the connector's own client
  has a method of that name). A `const` gets one later by an assignment to `typeHint` of that same
  declaration, by its name or in brackets as a written-out text, or by `Object.assign` on it. A read
  of the property does not count, and neither does a write to another value of the same name.
- *What is recorded.* `CONNECTOR_OBJECT_WRITE_FLOOR` holds the number of writes
  per file and only shrinks. Its one entry is the CRM connector's pointer write:
  the type, external id and name of an outside system's record, not authored
  content.
- *What it does not read.* A method name put together at run time; a `typeHint`
  written through a second name of the request or by `Object.defineProperty`; a write in another package the connector depends on; and an application MCP tool a
  connector calls.
  A connector that names the provider and also calls its own client's
  `saveObject` with a request the file does not show is refused: rename that
  method.

The same rule refuses a text the connector writes into the organization's
knowledge graph through that provider, in the same packages and files.

- *Which positions.* A call written as `<value>.addGraphitiEpisodeForObject(...)`
  or `<value>?.addGraphitiEpisodeForObject(...)`, with any argument, where the
  value is not `this` or `super`. Such a call is never recorded.
- *Next stage.* The name in quotes, and the method cast, assigned or
  destructured.

## The rendering gate — blocking mode (cinatra#3871, flipped by cinatra#3092)

`extension-rendering-gate.mjs` is the rendering gate of cinatra#3036's
acceptance row 2. Its rule: "The rendering gate: every kind of work draws
itself, the binary base included, whose display is the download card."

**The unit is the extension.** A CLAIMING extension is an artifact extension of
the materialized tree (a directory named `*-artifact` or `*-artifacts` at the
root of `extensions/` or one vendor level below it, whose manifest says
`cinatra.kind === "artifact"`) that declares at least one artifact-writable
claim in `cinatra.artifact.objectTypes[]`: a claim with a well-formed type id
that is either self-namespaced (the bridge registers it as an artifact type) or
declares `dispositions.projection === "artifact-safe"` (a claim-backed host
type), and that the host may pin (see "Never a review target" below). A
claiming extension that is not drawn is a finding. It is drawn in one
of two ways, read in this order. By its own display: the build map's entry
`<package>::detail` in `GENERATED_ARTIFACT_RENDERERS`
(`src/lib/generated/artifact-renderers.ts`), read with the floor gate's own
fail-closed reader; the build map, never a manifest's `ui` block, is the
authority. Or by a content-type display (cinatra#3092): the extension's
`cinatra.artifact.accepts` declares at least one form, names no key the SDK's
contract does not name (`file`, `connectorRef`, `dashboard`), and every
declared form is served — a build-map entry of `resolution: "required"` in the
`detail` slot declares a representation that matches it exactly or by type
wildcard, and that entry's package may serve the form inline: the form is in the
application's preview-inline MIME allowlist (`src/lib/artifacts/artifact-read.ts`)
or the package's own `preview` display names it exactly, it is in a transport
class with a byte cap (`preview-transport-class-caps-mb.json` beside the
allowlist), and it is not able to run script. That is what the runtime binds as a
system representation provider for every organization. The report prints each
such extension on a `drawn by a content-type display` line with every form and
the display that serves it. The gate reads the allowlist, the dashboard MIME
and the build map through the floor gate's own readers, and names no
extension and no type in code. Both audits read the allowlist where it is
declared; a later `add`, `delete` or `clear` is not read.

**Outside the gate by construction.** An artifact extension that declares no
writable claim (no `objectTypes`, or only malformed claims or claims of
projection `none` on a foreign namespace) is printed on every run and never
counted: the chart extension claims no type and is shown outside the gate
(cinatra#3092, row 7).

**Never a review target** (cinatra#3092 item 1). A writable claim whose
`dispositions.pinnable` is `false` is never pinned, so no review can land on
it, on its own display or on the fallback. Such a claim does not make its
extension claiming: an extension whose every writable claim is non-pinnable is
printed as `outside the gate by construction: <package> — never a review
target (not pinnable)`. An extension with at least one pinnable writable claim
stays claiming, and its finding names only the pinnable types. The rule is
read from the manifest; the gate names no extension, so it is not an exception
list. Only the boolean `false` takes a claim out. The pointer extension, whose
one claim is `pinnable: false` and which draws the generic floor by design, is
outside the gate by this rule.

**Nothing is counted twice.** `host-display-floor-gate.mjs` counts the
application's own displays and reads no extension tree.
`artifact-review-floor-gate.mjs` counts artifact TYPES whose review lands on
the metadata floor. An extension whose every declared form is drawn by a
required content-type display is drawn and off this gate's deficit; a form
drawn only by the host's handler, a catch-all (`*/*`), an optional
(`guardedOptional`) display, another slot or the generic fallback is not, and
its extension stays in this gate's deficit. The two gates report different
units side by side.

**The mode is blocking** (`GATE_MODE = "blocking"`). Every live finding fails,
whether the floor holds it or not, and every floor entry that no longer
applies fails. A floor that grew against the base, an unreadable base on a pull
request, and a scanner error fail as well. Exit codes: 0 clean; 1 a live
finding, a stale floor entry, a grown floor or an unreadable base on a pull
request's run; 2 a scanner error (no artifact extension, a partial fleet
against the two clone-back locks, an unreadable manifest, an unparseable build
map, an absent or unparseable allowlist or dashboard MIME source, an absent or
unreadable floor file).

**The flip** is cinatra#3092 (item 1: every pinnable artifact-writable
claiming type resolves a display its own extension owns, and no review can land
on the fallback, with no exception list): one constant,
`GATE_MODE = "blocking"`, the never-a-review-target rule above, and an empty
floor. The dashboard extension left the floor when it shipped its own detail
display; the pointer extension left it by the rule. There is no exception
list.

**The introducing rule.** The floor is compared with the base branch through
the shared helper below. The change that introduces the gate has a base that
holds neither `extension-rendering-gate.baseline.json` nor
`extension-rendering-gate.mjs`; that one case passes with one line saying so.
A base that holds the gate script but not its floor fails closed.

**How the floor moves.** The floor is empty and only shrinks, so it stays
empty: a new entry fails against the base branch, and in blocking mode a live
finding fails whatever the floor holds. The gate's own writer
(`node scripts/audit/extension-rendering-gate.mjs --write-baseline`) removes
entries that no longer apply and never adds one; it emptied the floor at the
flip. A test of record pins the checked-in floor as empty.

## Core tests and fixtures that name a pinned pack (cinatra#4853)

**Limits first.** `core-pack-pin-gate.mjs` is a LEXICAL check: it reads
single strings and does not understand what code does with them. It does not
see:

- a name or path that code assembles from separate strings
  (`path.join(ROOT, "extensions", "scope", "name")`, `"@scope/" + name`,
  a name split across two JSON strings): segments joined by code are out of
  scope here; the next section's check reads such a path into `extensions/`;
- a pack reached through a helper outside the test locations (a module under
  `src/` that a test calls);
- Python tests (`docker/wayflow/tests/*.py` and every other `*.py` file);
- YAML fixtures.

These remain open in cinatra#4853, which stays open after this check lands.

**The rule.** The files are every git-tracked TypeScript/JavaScript test file
and JSON fixture under `src/`, `packages/` or `docker/` that lies in a test or
fixture directory (`__tests__`, `__fixtures__`, `__mocks__`, `tests`, `test`,
`fixtures`) or is named `*.test.*`, `*.spec.*` or `*.fixture.*`, or whose name
ends in `fixture` or `fixtures`, alone or followed by `data` (directly, or after
a hyphen, an underscore, a dot or a space), in upper or lower case and whatever stands before it
(`fixtures.ts`, `cardFixtures.ts`, `card-fixture-data.ts`), as `git ls-files`
lists them. They end in `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`,
`.cjs` or `.json`, declaration files (`.d.ts`) included; a file with another
ending (`.jsonl`, `.md`, `.txt`) is not read. A test file is read with the
TypeScript parser only to list its string literals and the cooked text of its
template parts (comments, regular expressions and the text between JSX tags are
not read); a JSON fixture is read parsed, every string value and
every key, after its escapes decode. A string is a finding when it CONTAINS,
without case and at a token boundary (no letter, digit, `.`, `_` or `-` before
it; none after it, a `.` only when a name character follows), one of: a pinned
pack's package name `@scope/name`; its tree path `extensions/scope/name` with
`/` or `\` separators; or 7 or more leading hex digits of a pinned commit
(`resolvedSha`). The pinned packs are the rows of the two extension locks. One
substring test per string replaces every earlier special case: a sub-path, a
template, a test title, a module mock and a flow fixture's package name or pin
are all a string that contains the name. The one exemption is structural: the
module specifier of an `import type` / `export type` declaration and of an
`import("...")` type. A file the extension manifest generator writes is not
read (cinatra#6727): a file under `src/lib/generated/` whose text starts with
the header `// @generated by scripts/extensions/generate-extension-manifest.mjs`
(the generated loader test names every pinned pack with a guarded loader, by
design). The header on a later line, or a file outside that folder, exempts
nothing. A file that copies the header onto its first line inside that folder
is not told apart from generator output; that is a stated limit (it needs a
deliberate copy of the header).
A tracked symbolic link is a finding by itself (a linked
fixture cannot be judged; it is never followed). A test file or a JSON fixture
that does not parse fails the check (exit 2), as does a missing lock and a
listed file that is missing on disk. The names come from `git ls-files -z`
(each NUL-delimited entry is one path, nothing is parsed); a symbolic link is
decided on the working file (`lstat`). A file name that holds a control
character (a code point below 0x20, or 0x7f, a newline included) is a finding by
itself, because such a name cannot be judged safely; its content is still read
and judged like any other file's.

**The list.** `core-pack-pin-gate.baseline.json` holds, per file, the count of
findings per pinned package (no positions, so moving lines does not change
it). The `reasons` object pairs each sentence with a sorted list of files that
have to name a pinned pack. Each file must be on the committed list and may
have only one reason; a listed file without a reason fails (cinatra#7621), so
the list holds only places with a stated reason. The check reads that a reason
is there, not whether it is true for the file: that is for the reader of the
change. A reason excuses no count, `--write-baseline` adds none and drops one
when its last file goes.
A count above the list fails, so a new mention in a listed file fails; a
count below it fails until `--write-baseline` lowers it. The writer only
shrinks: each count becomes the least of the live count, the committed list's
and, when a base is named, the base list's; a live count above that is refused
and the run exits 1. A list that is missing, unreadable, JSON `null` or
malformed is refused, never read as empty; the one exception is the
introducing change (the base holds neither the list nor the check), whose live
counts seed it. The list is compared with the base branch through
`lib/floor-base-guard.mjs` (`CORE_PACK_PIN_BASE`, else `GITHUB_BASE_REF`): a
raised count or a new entry fails. It runs as the test of record in
`__tests__/core-pack-pin-gate.test.mjs`, inside the root suite of the job
"Perpetual core invariants".

## Core tests read no pack tree, and a made-up flow says so (cinatra#4853)

A core test proves core's rule on a made-up pack; a proof about one pack runs
in that pack's own CI. `core-pack-tree-gate.mjs` holds two parts of that by
structure. It knows no pack, no flow and no file name.

**What the check reads.** The files are the ones `core-pack-pin-gate.mjs`
reads: every git-tracked TypeScript/JavaScript test file or test helper and
every JSON fixture under `src/`, `packages/` or `docker/` that lies in a
folder named `__tests__`, `__fixtures__`, `__mocks__`, `tests`, `test` or
`fixtures`, or is named `*.test.*`, `*.spec.*` or `*.fixture.*`, or whose name
ends in `fixture` or `fixtures`, alone or followed by `data` (directly, or after
a hyphen, an underscore, a dot or a space), in upper or lower case. A file the
extension manifest generator writes is not read, and what such a file exports
is unknown to the check.

**(A) A path into the tree.** A finding is a place in the repository's
top-level `extensions/` folder that a test file builds a path to, loads a
module from or opens a file in: `extensions`, `extensions/<scope>` or
`extensions/<scope>/<name>`, with `*` for a part that cannot be known. It is
a finding whether or not the file names a pack, and also when the path only
serves to skip the folder. `lib/static-path-values.mjs` works the paths out. It
reads the forms of this table and no others; the test holds them in pairs, a path
that enters the folder and the same form where it leads elsewhere:

| Read | Forms |
| --- | --- |
| Where a path starts | `__dirname`, `__filename`, `import.meta.url`, `.filename` and `.dirname`; `process.cwd()` and `resolve` of a relative path (the repository root, or `packages/<name>` when two `..` follow) |
| How it is put together | `join`, `resolve`, `dirname` and `normalize` of `node:path`; `new URL(path, base)`, `fileURLToPath`, `pathToFileURL`, `realpathSync`; templates, `+`, `concat`, `trim`, `[...].join(...)`, and `replace` with literal arguments on known text of one line |
| What carries it | constants; variables, with every value they are given, unless one of them is unknown; object and array literals that the file does not change, by name, by number and as a whole; destructuring; `a ? b : c`, `??` and `\|\|`, with both sides |
| Lists and functions | the elements of a known list or `Set` in `for ... of`, `map`, `forEach`, `it.each` and `describe.each`, also with a named function; `Object.keys`, `values` and `entries`; parameters and results of the file's own functions, through at most six calls |
| Another file | the exported constants and functions of a TEST HELPER (a file of the test locations above) imported by a relative or `@/` name. The helper that hands out the path is a finding, and so is the test that uses it |
| A module name | `import`, `export ... from`, `import type`, `import()`, `typeof import()`, `require`, `require.resolve`, and `vi.mock` and its siblings, relative to the file or through `@/`; a require made by `createRequire`, relative to what it was made for |
| A relative path | the first argument of a file call of `node:fs` or `node:fs/promises`, and the second of `copyFile`, `cp` and `rename`, from the working directory |

No finding: the word in a label, a list or an address; a path given as data
that no call of the file joins to the root or opens (`sourceDir:
"extensions/x/y"`); what a file call writes, and its options;
`src/lib/extensions/`, `packages/extensions/` and every other folder of that
name; an absolute path elsewhere (`/data/extensions`); a tree the test builds
under a temporary folder. In a file that moves or replaces the working
directory (`process.chdir`, a spy on `process.cwd`), itself or in a test helper
it uses, no path from the working directory is read. In a file that replaces
`node:fs` with a mock, no relative path given to it is read.

**(B) A flow without the marker.** A flow is a JSON object, at any depth of a
fixture, whose `component_type` is `Flow` or that has a `start_node` object, a
`nodes` list and a `control_flow_connections` list. A flow inside a flow
belongs to the outer one. A made-up flow says so in its own metadata:

```json
{ "component_type": "Flow", "metadata": { "madeUpFlow": true, "cinatra": { "type": "flow" } } }
```

`metadata` is the free object that the Agent Spec gives every component (the
runtime's `pyagentspec` types it as a dictionary of any values). The product's
validators, its compiler and the runtime's loader read a flow's
`metadata.cinatra` by name and refuse no other key, so the marker changes
nothing they do with the flow. Do not put
it on a copy of a pack's flow or on a fixture that borrows a pack's name:
those are on the list until they leave core.

**The list.** `core-pack-tree-gate.baseline.json` holds, per test file, the
count of places it enters and, per fixture, the count of unmarked flows. It
names no pack; a failure and `--report` print the places. A raised count
fails, also by one new place in a listed file; a lower count fails until
`--write-baseline` lowers the list. The list is compared
with the base branch through `lib/floor-base-guard.mjs`
(`CORE_PACK_TREE_BASE`, else `GITHUB_BASE_REF`): it only shrinks. The change
whose base holds neither the list nor the check seeds it, once. It runs as the
test of record in `__tests__/core-pack-tree-gate.test.mjs`, inside the root
suite of the job "Perpetual core invariants".

**Limits.** The check does not see:

- a path in any form the table does not name. What tests of this kind may use:
  a constant or function of a core module that is no test helper; a loop that
  walks up to the root; a list that is filtered, sorted, sliced or changed
  after it was made; a class member; a value from the environment or from a
  file's content;
- a relative glob, its `cwd` option, and a relative path or a text given to a
  command (`execFile`, `spawn`, `git ls-files`); an absolute path built for one
  of them is read as every built path is;
- a walk over the whole repository that reaches the folder without naming it;
- a read by package name (`@scope/name`; `core-pack-pin-gate.mjs` counts the
  name) and a pack reached through core's generated maps or through a core
  module that opens the folder itself;
- the test that only imports a helper whose own top level reads the folder:
  the helper is the finding;
- a further file of a pack that a listed test file already enters, and one
  place exchanged for another in the same file: the list holds the count;
- a flow written in TypeScript, in YAML or as text inside a JSON string;
- a copy of a pack's flow that someone marks as made up;
- the Python tests under `docker/wayflow/tests` with the packs mounted at
  `/agents`, and the tests under `scripts/` and `tests/`.

## A declared use of another pack's tool needs a declared dependency (cinatra#4874)

A pack says which host tools (MCP primitives) it uses in
`package.json#cinatra.consumes`. When another pack registers such a tool,
installing the consumer does not install the tool's owner unless the
consumer also declares that owner in `cinatra.dependencies`. The rule is a
finding class of `scripts/audit/extension-produces-deps-gate.mjs` (CI: job
`perpetual-core-gates`, step "Produced-artifact dependency gate", with its tests in
the next step; no own workflow step). The gate's code names no pack and no
tool; a test of record checks that no string in it is a tool of the inventory
or a package name.

| Reading | Where it comes from |
| --- | --- |
| A pack USES a tool | each entry `{ primitive, requirement }` of `cinatra.consumes` in the pack's `package.json`, read as `parseConsumedPrimitives` (`packages/sdk-extensions/src/consumes.ts`) reads it: `primitive` a non-empty string, `requirement` `required` or `optional`, each tool once. Nothing is read from `cinatra/oas.json` and nothing from code files |
| The tool's OWNER | the row of the generated authz inventory (`src/lib/authz/__generated__/inventory.json`) for the tool: a registering file under `extensions/<scope>/<pack>/` belongs to that pack (its `package.json` name), any other file is core (a tool that core registers on behalf of a pack counts as core's) |
| The DECLARED dependency | the first entry of the consumer's `cinatra.dependencies` whose `packageName` is the owner, judged as `validateDependencyDeclarations` (`packages/extensions/src/dependency-declaration-validator.ts`) judges it: a REQUIRED use needs an install-blocking edge (required and not peer, `isInstallBlockingEdge` in `packages/extensions/src/dependency-closure.ts`); an OPTIONAL use accepts any declared edge. The gate mirrors the rule (a plain `.mjs` cannot load the TypeScript package), and a drift test reads the sources |

The rule judges declared uses only. A tool that a pack uses in a flow or in
code but does NOT declare in `cinatra.consumes` is outside it. Whether every
used tool is declared is the business of the product's own validator and of
the run-time check tracked in cinatra#4894; that is the remaining part of
cinatra#4874, which stays open after this rule merges.

A use of the pack's own tool or of a core tool is no finding. A tool with no
inventory row cannot be judged: the use is printed as "owner not recorded" on
every run, does not fail and is not listed (completing the inventory is
tracked in cinatra#4895). An inventory row that names two owners, or a file
under `extensions/` in no pack of the synced tree, is a contradiction and
fails the gate (never listed). A `consumes` entry the rule cannot read (a
missing or unknown `requirement`, a tool declared twice), a manifest that does
not parse or a missing inventory fails too.

The class `undeclaredToolOwnerDeps`, listed in
`extension-produces-deps-gate.baseline.json` as `{ consumer: { tool: reason } }`:
the owner is another pack, and it is not in the consumer's
`cinatra.dependencies`, or it is there as an optional or peer edge while the
use is required (the validator's `REQUIREMENT_MISMATCH`). Every map the rule
keys by a name from data is a `Map` or an object without a prototype, so a
tool named `constructor` or `__proto__` is a finding like any other.

The list holds today's findings, each with its reason. A NEW finding fails,
a STALE entry (no longer found) fails, an entry without a reason fails, and
the class is never removed (an empty class is written `{}`). The list may only
shrink against the base branch: the shared floor base guard compares it with
the copy on the base (own variable `EXTENSION_PRODUCES_DEPS_BASE`). A class
absent from the base copy is the one-time seed of the change that introduces
it. An entry leaves when the consumer's repository declares the owner (or
stops declaring the tool) and its pin is bumped.

Seeded on 2026-11-26 at the pins of both extension locks: 31 declared tool
uses, 3 `undeclaredToolOwnerDeps` (`list-curator-agent` declares
`crm_account_get`, `crm_list_create` and `crm_list_member_add` as required in
its `cinatra.consumes`; the inventory records them for the CRM connector,
which the agent does not declare). 4 declared uses are printed as "owner not
recorded" (`artifact_content_read` and the start and status tools of the campaign send,
which core deleted since, cinatra#4860).

The owner is where the tool is registered, not which pack it needs at run
time. Some tools are registered by core but work only when a pack is
installed (for example the blog publish facades that core's blog code
registers and the LinkedIn or WordPress connector backs). This rule counts
them as core's and does not judge their use. The product records those
backing packs in the ownership registry of the private engineering
repository, which the central declared-vs-used closure gate reads; that
registry is private by design and is not restated here. No pack at the
pinned shas declares a use of such a facade today, and core's blog facades
are being removed (cinatra#4862 to cinatra#4864).

What it cannot see: a tool used but not declared in `cinatra.consumes`
(cinatra#4894); a tool core registers on behalf of a pack (above); the owner of a tool the inventory has no row for (until
cinatra#4895); a pack outside both extension locks.

## Agent extensions ship no program code (cinatra#4885)

Owner: "functionality that should be done by agents has been built as code,
which totally goes against the whole purpose of Cinatra." and "Of course,
skills could also include scripts and here code is ok." A skill, with its
scripts, is its own extension of kind `skill` that the agent depends on: core
refuses a skill inside a non-skill extension (`validateNonSkillExtensionPackage`
in `scripts/audit/_lib/skill-packaging-verdict.mjs`).

The rules live only in `scripts/extensions/lib/conformance-rules.mjs`
(cinatra#3828): core runs them over the pinned extensions, and an extension's
own repository runs them on itself. What each rule reads is written beside it.

| What is refused | Rule |
| --- | --- |
| a manifest that names no extension kind, or an unknown one | `manifest.kind-missing-or-unknown` |
| a file whose path differs only in capitals from a path the check looks up, no file having the exact path (any kind); a folder that differs so from `cinatra/`, `src/` or `skills/` of an agent, from `src/components/ui/` of an agent, a skill or a workflow, from `skills/` of any package that holds a skill there, or from a setup page path that is a folder (not a connector), no file standing in the exact folder; `skills/<name>/SKILL.md` with the file name in other capitals; the file of a display entry (artifact renderer, registry item, chat view) that is there only in other capitals, with the endings the check tries; the same for a file of the package that an import names, below the server entry | `manifest.file-name-case` |
| a program file an agent ships, declared or not; a link | `roles.program-file-in-agent` |
| host-run code an agent declares: a tool module, a server entry, a renderer component, a chat view, a migrations directory | `roles.host-run-code-declared-in-agent`, `roles.migrations-dir-declared-in-agent` |
| a flow step that calls `extension_tool`, or an API step that cannot be read (any kind) | `roles.extension-tool-step` |
| a UI package an agent, a skill or a workflow declares or imports | `roles.ui-dependency-in-agent-skill-or-workflow`, `roles.ui-import-in-agent-skill-or-workflow` |
| a step screen component (any kind but agent, whose rule stands above) | `roles.step-screen-component-in-artifact`, `roles.step-screen-component-declared` |
| a HITL step a skill, a workflow or a connector declares | `roles.hitl-declaration-outside-agent` |
| a copy of a design primitive under `src/components/ui/` in an agent, a skill or a workflow | `roles.primitive-copy-in-agent-skill-or-workflow` |
| a `.tsx` or `.jsx` file of a skill or a workflow | `roles.screen-file-in-skill-or-workflow` |

Limits of `manifest.file-name-case`: of the imports it reads `import`, re-export
and `import()` by a relative path or by the package's own name; `require()` is the
next stage. It does not name the target of a
display's `exports` key, and it does not report a folder in other capitals
within a package below `node_modules` of an agent. Capitals are the letters A to Z.
For a display entry and for an import only the first file is reported that the
check would take. A name in other capitals beside an entry or an import that has
a file is not reported. The imports of a file without an ending, of one that the
server entry does not import and of one below `node_modules` are not read. A target whose file has the
name only in other capitals is refused as `manifest.artifact-ui-entry-not-exported`.

A package, or an entry of `cinatra.dependencies`, that names the retired kind
`workflow` is an error in a repository check and in a submission
(`manifest.kind-retired`, `manifest.dependency-kind-retired`, cinatra#7017,
cinatra#7019). No installation refuses it; the role rules still judge such a
package, and a row stored earlier is read as before.

**What stands today** is recorded per finding, with the issue that removes it,
in `scripts/audit/extension-conformance-known-findings.json`. A finding the list
does not hold fails, and a recorded finding that is gone fails until its entry
is removed. Against the base branch the list only shrinks. Two additions are
admitted, both only while the two lock files are unchanged: the entries of a
rule the base does not know, once, and the split of one recorded entry into the
same crossings (`checkBaselineAgainstBase`).

An agent, a connector or a skill that states no SDK version (`cinatra.sdkAbiRange`)
gets a warning that says what to write and refuses nothing
(`manifest.sdk-abi-range-missing`, cinatra#7023). It stays a warning until core's pins of the author agent and of the
chat assistant's skill state the version (cinatra#6409, cinatra#7019).

**What only the finished package shows** (cinatra#7704,
`packages/extensions/check/src/finished-package.mjs`). These rules run when the caller says that
the files are the finished package (`finished: true`), so at a submission. The check of a
repository does not run them: it reads the sources, before the build.

| Refused | Rule |
|---|---|
| a name in `dependencies` whose library is not in `node_modules` of the package | `manifest.library-not-in-package` |
| a start file whose path, as it is written, does not end in `.mjs`, `.cjs` or `.js` | `manifest.start-file-not-built` |
| a path that the header of a package file has no room for | `files.path-too-long` |

Only `node_modules` at the root of the package counts for a library, as at an installation. With
`cinatra.dependencyMode: "closure"` the declared libraries come from a signed plan that is made
when the package is published. The files do not show it, so they are not judged. What a file of the
package imports is not read.

**What the manifest says alone** (cinatra#7704,
`packages/extensions/check/src/manifest-values.mjs`). An installation refuses these with
functions of its own; the check says it before. The kind rules of the installation do not
call this file. The form of a name is narrower here than at every installation: an
installation from a registry refuses a name without a scope. The full form is the one that
the handlers of a connector and an artifact state; the loader of the extensions folder
refuses another one for a connector.

| What is refused | Rule |
|---|---|
| no `name` or no `version`; a connector or an artifact whose name is not `@<vendor>/<name>` | `manifest.package-identity` |
| a `cinatra.agentDependencies` that is no map of names to ranges, names the package itself, or names a package that `cinatra.dependencies` does not have as needed | `manifest.agent-dependencies-invalid` |
| a needed package in `cinatra.dependencies`, no peer, at a Git reference | `manifest.dependency-git-reference` |
| in `cinatra/config.json` of a connector: an unknown key at the top, in `access` or in `access.scope`; an unknown scope; a `protected` that is not true or false | `manifest.connector-access-config-invalid` |
| a connector whose scope the SDK fixes (`PROTECTED_CONNECTOR_SLUGS`), with another scope in `cinatra/config.json` or with that scope as a default | `manifest.connector-fixed-scope` |
| a connector without `cinatra.serverEntry` that does not declare `cinatra.uiSurface: "bundled-react"` | `manifest.connector-start-file-missing` |
| a connector with `cinatra.visibility`, whatever its value | `manifest.connector-visibility` |
| a package of kind `skill` that ships no file `skills/<name>/SKILL.md` | `manifest.skill-not-in-package` |
| a package of kind `skill` that ships more than one file `skills/<name>/SKILL.md` | `manifest.skill-more-than-one` |
| in a package of kind `skill`, each `SKILL.md` that is not at `skills/<name>/SKILL.md` | `manifest.skill-file-at-another-place` |
| the retired field `cinatra.migrations` | `manifest.migrations-retired` |
| in a connector or a skill, a `cinatra.migrationsDir` that is no path below the package, that has a backslash, that names no folder with a shipped file, or whose folder holds a visible entry that is no migration of this package (`ext_<scope>_<name>__NNNN_<description>.mjs`, each number once) | `manifest.migrations-folder-invalid` |

The folder for migrations is read by the paths of the files that the package ships, not by
their content, and only the first problem is named. The names are read with one file that the
installation and the runner use too: `migration-files.mjs`, once in `packages/migrations/src/`
and once in `packages/extensions/check/src/`, compared by a test. A link in the folder is not
seen: the list of the shipped files holds none.

The skill of a skill package is looked up by the paths of the shipped files, in a repository
those that npm publishes. The installation, core's CI gate for skills and the check find it with one
function (`packages/extensions/check/src/skill-folders.mjs`). None of them enters a folder named
`dist`, `build`, `coverage`, `node_modules`, `.next`, `.turbo` or `.git`: a skill with such a name
counts as missing, and a `SKILL.md` in such a folder is not reported. The content of the file, the
name of its folder, `cinatra.skillRole` and the form of the package name are judged at a
submission alone (below). A second skill, or a `SKILL.md` at another place, that a repository keeps
and does not publish is not reported, and an installation from that repository refuses it.

A connector without a start file runs only from the image of the application. An uploaded
package and a repository are refused without one, also with `"bundled-react"`; the check
lets that form pass, because it is right for such a connector. An installation from the
registry refuses a connector whose `cinatra.uiSurface` is `"bundled-react"`, so a
submission says `connector.setup-page-only-in-image`, a warning, for such a package.

The check package names no connector whose scope is
fixed: the check of a repository reads the list from the SDK, and a caller with a list of files
hands it over in `rules`. Without it, that rule does not run. The form of a version and of a range is not judged, and the form
of the name of an agent is judged at a submission alone (below).

**What an installation refuses that only the package shows** (cinatra#7704,
`packages/extensions/check/src/installation-refusals.mjs`). These rules run at a submission
alone; the check of a repository and the installation read as before.

| What is refused | Rule |
|---|---|
| `cinatra.declaredTables`, of a package of any kind, in a form that the installation does not read (`parseDeclaredTables`): names and types of tables, columns and indexes, the columns that the host writes itself, and the length of the names that it derives from the name of the package | `manifest.declared-tables-invalid` |
| an agent: `cinatra.consumes`, `produces` or a member of `lifecycle` in another form than the installation reads, or an `executionProvider` that is no text | `manifest.agent-field-invalid` |
| an agent: a `cinatra.lifecycle.regenerate` entry that does not fit the flow in `cinatra/oas.json` | `manifest.agent-field-invalid` |
| an agent: a `name` that is not `@vendor/name` in lower case letters, digits and hyphens. An upload refuses it; an installation from the registry writes the agent and does not run it | `manifest.agent-package-name` |
| an agent: a `cinatra/project-template.json` that is no JSON, does not hold the form of a template, or names a worker that is no dependency of the manifest with the same version | `manifest.agent-project-template-invalid` |
| an agent: a type in `cinatra.produces` whose package is no required dependency of the kind artifact | `manifest.agent-produced-type-without-dependency` |
| a start file (`cinatra.serverEntry`) that exports no `register` | `manifest.start-file-without-register` |

The install gate of a project template and the graph check of a regenerate declaration are
the functions of the check (`project-template.mjs`, `agent-declarations.mjs`), which the
application imports. The declared tables and the form of the fields are copies of readings in
the SDK and in `packages/agents`, which the check cannot load;
`src/lib/__tests__/extension-installation-refusals-7704.test.ts` holds each in agreement.

**Not read.** Which provider the text of `executionProvider` names (an installation refuses an
unknown one); whether a dependency declares the produced type, which stands in that package;
whether the names of the tables meet those of a package that an instance has installed; and what
the start file exports where its text does not say: a CommonJS file, `export *` from a library or
from a file that is not there, and a default export other than a function, a class, a text, a
number, a list or an object with written keys. A start file ending in `.js` is read only in a
package with `"type": "module"` and no `package.json` between the root and the file. Whether the
export is a function is not read.

**What an installation refuses about the skills of a package** (cinatra#7704,
`packages/extensions/check/src/skill-packaging.mjs`). These rules run at a submission alone. They
hand the files of the package to the installation's verdict, as
`src/lib/skill-packaging-install-gate.ts` does, and report one finding for each reason it gives. The
verdict is `scripts/audit/_lib/skill-packaging-verdict.mjs`; the check package has a copy of it,
byte for byte, at `src/vendor/skill-packaging-verdict.mjs`, compared by a test. The first stays
where it is, because new extensions copy it from there, and the check package imports nothing
outside its folder.

| What is refused | Rule |
|---|---|
| a skill package: a `SKILL.md` whose head is missing or does not give what the verdict asks | `manifest.skill-head-invalid` |
| a skill package: a name in the head other than the name of the folder | `manifest.skill-name-mismatch` |
| a skill package: a `SKILL.md` of more than 500 lines, a final line feed counting as one more | `manifest.skill-too-long` |
| a skill package: a reference in `SKILL.md` to a file that is not in the folder of the skill | `manifest.skill-reference-missing` |
| a skill package: a folder of the skill of 30 MiB or more | `manifest.skill-too-large` |
| a skill package: a `cinatra.skillRole` other than "injectable", "matcher" or "internal" | `manifest.skill-role-invalid` |
| a skill package: a name that is not `@<vendor>/<name>` | `manifest.skill-package-name` |
| a package of another kind: any `SKILL.md`, in a connector also a declared one | `manifest.skill-in-another-kind` |

The folders that the installation does not enter are not entered here either. A package whose
`cinatra.kind` is none of the four kinds gets none of these; the kind has its own finding.

**What an installation asks of the manifest of an agent** (cinatra#7704,
`packages/extensions/check/src/agent-manifest.mjs`). An installation refuses these with
functions of its own; the check says it before.

| What is refused | Rule |
|---|---|
| in `cinatra`, one of the required fields that is missing or has another form: `packageType`, `manifestVersion`, `sourceTemplateId`, `sourceVersionId`, `sourceVersionNumber`, `riskLevel`, `hasApprovalGates`, `toolAccess`, `ownerOrgId`; or one of the optional fields with another form: `type`, `uiAdapter`, `apiVersion`, `connectorDependencies` | `manifest.agent-field-invalid` |
| `dependencies` in `package.json`, an empty map too | `manifest.agent-top-level-dependencies` |
| a `cinatra.entrypoint` that names another file than `cinatra/oas.json` | `manifest.agent-entrypoint` |
| the `cinatra.executionProvider` "langgraph", whose graph the package cannot bring | `manifest.agent-graph-not-in-package` |

Only the first of these rules says something about a field that is not there. Whether an
instance runs the `cinatra.executionProvider` of an agent is a matter of the instance. The
members of `produces`, `consumes` and `lifecycle`, and a provider that is no text, are judged at a
submission (below).

**An agent that only declares an assistant** (`cinatra/config.json` with an `assistant`
block and no published `cinatra/oas.json`). No install road makes an agent of it: an upload
and a repository refuse the package at intake (`resolveSuppliedPackageTree`), and an
install from the registry fails when the agent is built from its flow
(`buildAgentTemplateInstallSeed`). The check says
`manifest.agent-assistant-without-oas`: a warning in a repository check, an error in a
submission. The gate of an installation refuses nothing for it and writes it to the server
log with its other warnings; the refusal stays where it was. The rule goes, or narrows,
when the installation learns the form (cinatra#1876).

**The context slots a composite agent fills for its parts** (cinatra#7704,
`packages/extensions/check/src/context-slots.mjs`).
`metadata.cinatra.parentSatisfiedContextSlots` of the published `cinatra/oas.json` says
which slot of the agent satisfies a slot of an agent it embeds. An installation refuses a
line that does not fit (`checkParentSatisfiedContextSlots`, called by
`src/lib/extension-install-pipeline.ts`); the check calls the same function and says
`manifest.context-slot-fit` for each conflict. The gate of an installation says nothing of
it, because the pipeline refuses it itself. The import of an agent file does not run this
gate. The lines of a package with a wrong slot list are not judged: the list has its own
finding.

**What the import of an agent file asks of the license** (cinatra#7704,
`packages/extensions/check/src/license-entry.mjs`). The check and the import
(`detectSpdxLicense`) take one decision, from the same reads of the package in the same
order. For a package of kind `agent` the check says:
`manifest.license-entry-refused` for a `license` entry that the import refuses and the
older license rules let through: longer than 255 bytes, `UNLICENSED` or
`SEE LICENSE IN` among other words, or a name of letters nobody sees;
`manifest.license-missing` for a package that names its license only in the old field
`licenses` and has no SPDX header the import accepts in a license file (a `license` that
is empty or `null` counts as not there, so such a header answers every finding about the
entry); `manifest.license-file-missing` where
the text the entry points at is not a file the import reads. For an agent, a file that only
the old field names is neither read nor looked up under `manifest.file-name-case`. Where the
`license` of an agent is absent, `null` or empty, a file that differs only in capitals from
`LICENSE`, `LICENSE.md`, `COPYING` or `.spdx` is a `manifest.file-name-case` finding: the
import opens these by their exact names, and a system that ignores capitals gives it the
other file. A package
of another kind is judged as before, because no install road judges its entry. A package
without any license field is reported by the check also where the import would take an SPDX
header. A license file that the import opens and cannot read refuses the import; a run of the
check ends with an error there.

**Stated limits.**

- The list records a program file by its path, not by its content: a recorded
  file can change or grow when the pin of its extension moves, until the file
  is gone. No line count and no digest of an extension's file is kept.
- Whether a flow asks the user through a recorded screen component is not read.
- An old `cinatra/agent.json` or `agent.json` is a finding in a package of kind
  `agent` only. The product does not load it in any kind.
- An entry of `cinatra.fieldRenderers` that is no object is no finding of these
  rules. Core's manifest generator
  (`scripts/extensions/generate-extension-manifest.mjs`) refuses it.
- The kind rule runs in CI only. An install takes an older published package
  that names no kind as an agent on purpose, and the agent rules of the install
  judge it as one.
- A `cinatra/*.json` file other than `cinatra/oas.json` that does not parse is no
  finding of these rules.
- A `cinatra.tools` declaration of a package that is no agent is no finding: the
  host runs a declared tool only for a flow step of the same package, and that
  step is a finding.
- A repository's own tooling that the package does not publish is no finding (the
  program file rule says where it looks).

The checks over the flows of the pinned packs read them with `pinnedPacks`,
`packCheckout`, `packFiles` and `readPinnedJson` of
`scripts/audit/lib/assert-extensions-cloned.mjs`.

## An extension's README meets the README contract (cinatra#3828)

The rule `readme.section-contract` of the shared conformance check
(`scripts/extensions/lib/conformance-rules.mjs`, `readmeFindings`) came from
the check script each extension repository used to copy
(`extension-kind-gate.mjs`), with the same conditions. It runs in core's
enforcing run over every pinned package and in each extension repository whose
caller pins a core commit that has it.

- **What it reads:** the file `README.md` at the package root, for a package
  of any kind that has a `cinatra` block. No other file name or folder is
  read.
- **What it requires:** the rules of `validateReadmeContent` in
  `scripts/audit/extension-readme-gate.mjs`, core's own README check: 250 to
  2500 bytes; no YAML or TOML frontmatter; no raw HTML outside code; exactly
  one H1, followed by a description paragraph that is not an italic line only
  and holds no bullets; no H3 or deeper heading; only the H2 sections
  `## Works with` (optional, at least one bullet, before Capabilities) and
  `## Capabilities` (required, at least two bullets); a section holds bullets
  only. A package without a `README.md` is a finding.
- **Stated limits:** Markdown is read line by line, as the script did: a
  setext heading, a numbered list or an indented code block is not recognised
  as such.
- **Not ported:** the script's package name rule (`-connector`,
  `-artifact`, `-skills` at the end of the name). Read on 2026-12-18 over the
  118 pinned packages, it would fail 33 names the product uses: 28 skills end
  in `-skill` and 5 artifacts in `-artifacts`. Core's own naming policy takes
  both (`packages/extensions/src/__tests__/naming-conformance.test.ts`): the
  singular `-skill` is the canonical skill suffix since cinatra#2089, and the
  plural `-skills` the script asks for is retired; an artifact may end in
  `-artifact` or `-artifacts`.

## An extension package does not import the sharing panels (cinatra#3968)

The application draws a connector's Sharing tab; an extension package draws
no Sharing page of its own. The shared conformance check
(`scripts/extensions/conformance-gate.mjs`, rule
`imports.sharing-panels-in-extension` in
`scripts/extensions/lib/conformance-rules.mjs`) runs, for a package of any
kind, in core's enforcing run over every pinned package (see "Where the two
checks of cinatra#3968 run" above for its trigger) and in each extension
repository whose own workflow calls the reusable workflow, with the rules of
the core commit that call pins (cinatra#3828).

The panels live in the application
(`src/components/extensions/connector-sharing-panels.tsx`, cinatra#5336) and
the SDK no longer exports them. The rule stays: an extension must never draw
Sharing, and it reads files and forms the general import rules do not. This
rule reads ONLY imports of TWO fixed specifiers, in the files and forms listed
below. Other host-internal `@/` imports are read by `imports.core-internal`, in
the package's published source files only.

- **The two fixed specifiers** (`SHARING_PANELS_SPECIFIERS`): the SDK path
  the panels had, `@cinatra-ai/sdk-ui/connector-sharing-panels`, which no SDK
  export answers any more, and the panels' module in the application in its
  alias form, `@/components/extensions/connector-sharing-panels`. The SDK's
  `exports` is not read. A parsed specifier is compared after one
  normalisation (`normalizedModuleSpecifier`): a query or hash after the path
  is dropped, then a source extension the product resolves (`.ts .tsx .mts
  .cts`, `tsconfig.json:15`; `.js .jsx .mjs .cjs`, `tsconfig.json:5`), then a
  trailing `/index` (`moduleResolution: "bundler"`, `tsconfig.json:12`); so
  `@/components/extensions/connector-sharing-panels.tsx` in `dist/` is a
  finding, and `…/connector-sharing-panels-extra` is not. Besides this rule,
  `imports.undeclared-sdk-subpath`
  reports the SDK path and `imports.core-internal` reports the alias form, in
  the files and forms they read.
- **Files read.** The list `uiImportFiles` gives (the UI imports rule's list):
  every regular file under the package folder, `dist/` and `build/` included;
  a folder named `.git` or `node_modules` is not entered and a link is not
  followed. Of those, code files (`.ts .tsx .mts .cts .js .jsx .mjs .cjs`)
  that are no declaration file (`.d.ts`) and no test file
  (`*.test.*`, `*.spec.*`). A file whose text holds the specifier is parsed with
  the TypeScript parser; a finding is a parsed module specifier of a static
  import (type-only included), `import x = require()`, an export-from, a
  dynamic `import()`, a `require()` or `module.require()` and a type
  `import()`, each with a string literal (a template without a substitution
  included). A string, a comment or `require.resolve` is no finding. A file
  that holds the specifier and does not parse is an error of the check (exit 2).
- **Key.** One finding per file and specifier, `file` = `<path> -> <specifier>`,
  so each crossing has a key of its own in the known-findings list.
- **Stated limits.** Not followed: a path to the panels' module in the
  application other than its alias form (a relative or absolute file path); a
  call through an alias of `require`; an alias in the
  package's own `imports` field (`#…`); a wildcard (`*`) export pattern of the
  SDK (none exists on main today); a bundler or `tsconfig` `paths` alias; a
  specifier built at run time or written with escape sequences; a relative
  path into `node_modules`.
- **Next stage.**
  - Bundled dependency code under a package's `node_modules/`
    (`uiImportFiles` in `scripts/extensions/conformance-gate.mjs` does not
    enter it), while installation requires runtime dependencies to be bundled
    (`src/lib/extension-package-store-core.ts:445`).

## An import of a package's own name (cinatra#7704)

Node knows a package's own name, and a path below it, only through the `exports`
of the `package.json` nearest to the importing file. A rule that follows a
package's own files reads such an import as it reads a relative one: the path that
`exports` gives for it is the file (`ownNamePath`). The assistant chat rule, the
host peer rule, `manifest.file-name-case` and the port rule do so. The import step
of the check service asks Node itself and reports an own name that does not
resolve as a missing file (`imports.file-not-in-package`).

## The rules over the source text of a package (cinatra#7012)

Seven rules read the source text of an extension package:
`imports.core-internal`, `imports.deep-dist`, `imports.undeclared-sdk-subpath`,
`imports.non-sdk-first-party`, `ctx-ports.undocumented-access`,
`fs-ban.direct-filesystem-access` and `env-ban.direct-process-env-access`. They
stand in `packages/extensions/check/src/source-rules.mjs`. The gate
`scripts/extensions/conformance-gate.mjs` refuses what they find; an installation
warns of it, and a submission does not report it (cinatra#7013).

They are patterns over a text, not a reading of the code. The gate takes the
comments out of the text first (`scripts/audit/lib/strip-comments.mjs`, with its
own limits). The scope of each rule is its pattern: a form that the pattern does
not match is not read.

**What they read**

- **An import** (`extractImportSpecifiers`), with a module name in quotes:
  `import <names> from "…"`; `import "…"`; `export <names> from "…"`;
  `require("…")`; `import("…")`. A blank stands only where JavaScript needs
  one: `import{a}from"…"` is read too. Names are
  letters from `a` to `z`, digits, `_`, `*`, `{`, `}`, commas and blanks. A name
  that starts with `.` or `/`, the package's own name and a path below it are the
  package's own files and no finding.
- **The file system** (`FS_IMPORT_RE`): `fs` or `fs/promises`, with or without
  `node:`, in quotes after `from`, in `require(` or in `import(`.
- **The environment:** the text `process.env`.
- **A port** (`CTX_ACCESS_RE`): the text `ctx.<name>`, in the start file and in
  each file it exports from with `export * from` or `export { … } from`, by a
  relative name or by the package's own name (`localReExports`), one step.
- **The start file:** the file that the loader takes (`declaredServerEntry`):
  the target of the `exports` key that `cinatra.serverEntry` names, from a map of
  conditions the value of `import`, else `default`, else `require`; without that
  key the path that `serverEntry` itself names. Where the loader takes none, no
  file is read, and `manifest.server-entry-unresolved` reports the package.
- **The file of a name**, for the start file and what it exports from
  (`namedFile`), in the order of the release build: the file itself; the name
  with `.tsx`, `.ts`, `.jsx` or `.js`; for a name that ends in `.js` or `.jsx`
  the `.ts` or `.tsx` file, in `.mjs` the `.mts` file, in `.cjs` the `.cts` file;
  the index file of a folder. After these, the other endings of source code. A
  named file that is no code file, such as JSON, is not read. Where no file
  stands for the name a re-export writes, it is looked up again without its query
  or fragment (`?…`, `#…`), as the release build does.
- **The files** of the import, file system, environment and connector border
  rules: those that npm publishes, with the ending `.ts`, `.tsx`, `.mts`, `.cts`,
  `.mjs`, `.cjs`, `.js` or `.jsx`. The list is npm's own, taken from the archive of
  an `npm pack` (`resolvePacklist`), so it follows `files` with its
  patterns, `.npmignore`, `main` and `bin`, and a built folder such as `dist/` is
  read when it is published. The check of one package and the reading over all
  pinned connectors use the same list. Without a list from npm neither passes.
  A file that npm leaves out is not read; an installation from the repository can
  still hold it. The rule on ports is the exception: it reads the start file and
  what that file exports from out of the package folder, published or not.
- **Other rules and npm's list** (cinatra#8725): the three rules on a display
  entry that is not published ask npm's list. The connector model rule reads
  `src/` and, in the gate, what npm's list holds. An installation runs no npm. A
  package from the registry is npm's own archive and holds published files only. A package from an uploaded
  ZIP archive or from a GitHub repository is placed whole, also when the server
  installs it again from its stored copy. There the connector model rule and the
  rule on program files of an agent read `files` themselves and can refuse a file
  that npm would leave out through a pattern, a `!` entry or an ignore file (30
  agents among the pinned extensions, 0 findings). The gate in the extension's own
  repository reads npm's list.

**Not read**

- A form with a blank the pattern does not know:
  `require ("…")`, `ctx .name`, a line break before `.name` or `.env`.
- For the four import rules, a name with `$` or a letter outside `a` to `z`, or
  in quotes, between `import` or `export` and `from`.
- `import "node:fs"` without a name.
- A module name in a template without a value; and, for the four import rules, one
  with a type (`"…" as const`) and one before a second argument or a comma.
- `ctx?.name`, `ctx!.name`, `(ctx as T).name`; the same three of `process`.
- `export * as name from "./…"` in the start file.
- A loader under another name (`createRequire(…)("…")`, `const load =
  createRequire(…)`), `require.resolve`, `import.meta.resolve`,
  `import.meta.glob`, `new URL("…", import.meta.url)`, `vi.mock("…")`, a module
  name in a variable, and a module named only by a type reference or in a comment.
- A relative path that leaves the package, an alias other than `@/`, and the
  `imports` field of `package.json`.
- A built file in a folder other than `dist/`, and `"<package>/dist"` itself.
- `ctx["name"]`, `const { name } = ctx`, `register({ name })`, a context under
  another name, and a function of another file that is called with it.
- A file that the start file imports and then exports, and a second step of
  re-exports.
- A re-exported folder whose own `package.json` names another file in `main`:
  the release build takes that file, the rule reads the index file.
- A name without ending that has a `.json` or `.css` file beside a `.mjs` or
  `.cjs` file: the release build takes the former, the rule reads the latter.
- A percent-encoded name is not decoded.
- A map of `exports` under `cinatra.serverEntry` as the application's own bundle
  reads it, by the condition `node` or by the order of the keys, where that
  differs from the loader.
- `process["env"]`, `const { env } = process`, `process` under another name,
  `env` from `node:process`, and `import.meta.env`.
- `process.getBuiltinModule("fs")`, and packages that read files for the caller.
- A file with another ending, such as `.vue`; a file in a linked folder.

Reported although nothing is wrong: a `ctx` of another kind in the start file or
in a file it exports from, such as the second parameter of a callback; `env` of
another object that is named `process`; a type that names `process.env` or the
file system; a subpath with `dist/` that a package declares; `process.env` in a
library that is bundled into a published file; a text in quotes, in a template or
between tags that mentions an import, `ctx.name` or `process.env` (cinatra#9183);
and `export { type T } from "./…"`, which makes the other file a file of ports.

## An agent asks a person through a surface of catalogue components (cinatra#5850)

When an agent needs input from a person, it asks through a declared step that
core draws as a surface of catalogue components (A2UI). The check
`scripts/audit/input-step-surface-gate.mjs` lists every input over the pinned
extensions that is no such surface. It fails on main, so it keeps a list that
may only shrink: `scripts/audit/input-step-surface-gate.recorded.json`
(`steps` and `startInputs`, each item `<package>: <flow file> <step id or
start input name>`).

- **How it decides, without names.** It compiles each flow file with the
  product's compiler (`compileOasAgentJson`), calls the product's A2UI adapter
  (`A2UiAdapter.onInterrupt`) with the arguments a run passes for each input,
  and reads the frames with the product's frame and surface readers
  (`readA2UiFrame`, `readA2UiSurface`). The catalogue is the surface reader:
  it accepts only the components the renderer draws. An input is an item when
  the adapter publishes no surface for it, or one the reader refuses. A
  declared choice is read with no readable rows, with no rows and with made-up
  rows; all three must read.
- **Plain steps (cinatra#5291).** The run builds the adapter that publishes a
  pause with the host's form reader (`readSchemaFieldGateForm`), and a step
  drawn by the schema-field fallback renderer whose generic form asks only
  fields the catalogue draws (text, long text; yes/no only with a given value)
  is published as a form of catalogue fields. The check builds the adapter for
  a step of a flow the same way, with the schema the flow declares (the run
  adds no options of its own since cinatra#6461), so a plain root step of text
  fields is no item; a number, a list of values, a default, an email format, a
  renderer of its own and a step that declares no schema still count. A start input is read without the form reader, as setup's adapters
  are built, so a required start input still counts. Stated limit: the check
  gives no run values; a value under a field's own name that is not a text, or
  a text that puts the form's frame above the 1 MiB A2UI frame bound, makes the
  run fall back to the generic form, and the check does not see that.
- **Lifecycle pauses are not inputs.** An InputMessageNode that declares an
  artifact review (`metadata.cinatra.artifactReview.targetsInput`) is core's
  review card and is not counted. A publishing step
  (`metadata.cinatra.publishes: true`) is never an InputMessageNode; core
  raises its publish card in front of it, and the check does not read it. A
  context ask is core's context step, but the run tells it from the values its
  pause carries at run time, which no reading of the flow file reproduces. So a
  gate whose pause may be a context ask counts as an item and is recorded: a
  gate that an OutputMessageNode leads to by a control edge, whatever its
  schema (fail closed), except a root gate with a readable artifact review,
  which is core's review card. Next stage: an output step that leads to a
  review gate (the run may read it as a context ask); it joins the list with
  its own recording step. Today it would add one gate:
  `blog-pipeline-agent: draft_review_gate`. Next
  stage: read context asks through the one reader of the context marker that
  core now has (cinatra#5996, landed in #6108).
- **The border (cinatra#5941).** A surface of step data fills only the body of
  the agent input card; every other lifecycle card is core's own, and the list
  reaches zero without one being drawn from step data. A root gate whose
  `metadata.cinatra.artifactReview` is there and names no readable
  `targetsInput` fails and cannot be recorded: the run takes it for an ordinary
  step, so a step's form would stand where core's review card belongs. An
  embedded gate's review declaration is not read by the product at all, so an
  embedded gate is never refused for it: it is an ordinary, recordable item. Whether a
  required start input is the agent's input or a screen of core's is open under
  cinatra#5850; until that is decided it counts.
- **Positions read.** A gate the root flow lists in its own `nodes`, as the
  compiler compiles it; a gate listed in the `nodes` of a Flow that a listed
  node embeds (`subflow` of a FlowNode or MapNode, a branch of `subflows` of a
  ParallelFlowNode), at any depth, for the compiler reads the whole embedded
  flow too. The run draws such an embedded gate by a compiled root step, never
  by the gate itself, and does not read a review declared on it. The flow file
  fixes that step only when the compiled policy has exactly one step that fires
  a renderer gate and no step names its pause's node: the run then draws every
  pause by that sole step. When it is the step of a root node that embeds a
  flow, with a renderer that is not the schema field fallback and no artifact
  review, the check judges the gate as a root gate with that renderer (a
  renderer bound in a pack's manifest reaches its `a2uiTranslator`), and a
  readable surface makes it no item unless an OutputMessageNode leads to it. In
  every other case the run picks the step by a positional gate index kept at
  run time, which the flow file does not fix, so the gate is an item (fail
  closed). Each start input that `required` names and that is not `x-hidden`
  (what setup asks for, one at a time or in the grouped setup form).
- **Not read.** A gate in a tool flow, or one no flow lists in its `nodes` (the
  run never reaches it); a surface that depends on a value of the run's message (the
  `presentation` road); the optional inputs the grouped setup form shows. The
  run reports how many input steps it did not read. Next stage: a flow file
  that is a tool's flow is read like any other flow file; the check does not
  tell tool flows apart at the file level.
- **An absent pack.** A pack pinned only for development that is not checked
  out is named on the run and its recorded items are not judged; a pack of the
  required lock that is missing is a scanner error. The same list holds for the
  full pinned set and for the required set alone.
- **Where it runs.** The check imports the product's TypeScript sources, so it
  runs in the root vitest suite (`pnpm test:root`, job "Perpetual core
  invariants (loops, ratchets, unit tiers)", step "Root Vitest suite") through
  its test of record in `scripts/audit/__tests__/input-step-surface-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `INPUT_STEP_SURFACE_BASE` names another base).
  Alone: `pnpm exec vitest run scripts/audit/__tests__/input-step-surface-gate.test.mjs`.

## Every tool registration states whether it acts outward (cinatra#6423)

During an agent run the host holds a tool call for a person's recorded decision
when its registration states that it acts outward. The SDK contract gives a registration three states:
`outward: {}` (or a subject or binding) acts outward, `outward: "none"` does
not, and no field states nothing. A tool that states nothing is not held. The
check `scripts/audit/tools-state-outward-gate.mjs` fails for every tool
registration of a pinned extension that states nothing; its test of record
`src/lib/__tests__/extension-tools-state-outward.test.ts` reads the
registrations. Findings at the pins when it landed are recorded in
`scripts/audit/tools-state-outward-gate.recorded.json` (`unstated`, each
`{ item, issue }`, item `<package>: <tool>`; `core`, the count of core's
registrations that state nothing); the list may only shrink. It held 11 tools
of three connectors and a core count of 189 when the check landed.

- **What it reads (first stage).** The host's own registration, booted
  in-process as the tool-name border test and the outward census test boot it:
  the boot wiring of `src/instrumentation.node.ts`, then
  `loadStaticBundleExtensions`; every `ctx.mcp.registerTool` registration in
  the host registry (`listExtensionMcpTools`), owned by the package the host
  recorded; every `registerTool(name, config, ...)` call of each connector MCP
  module of the generated manifest (`GENERATED_CONNECTOR_MCP_MODULES`), owned
  by the package whose manifest record has that module's folder. Each
  registration's statement is read by the host's one reader of the field,
  `readOutwardStatement` (`packages/mcp-server/src/capability-plan.ts`). A tool
  on both roads is one item and states nothing when one registration states
  nothing. Core's tools: the host's MCP registration pass
  (`registerAllCapabilities`) against a recording server; a registration whose
  name no extension road registered is core's, and only their count is
  recorded. No word list and no per-extension data in core. A static reading
  of the extensions' files is not used: the pinned connectors register their
  tools in a loop over a handler map and spread the statement from a constant
  chosen by the tool's name.
- **Stated limits.** The check reads the statement, never what the tool does:
  a tool that states `"none"` and acts outward passes. That is a deliberate
  false statement; the review of the connector covers it. Not read: the tools
  of an extension version other than the pinned one, of external MCP toolboxes
  and of published agents; the reserved built-ins the runtime server registers
  after the pass; the primitive handler maps
  (`GENERATED_CONNECTOR_PRIMITIVE_HANDLERS`), which carry no registration. A
  name that core and an extension both register is judged as the extension's.
- **Next stages.** Stage 2: the rest of core's registrations and the generated
  authorization inventory carry the statement (core's own outward tools state
  it since cinatra#6473). Stage 3: the
  publishing-step check of cinatra#6422 reads the connectors' statements.
- **An absent pack.** A pack pinned only for development that is not on disk
  (the tree pruned to the required extensions) is not read and is named; its
  recorded items are not judged. A pack of the required lock that is not on
  disk fails the check.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record, which boots the host and so needs the suite's module graph.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `TOOLS_STATE_OUTWARD_BASE` names another
  base).
  Alone: `pnpm exec vitest run --config vitest.config.ts src/lib/__tests__/extension-tools-state-outward.test.ts`.

## Every MCP tool declares the five markings (cinatra#6423, second stage)

Every MCP tool registration, core's own and each pinned extension's, declares
the five tool markings of the MCP standard revision 2026-07-28 in its
`annotations`; a tool marked as both a read and a write fails, and so does a
tool whose registrations declare different markings. The check
`scripts/audit/tool-markings-gate.mjs`, its recorded list
`scripts/audit/tool-markings-gate.recorded.json` and its test of record
`src/lib/__tests__/tool-markings-gate.test.ts` are described in
`scripts/audit/tool-markings-gate.md`. The outward-statement check above stays
while `outward` decides the hold; cinatra#6471 and cinatra#6435 remove it once
the markings drive the hold.

## A pinned agent's step names only tools that something provides (cinatra#6402)

No rule requires a tool list on a step (cinatra#6459, maintainer decision of
2026-12-20): the run's offer does not read a step's list. The former second
rule (cinatra#6431), which required a list on every model step, and its
recorded list `scripts/audit/step-tools-no-list.recorded.json` are removed.

Every tool a pinned agent's flow names is provided: by core, or by a connector
the agent declares as a dependency. The check
`scripts/audit/step-tools-provided-gate.mjs` reads every pinned agent on every
change (the pin-advance host-tool check reads only the passthrough steps of
the pins a change moves). Findings at the pins when it landed are recorded in
`scripts/audit/step-tools-provided-gate.recorded.json` (`findings`, each
`{ item, issue }`, item `<package>: cinatra/oas.json <step id> <tool>`); the
list may only shrink. It held 4 entries when the check landed; it was empty
after core's pins of the email connector, the CRM connector and the email
outreach agent moved to their repairs (cinatra#6406), so any entry is new
growth.

- **What it reads (first stage).** Both extension locks and
  `cinatra.devExtensions`, each pack at its pinned commit; the `cinatra/oas.json`
  of each pack whose pinned `package.json` says `cinatra.kind` "agent"; in it,
  the tool list the run allows each model step (`findStepToolDeclaration`, the
  run's own reader of `metadata.cinatra.tools`) and the tool of each
  passthrough step (`data.tool`, the pin-advance check's reader); the agent's
  `cinatra.dependencies`; each pinned connector's
  `cinatra.mcpPrimitivePrefixes`.
- **What provides a tool.** For a passthrough step, the route's allow-list
  (`ALLOWED_TOOLS`, read by the pin-advance check's reader). For a model step,
  a tool core registers on its MCP server: the core rows (no file under
  `extensions/`) of the roads `mcp` and `register_ctx` of
  `src/lib/authz/__generated__/inventory.json`, which its drift test holds
  equal to the source; or a built-in tool of the run named by its kind (the
  kinds of `STEP_BUILTIN_TOOL_TYPES`, the list the run's offer filter keeps a
  built-in tool by, read from `packages/llm/src/index.ts`): `shell` is the tool
  that delivers a skill and reads its files, `container_skills` the container
  skills of a provider that takes them (cinatra#6431). Since cinatra#6459 the
  run's offer does not read a step's list, so a step is offered every built-in
  tool and every skill whatever its list says. For either,
  a name under a prefix that a connector the agent declares declares. No word
  list and no per-extension data in core.
- **Stated limits.** A connector registers its tools in code at run time, so
  its tool is matched by its declared name prefix only; a connector that
  declares no prefix provides no tool here. A passthrough tool that a
  registration declares `passthroughStep` for is accepted only under a declared
  connector's prefix. A built-in kind passes whether or not the step's run
  mounts that tool. Not read: the step's toolbox, the inner name of `extension_tool`, `cinatra.consumes`
  (`extension-produces-deps-gate.mjs` reads it), dependencies of dependencies,
  flow files other than `cinatra/oas.json`, a tool name built at run time.
- **Next stage.** A static declaration of each connector's tool names, read at
  its pin, in place of the prefix; the `passthroughStep` declaration of a
  connector's tool.
- **An embedded copy is judged as its source's step (cinatra#6391).** A step
  of a copy that the embedded copy check (below) proves equal to its source is
  the source's step: its item is covered exactly when the source step's same
  item (`<source>: cinatra/oas.json <source step id> <tool>`) is recorded, and
  is a new finding otherwise. No copy item is added to the list.
  - *What it reads.* The copies through the embedded copy check's own reading
    (`readCopy` of `scripts/audit/embedded-copy-gate.mjs`): a nested Flow of
    the agent's `cinatra/oas.json` with a source record, whose source is a
    declared agent dependency that core pins at the recorded version, compared
    with the source by the shared rule; and its declared differences
    (`metadata.cinatra.embeddedDifferences`). A copy step is an entry of the
    copy's `$referenced_components` under the source step's key (read back from
    the prefix `<source name>__`). It is a proven copy when the comparison finds
    no undeclared difference in it, no declared difference of that step lies at,
    above or below a place this check reads (`component_type`, `id`, `name`,
    `url`, `data`, `metadata.cinatra.tools`; a whole-step difference `""`
    included), both steps carry a string id, and the copy step is the one node
    the run reads as a step with that id (a copy inside a payload, such as a
    step's `data`, is not a runnable copy and exempts nothing). Only the
    source step's item covers a proven copy's item; a recorded item of the copy
    itself does not.
  - *Stated limits.* Any other step, a copy step that is not proven included
    (a copy without a record, of another version, with an undeclared
    difference in that step, or a declared difference on what this check
    reads, or a copy whose source agent the check does not judge because it
    declares a pack that is not checked out), is judged on its own. Whether a
    tool of a proven copy's step is
    provided is judged with the embedding agent's own dependencies. A step
    nested inside a copy's step (a subflow or a wrapped step of it) is judged
    on its own.
- **An absent pack.** A pack pinned only for development that is not checked
  out is named and its recorded items are not judged; an agent that declares
  such a pack is named and not judged; a pack of the required lock that is
  missing is a scanner error.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record `scripts/audit/__tests__/step-tools-provided-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `STEP_TOOLS_PROVIDED_BASE` names another
  base). Alone: `pnpm exec vitest run scripts/audit/__tests__/step-tools-provided-gate.test.mjs`.

## A pinned agent's step that names an outward tool is a publishing step (cinatra#6422)

Core shows its publish card only in front of a top-level node of a flow that
declares `metadata.cinatra.publishes: true` (the loader puts the gate
`cinatra_publish_gate__<node>` there). A step that names a tool that acts
outward (it sends a message or publishes) must therefore be a publishing step,
or sit under one; `publishes: false` or the risk class `read_only` on such a
step fails too. One step needs no card: a passthrough step that calls
`agent_creation_request_propose` and declares `metadata.cinatra.filesAfterAnswer`
(one field with its one value, read by the run's own reader `readFilingAnswer`,
cinatra#6472). The host stored the digest of the draft when the run paused, and the step files only that draft,
only after a person's answer, and once. The check `scripts/audit/outward-tool-publishing-step-gate.mjs`
reads every pinned agent on every change. Findings at the pins when it landed
are recorded in `scripts/audit/outward-tool-publishing-step-gate.recorded.json`
(`findings`, each `{ item, issue }`, item
`<package>: cinatra/oas.json <step id> <tool>`); the list may only shrink. It
was empty when the check landed.

- **What it reads (first stage).** Core's outward set: the names of
  `OUTWARD_EFFECT_TOOL_NAMES` in
  `scripts/audit/lib/outward-effect-tool-names.mjs`, read from the
  file's syntax tree (an entry that is no text value is a scanner error).
  Both extension locks and `cinatra.devExtensions`, each pack at its pinned
  commit; the `cinatra/oas.json` of each pack whose pinned `package.json` says
  `cinatra.kind` "agent"; in it, the tools each step names, through the step
  tools check's reader (`namedTools`: the tool list of each model step and the
  `data.tool` of each passthrough step); a model step without a tool list gets
  the whole toolbox, and it names a tool of the set when the tool's exact name
  stands in a text of its `data.system` or `data.user`, with no letter, digit
  or underscore directly before or after it, also in a sentence that tells the
  model not to call it (such a step declares its tool list, cinatra#7458); for
  each step that names a tool of the set, the run's own reader `findPublishingAncestor` (the top-level node that
  holds the step must declare `publishes: true` on a node of an action kind),
  and `metadata.cinatra.publishes` and `metadata.cinatra.riskClass` of the
  step's own ApiNodes. A step that names such a tool also fails when its own
  node, or a node that holds it on the way down from the flow root, carries
  the key `metadata.cinatra.optional` (the run's own reader
  `findOptionalDeclarationOnPath`, which walks as the compile and the loader
  do: a reference as an object or as a bare id, in the scopes of the node that
  holds it; only the key is read, whatever its value, because the compile
  judges the declaration itself): an agent may declare a
  step optional only when it only reads, so a step that acts outward is never
  optional (cinatra#6415). The decision consumption refuses the same step at
  its call (`action_decision_node_not_publishing`). No word list and no
  per-extension data in core.
- **Stated limits.** A tool acts outward here only when core's set names it: a
  connector states it with `outward` on the tool's registration, in code at run
  time; no pinned manifest carries it and the generated authorization
  inventory carries no outward mark, so the connectors' tools are judged by
  the connector stage below, not here. Not read: a
  write that the prompt of a model step without a tool list asks for without
  naming the tool, or whose tool name comes from an input at run time or from a
  skill delivered to the step, the step's toolbox, the inner name of `extension_tool`, a tool name that cannot be read
  (the step tools check's finding), a connector's `passthroughStep`
  declaration (at run time such a step must be the publishing node itself),
  the flags of the nodes between a nested step and its top-level node (the key
  `metadata.cinatra.optional` apart), a child
  agent's flow (judged in its own pack), flow files other than
  `cinatra/oas.json`, a tool name built at run time. A step that declares
  `optional` and names no tool of the set is not judged here (the compile
  refuses what is not provably a read). A step's wording is never
  read: a pack's own confirm step in front of a step is not the publish card,
  and the step behind it is judged by the rule; a step behind it that names no
  tool of the set is not seen.
- **Next stage.** The connector stage (below); the pack-side agent publish gate
  called by every agent repository (cinatra#6422).
- **An absent pack.** A pack pinned only for development that is not checked
  out is named and its recorded items are not judged; a pack of the required
  lock that is missing is a scanner error.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record `scripts/audit/__tests__/outward-tool-publishing-step-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `OUTWARD_TOOL_PUBLISHING_STEP_BASE` names
  another base). Alone:
  `pnpm exec vitest run scripts/audit/__tests__/outward-tool-publishing-step-gate.test.mjs`.

## The same rule for the tools a pinned connector states as outward (cinatra#6422, second stage)

Every tool registration states whether it acts outward (cinatra#6423), and the
host holds a call of a tool that states `outward: {}` behind a person's recorded
decision. The check `scripts/audit/outward-tool-publishing-step-connectors-gate.mjs`
holds the rule above for those tools too: a step of a pinned agent that names a
tool a pinned connector states as outward must be a publishing step, or sit
under one, and may declare neither `publishes: false` nor the risk class
`read_only`. It is the same judgement as the first stage (the same `scan`); only
the set of outward names differs. Its findings at the pins are recorded in
`scripts/audit/outward-tool-publishing-step-connectors-gate.recorded.json`
(`findings`, each `{ item, connector, issue }`, item
`<agent package>: cinatra/oas.json <step id> <tool>`, `connector` the package
that registers the tool); the list may only shrink. It was empty when the stage
landed.

- **What it reads.** The connectors' statements: one reading of every tool
  registration of a pinned extension that the host SERVES, each with the host's
  own reading of its statement (`readOutwardStatement`,
  `packages/mcp-server/src/capability-plan.ts`: "acts-outward", "none" or
  "unstated"). The test of record
  `src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts` boots the
  host's registration in-process as the check of cinatra#6423 does (the boot
  wiring of `src/instrumentation.node.ts`, `loadStaticBundleExtensions`), and
  then runs the host's own registration pass `registerAllCapabilities`
  (`src/lib/mcp-server.ts`) against a recording server. The pass itself decides
  what is served, by its own order: the platform and connector modules register
  first and claim their names, and a registry registration under a claimed name
  is skipped, so only the registration that is served counts (no second rule is
  written here). A module's tools are owned by the package whose manifest record
  has the module's folder, a replayed registration by the package its
  provenance stamp names. A tool is outward here when a served registration
  states "acts-outward" and core's set (`OUTWARD_EFFECT_TOOL_NAMES`) does not
  already name it (the first stage judges those). Everything else is read as the
  first stage reads it: the pinned packs, the agents' `cinatra/oas.json`, the
  tools each step names, `findPublishingAncestor` and the step's own `publishes`
  and `riskClass`. No word list, no per-extension data and no extension name in
  core.
- **Conditions read.** The host hands every connector module its trusted actor
  resolver (`connectorModuleHostOptions.resolveActor` in `src/lib/mcp-server.ts`:
  the subject user and the organisation of the current request), so a module may
  register a tool only for a signed-in actor. The pass runs three times, with no
  actor, with a signed-in user without an organisation and with a signed-in user
  in an organisation (the resolver's own shapes, made up), and the served
  registrations are joined. A made-up module that registers an outward tool only
  for an actor, and a registry registration shadowed by a module, are tested in
  `src/lib/__tests__/outward-tool-publishing-step-connectors-served.test.ts`. At
  the pins no connector registers by actor: the reading prints the tools that
  appear under only some conditions, and there are none. Not read: a condition
  the resolver does not carry (a platform administrator, a feature flag or an
  environment variable read at registration time), the discovery union for a
  request that carries a verified agent run (it adds the retained versions of a
  tool; only the pinned version is read), and a condition an extension's own
  `register(ctx)` reads once at activation (its tools are read as the boot
  leaves them).
- **Stated limits.** A tool that states nothing is not seen: it is not outward
  here. The tools that state nothing are recorded by the check of cinatra#6423
  (`scripts/audit/tools-state-outward-gate.recorded.json`, among them the CRM
  connector's write tools); a tool leaves that list by stating `outward`, and
  falls under this check from then on. A tool that states `outward: "none"` and
  acts outward passes (a deliberate false statement; the review of the
  connector covers it). As in the first stage, a model step without a tool list
  names the tools that its written prompt names (cinatra#7458; the four pinned
  agents that write into the CRM name their tools so, and those tools state
  nothing today). Not read here, as in the first stage: a write that such a
  prompt asks for without naming the tool, or whose tool name comes from an
  input at run time or from a skill delivered to the step, the step's
  toolbox, the inner
  name of `extension_tool`, a connector's `passthroughStep` declaration, the
  flags of nodes between a nested step and its top-level node, a child agent's
  flow, flow files other than `cinatra/oas.json`, a tool name built at run time;
  also the tools of external MCP toolboxes and of published agents.
- **Next stage.** The pack-side agent publish gate called by every agent
  repository (cinatra#6422).
- **An absent pack.** A pack pinned only for development that is not checked
  out is named; a recorded item whose agent pack, or whose connector pack, is
  not checked out is not judged (that connector's tools are not in the reading
  then). A tool that two connectors register is recorded with both; an entry is
  compared only over the connectors that are present, so the share of an absent
  connector is neither a finding nor a "remove it" failure. A pack of the
  required lock that is missing is a scanner error.
- **Where it runs.** In the root vitest suite (`pnpm test:root`): the rule on
  made-up packs and a made-up reading in
  `scripts/audit/__tests__/outward-tool-publishing-step-connectors-gate.test.mjs`,
  the real pinned tree in the test of record. On a pull request's run the list
  is compared with the base through the floor base guard (`GITHUB_BASE_REF`;
  `OUTWARD_TOOL_PUBLISHING_STEP_CONNECTORS_BASE` names another base). Alone:
  `pnpm exec vitest run --config vitest.config.ts scripts/audit/__tests__/outward-tool-publishing-step-connectors-gate.test.mjs src/lib/__tests__/outward-tool-publishing-step-connectors.test.ts`.

## An embedded copy of another agent's steps equals its source (cinatra#6403)

An agent may carry in its own flow a copy of another agent's flow (the blog
pipeline runs the draft writer's steps from its own file). An agent's
instruction text is product behaviour, so the copy must not drift from its
source: each step of the copy equals the source agent's step at the version the
copy records, except for the differences the copy declares, each with its
reason. The check `scripts/audit/embedded-copy-gate.mjs` reads every pinned
agent on every change. Findings at the pins when it landed are recorded in
`scripts/audit/embedded-copy-gate.recorded.json` (`findings`, each
`{ item, issue, followUp }`, item `<package>: cinatra/oas.json <copy id> <what>`;
the item of a difference ends with its content, `(content sha256:<12 hex>)`, the
digest of both sides' values at that place, so a change beneath a recorded
difference is a new item); the list may only shrink.

- **The declaration, in the embedding agent's own flow.** A copy is a Flow
  object nested in the agent's flow whose `metadata.cinatra` carries the source
  record: `packageName` (the source agent) and `packageVersion` (the version the
  copy was taken from). Its `metadata.cinatra.embeddedDifferences` lists the
  declared differences, each `{ step, path, reason }`: `step` the source step's
  id, `path` a JSON Pointer by RFC 6901 inside that step (the only escapes
  are `~0` and `~1`; `""` is the whole step, a step
  left out of the copy or added to it; a path covers its subtree), `reason` a
  text that is not empty. The copy may name its steps `<source name>__<step>`
  (the source package's name without its scope).
- **What it reads (first stage).** Both extension locks and
  `cinatra.devExtensions`, each pack at its pinned commit (git objects only);
  the `cinatra/oas.json` of each pack whose pinned `package.json` says
  `cinatra.kind` "agent"; in it, every nested Flow with a source record. The
  source must be an agent dependency the embedding agent declares
  (`cinatra.dependencies`, `kind` "agent") and a pack core pins. The recorded
  version is resolved the way core's locks pair a version with a commit: the
  source's pinned commit, whose `package.json` carries the version. The copy's
  steps (its `$referenced_components`) are compared as JSON with the source
  flow's root `$referenced_components`. When every step key of the copy
  carries the prefix, a key or a text value that is exactly the prefix plus a
  step id is read as that id (the positions the embedding renames: step keys,
  ids, names and references); any other text, a prompt that starts with the
  prefix included, stays as it is, and a copy without the prefix is compared
  as it stands. A difference is named by the JSON Pointer of its first place
  on each branch and bound to its content. No word list and no
  per-extension data in core besides the recorded list.
- **What fails.** A difference no declaration covers; a recorded version that
  is not the version core pins (the checkouts hold the pinned commit only, so
  it cannot be read: fail closed, the copy is not compared); a source record
  without a version, with a declaration that cannot be read (no step, no
  reason, or a path that is no RFC 6901 pointer), or naming a
  package that is not a declared agent dependency, not pinned, or not an agent
  with a flow. A declaration that covers no difference is named on the run and
  does not fail.
- **Its reading is shared.** The step tools check (above) reads the copies with
  this check's own reading (`readCopy`), so a step this check proves equal to
  its source is judged there as the source's step.
- **Stated limits.** A nested flow without a source record is not read; it is
  named on the run, and the list holds the email outreach agent's three copies
  of other agents that carry no record yet. Deliberate evasion is outside the
  rule: a copy whose record is removed, or whose step ids are changed so that
  they no longer match the source's, is not compared step by step (a step on
  one side only is still a difference); a prefixed copy whose step holds both
  a key `<source name>__<id>` and the key `<id>` reads the two as one key, and
  one of them is not seen.
- **Next stage.** The copy's own `inputs`, `outputs`, `start_node`, `nodes`,
  edges and `metadata`; flow files other than `cinatra/oas.json`; a recorded
  tag or commit (only the version is read, against core's pin).
- **An absent pack.** A pack pinned only for development that is not checked
  out is named and its recorded items, and those of copies whose source it is,
  are not judged; a pack of the required lock that is missing is a scanner
  error.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record `scripts/audit/__tests__/embedded-copy-gate.test.mjs`. On a
  pull request's run the list is compared with the base through the floor base
  guard (`GITHUB_BASE_REF`; `EMBEDDED_COPY_BASE` names another base). Alone:
  `pnpm exec vitest run scripts/audit/__tests__/embedded-copy-gate.test.mjs`.

## No agent declaration switches the confirmation of a write off (cinatra#6475)

Core holds an agent run's write to an outside system, and a person confirms it
(the confirmation card plan: cinatra#6468, cinatra#6469, cinatra#6470,
cinatra#6423). No key of an agent's flow (`metadata.cinatra`) or manifest
(`package.json#cinatra`) may skip or weaken that hold. Core accepts any key in
both places, and a key can change the hold only when core's hold code reads
it. So the check `scripts/audit/agent-confirmation-switch-gate.mjs` reads both
sides: the reads of an agent's declarations in core's hold, and the pinned
agents' declarations of a key that the hold reads. It keeps no word list.

- **What it reads (first stage).**
  - Core's hold: three files, parsed with the TypeScript parser:
    `src/lib/authz/mcp-boundary.ts` (the hold of an outward call),
    `packages/agents/src/publish-decision-actions.ts` (the publish hold) and
    `packages/agents/src/publish-decision-card-core.ts` (the publish card). A
    read is a property read, by name or by a string key, off the agent's
    `cinatra` block (`metadata.cinatra.<key>`, `cinatra.<key>`, any key with
    `cinatra` included, a same-file variable that holds the block, also through
    `?:`, `??`, `||` and the right side of `&&`, a destructuring of it), or off the agent's
    stored template, which core compiles from the flow and the manifest
    (`template.<field>`, a same-file variable that holds
    `readAgentTemplateById(...)`, that call itself, a destructuring). The
    template fields `id`, `name`, `packageName` and `sourceType` name the
    agent or where it runs and are not items; `then`, `catch` and `finally` on
    the reader's call, or on a variable that holds the call without an await,
    read no field.
  - The pinned agents: both extension locks and `cinatra.devExtensions`, each
    pack at its pinned commit: the top-level keys of `package.json#cinatra` and
    the keys of `metadata.cinatra` on every node of each `cinatra/*.json` whose
    root is a Flow. A key is an item when core's hold reads it: each read
    names its own key (a template field by its own name), and a recorded
    template read also names the agent key its list entry records
    (`template.publishingSteps` stands for `publishes`). Every pinned pack is
    read: a pack that is not checked out fails by name. Only the run in the
    tree pruned to the required extensions (the required-only root suite,
    through its signal) names a pack pinned only for development as not read.
- **The list.** `scripts/audit/agent-confirmation-switch-gate.recorded.json`:
  `holdReads` (`{ file, read, key, issue }`) and `agents`
  (`{ pack, file, key, issue }`). On main when the check landed: the publish
  hold and the publish card read the publishing steps an agent's author
  declares (`publishes`, `publishRows`), and eight pinned agents declare them.
  All are recorded under cinatra#6472, which removes the declared publishing
  steps and core's code that exists only for them. The list only shrinks: an
  item not on it fails, a listed item that is gone fails until its entry is
  removed, and against the base a new entry fails. One entry is admitted
  against the base, and the check names it (`ADMITTED_AFTER_LANDING`):
  `@cinatra-ai/wordpress-agent`, `cinatra/oas.json`, `publishes`, under
  cinatra#6472. The corrected WordPress agent declares its publishing step
  since cinatra#7458, after the check landed, so that the publish card stands
  in front of its write until the hold of cinatra#6468 to cinatra#6470 replaces
  the declared steps. The declaration switches the confirmation on. The
  admitted agent still passes only with its entry on the list, and when the
  declaration goes the entry has to go. Every other new entry fails. A hold read is compared
  with the base together with the agent key it stands for, so a changed
  meaning is a removal plus a new entry. A `cinatra.<key>` read stands for
  its own key, and a read is recorded once.
- **Stated limits.** A read is found in the three files only, in the forms
  above. A value carried from an agent's declaration through another module
  (an argument, a run option, the MCP request frame) into the hold is not
  followed; nor is a computed property name, or an alias made through a
  function or another file. These need a deliberate step around the check. A
  tool registration's own markings (`outward`, `passthroughStep`, the five MCP
  markings) are a connector's declaration, judged by the tool markings check
  (cinatra#6423), not here. Core naming an extension is held by the coupling
  gates (property 1 above). Read elsewhere and out of scope here, because they
  are no confirmation of a write: `riskClass`, `sideEffects` and
  `metadata.cinatra.runtime`, which decide whether a triggered run waits for
  its trigger before it starts, and `requiresApproval` and `hitlOwnedBy`,
  which place a person's review steps in the flow.
- **Next stage.** The hold that core's MCP server makes by itself
  (cinatra#6468) and the waiting step after each AI step (cinatra#6469), in
  their files once they land; the outward run action check in
  `src/lib/extension-host-context.ts`; `packages/agents/src/run-action-decision-consumption.ts`
  and `packages/agents/src/publish-decision-store.ts`, which read the run's
  bound flow.
- **An absent pack.** A pack of the required lock that is missing is a
  scanner error. A pack pinned only for development that is missing fails the
  check by name, except in the required-only root suite, where it is named as
  not read and its recorded entries are not compared on that run.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record `scripts/audit/__tests__/agent-confirmation-switch-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `AGENT_CONFIRMATION_SWITCH_BASE` names another
  base). Alone: `node scripts/audit/agent-confirmation-switch-gate.mjs`
  (`--census` prints what it finds as list entries).

## No second implementation of the publish decision (cinatra#6424)

Publishing and sending on a person's behalf go through core's one publish
card. The person's answer on the card is the recorded decision; core records it
in one table, uses it up once in another, and the MCP boundary's
recorded-decision road is the one place an outward tool call takes it. Two
checks hold that for core: one reads the calls that reach an outward tool, the
other the writers of the two tables. Neither keeps a word list or reads a
component's name.

- **What "reaches an outward tool" means.** Read from how the product calls a
  tool in process: (1) the in-process transport of `@cinatra-ai/mcp-client`
  (`invokePrimitive(transport, { primitiveName })`, `.invoke(...)` on a value
  that holds `createInProcessPrimitiveTransport(...)`); (2) a member of a tool
  handler map, called (`map[name](...)`, `map.name(...)`,
  `map.get(name).handler(...)`, a same-file variable or destructuring of such
  a member). The maps are `collectAllPrimitiveHandlers()` (the in-process
  registry), `buildHostSelfPrimitiveHandlers()` (the host capture of the MCP
  server's tools), every handler factory the registry composes (read from the
  registry's body, also when its result is held in a same-file variable
  before the spread), every factory handed to the in-process transport
  anywhere in core (also through a same-file variable that holds its result),
  and a same-file function that returns one of them; (3)
  `dispatchAuthorizedExtensionPrimitive(...)`, which runs an extension's tool.
  The name is the string the call gives (a literal, a same-file constant, a
  `?:` of literals, a loop over literals, or the literal arguments of every
  same-file call of a non-exported helper; a helper in a local export list,
  `export { call }`, or `export default call` is exported). A name in
  `OUTWARD_EFFECT_TOOL_NAMES` (read from
  `scripts/audit/lib/outward-effect-tool-names.mjs`) is
  outward; a name the check cannot fix, and road (3), can reach any tool and
  are read as outward.
- **The call check.** `scripts/audit/outward-call-decision-road-gate.mjs`
  reads the tracked `.ts` and `.tsx` files under `src/` and `packages/`
  (tests, fixtures and `.d.ts` not), parsed with the TypeScript parser. A call
  that reaches an outward tool passes when the outermost function around it
  also calls `enforceMcpBoundary` or `consumePassthroughOutwardCall` (the
  boundary's recorded-decision road and the passthrough road's use of the same
  consumption). The host's own roads (`callHostPrimitive`,
  `callDeclaredStepPrimitive`) and the passthrough route pass by that rule.
  The anchors fail closed: both decision functions must be declared where the
  check reads them and call `consumeOutwardRunAction`, the outward set must be
  a `new Set` of string literals, and the registry, the host capture, the
  transport and the extension dispatch must be declared in their files.
- **The writer guard.** `scripts/audit/publish-decision-writer-gate.mjs`:
  `agent_run_publish_decisions` has one writer,
  `packages/agents/src/publish-decision-store.ts`, and
  `artifact_review_action_consumptions` (the used decisions) has one writer,
  `packages/agents/src/run-action-decision-consumption.ts`. A write is read by
  the review decision writer guard's shared matcher (Drizzle builder DML, also
  through an import rename or a same-file alias, and raw SQL DML: `INSERT
  INTO`, `UPDATE`, `DELETE FROM`, `TRUNCATE`, `MERGE INTO`, `COPY ... FROM`,
  in any letter case), in the same files, with the same exempt roots, and with
  the call check's rule for tests and fixtures (`__tests__/`, `tests/`,
  `__fixtures__/`, `fixtures/`, `e2e/`, `*.test.*`, `*.spec.*`). Raw SQL counts
  where it is SQL: its verb starts a statement in a string or template literal
  (at the literal's start, or after `;`, `(` or an interpolation's `}`). A verb
  in a prose message, behind `EXPLAIN`, or outside a literal is no write. Each
  table's symbol is anchored in `packages/agents/src/schema.ts`.
- **The lists.** `scripts/audit/outward-call-decision-road-gate.recorded.json`
  (`{ file, unit, road, tool, issue }`, with `count` when the function holds
  more than one such call site; each call site counts, so a further unguarded
  call in a listed function fails) and
  `scripts/audit/publish-decision-writer-gate.recorded.json`
  (`{ file, table, issue }`). On main when the checks landed: two server
  actions of the agent creation approval page call a tool of the agent
  builder's handler map by name outside the boundary
  (`agent_creation_request_retry_publish`, `agent_creation_request_decide`),
  and `packages/agents/src/run-transition.ts` closes a run's parked decisions
  as `run_ended` when an attempt ends. Each list only shrinks: an item not on
  it fails, a listed item that is gone fails until its entry is removed, and
  against the base a new entry (or a higher count) fails.
- **Stated limits.** A map or a handler carried into another module (an
  exported wrapper, an argument, a field of an object passed on) is not
  followed there; nor is a table object passed through a generic helper, an
  alias minted in another module, or SQL assembled from fragments in separate
  variables. These need a deliberate step around the checks. A direct import
  and call of a tool's handler function outside the MCP server's boundary is
  the handler call rule's matter, and so are the lower extension dispatch
  functions under road (3). The call check proves the road, not what the
  boundary decides on it: off a run's frame the boundary asks for no recorded
  decision, which is the boundary's own rule. The call check reads a tool's
  name from the `primitiveName` the request object writes; an object spread
  in the same literal that writes it again (`{ primitiveName: "x",
  ...request }`) is not followed. The writer guard counts a message string
  that itself starts with a write statement on the table (it errs toward a
  finding). An outward effect that is no tool call is the outside-system
  checks' matter.
- **Next stage.** Take the step-screen kinds named after a pack's confirm step
  out of core's step-screen table. The rule for the extensions' flows is the
  section below.
- **Where they run.** In the root vitest suite (`pnpm test:root`) through
  their tests of record `scripts/audit/__tests__/outward-call-decision-road-gate.test.mjs`
  and `scripts/audit/__tests__/publish-decision-writer-gate.test.mjs`. On a
  pull request's run each list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `OUTWARD_CALL_DECISION_ROAD_BASE` and
  `PUBLISH_DECISION_WRITER_BASE` name another base). Alone: `node
  scripts/audit/outward-call-decision-road-gate.mjs` (`--census` prints what it
  finds as list entries) and `node scripts/audit/publish-decision-writer-gate.mjs`.

## A pinned agent's own input step does not stand in place of the publish card (cinatra#6424)

A person decides to publish or send on core's one publish card. An input step of
a flow's own whose answer decides whether the next outward step runs is a second
implementation of that decision, also when the outward step declares
`metadata.cinatra.publishes: true` and the card follows (the person is then
asked twice). One case is allowed: the input step whose form offers the answer that a
step filing a drafted agent's proposal declares in
`metadata.cinatra.filesAfterAnswer` (cinatra#6472). No card follows there, and the
host files only the draft whose digest it stored at the pause, after a person's answer, once. The check
`scripts/audit/input-step-before-outward-step-gate.mjs` reads every pinned agent
on every change. Findings at the pins are recorded in
`scripts/audit/input-step-before-outward-step-gate.recorded.json` (`findings`,
each `{ item, issue }`, item
`<package>: cinatra/oas.json <input step> before <outward step>`); the list may
only shrink. It was empty when the check landed.

- **What it reads.** Both extension locks and `cinatra.devExtensions`, each pack
  at its pinned commit; the `cinatra/oas.json` of each pack whose pinned
  `package.json` says `cinatra.kind` "agent"; in it, the root flow and each flow
  its listed nodes embed, each on its own nodes, control edges and data edges.
  An outward step is a listed node of an action kind that declares
  `publishes: true`, an ApiNode that names a tool of core's outward set, or a
  node that embeds a flow holding one of these. An input step is a listed
  InputMessageNode; one that declares a readable artifact review is core's
  review card and is not judged. The input step is in front of the outward step
  when a control path leads from it to that step past no other outward step.
  The answer is followed along the data edges, through the nodes that only
  reshape a value (template, extract, regular expression).
- **What is a finding.** (1) The answer feeds a branch on the way, one way of
  which leads to the outward step and another does not, and neither the outward
  step nor a working step on the way takes the answer. (2) The same, and the
  branch is keyed by the options the input step declares (an `enum` of a
  property of its form), one of which leads to the outward step and another does
  not; also when the form asks for a value beside them. The form is read in the
  two places the compiler reads it, in its order: the step's
  `metadata.cinatra.inputMessageSchema`, else `inputs[0].schema`. The first
  wins whenever it is present, also when it is empty. The test compiles each
  form with the compiler and holds the two readings to the same answer. (3) No working step and
  no branch takes the answer, so the step only holds the run. An input step that
  asks for a value the work takes passes, also when a bad value ends the run
  before the card.
- **Stated limits.** Not judged: an input step inside an embedded flow against
  an outward step of the flow around it. An answer that a model or tool step
  reads on the way counts as that step's input, also when the step only
  interprets a yes or a no. A reshaping node is read as a whole, so a yes or no
  field on a form that also asks for a value the outward step takes is not seen,
  unless rule (2) reads its options. A step's wording and the rows of a declared
  choice are never read. A step that declares no `publishes: true` and names no
  tool of core's outward set is not known as outward here (a tool a connector
  states as outward must be on a publishing step already, cinatra#6422). Flow
  files other than `cinatra/oas.json` are not read; a child agent's flow is
  judged in its own pack. An answer wired into a step that does not use it is
  deliberate disguise.
- **An absent pack.** A pack pinned only for development that is not checked out
  is named and its recorded items are not judged; a pack of the required lock
  that is missing is a scanner error. So is a flow with an input step and an
  outward step that writes no data edges.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its test
  of record `scripts/audit/__tests__/input-step-before-outward-step-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `INPUT_STEP_BEFORE_OUTWARD_STEP_BASE` names
  another base).

## An agent's confirmation rows do not repeat the approved item (cinatra#7511)

Core puts the approved item on the confirmation card. An agent whose run has a
review does not show the text of that item a second time in a row of its own.
The check `scripts/audit/card-content-row-gate.mjs` reads every pinned agent on
every change. Findings at the pins are recorded in
`scripts/audit/card-content-row-gate.recorded.json` (`findings`, each
`{ item, issue }`, item `<package>: cinatra/oas.json <step> <input>`). The ones
that came when the check began to read two ways through steps (see below) are in
`scripts/audit/card-content-row-gate.recorded-through-steps.json`, in the same
form. Both lists may only shrink.

- **What it reads.** The `cinatra/oas.json` of each pinned agent at its pinned
  commit, when the agent has a review (an InputMessageNode with a readable
  artifact review). In it, all of the following, joined by the data edges as the
  product reads them:
  - a row of kind text, also without a kind, in `metadata.cinatra.publishRows` of
    a step that declares `publishes: true`. Its input takes the output `text` of a
    content read, with no step between;
  - that read: a passthrough step whose `data` is an object with the tool
    `artifact_content_read`, no `references`, and an `artifactId` that is one
    placeholder and nothing else but spaces around it;
  - the extract step that gives this `artifactId`. It is one of the whole steps in
    `scripts/audit/card-content-row-gate.steps.json`: the query of the output and
    the template that writes the text of the step, both character for character,
    and the review's answer in the input of the template that the entry names.
    They are the steps of the pinned agents that read one approved item. No query
    and no template is parsed. An agent that changes one of them is named (see
    below); its new step is added to that file when it gives the address of the
    approved item, and an entry that no agent writes any more fails (see "The
    list of steps is kept").
- **Two ways through steps.** The row may also take the output of one of these
  steps, with no other step between. Both are named in the same file and read in
  this one form:
  - the title (`titles`): an extract step with the listed query. Its one data edge
    comes from a template step with the listed template, both character for
    character. That template step has two data edges: the text of the read, and the
    title of the item's record, by the listed query, from the step that gives the
    address of this read;
  - the HTML (`html`): a model step with the listed `system` and `user` texts,
    character for character, and an empty list `toolbox_ids` in its `data`. Its one
    data edge is the text of the read into the listed input, and the row takes the
    listed output. A publishing step is none.
- **The list of steps is kept.** Each entry of
  `card-content-row-gate.steps.json`, of every kind, is matched by a step of a
  pinned agent with a review, recognised as above; no row has to take what the
  step gives. An entry that no step matches fails: an agent that changed the
  words of a step leaves its entry behind, and the check would no longer read
  that way. An entry may say `unused` with the reason; it then passes without a
  match and fails once a step matches it. While a pinned pack is not checked out,
  an unmatched entry is named and not judged.
- **What is a finding.** Such a row. The agent removes it. Only the edges from the
  read to the row prove it.
- **Named and not judged.** Two kinds of a text or list row are listed on the run as
  "not read in this stage" and do not fail. First, a row that `text` or `contents`
  of any content read can reach through steps in between, one or more, of any kind,
  but for a text row that takes one of the two ways above:
  a template, an extract step, a model, a tool, a sub-flow, also one that takes
  something else beside the text. What such a step makes of the text is not read. A
  publishing step, a question to a person and another content read end the way: they
  give what was done, the person's answer and the item they read. Second, a row that
  takes `text` or `contents` straight from a content read in another form: an address from an extract step with another
  query or another template, also one that differs in a space, or from another step
  or a start value; an answer that takes another way into the extract step; an
  `artifactId` that is more than one placeholder or is written
  out; a batch (`references`); `data` written as text. A recorded item in such a
  form stays on the list. A step is a content read by the value of the key `tool`
  of its `data`, where the product takes the tool from; the name in an argument of
  another tool does not count. A text that is JSON only once it is rendered is read
  with a mark in place of each `{{ }}`, up to its first `}}`.
- **Not seen in this stage.** A step whose `tool` is a template itself, whole or in
  part, or whose `data` is a text that is no JSON object with these marks in it, for
  example one with `{% if %}`, one with a `}}` inside an expression, or one that is
  a single placeholder: it is no content read here, its row is not named, and
  a recorded item of it counts as gone. A step that is written into the list `nodes` itself, where the product's
  own walk does not go. A text the agent files as an item in the same run and
  shows from that item, when no edge leads from the text to the row, and
  the record of an
  item (`artifacts_get`). A flow without a list of data edges, though the run
  connects it by equal names. Rows of kind artifacts, and agents without a review
  of their own.
- **An absent pack.** A pack pinned only for development that is not checked out
  is named and its recorded items are not judged; a pack of the required lock
  that is missing is a scanner error.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its test
  of record `scripts/audit/__tests__/card-content-row-gate.test.mjs`. On a pull
  request's run each list is compared with the base through the floor base guard
  (`GITHUB_BASE_REF`; `CARD_CONTENT_ROW_BASE` names another base).

## Every tool call during a run passes core's MCP server boundary (cinatra#6474)

Core's MCP server stops every write of an agent run to an outside system, and
a person confirms it on one confirmation card. That stop exists only in the MCP
server: core registers each tool's handler on the server
(`server.registerTool(name, config, handler)`), and the server runs every
registered handler behind its boundary (`enforceMcpBoundary` of
`src/lib/authz/mcp-boundary.ts`, called from
`packages/mcp-server/src/runtime-server.ts`). Code that imports a tool handler
and calls it skips that boundary. The check
`scripts/audit/tool-handler-boundary-gate.mjs` fails when a source file that
runs an agent's tool calls does so. It keeps no list of tool names or handler
names.

- **What a tool handler is.** The check takes the handlers from where core
  registers them. A registration file is a code file under `src/` or
  `packages/<dir>/src/` (no tests) that calls `<server>.registerTool(...)`, also
  in the typed form `<server>.registerTool<Input>(...)`; its third argument is the tool's handler. A handler map factory is a function
  that a registration file imports and calls to get the map whose members it
  registers (the handler argument calls a same-file variable that holds
  `M[name]`, `M.name`, or the value of `for ... of Object.entries(M)` /
  `Object.values(M)`, and `M` is, through same-file variables, `as`, `await`,
  `?:` and object spreads, the call of an imported function). An imported
  variable in that place is a handler map; an imported function passed by its
  name as the handler argument is a handler function. Derived to a fixed
  point: a function whose returned value is a handler map is a handler map
  factory (`collectAllPrimitiveHandlers()` of `src/lib/primitive-handlers.ts`),
  and a top-level variable whose value is a handler map is a handler map
  (`export const handlers = create...Handlers()`). Imports are followed through
  relative paths, `@/`, the export map of each `packages/<dir>/package.json`
  and `export { } from` / `export * from`. On main the check finds 26
  registration files and 18 handlers (15 factories that registrations import,
  one derived factory and two derived maps).
- **What it reads (first stage).** The code files under `packages/agents/src/`,
  `packages/mcp-server/src/` and `src/lib/authz/`, without declaration files and
  test-only files, by the rule of the other border checks
  (`core-outside-system-gate.mjs`, `application-border-gate.mjs`): `*.test.*` and
  `*.spec.*` files, and files under a `__tests__`, `__fixtures__`, `__mocks__`,
  `__stubs__`, `test(s)`, `mock(s)` or `fixture(s)` folder. A registration file is the boundary itself
  and is not read. In the other files: the names bound by a static
  `import { a as b }` or `import * as ns` of a handler, a handler map or a
  factory, and same-file variables and functions derived from them: a
  same-file alias of a factory (`const make = create...Handlers; make()`) and a
  name destructured from a map (`const { some_tool } = create...Handlers()`,
  `const { ...rest } = M`) included. An item is
  a call that calls a tool handler (`M[name](...)`, `M.name(...)`, a variable
  that holds such a member, the value of a loop over `Object.entries(M)` or
  `Object.values(M)`, an imported handler function), or that hands a handler
  map or a handler to other code as an argument of a call or `new` (as
  `createInProcessPrimitiveTransport(create...Handlers())` does).
  `Object.keys`, `Object.entries` and `Object.values` only list or walk the
  map, and reading the tool names of a map is no item.
- **The list.** `scripts/audit/tool-handler-boundary-gate.recorded.json`,
  `calls` (`{ file, line, handler, use }`). On main when the check landed: two
  files hand a handler map to an in-process transport,
  `packages/agents/src/mcp/client/deterministic-client.ts` (line 20, the agents
  handlers) and `packages/agents/src/skill-actions.ts` (line 39, the skills
  handlers). An item matches an entry by file, handler and use; the line is
  where the call stood when it was recorded (`--census` prints the current
  lines), so a moved line is no failure. The list only shrinks: an item not on
  it fails, a listed item that is gone fails until its entry is removed, and
  against the base a new entry fails.
- **Stated limits.** A handler reached through a function parameter, a class
  field, a callback of `Object.entries(M).forEach(...)`, a computed import, or
  an alias made in another module than by an export, is not followed; shadowing
  of a name is not modelled. A handler called as a constructor
  (`new handler(input)`) is not read as a call: a tool handler is a function,
  not a constructor. These need a deliberate step around the check. A
  handler written in place at its registration is the registration's own code;
  the functions it calls are core's services, not handlers. Core naming an
  extension's handler module is held by the coupling gates (property 1 above).
- **Next stage.** A dynamic `await import(...)` of a handler module in the
  folders read (`packages/agents/src/mcp/agent-creation-request-handlers.ts`
  calls the agent builder handlers that way). The calls outside the three
  folders: `src/app/api/agents/passthrough/route.ts`,
  `src/lib/extension-objects-port.ts`, `src/lib/approvals/decision-helpers.ts`,
  `src/app/configuration/agents/approvals/[id]/actions.ts`,
  `src/app/configuration/skills/actions.ts`,
  `src/app/api/auditor/run-skills/route.ts`, and the deterministic clients of
  the objects, skills and blog handlers. Connector handlers that core loads
  from the generated extension manifest (`loadConnectorPrimitiveHandlers` of
  `src/lib/connector-mcp-registration.server.ts`) when they are called without
  `collectAllPrimitiveHandlers()`.
- **Where it runs.** In the root vitest suite (`pnpm test:root`) through its
  test of record `scripts/audit/__tests__/tool-handler-boundary-gate.test.mjs`.
  On a pull request's run the list is compared with the base through the floor
  base guard (`GITHUB_BASE_REF`; `TOOL_HANDLER_BOUNDARY_BASE` names another
  base). Alone: `node scripts/audit/tool-handler-boundary-gate.mjs`
  (`--census` prints what it finds as list entries; `--handlers` prints the
  handlers it takes from the registrations).

## Floors compared with the base branch (cinatra#3832)

A ratchet gate compares a live count or list with a committed floor and fails
on growth. If the floor is read only from the pull request's own checkout, the
change that adds an occurrence can add it to the floor as well and pass. The
guarded gates therefore also compare the committed floor with the copy of the
same file on the base branch. The gates below use ONE shared helper,
`scripts/audit/lib/floor-base-guard.mjs`, and each names what "growth" means
for its floor:

| Gate | Floor compared with the base | Growth (fails) | Own base variable |
| --- | --- | --- | --- |
| `scripts/extensions/self-rendering-extensions-border-gate.mjs` | `self-rendering-extensions-border.baseline.json` | a new (package, path) copy | `SELF_RENDERING_BORDER_BASE` |
| `extension-fs-import-ban.mjs` | `extension-fs-import-ban.baseline.json` | a new (extension, file) hit | `EXTENSION_FS_IMPORT_BAN_BASE` |
| `ci-pinned-tests-exist.mjs` | `package-suite-runner-exceptions.json` and `root-tier-runner-exceptions.json` | a new item in either file | `CI_PINNED_TESTS_BASE` |
| `org-archive-bypass-scan.mjs` | `org-archive-bypass-allowlist.json` | a new row or a raised count | `ORG_ARCHIVE_BYPASS_BASE` |
| `route-graph-ratchet.mjs` | `route-graph-ratchet.baseline.json` | a raised ceiling without a record that matches it; a stale, orphan or altered record | `ROUTE_GRAPH_RATCHET_BASE` (set by the workflow) |
| `required-extensions-cover-host-imports.mjs` | `cinatra.systemExtensions` in the root `package.json` (a register: see the record road below) | a new package in the set without its record | `REQUIRED_EXTENSIONS_COVER_BASE` |
| `org-write-table-sweep.mjs` | `org-write-table-sweep.baseline.json` | a new file or a raised count of raw org-axis writes | `ORG_WRITE_TABLE_SWEEP_BASE` |
| `system-writer-manifest-gate.mjs` | `system-writer-manifest.json` (a register: see the record road below) | a new manifest row (file and reference) or a raised count without its record | `SYSTEM_WRITER_MANIFEST_BASE` |
| `skill-packaging-gate.mjs` | `embeddedSkills` in `config/skill-packaging-legacy-exceptions.json` | a new name in the list of embedded skills | `SKILL_PACKAGING_BASE` |
| `extension-rendering-gate.mjs` | `extension-rendering-gate.baseline.json` | a new extension in the floor | `EXTENSION_RENDERING_GATE_BASE` |
| `extension-produces-deps-gate.mjs` (tool-owner class only) | `extension-produces-deps-gate.baseline.json` | a new (consumer, tool) entry in a class the base holds; a class absent from the base is the one-time seed | `EXTENSION_PRODUCES_DEPS_BASE` (set by the workflow) |
| `run-step-field-registry-gate.mjs` | `run-step-field-registry-gate.baseline.json` | a new (file, `<scope>#<n>`) resolution of the field renderer registry, or a new (file, `<scope>:<component>#<n>`) plain mount of a component that resolves through it (cinatra#5851; see `run-step-field-registry-gate.md`) | `RUN_STEP_FIELD_REGISTRY_BASE` |
| `marketplace-service-names-gate.mjs` | `marketplace-service-names-gate.recorded.json` | a new name in `leaving`, a name moved from `leaving` to `stays`, a new use under `uses`, or a new import under `importers` (cinatra#7998; see `marketplace-service-names-gate.md`) | `MARKETPLACE_SERVICE_NAMES_BASE` |

The rules the helper holds for every gate:

- **Where the base comes from**, in this order: the gate's own variable when
  the workflow sets one (a git revision: the remote base branch on a pull
  request, the previous tip on a push); else, on a merge queue group's run, the
  commit the group is built on (`merge_group.base_sha` of the event file
  `GITHUB_EVENT_PATH`), never a branch, because main can move while a group
  runs; else the platform's variable for a pull request's base branch
  (`GITHUB_BASE_REF`), read as the remote branch of that name (`origin/main`
  for `main`). A job whose checkout holds the base branch
  (`fetch-depth: 0`) reads it there, and nothing is fetched.
- **A checkout of one commit**: when the base comes from the pull request's
  base branch and is not in the checkout, the helper fetches that branch
  itself, one commit deep, from the checkout's own remote `origin`
  (for the base branch `main`: `git fetch --depth=1 --no-tags origin
  +refs/heads/main:refs/floor-base-guard/main`), into a reference of its own,
  never into a branch of the checkout, and reads the floor there. The
  branch name must have the form of a branch name (letters, digits, dot, dash,
  underscore and slash; no leading dash; no `..`) before it reaches git; a name
  of another form fails the gate. One attempt with a timeout of 30 seconds, one
  more after a failure, and no other network call. The repository is public:
  the helper adds no credential and reads none. The fetch is anonymous
  whatever the checkout left in its configuration: the helper's own call
  passes an empty credential helper, an empty askpass program, an empty
  `http.extraheader` and an empty value for every address-scoped
  `http.ADDRESS.extraheader` key it finds, with `GIT_TERMINAL_PROMPT=0`, so a
  job token that a checkout stored as a header is never sent. A remote address that holds a user part is never printed; the
  remote is then named by its name only. A fetch that fails fails the gate with
  its reason. A base named by the gate's own variable is a revision the
  workflow chose, and it is never fetched. The base
  commit of a merge group that is not in the checkout is fetched the same way,
  by its object name (`git fetch --depth=1 --no-tags origin <base_sha>`), with
  no reference written. `FLOOR_BASE_FETCH=0` switches the
  fetch off, so a missing base fails closed without it; the tests that run a
  gate in the real checkout set it, so they never reach the network.
- **No pull request, no base**: on a run that is neither a pull request nor a
  merge queue group (a push to the default branch, a local run) and no base is named, the guard says so in one
  line and passes; the gate's own check against the tree still runs.
- **Fail closed**: on a pull request's or a merge group's run a base that cannot be read fails the
  gate with a line that names the reason — a flag-like or malformed reference, a merge
  group's event file that is unreadable or names no base commit,
  a reference that does not resolve, a floor file that is not on the base or
  cannot be read there, a base copy that does not parse. The guard never passes in silence.
- **Shrinking passes**: a lowered count, a removed stale item or a removed
  package is never growth.
- **A base that moved** (cinatra#5743): growth against the base's head is
  checked against the merge base of HEAD with the base. When the checkout's
  floor file is byte-identical to the file at the merge base (the change does
  not touch the floor), the floor is compared with the merge base, not with
  the base's newer, smaller copy: the checkout's tree (on a pull request, the
  platform's merge of the change onto the base at the time of the run) and its
  floor are one snapshot, and the real merge keeps the base's copy of the
  untouched file. When the change edits the floor and the base moved, the
  strict verdict against the base's head stands, with a line that asks for a
  forward. A merge base that cannot be read fails closed with a line that names
  what to fetch; when the guard fetched the base into a shallow history, it
  first deepens it once by 500 commits (`git fetch --deepen=500`, the same
  anonymous call, a time limit of 120 seconds per attempt). A floor that grew
  against the merge base never passes. Stated limit: a fix on the base can
  remove an occurrence while a change cut before it adds one with the same key
  elsewhere; the change's run cannot see that, the base's run after the merge
  does. Required checks do not require a branch up to date with the base, so
  this limit holds for every check.
- **One base read, three answers**: `workspace-dep-cycles` (array `cycles`),
  `artifact-ui-boundary-gate` (array `entries`), `artifact-review-floor-gate`
  (array `floorTypes`), `exdev-rename-gate` and `skill-canonicality-gate`
  (array `findings`), `workspace-phantom-deps`, `host-peer-value-import-ban`
  and the produced-artifact classes of `extension-produces-deps-gate` (an
  object, whose sections each gate reads) compare with the merge base by the
  same rule (`floorComparisonBase`) and read the base copy with
  `readBaseFloor`. It answers absent (git lists the commit's tree and the file
  is not in it: no constraint), the floor's value, or a problem that fails the
  gate: unreadable, over 64 MiB (`BASE_FLOOR_MAX_BYTES`, also the limit of the
  byte comparison), zero bytes, not JSON, or JSON of another shape.
- **A route-graph ceiling rises with its record** (cinatra#3848): a raise
  passes in the pull request that carries an `absorbs` record matching it
  exactly (`from` the base's ceiling, `to` the committed one), and the gate
  prints a notice for it. A ceiling measures the graph a route reaches and
  real growth raises it, so the record with its notice makes the raise
  visible; a floor that lists faults only shrinks.
- A package added to the system set passes only with its record in the same
  pull request (the record road below); without it, it fails against the base.
  The equality `extensions == systemExtensions == lock` is still checked on the
  tree.

`org-archive-bypass-scan.mjs` has no workflow step of its own: the root suite
runs it through its test ("exits 0 against the repo as checked out"), which
inherits the run's environment and so compares with the base on a pull
request's run. The tests that run a gate on a SYNTHETIC floor drop the base
variables, so a synthetic floor is never compared with the real base branch.

The org-write boundary workflow runs `org-write-table-sweep.mjs` and
`system-writer-manifest-gate.mjs`, and the skill packaging workflow runs
`skill-packaging-gate.mjs`; their checkouts take one commit, so these three
gates get their base through the fetch above. The root suite also runs
`system-writer-manifest-gate.mjs` and `skill-packaging-gate.mjs` through their
tests against the repository as checked out, with the run's environment.

Not guarded yet: the other gates that cinatra#3832 lists, which need a
workflow change or a floor moved into a file of its own.

**Step-screen kinds named after a pack (cinatra#4852).** The core/extension
border gate (`scripts/ci/core-extension-border-gate.mjs`, step "Core/extension
border — base guard" of `gates-pnpm`) has the rule `pack-step-kind-in-core`: a
key of a step-screen kind table in product code (found by its shape,
`const <NAME>KIND_TABLE = { ... }`) may not carry a pack's word run. The runs
come from the two locks: every run of two or more consecutive words of a
pack's stem (the package name without scope and role suffix), plus the one
word of a one-word agent or connector stem and a connector's first word (its
vendor word); a one-word artifact or skill stem is a type word and does not
count. The gate reads each file with the TypeScript parser and judges only
the table's declaration: a key it cannot read to a literal name (a computed
key other than a string or a same-file `const` string, a spread, a method or
accessor, a non-object or missing initializer) and a file that does not parse
are findings too. The table must be declared in the frozen shape, `const` and
typed `Readonly<...>` (`const RENDERER_KIND_TABLE: Readonly<Record<...>> =
{ ... }`), so that `TABLE[k] = v`, `TABLE.k = v` and `delete TABLE[k]` are
compile errors under the repository's `tsc`; a table in any other shape is a
finding. The gate does not follow the table after its declaration. Code that
defeats the typing on purpose (a cast to `any` or a mutable type, reflection
such as `Object.assign` or `Object.defineProperty`) is outside the rule, and
`Readonly` is shallow: it holds the keys, not the fields of an entry.
Each finding names the pinned packages whose words it carries, so a recorded
pack stays in the universe after it leaves the locks until its kind is gone.
A tree with no kind table fails closed. The `unused-step-kind` rule reads the
same keys and requires each to appear in `cinatra.fieldRenderers[].kind` in
a manifest pinned by either lock. The ledger records `wayflow-setup-form`,
which agents installed at runtime declare to identify setup forms
(cinatra#5849).
The ledger's `rules` list names the rules it ratchets. A rule missing from the base's list is
seeded once in the pull request that adds it, and a listed rule never gains an
entry against the base. The rule set is append-only: every rule the base
ratchets (its ledger's list, or for an older ledger the base copy of the gate
script) must still be in the head's `KNOWN_RULES` and the head ledger's list,
or the base guard fails and names it; renaming a rule (dropping its rows and
seeding them under the new name) would otherwise reset its floor. A rule is
retired only by a change to the guard itself. A listed rule whose rows all
leave is a full shrink and stays listed, so it can never gain a row again;
removing its scanner while keeping the id is a change to the gate's code,
which the ledger ratchet does not judge. The rule reads names only, so it
misses a pack-specific kind whose words match no pack.

**Files outside `src/` and `packages/` (cinatra#5360, stage 1).** The same
gate has the rule `pack-identity-outside-product-roots`. It runs the identity
readings of the gate, unchanged, over the files outside the two product roots
that the build, the boot and the migration runner load:

- every code file (`.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`, `.cjs`, `.js`,
  `.jsx`) that is a direct child of the repository root: today
  `next.config.ts`, `vitest.config.ts`, `vitest.placeholder-db-url.ts`,
  `eslint.config.mjs`, `postcss.config.mjs`, the three `sentry.*.config.ts`,
  `instrumentation-client.ts` and `.pnpmfile.cjs`; a new one is read by
  default. Declaration, test and spec files are not read;
- every code file under `migrations/core/`;
- every JSON file under `docker/` (today
  `docker/wayflow/context_subflow_template.json`; `docker/wayflow/tests/` is
  skipped like every `tests` folder).

A code file gets the text reading (table names, type ids, full package
names), the declared type id reading and the leaf reading (a pack's name
without its scope). A JSON file gets the JSON leaf reading. Each finding's
detail starts with the rule id of the reading that found it. JSON under
`config/` is already read by `pack-slug-in-core-config-json`. The rule landed
with 113 entries: 42 in `next.config.ts` (the transpile list and two
redirects), 1 in `vitest.config.ts`, 69 in four migrations and 1 in the
context subflow template; each names the issue that removes it.

Stated limits: the limits of the readings it runs; JSON under `migrations/`
(`manifest.d`, read by stage 2 below) and SQL files (the frozen legacy entries 0001 and 0002; every new migration is a module under `migrations/core/`) are not read. The migration reading reports the
names of extensions the lock files pin (and the names the recorded list holds);
a name no lock pins (a retired extension) is outside this stage: the retired
workflow package that `migrations/core/core__0051_dashboard-contribution-lineage-and-orphan-sweep.mjs`
names is not reported, nor is a new cleanup migration that writes it. A reading
of every scoped name of a lock's scope that is no workspace package and no
declared dependency is not built: of its 3 hits under `migrations/core/` (0 in
the root code files and under `docker/`), 2 are core's reserved identity of the
built-in assistant (`@cinatra-ai/cinatra-assistant`), which is no extension.
Names no lock pins are not read, and no rule is built for them (decided on cinatra#5360): the only
such names in core are core's own identities (the built-in assistants and core's type prefixes),
declared data, history kept in one migration and dead strings, and telling them apart from a retired
extension would need a hand-kept list of core's reserved identities in the check, which the border
rules do not allow. Once an extension is pinned in a lock, the existing readings report its name.
YAML is read by stage 3, `package.json` by the root JSON rule except its three
declared lists, and short names without a kind suffix are cinatra#5356's.

**Two hand-written manifests (cinatra#5360, stage 2).** The rule
`pack-slug-in-core-manifest-json` runs the JSON leaf reading over
`config/build-config.manifest.json` (the hand-written input of
`scripts/config/generate-build-config.mjs`) and every `.json` file that is a
direct child of `migrations/manifest.d/` (the migration ledger fragments that
`migrations/manifest-reader.mjs` reads). The manifest's `//` lines, the
`comment` member of a `next*Packages` item and a fragment's `summary` are
comments for people and are not read. In a key an array index is `[]` and a
repeat at the same place is an occurrence, so inserting a line moves no key.
The rule landed with 358 entries, all in the build config manifest (169
aliases, 169 targets, 20 transpile entries): the 11 artifact packs name
cinatra#5318, the rest cinatra#5367. Stated limits: the frozen
`migrations/manifest.json`, a subfolder or non-JSON file of `manifest.d`, and
the limits of the JSON leaf reading. The pull request path filter of the gates
workflow names `migrations/manifest.d/**`.

**YAML (cinatra#5360, stage 3).** The rule `pack-slug-in-core-yaml` runs the
leaf reading over every `*.yml` and `*.yaml` file at the repository root
except `pnpm-lock.yaml` (pnpm writes it), and every such file under `docker/`
(only `node_modules` is not walked), read on the `yaml` package's node tree.
An alias is never expanded: a name in an anchored node has one place, the
anchor's, and a merge key `<<` adds none. A `#` comment is no node. Keys are
those of stage 2. It landed with no entry. `package.json` needs no new reading:
stage 5 reads all of it except the three declared lists the lock tests hold
equal to the locks. The pull request filter lines `*.{yml,yaml}` and
`docker/**/*.{yml,yaml}` match the same file set. Stated limits: YAML under
`.github/` and `scripts/` and symbolic links are not read.

**Build and boot text (cinatra#5360, stage 4).** The rule
`pack-slug-in-core-build-text` reads every `Dockerfile`, `Dockerfile.*` and
`.dockerignore` at the root or under `docker/`, every `*.py` under `docker/`
(the wayflow image's tests included: its Dockerfile copies them in) and the
root `Makefile` (no folder under `docker/` skipped), whole and with comments,
for exactly the package names the two lock files pin (`@<scope>/<name>` or
`<scope>/<name>`, bounded on both sides); no syntax is interpreted. The rule
reads the two locks itself (`buildTextLockNames`): every non-empty
`packageName` as it stands, nothing filtered (not by kind suffix, not by
workspace package) and nothing added from the recorded list; it calls none of
the check's shared name helpers. Its reader throws an error naming the rule
and the lock for a missing or unparsable lock (in a full run the pack universe
reading, which runs first, already refuses such a tree). It landed with 14 entries, all in
`docker/wayflow/tests/`, each naming cinatra#4853. The gates workflow's path
filter names these files. Stated limits, not read: a bare name without its scope (62 places today),
the dev-site PHP under `docker/wordpress/` and `docker/drupal/`, shell
scripts, `.env.example`, `patches/`, SQL migration bodies, code under
`scripts/` (63 findings in 11 of 273 files, mostly the gates' own data), YAML
under `.github/` and `scripts/`, names no lock pins, and symbolic links.

### The record road for registers

Two guarded lists are registers of things allowed after a review, not floors
of faults: the system writers' manifest and the set of system extensions. A
row added to either passes in the pull request that carries it, WITH ITS
RECORD in the register's permits file, in the same change:

- `scripts/audit/system-writer-manifest.permits.json` for the manifest (a
  record per row, by file and reference; a raised count needs its record
  written or updated in the change);
- `scripts/audit/required-extensions-cover-host-imports.permits.json` for the
  set (a record per package name).

A record is `{ "list", "row", "reason", "pr" }`: the register's name, the exact
row, a reason that is a sentence (at least six words of three letters or more,
at least four of them different) and the number of the pull request. The gate
prints one NOTICE line for every addition it absorbs, naming the row, the
reason and the pull request. A row added without its record fails, and the
refusal names the permits file and the record's form. A record for a row the
register does not hold is an orphan and fails. A record is carried forward
unchanged while its row stands (an altered or deleted record with its row
still on the register fails), and it goes when its row goes. A permits file
that does not parse fails the gate on a pull request's run; an absent one
holds no records. The shared helper holds the reader and the rules once
(`parsePermits`, `checkPermits` in `scripts/audit/lib/floor-base-guard.mjs`).

The check of the agent lifecycle has the same road for one kind of count:
a count of list rows (`scripts/audit/lifecycle-content-gate.permits.json`)
grows only with its record, and only for a row that feeds a call which takes
its values from a list row. See `scripts/audit/lifecycle-content-gate.md`,
"A higher count of list rows".

The other guarded floors list tolerated faults (a raw write outside the
registry, an embedded skill, a forbidden import): they have no record road
and only shrink. The route graph's ceilings are no such floor: a raise passes
with its `absorbs` record in its own pull request, as described above.

## Pinned floors — the zero-floor end-state (cinatra#151 Stage 7 + the cinatra#172 flip)

| Gate | Pinned floor | Direction |
| --- | --- | --- |
| `core-extension-instance-coupling-ban` | **0 occurrences / 0 keys / 0 files** | PINNED EMPTY (Stage 7 flip) |
| `core-extension-import-ban` | **0 edges / 0 files** | PINNED EMPTY (Stage 3 flip, honest under the shared lexer) |
| `discovery-dispatcher-bypass-ban` | **0 files** (5 documented sanctioned readers, justified in-gate) | PINNED EMPTY (#36 flip) |
| `extension-import-ban` | **0 `@/` + 0 cross-extension + 0 sdkOnly** (allowlist EMPTY) | PINNED EMPTY (cinatra#172 flip) |
| `host-peer-value-import-ban` | **0** over all serverEntry graphs | hold at 0 |
| cover gate declarations | **extensions == systemExtensions == lock == 8** (0 hard-imported, 8 generated-required, 0 root-dep; every other extension guardedOptional/acquirable-on-demand) | equality, live-enforced |
| Root + package-level concrete connector `workspace:*` deps | **0** | hold at 0 |

The journey (for the record): the corrected epoch-2 instance-coupling
baseline started at **349 occurrences / 96 import edges**; the decoupling
phases (#27–#35) and the Plan-B lazy/guarded cutover (#7) drove it to the
166/41 flip floor (#36); the zero-floor epic (cinatra#151) emptied it —
Stage 1 nango serverEntry cutover (−15 occ, import-ban 10→0),
Stage 2 packages/llm provider adapters (−7), Stage 3 transport-DI inversion
(−4, import-ban pinned empty + shared lexer), Stage 4 packages/agents
connector edges + catalog metadata (−4, extensions floor 8 reached),
Stage 5 agent-identity decoupling (−85), Stage 6 artifact/blog/seed tail
(−20, baseline EMPTY), Stage 7 pinned the zero + the declaration equality.
`extensions` shrank 16 → 8 == `systemExtensions` along the same train
(gemini at Stage 2; openai/anthropic/drupal-mcp/wordpress-mcp at Stage 3;
crm/gmail/google-calendar at Stage 4).

The REVERSE direction (cinatra#172, stages H1–H5): `extension-import-ban`'s
`hostInternal` dimension went **16 → 12 → 8 → 4 → 0 → PINNED EMPTY** —
H1 crm ctx-port adoption + the two test re-groundings (gmail, twenty), H2 the
Drupal family (drupal-mcp service extension + the new drupal-widget-auth
service), H3 the WordPress family (wordpress-mcp connection-admin extension +
the new wordpress-content and wordpress-widget-auth services), H4 the
transport tail (new github/linkedin/youtube connection services + the
external-mcp-registry read surface), H5 the pinned-empty flip
(`crossExtension` and `sdkOnly` were already empty). All FOUR coupling
baselines are pinned empty from H5 onward.

## End-state record — how core reaches extensions now

The residual floor register is retired (nothing residual is left). The
SANCTIONED inversion-of-control paths, each with its own guard:

- **The generated manifest tree** (`GENERATED_MANIFEST_FILES`): the generator
  — driven by extension `package.json` declarations — is the ONE place
  concrete extension names appear outside `extensions/` and tests. Byte-pinned
  by the fail-closed `generate-extension-manifest.mjs --check` CI step;
  loader entries carry generator-owned `resolution` metadata
  (`required` for `cinatra.systemExtensions` members, else `guardedOptional`
  routed through the standardized degraded-result guard and proven degradable
  by the generated test). The presence-degraded build job asserts the
  regime-aware emission (system-only universe ⇒ zero guarded loaders).
- **The capability registry**: connectors/agents self-register surfaces from
  their `serverEntry` `register(ctx)` (nango-system, llm-provider-surface,
  appointment-schedules, transport
  deps, …); the host publishes per-concern `@cinatra-ai/host:*` services
  (`register-host-connector-services.ts` — names NO extension package) and
  resolves extension surfaces at call time with established fail-loud or
  degrade-to-empty semantics per consumer. The legacy
  `@cinatra-ai/host:nango-connection-storage` delegating adapter id is FULLY
  retired (Stage 3 contract removal; Stage 7 compat-shim removal — the id
  resolves to nothing; a pre-Stage-3 runtime package-store digest gets a
  capability-resolution miss at call time and must be refreshed from the
  marketplace).
- **Manifest metadata bindings**: `cinatra.fieldRenderers`, `cinatra.roles`,
  `cinatra.facadePrimitives`, `cinatra.devCliModules` — validated fail-closed
  at generation (`scripts/extensions/agent-binding-kinds.mjs` etc.), emitted
  as pure data (`agent-bindings.ts`, `artifact-floor.ts`), resolved by
  neutral host primitives (`agent-roles.ts`, `extension-roles.ts` — fail-loud
  for system-required roles, degrade for optional ones). Runtime-installed
  packages contribute renderer bindings through the installed-package
  collector (Source B); roles bind from build-time presence (documented
  limitation).
- **Presence-conditional host surfaces**: seeds
  (`scripts/seed-lib/extension-presence.mjs` — skip-with-notice, determinism
  pinned for both universes), the connectors catalog (derives
  `primitiveOverrides` from manifests), `/connectors` readiness (generated
  loader maps).

**How extensions reach host capability now (the cinatra#172 end-state — the
former "one standing non-zero floor" register entry is retired; the owner
ruled zero-floor in both directions and stages H1–H5 delivered it):** the
SANCTIONED extension→host paths, each grant- or contract-guarded:

- **`register(ctx)` host ports** (`ExtensionHostContext`,
  `packages/sdk-extensions/src/host-context.ts`): `authSession`, `jobs`,
  `nango`, `capabilities`, `mcp`, … — grant-gated by manifest
  `requestedHostPorts`.
- **Per-concern `@cinatra-ai/host:*` services** published at boot by
  `src/lib/register-host-connector-services.ts` (SDK contract types in
  `packages/sdk-extensions/src/host-connector-services-contract.ts`,
  publication asserted member-by-member by
  `src/lib/__tests__/host-connector-services-publication.test.ts`), consumed
  through each connector's `deps.ts` slot (namespaced+versioned `globalThis`
  Symbol, bound lazily and fail-loud by the serverEntry `register(ctx)`;
  SDK imports in serverEntry graphs stay type-only — held at 0 by
  `host-peer-value-import-ban`). Connectors keep STRUCTURAL local types, so
  no SDK type import is needed to compile against an older host.
- **Frozen pure-data contract ids** (queue names, config keys): inlined
  connector-local constants documented as serialization contracts (e.g. the
  `crm-pointer-repair` job name), with the host registry
  (`BACKGROUND_JOB_NAMES`, …) staying the single authority.

## Scanner correctness (historical)

The instance-coupling scanner previously stripped comments with a regex pair
that was not lexical-context aware; the shared single-pass lexer
`scripts/audit/lib/strip-comments.mjs` fixed two failure classes that hid
real references (a `/*` inside a line comment swallowing following code; a
`//` inside a string swallowing the line). The recomputed baseline after the
fix was a one-time RISE sanctioned by bumping `SCANNER_EPOCH` 1 → 2 in the
same PR. The zero-tolerance flip (#36) FROZE the epoch at 2 and retired the
growth allowance; the zero-floor flip (cinatra#151 Stage 7) pinned the empty
baseline, so the epoch survives purely as a tamper check on the committed
baseline document.

## Reproduction

```sh
# end-state (all should pass / print the pinned floors above)
node scripts/audit/core-extension-instance-coupling-ban.mjs
node scripts/audit/core-extension-import-ban.mjs
node scripts/audit/discovery-dispatcher-bypass-ban.mjs
node scripts/audit/extension-import-ban.mjs --strict-sdk-only
node scripts/audit/host-peer-value-import-ban.mjs
node scripts/audit/identity-coupling-gate.mjs                   # identity-surface dangerous-class guard (stateless)
node scripts/audit/required-extensions-cover-host-imports.mjs   # 8 == 8 == 8
node scripts/extensions/generate-extension-manifest.mjs --check # fail-closed integrity of the exempt generated tree

# with the CI monotonic base-ref tamper checks
CORE_EXT_INSTANCE_BAN_BASE=origin/main node scripts/audit/core-extension-instance-coupling-ban.mjs
CORE_EXT_BAN_BASE=origin/main node scripts/audit/core-extension-import-ban.mjs
DISCOVERY_BYPASS_BASE=origin/main node scripts/audit/discovery-dispatcher-bypass-ban.mjs
IMPORT_BAN_BASE=origin/main node scripts/audit/extension-import-ban.mjs --strict-sdk-only
REQUIRED_EXTENSIONS_COVER_BASE=origin/main node scripts/audit/required-extensions-cover-host-imports.mjs

# the floors compared with the base branch (cinatra#3832; on a pull request's
# run GITHUB_BASE_REF=main names the base without these variables)
SELF_RENDERING_BORDER_BASE=origin/main node scripts/extensions/self-rendering-extensions-border-gate.mjs
EXTENSION_FS_IMPORT_BAN_BASE=origin/main node scripts/audit/extension-fs-import-ban.mjs
CI_PINNED_TESTS_BASE=origin/main node scripts/audit/ci-pinned-tests-exist.mjs
ORG_ARCHIVE_BYPASS_BASE=origin/main node scripts/audit/org-archive-bypass-scan.mjs
ROUTE_GRAPH_RATCHET_BASE=origin/main node scripts/audit/route-graph-ratchet.mjs
CORE_PACK_PIN_BASE=origin/main node scripts/audit/core-pack-pin-gate.mjs
CORE_PACK_TREE_BASE=origin/main node scripts/audit/core-pack-tree-gate.mjs

# regenerating a pinned-empty baseline REFUSES non-empty output
node scripts/audit/core-extension-instance-coupling-ban.mjs --write-baseline
node scripts/audit/core-extension-import-ban.mjs --write-baseline
node scripts/audit/extension-import-ban.mjs --write-baseline
```

The extension source tree must be cloned back first
(`node scripts/ci/sync-dev-extensions.mjs`) or the gates fail closed.
