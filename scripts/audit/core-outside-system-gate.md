# Core talks to no outside system itself

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

Three rules apply.

- The dependency rule keeps vendor SDKs out of core.
- The host rule (`fixed-outside-host-in-call`, stage 3) prevents writing a fixed outside URL
  into a network call.
- The address rule (`connected-address-path`) keeps connected systems' paths in their connectors.

## The dependency rule

Talking to an outside system is connector work. Core may depend only on the packages that
its committed allow list holds. Everything else fails. The check uses no list of vendors or
words. It lists what core MAY depend on, so it holds for any vendor and any extension.

The vendor SDKs that are on main when the check lands are recorded once. Each record names
its manifest and the issue that removes it. The record can only shrink.

## Data files

| File | Holds |
|---|---|
| `core-outside-system-gate.allow.json` | `dependencies`: a package mapped to a category. Each category is named and explained in `categories`. `first-party-endpoint-files` maps a file to its reason for the host and address rules. |
| `core-outside-system-gate.recorded.json` | `dependencies` holds `{ name, manifest, issue }`. `fixed-outside-host-in-call` holds `{ file, name, issue }`. `fixed-outside-host-in-call-stage` names the host rule stage (`HOST_RULE_STAGE`, now 3). `connected-address-path` holds `{ file, name, path, issue }`. |

The recorded dependencies today:

| Package | Manifest | Issue |
|---|---|---|
| `@nangohq/frontend` | `packages/sdk-ui/package.json` | cinatra#5067 |
| `octokit` | `packages/skills/package.json` | cinatra#5069 |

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

## Connected system addresses (`connected-address-path`)

The TypeScript reader shares the host rule's file walk and skips `"use client"`.
It prints the derived field names and fails if it finds none. It reads string
properties ending in `Url`, `Uri` or `Origin` with a nonempty prefix on interfaces
and type aliases containing `Instance`, `Connection` or `Server` and ending in
`Row`, `Record` or `State`. It also reads similarly named text columns in table
calls whose literal table name contains instance, connection or server.

A saved address is an identifier with a derived name or a property read
such as `x.f`, `x?.f` or `x["f"]` with that name. It can have a chain of
`replace`, `replaceAll`, `trim` or `trimEnd` calls. The reader strips
parentheses, `as`, `satisfies`, type assertions and non-null assertions.
It never follows a value through an assignment, parameter, return, other
call, list, object, `??`, `||` or parsed URL. It skips pathname and origin
comparisons. A connector can declare paths in its own `package.json`.

1. A template starts with a saved address in its first substitution.
   The path after it starts with `/`.
2. A `+` chain starts with a saved address. Strings or templates supply
   a path starting with `/`. The reader flattens the chain and its templates
   through parentheses. It reports the whole join once.
3. In `new URL(path, address)`, the second argument is a saved address.
   The first is a string literal or template. Both `kites/view` and
   `./kites/view` become `/kites/view`. A scheme or a leading `//`, `?`,
   `#` or `..` rules it out.
4. A const object can hold literal absolute paths of at least two segments.
   The key must be `path` or end in `Path`. Any key counts if every string
   literal in that object is such a path. One string suffices. Each nested
   object gets its own check. The reader decides the shape before it drops
   individual paths that core serves.

The first segment of a path is literal; `address + "/" + id` names no
path. Queries and fragments drop out. After a slash, an expression stands for
one segment (`${}`). Otherwise reading stops at the expression and keeps
the text so far. The rule skips `first-party-endpoint-files` and paths
served by `src/app` pages and routes, including client pages. Route groups
and parallel slots drop out. A placeholder matches only a dynamic segment.
`[x]` matches one segment. `[...x]` takes the rest. `[[...x]]` also
allows an empty rest.

Each record holds `{ file, name, path, issue }`. The file, enclosing function
or table name, and path form the key. Repeated matches share a key.
New findings and stale records both fail.

Here `kiteUrl` is derived and core serves `/api/a2a`.

