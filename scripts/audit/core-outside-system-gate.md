# Core talks to no outside system itself

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

The check applies four rules.

- Core depends on no vendor SDK.
- Core network calls take no fixed outside URL (`fixed-outside-host-in-call`, stage 3).
- Repository scripts take no fixed outside URL in a network call (`fixed-outside-host-in-script`).
- Install commands start no downloads (`network-call-in-install-command`).

## The dependency rule

Talking to an outside system is connector work. Core may depend only on the packages that
its committed allow list holds. Everything else fails. The check uses no list of vendors or
words. It lists what core MAY depend on, so it holds for any vendor and any extension.

The vendor SDKs that are on main when the check lands are recorded once. Each record names
its manifest and the issue that removes it. The record can only shrink.

## Data files

| File | Holds |
|---|---|
| `core-outside-system-gate.allow.json` | `dependencies` maps packages to categories explained in `categories`. `first-party-endpoint-files` maps core endpoint files to reasons. `project-tooling-calls` lists `{ file, name, reason }` for scripts. |
| `core-outside-system-gate.recorded.json` | `dependencies` lists `{ name, manifest, issue }`. Both `fixed-outside-host-in-call` and `fixed-outside-host-in-script` list `{ file, name, issue }`. `fixed-outside-host-in-call-stage` is 3. `network-call-in-install-command` lists `{ manifest, command, name, issue }`. |

The recorded dependencies today:

| Package | Manifest | Issue |
|---|---|---|
| `@nangohq/frontend` | `packages/sdk-ui/package.json` | cinatra#5067 |

## What the dependency rule reads

- **Files.** The root `package.json` and every `packages/<name>/package.json`.
- **Positions.** The keys of `dependencies`. A workspace package is named by its package name
  there, with the value `workspace:*`. It is judged like any other name and is on the allow
  list with the category `workspace`.
- **Judgment.**
  - A dependency that is not allowed and not recorded for its manifest fails.
  - A recorded dependency that is no longer in its manifest fails (remove its entry).
  - An allowed dependency that no manifest declares fails (remove it from the allow list).
  - A data file that does not parse, is missing, or is malformed (a category that is not
    named, a recorded entry without name, manifest or issue, an entry recorded twice, an
    entry that is both recorded and allowed) fails.

## The host rule: `fixed-outside-host-in-call` (stage 3)

Talking to an outside system is connector work, so a network call in core takes no fixed
outside URL. The check names no host and holds no list of vendors or words. A URL is
outside when it is an absolute `http://` or `https://` URL whose host

- contains a dot (a host without a dot is a service name of the deployment and passes), and
- is not loopback (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`) and not a literal private
  IPv4 address (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`).

### What the host rule reads

The check parses each file with the TypeScript parser (the `typescript` package); it does
not match the source text with regular expressions.

