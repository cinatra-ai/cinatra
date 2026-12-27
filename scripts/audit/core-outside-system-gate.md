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
| `core-outside-system-gate.recorded.json` | `dependencies` holds `{ name, manifest, issue }`. `fixed-outside-host-in-call` holds `{ file, name, issue }`. `fixed-outside-host-in-call-stage` names the host rule stage (`HOST_RULE_STAGE`, now 3). `connected-address-path` holds `{ file, name, path, issue }`. `connected-address-path-stage` names the path rule stage (`PATH_RULE_STAGE`, now 2). |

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
  leading sequence of string-literal expression statements includes `"use client"`.
  Since stage 3, a route,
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

The rule scans host files except client files and first-party endpoint files.
Text is a string literal or a template without substitutions.
An identifier or property named `instanceUrl`, `serverUrl` or `siteUrl` always
counts as an address, however declared. Calling `replace`, `replaceAll`, `trim`
or `trimEnd` on an address keeps it an address. Property and method reads use
dot notation or brackets containing text.

Stage 2 also follows these values in the same file. It reads no types.

- A helper call counts if its first argument is an address and its function
  or method name starts with `trim`, `strip`, `normalize`, `normalise`,
  `canonicalize`, `canonicalise`, `parse` or `resolve`, or is exactly `String`.
- `new URL(address)` counts with one argument and the identifier `URL`.
  An address keeps its status through `origin`, `href`, `pathname` and `toString()`.
  This excludes `hostname`, `host`, `search`, `port` and `protocol`.
- For `??` and `||`, only the left operand decides.
- For other names, the compiler resolves each use to a declaration in one file.
  Only a plain `const name = initializer` supplies a value. Cycles stop the read.
  A constant carries the address's own path, including any text or segments
  appended by a template or `+` chain. Saved fields start with an empty path.
  The reads above keep the path except for `origin`, which clears it.

Parentheses and type wrappers (`as`, `satisfies`, angle-bracket assertions and
non-null assertions) around an expression do not change it.
The examples assume core serves only `/api/a2a`.

| Address source | Refused | Accepted |
|---|---|---|
| Helper | `trimSlash(siteUrl) + "/kites/view"` | `cacheKey(siteUrl) + "/kites/view"` |
| Local constant | `const base = serverUrl; new URL("/kites/view", base)` | `const base = other; new URL("/kites/view", base)` |
| Parsed URL | `new URL(siteUrl).origin + "/kites/view"` | `new URL(siteUrl).hostname + "/kites/view"` |

| Position | What the rule reads | Refused | Accepted |
|---|---|---|---|
| A | In an untagged template with no text before its first substitution, read what follows if that substitution is an address. | `` `${instanceUrl}/kites/view` `` | `` `${instanceUrl}/api/a2a` `` |
| B | If the first operand on a `+` chain’s left spine is an address, read later text, split untagged templates into text and substitutions, and count each other operand as one expression. | `serverUrl + "/kites/" + id` | `serverUrl + "/api/" + "a2a"` |
| C | In `new URL(first, address)` with identifier `URL`, read a text, an untagged template or a left-spine `+` chain starting with text and continuing as in B. | `new URL("/kites/" + id, siteUrl)` | `new URL("/api/./a2a", siteUrl)` |

Every template is checked independently against A, even at the start of an excluded chain.
B checks each left spine once. In A–C, an expression after a slash contributes
one marker (shown as `${}`). Elsewhere it ends the read and leaves the prefix.

Before checking core routes, A and B join the own path and the added text and
require a leading `/`. C resolves against the own path on `http://core.invalid`
and keeps only same-origin results. The URL class normalizes the pathname.
The first nonempty segment must not start with the marker. Adding nothing,
only a query or only a fragment does not report the path again.

Skip paths matched by a `src/app` page or route file in the host scan list (`.ts`, `.tsx`, `.js`,
`.jsx`), client pages included. Ignore empty path segments, route groups and parallel slots. Static
segments must match exactly and cannot match a segment containing `${}`.
Dynamic segments match one segment, catch-alls require at least one remaining
segment and optional catch-alls allow none.

The record key is file, name and pathname. The name comes from
`enclosingName`, which falls back to `(module)`. A new finding or
a stale record fails the gate.

### Limit

If an expression before `?` or `#` does not follow a slash, the constant's own
path is not known in full. Later uses are skipped unless the first argument
to `new URL` starts with `/` and replaces that path.

The check treats a page or route file inside a Next.js private folder (a folder
whose name starts with an underscore) as a served route. This can exempt a path
that core does not serve.

### Not read, next stage

- Tagged templates.
- A `+` chain beginning with a template with substitutions, in any position.
- The operands of a right-side addition as part of the outer path.
- The contents of substitutions after the address in A, or in path templates in B and C.
- `new globalThis.URL` or any constructor expression other than the identifier
  `URL`, and any first argument outside C's forms.
- Values stored in object literals, tables or lists.
- Parameters and return values under other names. The rule does not inspect
  a helper's body to decide what its call returns.
- Values assigned to `let` or `var`, and declarations in other files.
- Pathname and origin comparisons.
- Address field names outside the three listed above.

These paths remain in core. This stage does not find them.

| File | Function or constant | Path |
|---|---|---|
| `src/lib/connect-provisioning.ts` | `CLIENT_CALLBACK_CONTRACT` | `/wp-admin/admin-post.php` |
| `src/lib/connect-provisioning.ts` | `CLIENT_CALLBACK_CONTRACT` | the Drupal CMS callback path |
| `src/lib/connector-instance-server-enrollment.ts` | `reduceManualRouteInput` | `/wp-json/` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/index.php` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/wp-json` |
| `src/lib/external-mcp-registry.ts` | `normalizeTwentyInstanceUrl` | `/mcp` |
| `src/lib/external-mcp-registry.ts` | `probeTwentyKey` | `/rest/companies` |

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

- A base without `connected-address-path` allows its initial entries. The
  head must always have that array, even when empty. Its
  `connected-address-path-stage` must equal `PATH_RULE_STAGE` (2).
  A missing stage on the base means stage 1. When the base stage is lower,
  the guard prints one line and skips the path comparison for that run.
  At the same or a higher base stage, each new path entry fails.
  The host and dependency checks still apply independently.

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
node scripts/audit/core-outside-system-gate.mjs --census   # dependencies, hosts and paths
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
