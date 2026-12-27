# Core talks to no outside system itself

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

Six rules apply.

- The dependency rule keeps vendor SDKs out of core.
- The host rule (`fixed-outside-host-in-call`, stage 3) prevents writing a fixed outside URL
  into a network call.
- The address rule (`connected-address-path`) keeps connected systems' paths in their connectors.
- The script rule checks direct `fetch` calls for fixed outside URLs (`fixed-outside-host-in-script`).
- The shell rule checks fixed outside addresses in `.sh` files under `scripts/` (`fixed-outside-host-in-shell-script`).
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
| `core-outside-system-gate.allow.json` | `dependencies`: a package mapped to a category. Each category is named and explained in `categories`. `first-party-endpoint-files` maps a file to its reason for the host and address rules. `project-tooling-calls` lists `{ file, name, reason }` for both script rules. `install-scripts` lists `{ manifest, script, text, starts, reason }`. |
| `core-outside-system-gate.recorded.json` | `dependencies` holds `{ name, manifest, issue }`. `fixed-outside-host-in-call` holds `{ file, name, issue }`. `fixed-outside-host-in-call-stage` names the host rule stage (`HOST_RULE_STAGE`, now 3). `connected-address-path` holds `{ file, name, path, issue }`. `fixed-outside-host-in-script` and `fixed-outside-host-in-shell-script` each hold `{ file, name, issue }`. |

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
outside when `new URL(text)` without a base parses it with protocol `http:` or
`https:` and the resulting hostname, after removal of one final dot,

- contains a dot,
- has none of the reserved suffixes `.localhost`, `.invalid` or `.internal`, and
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
The listed names are `instanceUrl`, `serverUrl` and `siteUrl`.

- **Text** is a string literal or a template without substitutions.
- **Address** is an identifier with a listed name, a property read with a listed
  name, or a call of `replace`, `replaceAll`, `trim` or `trimEnd` on an address.
  Property and method reads use dot notation or brackets containing text.

Parentheses and type wrappers (`as`, `satisfies`, angle-bracket assertions and
non-null assertions) around an expression do not change it.
The examples assume core serves only `/api/a2a`.

| Position | What the rule reads | Refused | Accepted |
|---|---|---|---|
| A | In an untagged template with no text before its first substitution, read what follows if that substitution is an address. | `` `${instanceUrl}/kites/view` `` | `` `${instanceUrl}/api/a2a` `` |
| B | If the first operand on a `+` chain’s left spine is an address, read later text, split untagged templates into text and substitutions, and count each other operand as one expression. | `serverUrl + "/kites/" + id` | `serverUrl + "/api/" + "a2a"` |
| C | In `new URL(first, address)` with identifier `URL`, read a text, an untagged template or a left-spine `+` chain starting with text and continuing as in B. | `new URL("/kites/" + id, siteUrl)` | `new URL("/api/./a2a", siteUrl)` |

Every template is checked independently against A, even at the start of an excluded chain.
B checks each left spine once. In A–C, an expression after a slash contributes
one marker (shown as `${}`). Elsewhere it ends the read and leaves the prefix.

The URL class normalizes the pathname. A and B require a leading `/` and append
the prefix to `http://core.invalid`. C resolves against `http://core.invalid/`
and keeps only same-origin results. A–C require a first nonempty segment that
does not start with the marker.

Skip paths matched by a `src/app` page or route file in the host scan list (`.ts`, `.tsx`, `.js`,
`.jsx`), client pages included. Ignore empty path segments, route groups and parallel slots. Static
segments must match exactly and cannot match a segment containing `${}`.
Dynamic segments match one segment, catch-alls require at least one remaining
segment and optional catch-alls allow none.

The record key is file, name and pathname. The name comes from
`enclosingName`, which falls back to `(module)`. A new finding or
a stale record fails the gate.

### Limit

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
- Text values of object literal properties, an object written directly into a constant included.
- Indirect values reached through variables, parameters, returns, lists,
  fallbacks or parsed URLs.
- Pathname and origin comparisons.
- Address field names outside the three listed above.

These paths remain in core. This stage does not find them.

