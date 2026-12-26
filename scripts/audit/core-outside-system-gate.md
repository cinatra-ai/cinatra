# Core talks to no outside system itself

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

The check applies four rules.

- Core depends on no vendor SDK.
- Core network calls take no fixed outside URL (`fixed-outside-host-in-call`, stage 3).
- Repository scripts take no fixed outside URL in a network call (`fixed-outside-host-in-script`).
- Core install scripts match reviewed text (`install-script-text`).

## The dependency rule

Talking to an outside system is connector work. Core may depend only on the packages that
its committed allow list holds. Everything else fails. The check uses no list of vendors or
words. It lists what core MAY depend on, so it holds for any vendor and any extension.

The vendor SDKs that are on main when the check lands are recorded once. Each record names
its manifest and the issue that removes it. The record can only shrink.

## Data files

| File | Holds |
|---|---|
| `core-outside-system-gate.allow.json` | `dependencies` maps packages to categories explained in `categories`. `first-party-endpoint-files` maps core endpoint files to reasons. `project-tooling-calls` lists `{ file, name, reason }` for scripts. `install-scripts` lists `{ manifest, script, text, starts, reason }`. |
| `core-outside-system-gate.recorded.json` | `dependencies` lists `{ name, manifest, issue }`. Both `fixed-outside-host-in-call` and `fixed-outside-host-in-script` list `{ file, name, issue }`. `fixed-outside-host-in-call-stage` is 3. |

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

- contains a dot and does not end in one (a host without a dot is a service name of the deployment and passes), and
- is not loopback (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`) and not a literal private
  IPv4 address (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`).

### Files read by the two URL rules

Both rules parse source files with the TypeScript parser. In a checkout they use
tracked and untracked non-ignored files that still exist. Elsewhere they walk
the file system, skipping `node_modules`, `.next` and `dist` except for the
app entries under `dist` described below.