- **Files.** `.ts`, `.tsx`, `.mts`, `.js` and `.mjs` under `src/**` and `packages/*/src/**`.
  Not read: test files, `__tests__`, `__mocks__`, `__fixtures__`, `__stubs__`, `test(s)`,
  `mock(s)` and `fixture(s)` folders, declarations, `src/lib/generated/**`, and a file whose
  first statement is the `"use client"` directive (browser code). Since stage 3, a route,
  page or other framework entry file under `src/app` (`route`, `page`, `layout`, `template`,
  `loading`, `error`, `global-error`, `not-found`, `default`, as `.ts`, `.tsx`, `.js` or
  `.jsx`) is read whatever its folder is called (`dist` included); only a `__tests__`,
  `__fixtures__`, `__mocks__` or `__stubs__` folder leaves it out
  (`scripts/audit/lib/app-entry-file.mjs`, shared with the other border checks; cinatra#5363).
- **Call positions.**
  - the first argument of `fetch` or `globalThis.fetch`, or of a same-file alias:
    `const x = fetch` / `const x = a ?? fetch`, the same with `globalThis.fetch`, and
    (stage 2) a parameter or destructured field whose default is the global fetch
    (`{ fetchImpl = globalThis.fetch } = {}`, `fetchImpl: typeof fetch = fetch`). An alias is
    matched by its name in the file;
  - the first argument of `https.request`, `https.get`, `http.request`, `http.get`;
  - the argument of the `new URL(...)` that is the direct argument of
    `new StreamableHTTPClientTransport(...)`;
  - one wrapper hop: a function declared in core that passes its first parameter straight
    into one of the calls above (for example `fetchWithTimeout`, or, since stage 2, a
    download helper that calls its injected `fetchImpl` whose default is the global fetch).
    Its call sites are call positions too, matched by the declared or imported name.
- **URL forms.**
  - a string literal;
  - a template whose head (the text before the first substitution) holds the scheme and
    the whole host;
  - a template that starts with a substitution of a name that resolves to one of these
    forms;
  - a name bound to a `const` in the same file;
  - a name imported (by a relative or `@/` path) from another core file where it is an
    exported `const` with a string literal (one hop);
  - the default of a parameter or of a destructured field, when the call uses that name;
    also a constructor parameter property read as `this.x`.
- **Judgment.** One recorded entry per file and name: the name of the const that holds the
  URL, else the name of the enclosing function. A finding without an entry fails. An entry
  without a finding fails (remove it).

### The product's own services: exempt by file

The instance's own marketplace and registry are part of the product, not an outside vendor
system. The check does not list their hosts: a host list in core would be exactly the
per-vendor data the border rules exclude. It exempts them by place instead. A URL held by a
const declared in a file of `first-party-endpoint-files` (on the allow list) is not a
finding. Today:

| File | Reason | Constant |
|---|---|---|
| `src/app/configuration/network/constants.ts` | the product's own registry endpoint | `REMOTE_REGISTRY_URL` |
| the marketplace client's `src/http-client.ts` (full path in the allow file, key `first-party-endpoint-files`) | the product's own marketplace endpoint | `MARKETPLACE_BASE_URL` (returned by a function today, so no call position reads it yet) |

An endpoint file that does not exist fails. Adding a file is a reviewed change.

### The recorded findings today

| File | Name | Issue |
|---|---|---|
| `packages/llm/src/tools/anthropic-custom-skills-client.ts` | `ANTHROPIC_API_BASE` (five calls) | cinatra#5117 |
| `packages/metric-cost-api/src/litellm-sync.ts` | `LITELLM_PRICES_URL` | cinatra#5066 |
| `src/app/configuration/mcp/llm-access/test/route.ts` | `endpoint` (the key check of one LLM vendor; stage 3) | cinatra#5114 |

### Next stage / stated limits of the host rule

- a template whose head ends right at the host, with no slash after it (no such call on
  main when stage 2 landed);
- `fetch(new URL("https://..."))` (on main only with relative paths when stage 2 landed);
- a named import of `request` or `get` from `node:http(s)`;
- a wrapper imported under another name; a wrapper that wraps its parameter before the
  call;
- a URL returned by a function (the archive address built by the skill store's GitHub
  client, cinatra#5069);
- a recorded constant pointed at another host keeps its entry;
- a URL in a config object, or an environment default, read elsewhere;
- a host an SDK defaults to (the dependency rule's job);
- child-process arguments;
- browser code (`"use client"` files);
- calls through a wrapper more than one hop away, or through other client libraries;
- a const re-exported, or imported by a package name;
- deliberate evasion.

## Repository scripts (`fixed-outside-host-in-script`, stage 1)

The check reads `.mjs`, `.cjs`, `.js`, `.ts` and `.mts` files under `scripts/`.
It excludes `.d.ts` and the test, fixture, mock and stub paths listed for the host rule.
Both rules use Git's file list in a checkout and walk the file system elsewhere.
They share the same call positions, URL forms and definition of an outside host.
Scripts can import URL constants from scripts or core. Each rule finds wrappers
only in its own files. A URL held by a const of a `first-party-endpoint-files` file passes
here too.

The script rule matches each call by file and name, using the URL constant or
the enclosing function (`(module)` at top level). A fixed outside URL fails
unless the call is recorded or allowed. Take the address from the caller.

### Allowed project tooling calls

`project-tooling-calls` covers the project's own CI work with the code host API.
Each entry needs a reason and a matching finding. Duplicate entries and calls
that are both allowed and recorded fail. These entries apply only to the script rule.

| File | Name | Purpose |
|---|---|---|
| `scripts/ci/extension-pin-divergence-report.mjs` | `GITHUB_API` | Check pinned revisions against the main branch |
| `scripts/ci/lib/design-pin.mjs` | `DESIGN_SOURCE_API` | Read the pinned design source |

## Install commands (`network-call-in-install-command`, stage 1)

In the root and each `packages/<name>/package.json`, the check starts at
`preinstall`, `install`, `postinstall` and `prepare` in `scripts`.
It splits commands at unquoted `&&`, `||`, `;`, `|` and `&`, respects single and
double quotes, and skips leading assignments and `cross-env` with its assignments.
It follows `pnpm run`, `npm run`, `yarn run` and the short `pnpm` and `yarn` forms
within that manifest, visiting each script once per lifecycle command.

- Direct downloads are `curl`, `wget`, `git clone`, `git fetch`, `git pull`,
  `pnpm dlx` and `yarn dlx`.
- For `node` and `tsx`, the reader takes the first file argument after options
  and their values. Inline evaluation and print commands have no file.
  It resolves paths from the manifest folder and tries `.mjs`, `.cjs`, `.js`
  and `.ts` in order for a missing extension. Only existing files inside
  the repository are read.
- In the started file, every host-rule call position counts, including aliases
  and one wrapper hop. The address can be local, relative or unknown.
  Imported files supply wrapper declarations only.

Each finding names the manifest, lifecycle key and direct download command or
repository-relative file. The report lists the call lines together for each file.
Move downloads to an explicit command. An unrecorded finding fails.

### Recorded script and install findings

| Rule | File or command | Name | Issue |
|---|---|---|---|
| Script | `scripts/vendor-anthropic-skills.mjs` | `url` | cinatra#5320 |
| Install | `package.json` → `postinstall` | `scripts/vendor-anthropic-skills.mjs` | cinatra#5320 |

Both rules require a live finding for every recorded entry. Remove an entry
when its finding goes away.

### Next stages

- Shell scripts under `scripts/`.
- Network calls in files imported by an install script.
- `npx` and package-manager installs in lifecycle commands.
- Environment defaults such as `a ?? "https://api.example.com/v1/items"` in both URL rules.

## Base guard

All four recorded lists only shrink against the base branch. A new recorded entry fails.

The guard is `scripts/audit/lib/floor-base-guard.mjs`, the same guard as the other floors.
It finds the base in this order:

1. `CORE_OUTSIDE_SYSTEM_BASE`;
2. else, on a merge group, the commit the group is built on, from the event file;
3. else the pull request's base branch;
4. else (a push or a local run) there is no base, and nothing is compared.

If the checkout does not have the base of 2 or 3, the guard fetches it one commit deep.

Special cases:

- If the base holds neither the script nor the list, this is the change that introduces
  the check, and nothing is compared.
- If the base holds the script but not the list, or the list cannot be read, the check fails
  closed.
- If the base's recorded list has no `fixed-outside-host-in-call` key, this is the change
  that introduces the host rule, and those entries are not compared. The key is required on
  the head, so once on main it cannot be dropped.
- The head must have arrays for both new rules. If the base lacks either key,
  the guard reports that rule's introduction and skips comparing just that list
  on this run. Each rule has its own message.
- If the base's recorded list names a lower host rule stage than the head
  (`fixed-outside-host-in-call-stage`; a list without the key is stage 1), this is the
  change that introduces the head's stage: the reader reads more places and its findings
  are seeded, so the host entries are not compared on that run. The head's stage must equal
  `HOST_RULE_STAGE` in the script, so raising it is a change to the reader that the review
  sees. Stated limit: an unrelated entry added in the same change is not refused by the
  guard; the review of that change sees it.

The base guard excludes the allow list. Review dependencies, endpoint files and
project tooling calls in the pull request that adds them.

## What the dependency rule does not read (stated limits)

- Dev, peer and optional dependencies, and every other manifest field. No core manifest lists
  a vendor SDK under `peerDependencies` or `optionalDependencies` today. Reading those fields
  is a next stage.
- An alias (`"name": "npm:other@1"`) or a `git:`, `file:` or URL value. The check judges the
  key, which is the name the code imports. The package behind an alias is not read.
- What a dependency pulls in transitively (the lockfile).
- Manifests other than the root and `packages/<name>/package.json`. The extension packages
  under `extensions/` are held by the extension gates.
- Deliberate evasion.

## Running it

```sh
node scripts/audit/core-outside-system-gate.mjs            # the check over this tree
node scripts/audit/core-outside-system-gate.mjs --root DIR # the check over another tree
node scripts/audit/core-outside-system-gate.mjs --census   # all four rules, with allowed tooling calls marked
```

Tests:

- `scripts/audit/__tests__/core-outside-system-gate.test.mjs` covers all four rules on fixture
  trees, plus one run over the real tree.
- `scripts/audit/__tests__/core-outside-system-gate-base.test.mjs` covers the base guard in
  git fixtures.
- `scripts/audit/__tests__/install-commands.test.mjs` covers command parsing and script references.

All three run in CI through the root Vitest include `scripts/audit/__tests__/**/*.test.{ts,mjs}`
(`vitest.config.ts`). The step "Root Vitest suite (wholesale — gate of record)"
(`pnpm test:root`) runs that include, in the job `perpetual-core` of
`.github/workflows/build-image.yml`. That job checks out with `fetch-depth: 0`, so on a pull
request `origin/<base>` is there for the base guard.