| File | Function or constant | Path |
|---|---|---|
| `src/lib/assistant-remote-target.ts` | `buildRemoteChatHref` | `/wp-admin/` |
| `src/lib/blog/wordpress.ts` | `buildWordPressAdminEditUrl` | `/wp-admin/post.php` |
| `src/lib/connect-provisioning.ts` | `CLIENT_CALLBACK_CONTRACT` | `/wp-admin/admin-post.php` |
| `src/lib/connect-provisioning.ts` | `CLIENT_CALLBACK_CONTRACT` | the Drupal CMS callback path |
| `src/lib/connector-instance-server-enrollment.ts` | `reduceManualRouteInput` | `/wp-json/` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/index.php` |
| `src/lib/external-mcp-registry.ts` | `canonicalizeMcpEndpointUrl` | `/wp-json` |
| `src/lib/external-mcp-registry.ts` | `normalizeTwentyInstanceUrl` | `/mcp` |
| `src/lib/external-mcp-registry.ts` | `probeTwentyKey` | `/rest/companies` |
| `src/lib/wordpress-mcp-connection.ts` | `resolveWordPressMcpEndpoint` | `/wp-json` |
| `src/lib/wordpress-mcp-connection.ts` | `resolveWordPressMcpFallbackEndpoint` | `/index.php` |

## Repository scripts (`fixed-outside-host-in-script`)

In a checkout the reader uses existing paths from Git (tracked and non-ignored
untracked files). The fallback directory walk skips `node_modules`, `.next` and `dist`.

Each example stands alone without an allowance or record. Where used, `OUT`
means a single declaration `const OUT = "https://api.example.com"`.
The reader unwraps parentheses, type assertions, `satisfies` and non-null
assertions on the callee, first argument and constant initializer.
It passes the literal text to `new URL(text)` without a base. The parser strips
surrounding ASCII spaces and C0 controls and removes tabs, carriage returns and
line feeds throughout. The check takes only `http:` and `https:`, drops one final
dot from the parsed hostname and applies the host rule's exclusions above.
After the scheme and its slashes, a template head must contain a slash,
backslash, question mark, hash, or the colon that starts a port. A colon in
user information before the `@` does not end the host.

| Scope | Refused | Accepted |
|---|---|---|
| Under `scripts/`, read `.js`, `.mjs`, `.cjs`, `.ts` and `.mts`. | `fetch(OUT)` in `scripts/a.cjs` | Same call in `scripts/a.cts` |
| Skip `.d.ts`, `.d.mts`, and `.test` or `.spec` before the extension. | `fetch(OUT)` in `scripts/a.ts` | Same call in `scripts/a.test.ts` |
| Skip folders named `__tests__`, `__mocks__`, `__fixtures__`, `__stubs__`, or singular or plural `test`, `mock`, `fixture`, `stub`. | `fetch(OUT)` in `scripts/stubs-tool/a.js` | Same call in `scripts/stubs/a.js` |
| Read argument one of identifier `fetch` only if the reader finds no binding for `fetch` in the file. | `(fetch)(OUT)` | `const fetch = console.log; fetch(OUT)` |
| Unwrap the callee and first argument | `(fetch!)(OUT as string)` | `(globalThis.fetch!)(OUT as string)` |
| String literal | `fetch("https://api.example.com")` | `fetch("/items")` |
| Template without substitutions | `` fetch(`https://api.example.com`) `` | `` fetch(`/items`) `` |
| Template head with a complete host | `` fetch(`https://api.example.com./${id}`) `` | `` fetch(`https://api.example.com${suffix}`) `` |
| Port in a template head | `` fetch(`https://api.example.com:${port}`) `` | `` fetch(`https://${host}:443`) `` |
| Unique plain-name `const` with a string literal | `fetch(OUT)` | `const u = OUT; fetch(u)` |
| Same with a template without substitutions | `` const u = `https://api.example.com`; fetch(u) `` | `` const u = `/items`; fetch(u) `` |
| Same with a template head | `` const u = `https://api.example.com/${id}`; fetch(u) `` | `` const u = `${OUT}/items`; fetch(u) `` |
| Unwrap the initializer | `const u = ("https://api.example.com" satisfies string); fetch(u)` | `const u = (OUT satisfies string); fetch(u)` |
| HTTP or HTTPS without a base | `fetch("http:api.example.com")` | `fetch("ftp://api.example.com")` |
| Surrounding whitespace | `fetch(" https://api.example.com ")` | `fetch(" /items ")` |
| Internal tabs and newlines | `fetch("https://api.\texam\nple.com")` | `fetch("https://local\thost")` |
| Final dot and dotted hostname | `fetch("https://api.example.com.")` | `fetch("http://localhost.")` |
| Parsed IPv4 address | `fetch("http://192.0.2.1")` | `fetch("http://10.0.0.1.")` |

Bindings include variables, destructuring bindings, parameters (including catch
parameters), named functions and classes (including expressions), local import
names, enums and namespaces. The reader counts bindings across scopes.

The script rule uses `outsideHostOf` without the product endpoint exemption.
A finding uses the file and the constant's name, or `enclosingName(call)`
for a direct literal or template. An unlisted finding fails. Each entry in
`project-tooling-calls` needs a reason. Both allowed and recorded entries
must match a finding. Duplicate and overlapping keys fail.