- **Core.** `.ts`, `.tsx`, `.mts`, `.js` and `.mjs` under `src/**` and `packages/*/src/**`.
  Not read: test files, `__tests__`, `__mocks__`, `__fixtures__`, `__stubs__`, `test(s)`,
  `mock(s)` and `fixture(s)` folders, declarations, `src/lib/generated/**`, and a file whose
  first statement is the `"use client"` directive (browser code). Since stage 3, a route,
  page or other framework entry file under `src/app` (`route`, `page`, `layout`, `template`,
  `loading`, `error`, `global-error`, `not-found`, `default`, as `.ts`, `.tsx`, `.js` or
  `.jsx`) is read whatever its folder is called (`dist` included); only a `__tests__`,
  `__fixtures__`, `__mocks__` or `__stubs__` folder leaves it out
  (`scripts/audit/lib/app-entry-file.mjs`, shared with the other border checks; cinatra#5363).
- **Scripts.** `.mjs`, `.cjs`, `.js`, `.ts` and `.mts` under `scripts/`. Skip declarations,
  the same test, mock, fixture and stub paths, and also `stub` and `stubs` folders.
  Both rules treat `.test` and `.spec` before the extension as test files.
- **Imports.** Core resolves imports in core. Scripts resolve imports in scripts or
  core. Both follow relative paths and `@/` (under `src/`) to the declaring file.
  Core skips `"use client"` files for calls and wrappers. The script rule has no such filter.

### Call positions

The tables cover both rules before exemptions and recorded entries. In the examples
`OUT` means `const OUT = "https://api.example.com"` and `input` is a caller's URL.
Each row reads the first argument. Fetch aliases match by name within their file.

| Position | Refused | Accepted |
|---|---|---|
| Global fetch | `fetch(OUT)` | `fetch(input)` |
| Qualified fetch | `globalThis.fetch(OUT)` | `globalThis.fetch(input)` |
| Const alias of either fetch | `const f = fetch; f(OUT)` | `const f = fetch; f(input)` |
| Const fallback with `??` or `\|\|` | `const f = x ?? globalThis.fetch; f(OUT)` | `const f = x ?? fetch; f(input)` |
| Parameter default | `(f = fetch) => f(OUT)` | `(f = fetch) => f(input)` |
| Destructured default | `({f = fetch}) => f(OUT)` | `({f = fetch}) => f(input)` |
| `http` or `https` request | `https.request(OUT)` | `http.request(input)` |
| `http` or `https` get | `http.get(OUT)` | `https.get(input)` |
| URL directly inside the transport | `new StreamableHTTPClientTransport(new URL(OUT))` | `new StreamableHTTPClientTransport(new URL(input))` |
| One wrapper call | `read(OUT)` | `read(input)` |

### Wrapper forms

The reader looks up the called identifier at the call site. The bound function
must pass its first parameter directly to a position above other than a wrapper.
For import rows, the first column shows the declaring file. Each example imports
from that file (`"./a"`). Local export lists use `const inner = u => fetch(u)`
or the same declaration named `read`.

| Declaration or export | Refused | Accepted |
|---|---|---|
| Local function | `function read(u){fetch(u)} read(OUT)` | `function read(u){fetch(u)} read(input)` |
| Local const arrow | `const read = u => fetch(u); read(OUT)` | `const read = u => fetch(u); read(input)` |
| Local const function expression | `const read = function(u){fetch(u)}; read(OUT)` | `const read = function(u){fetch(u)}; read(input)` |
| `export function read(u){fetch(u)}` | `import {read} from "./a"; read(OUT)` | `import {read} from "./a"; read(input)` |
| `export const read = u => fetch(u)` or function expression | `import {read as load} from "./a"; load(OUT)` | `import {read as load} from "./a"; load(input)` |
| `export {read}` | `import {read} from "./a"; read(OUT)` | `import {read} from "./a"; read(input)` |
| `export {inner as read}` | `import {read} from "./a"; read(OUT)` | `import {read} from "./a"; read(input)` |
| `export default function read(u){fetch(u)}` (name optional) | `import load from "./a"; load(OUT)` | `import load from "./a"; load(input)` |
| `export default u => fetch(u)` or function expression | `import load from "./a"; load(OUT)` | `import load from "./a"; load(input)` |
| `export default inner` | `import load from "./a"; load(OUT)` | `import load from "./a"; load(input)` |
| `export {inner as default}` | `import load from "./a"; load(OUT)` | `import load from "./a"; load(input)` |

### URL forms

The reader strips parentheses, type assertions, `satisfies` and non-null assertions.
It follows up to six recursive steps through local values, defaults and templates.
For a template head the host must end before the substitution, marked by a path,
query, fragment or port separator.

| Form | Refused | Accepted |
|---|---|---|
| String | `fetch("https://api.example.com")` | `fetch("/items")` |
| Template without substitutions | `` fetch(`https://api.example.com`) `` | `` fetch(`/items`) `` |
| Template head | `` fetch(`https://api.example.com/${id}`) `` | `` fetch(`/items/${id}`) `` |
| Leading identifier or `this.x` | `` fetch(`${OUT}/items`) `` | `` fetch(`${input}/items`) `` |
| Local const | `const u = OUT; fetch(u)` | `const u = input; fetch(u)` |
| Named import of a directly exported literal const (string or plain template) | `import {OUT as u} from "./a"; fetch(u)` | `import {PATH as u} from "./a"; fetch(u)` with `export const PATH = "/items"` |
| Parameter default | `(u = OUT) => fetch(u)` | `(u = "/") => fetch(u)` |
| Destructured default | `({u = OUT}) => fetch(u)` | `({u = "/"}) => fetch(u)` |
| Constructor parameter property in a class | `constructor(private u = OUT){fetch(this.u)}` | `constructor(private u = "/"){fetch(this.u)}` |

### Binding places

Lookup starts at the use and stops at the nearest binding. In the last three
rows an outer `const u = OUT` is in scope. Loop and catch variables supply no URL.

| Place | Refused | Accepted |
|---|---|---|
| Source file | `const u = OUT; fetch(u)` | `const u = input; fetch(u)` |
| Block | `{const u = OUT; fetch(u)}` | `{const u = input; fetch(u)}` |
| Module block | `namespace A {const u = OUT; fetch(u)}` | `namespace A {const u = input; fetch(u)}` |
| All clauses of one switch | `switch(n){case 1: const u = OUT; default: fetch(u)}` | `switch(n){case 1: const u = input; default: fetch(u)}` |
| For initializer | `for(const u = OUT; ok;) fetch(u)` | `for(const u = input; ok;) fetch(u)` |
| Function parameter | `function f(u = OUT){fetch(u)}` | `function f(u){fetch(u)}` |
| Object or array binding in a const or parameter | `const [u = OUT] = xs; fetch(u)` | `const [u] = xs; fetch(u)` |
| For of | `for(const x of xs) fetch(u)` | `for(const u of xs) fetch(u)` |
| For in | `for(const x in xs) fetch(u)` | `for(const u in xs) fetch(u)` |
| Catch | `try {} catch(x){fetch(u)}` | `try {} catch(u){fetch(u)}` |

A finding uses the call file and the URL constant's name, otherwise the enclosing
function or `(module)`. A missing or stale host record fails.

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

### Limits of both URL rules

Everything outside the lists above is not read. The main cases are:

- a template whose head ends right at the host, with nothing after it;
- `fetch(new URL("https://..."))`, and a named import of `request` or `get` from `node:http(s)`;
- a wrapper or URL constant that is re-exported from another file, or imported by a package
  name, by `require` or as a namespace;
- a wrapper bound with `let` or `var`, or one that changes its parameter before the call;
- a call through more than one wrapper, or through another client library;
- a URL returned by a function (the archive address built by the skill store's GitHub
  client, cinatra#5069), or held in a configuration object;
- a host an SDK defaults to (the dependency rule's job), and child-process arguments;
- browser code (`"use client"` files, core rule only);
- a recorded constant that is pointed at another host keeps its entry;
- deliberate evasion.

Next stage: shell scripts under `scripts/`; environment defaults for URLs.

## Repository scripts (`fixed-outside-host-in-script`, stage 1)

The shared file list and examples above apply. The endpoint file exemption applies here too.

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

The recorded script call is `url` in `scripts/vendor-anthropic-skills.mjs`
(cinatra#5320). Remove the entry when the call goes away.

## Install scripts (`install-script-text`)

The check reads the [scripts pnpm runs on install](https://pnpm.io/scripts#lifecycle-scripts)
from the `scripts` field.

- In the root `package.json` and every `packages/<name>/package.json` it reads
  `preinstall`, `install`, `postinstall`, `preprepare`, `prepare` and `postprepare`.
- In the root `package.json` alone it also reads `pnpm:devPreinstall`.

Each manifest and script name needs one entry in `install-scripts` in the allow file.
The exact recorded `postinstall` text passes. Adding one space fails.
The failure prints a JSON entry with empty `starts` and `reason` fields.
Remove or update the entry when a script disappears or changes.

A reviewer judges what the command does, gives a one-line reason and lists each
file under `scripts/` that it starts in `starts`. Use repository-relative paths
or an empty array if there are none. The check compares strings and takes
`starts` from the entry. It does not interpret commands. Each listed file must
exist and fall within the script scan. The script rule reports only fixed outside
URLs in the call positions above, so a started script that builds its address at run
time is not reported. The install rule skips scripts of extension
packages and dependencies, and skips `.pnpmfile.cjs`.

### Next stage

- Shell scripts under `scripts/`.
- Environment defaults for URLs in both URL rules.

## Base guard

All three recorded lists only shrink against the base branch. A new recorded entry fails.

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
- The same rule applies independently to `fixed-outside-host-in-script`.
- If the base's recorded list names a lower host rule stage than the head
  (`fixed-outside-host-in-call-stage`; a list without the key is stage 1), this is the
  change that introduces the head's stage: the reader reads more places and its findings
  are seeded, so the host entries are not compared on that run. The head's stage must equal
  `HOST_RULE_STAGE` in the script, so raising it is a change to the reader that the review
  sees. Stated limit: an unrelated entry added in the same change is not refused by the
  guard; the review of that change sees it.

The base guard excludes the allow list. Review dependencies, endpoint files and
project tooling calls and install scripts in the pull request that adds them.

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

Both run in CI through the root Vitest include `scripts/audit/__tests__/**/*.test.{ts,mjs}`
(`vitest.config.ts`). The step "Root Vitest suite (wholesale — gate of record)"
(`pnpm test:root`) runs that include, in the job `perpetual-core` of
`.github/workflows/build-image.yml`. That job checks out with `fetch-depth: 0`, so on a pull
request `origin/<base>` is there for the base guard.