| Form | Refused | Accepted |
|---|---|---|
| Identifier | `kiteUrl + "/kites/view"` | `root + "/kites/view"` |
| Property | `row.kiteUrl + "/kites/view"` | `row.root + "/kites/view"` |
| Optional property | `row?.kiteUrl + "/kites/view"` | `row?.root + "/kites/view"` |
| Element | `row["kiteUrl"] + "/kites/view"` | `row["root"] + "/kites/view"` |
| replace | `kiteUrl.replace("x", "") + "/kites/view"` | `root.replace("x", "") + "/kites/view"` |
| trim | `row.kiteUrl.trim() + "/kites/view"` | `row.root.trim() + "/kites/view"` |
| Chained methods | `kiteUrl.trimEnd().replaceAll("x", "") + "/kites/view"` | `root.trimEnd().replaceAll("x", "") + "/kites/view"` |
| Template | `` `${kiteUrl}/kites/view?x=3` `` | `` `${kiteUrl}/api/a2a` `` |
| Addition | `(row.kiteUrl + "/kites") + ("/" + "view#top")` | `row.kiteUrl + "/api/" + "a2a"` |
| URL with slash | `new URL("/kites/view", row.kiteUrl)` | `new URL("/kites/view", root)` |
| Relative URL | `new URL("kites/view", row.kiteUrl)` | `new URL("https://kite.example/kites/view", kiteUrl)` |
| Dot-relative URL | `` new URL(`./kites/view`, kiteUrl) `` | `new URL("../kites/view", kiteUrl)` |
| Path key | `const routes = { path: "/kites/view", label: "open" }` | `const routes = { path: "/kites" }` |
| Nested Path suffix | `const routes = { kite: { viewPath: "/kites/view", label: "open" } } as const` | `const routes = { kite: { viewPath: "/api/a2a" } }` |
| Only paths | `const routes = { home: "/kites/view" }` | `const routes = { home: "/api/a2a" }` |

### Next stage

Follow values through local variables, parameters and helper returns.
Take lists apart. Read comparisons with a saved address's pathname and
link URLs by compared origins. Recognize a parsed URL's origin as a base.
Cover model provider clients' `baseUrl` and renamed values across files.

These paths remain in core. This stage no longer finds them.

| File | Function | Path |
|---|---|---|
| `src/lib/assistant-remote-target.ts` | `buildRemoteChatHref` | `/wp-admin/` |
| `src/lib/blog/wordpress.ts` | `buildWordPressAdminEditUrl` | `/wp-admin/post.php` |
| `src/lib/connector-instance-server-enrollment.ts` | `reduceManualRouteInput` | `/wp-json/` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/index.php` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/wp-json` |
| `src/lib/external-mcp-registry.ts` | `normalizeTwentyInstanceUrl` | `/mcp` |
| `src/lib/external-mcp-registry.ts` | `probeTwentyKey` | `/rest/companies` |
| `src/lib/wordpress-mcp-connection.ts` | `resolveWordPressMcpEndpoint` | `/wp-json` |
| `src/lib/wordpress-mcp-connection.ts` | `resolveWordPressMcpFallbackEndpoint` | `/index.php` |

## Base guard

All three recorded lists only shrink against the base branch. A new recorded entry fails.

The guard is `scripts/audit/lib/floor-base-guard.mjs`, the same guard as the other floors.
It finds the base in this order:

1. `CORE_OUTSIDE_SYSTEM_BASE`;
2. else the pull request's base branch. If the checkout does not have it, the guard fetches
   it one commit deep;
3. else (a push, a merge group or a local run) there is no base, and nothing is compared.

Special cases:

- A base without `connected-address-path` allows its initial entries. The
  head must always have that array, even when empty.

- If the base holds neither the script nor the list, this is the change that introduces
  the check, and nothing is compared.
- If the base holds the script but not the list, or the list cannot be read, the check fails
  closed.
- If the base's recorded list has no `fixed-outside-host-in-call` key, this is the change
  that introduces the host rule, and those entries are not compared. The key is required on
  the head, so once on main it cannot be dropped.
- If the base's recorded list names a lower host rule stage than the head
  (`fixed-outside-host-in-call-stage`; a list without the key is stage 1), this is the
  change that introduces the head's stage: the reader reads more places and its findings
  are seeded, so the host entries are not compared on that run. The head's stage must equal
  `HOST_RULE_STAGE` in the script, so raising it is a change to the reader that the review
  sees. Stated limit: an unrelated entry added in the same change is not refused by the
  guard; the review of that change sees it.

The allow list is not guarded against the base. A dependency of core's own, or an endpoint
file, is added in the pull request that needs it, and the reviewer sees it there.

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
node scripts/audit/core-outside-system-gate.mjs --census   # dependencies, hosts, derived fields and paths
```

Tests:

- `scripts/audit/__tests__/core-outside-system-gate.test.mjs` covers the rule on fixture
  trees, plus one run over the real tree.
- `scripts/audit/__tests__/core-outside-system-gate-base.test.mjs` covers the base guard in
  git fixtures.

Both run in CI through the root Vitest include `scripts/audit/__tests__/**/*.test.{ts,mjs}`
(`vitest.config.ts`). The step "Root Vitest suite (wholesale — gate of record)"
(`pnpm test:root`) runs that include, in the job `perpetual-core` of
`.github/workflows/build-image.yml`. That job checks out with `fetch-depth: 0`, so on a pull
request `origin/<base>` is there for the base guard.