The recorded call is `fetch(url, …)` in `scripts/vendor-anthropic-skills.mjs`
(cinatra#5320). Its template head starts with `https://codeload.github.com/`.

### What the script rule skips

- Calls through properties, aliases or wrappers, including `globalThis.fetch`,
  and calls to other clients such as `http.request` and `https.get`.
- Files with a detected `fetch` binding, even a parameter in another function.
- An IPv6 literal host, whose parsed hostname has no dot.
- A template starting with a substitution, `this.u`, parameter defaults,
  imported values, joined strings, repeated bindings, const chains, `using`,
  `await using` and expressions such as
  `fetch(process.env.URL ?? "https://api.example.com")`.

Everything outside the listed forms is a next stage for the script rule.

## Shell scripts

`fixed-outside-host-in-shell-script` reads every line of the `.sh` files under `scripts/` except a line that starts with `#` after its indentation.
Every `http://` or `https://` address there that names an outside system is a finding, whatever command or text it stands in.
The file list is that of the script rule. The reserved endings `.localhost`, `.invalid` and `.internal` are left out for every rule.

The reader takes text from each `http://` or `https://` up to the next whitespace, quote or backtick. For `new URL()`, each variable, `*`, `%s` or `%d` counts as one `0`. While the text is unreadable or the host contains a shell end sign, the reader cuts from the last end sign. A comma in a readable password stays. A bare scheme, including one left after cutting, names no address. Any other unreadable address is a finding.

After the authority (user information, host and port), the address ends before the first `;`, `|`, `<`, `>`, `&&`, comma immediately followed by another HTTP(S) address, or unmatched `)` or `}`. A single internal `&` stays. Trailing `&`, `,` and `\` are left out.

| Read | Example |
|---|---|
| An address in any command | `git clone https://api.example.com` |
| in a text for a person | `echo "see https://api.example.com for help"` |
| in a here-document | a line with `https://api.example.com` |
| `https://api.example.com/a` in a default | `${URL:-https://api.example.com/a}` |
| after a command and a `#` | `echo ok # https://api.example.com` |
| with a scheme in upper case | `HTTP://api.example.com/b` |
| with a user part | `https://x:${TOKEN}@api.example.com/a` |
| with a comma in the password | `'https://x:a,@api.example.com/a'` |
| with a letter outside ASCII in the host | `https://örtlich.example.com/a` |
| with a variable after the host | `https://api.example.com/${ID}` |
| that differs from another one only after `&` | `"https://api.example.com/?a=1&b=2"` |
| `https://*.example.com/*` in a pattern | `https://*.example.com/*)` |
| `https://api.example.com/a` before a command | `curl https://api.example.com/a;echo ok` |
| both addresses in a list | `X=https://api.example.com/a,https://api.example.com/b` |
| paired parentheses and braces | `https://api.example.com/a(1)` and `https://api.example.com/{id}/x` |
| in a list | `X=http://localhost:3000,https://api.example.com` |
| unreadable `https://[]` | `https://[]` and `https://[];` |
| unreadable port | `https://api.example.com:port/a` |

Not read: a comment line, an address put together from parts or with its host in a variable, other schemes, and shell files outside `scripts/`.

The key is the file and the address as written up to that boundary, with placeholders intact. Four addresses are recorded:
three downloads in `scripts/wordpress-entrypoint.sh` (cinatra#5374) and a model
provider in `scripts/ci/works-after/graphiti.sh` (cinatra#5114).

## Install scripts (`install-script-text`)

The check reads selected [pnpm lifecycle scripts](https://pnpm.io/scripts#lifecycle-scripts)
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
exist and fall within either script rule's scope. Both rules check those files
independently. The install rule skips scripts of extension
packages and dependencies, and skips `.pnpmfile.cjs`.

## Base guard

All five recorded lists only shrink against the base branch. A new recorded entry fails.

The guard is `scripts/audit/lib/floor-base-guard.mjs`, the same guard as the other floors.
It finds the base in this order:

1. `CORE_OUTSIDE_SYSTEM_BASE`;
2. else, on a merge group, the commit the group is built on, from the event file;
3. else the pull request's base branch;
4. else (a push or a local run) there is no base, and nothing is compared.

If the checkout does not have the base of 2 or 3, the guard fetches it one commit deep.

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
- The same rule applies independently to `fixed-outside-host-in-script` and
  `fixed-outside-host-in-shell-script`.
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
node scripts/audit/core-outside-system-gate.mjs --census   # all six rules, with allowed tooling calls marked
```

Tests:

- `scripts/audit/__tests__/core-outside-system-gate.test.mjs` covers all six rules on fixture
  trees, plus one run over the real tree.
- `scripts/audit/__tests__/core-outside-system-gate-base.test.mjs` covers the base guard in
  git fixtures.

Both run in CI through the root Vitest include `scripts/audit/__tests__/**/*.test.{ts,mjs}`
(`vitest.config.ts`). The step "Root Vitest suite (wholesale — gate of record)"
(`pnpm test:root`) runs that include, in the job `perpetual-core` of
`.github/workflows/build-image.yml`. That job checks out with `fetch-depth: 0`, so on a pull
request `origin/<base>` is there for the base guard.
