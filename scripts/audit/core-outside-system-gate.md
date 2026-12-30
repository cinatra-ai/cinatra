# Core talks to no outside system itself

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

Six rules apply.

- The dependency rule keeps vendor SDKs out of core.
- The host rule (`fixed-outside-host-in-call`, stage 3) prevents writing a fixed outside URL
  into a network call.
- The address rule (`connected-address-path`) keeps connected systems' paths in their connectors.
- The script rule checks direct `fetch` calls for fixed outside URLs (`fixed-outside-host-in-script`).
- The shell rule checks written-out outside hosts in `.sh` files under `scripts/` (`fixed-outside-host-in-shell-script`).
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
| `core-outside-system-gate.recorded.json` | `dependencies` holds `{ name, manifest, issue }`. `fixed-outside-host-in-call` holds `{ file, name, issue }`. `fixed-outside-host-in-call-stage` names the host rule stage (`HOST_RULE_STAGE`, now 3). `connected-address-path` holds `{ file, name, path, issue }`. `connected-address-path-stage` names the path rule stage (`PATH_RULE_STAGE`, now 8). `fixed-outside-host-in-script` and `fixed-outside-host-in-shell-script` each hold `{ file, name, issue }`. |

The recorded dependencies today: none. A new one is not recorded; it fails.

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
counts as an address, however declared. Calling `replace`, `replaceAll`, `trim`,
`trimEnd` or `slice` on an address keeps it an address. Property and method reads use
dot notation or brackets containing text.

The rule also follows these values in the same file.

- A helper call counts if its first argument is an address and its function
  or method name starts with `trim`, `strip`, `normalize`, `normalise`,
  `canonicalize`, `canonicalise`, `parse` or `resolve`, or is exactly `String`.
- For `??` and `||`, only the left operand decides.
- Reading `origin` or `pathname` from any address gives another address.
  This includes reads from a saved field, a helper result or a local constant.
- `new URL(address)` with one argument gives an address (stage 5).
- For other names, the compiler resolves each use to a declaration in one file.
  The name counts if one of the values that the file gives it is an address as
  described above. Stage 5 reads these values: the initializer of a `const`, `let`
  or `var`, each value set later with `=`, the default of a parameter, and the
  argument at its place in each call of the function in the same file. The function
  is a declaration or the value of a variable, and the call uses its plain name; or
  the function is called where it stands, such as `(function open(base) { … })(siteUrl)`.
  Values that depend on each other in a circle stop the read.
- Stage 7 also reads the arguments of a method and of a constructor of the same file.
  A method is one of a class or of an object literal, or a function in a field of a
  class or under a key of an object literal. It is called with a dot, and the compiler
  finds the class or the object from the name in front of the dot. `new Kite(address)`
  reaches the constructor that `Kite` itself writes. An argument behind a spread is not read.
- `this.base` counts if the class gives an address to that field: where the field is
  declared, with `this.base = address`, or as a parameter that declares it, such as
  `constructor(private base: string)` (stage 7).
- A name taken out in a parameter counts (stage 7): a property with the name of an
  address, such as `function open({ siteUrl: base })`; a name that a call gives an
  address, such as `open({ base: siteUrl })` for `function open({ base })`, also with
  the object in a `const`, but only under a key that the object itself shows, not
  through `...`; a part of an address, such as
  `function open({ origin })` with `open(new URL(siteUrl))`; and the defaults.
- A name taken out of an address counts, such as `const { origin } = new URL(siteUrl)`
  or `const { root } = parseRoot(siteUrl)`, also later with
  `({ root } = parseRoot(siteUrl))`, with another name or with a default (stage 5).
  Parts of a URL that are no address do not count: `host`, `hostname`, `port`,
  `protocol`, `search`, `searchParams`, `hash`, `username` and `password`.
- A property with the name of an address counts also when it is taken out under another
  name, such as `const { siteUrl: base } = row` (stage 5).
- A `+` chain or a template is an address only if it holds addresses and no text,
  such as origin and path name (stage 5). With added text it is none, because the
  path would be incomplete. The rule still checks the join where it stands.

Parentheses and type wrappers (`as`, `satisfies`, angle-bracket assertions and
non-null assertions) around an expression do not change it.
The examples assume core serves only `/api/a2a`.

| Address source | Refused | Accepted |
|---|---|---|
| Helper | `trimSlash(siteUrl) + "/kites/view"` | `cacheKey(siteUrl) + "/kites/view"` |
| Local constant | `const base = serverUrl; new URL("/kites/view", base)` | `const base = other; new URL("/kites/view", base)` |
| `origin` | `parseHttpUrl(siteUrl).origin + "/kites/view"` | `parseHttpUrl(other).origin + "/kites/view"` |
| `pathname` | `siteUrl["pathname"] + "/kites/view"` | `other["pathname"] + "/kites/view"` |
| Parsed URL | `new URL(siteUrl).origin + "/kites/view"` | `new URL(other).origin + "/kites/view"` |
| Parameter | `function open(base) { return base + "/kites/view" }`, called as `open(siteUrl)` | the same function, called as `open(other)` |
| Value set later | `let base; base = siteUrl; base + "/kites/view"` | `let base; base = other; base + "/kites/view"` |
| Named part set later | `let root; ({ root } = parseRoot(siteUrl)); root + "/kites/view"` | the same with `parseRoot(other)` |
| Function called where it stands | `(function open(base) { return base + "/kites/view" })(siteUrl)` | the same, called with `(other)` |
| Method | `class Kite { open(base) { return base + "/kites/view" } }`, called as `new Kite().open(siteUrl)` | the same, called with `(other)` |
| Constructor and field | `class Kite { constructor(private base) {} open() { return this.base + "/kites/view" } }` with `new Kite(siteUrl)` | the same with `new Kite(other)` |
| Name taken out in a parameter | `function open({ base }) { return base + "/kites/view" }`, called as `open({ base: siteUrl })` | the same, called as `open({ base: other })` |
| Origin and path name | `const base = url.origin + url.pathname; base + "/kites/view"`, if `url` is an address | `const base = siteUrl + "/api/a2a"; base + "/kites/view"` |
| Origin and path name in the join | `` `${url.origin}${url.pathname}/kites/view` ``, also with `+`, if `url` is an address | the same, if `url` is no address |

| Position | What the rule reads | Refused | Accepted |
|---|---|---|---|
| A | In an untagged template with no text before its first substitution, read what follows if that substitution is an address. | `` `${instanceUrl}/kites/view` `` | `` `${instanceUrl}/api/a2a` `` |
| B | If the first operand on a `+` chain’s left spine is an address, read later text, split untagged templates into text and substitutions, and count each other operand as one expression. | `serverUrl + "/kites/" + id` | `serverUrl + "/api/" + "a2a"` |
| C | In `new URL(first, address)` with identifier `URL`, read a text, an untagged template or a left-spine `+` chain starting with text and continuing as in B. | `new URL("/kites/" + id, siteUrl)` | `new URL("/api/./a2a", siteUrl)` |

Stage 6 also reads comparisons of an address with a path, in one file. An address
here is what the list above describes, and for a comparison also an address behind
`href`, `toString()`, `toLowerCase()` or `toUpperCase()`, directly or through a
name of the file. What starts with `//`, put together from its written parts,
names a host and is no path. An empty text, written there or named by a `const`, in front of an address or beside it
changes nothing.

| Position | What the rule reads | Refused | Accepted |
|---|---|---|---|
| E | `===`, `!==`, `==`, `!=` with an address on one side and a text on the other. | `parseRoot(siteUrl).pathname === "/kites/view"` | `other.pathname === "/kites/view"` |
| F | The text given to `startsWith`, `endsWith`, `includes`, `indexOf`, `lastIndexOf`, `split`, `replace` or `replaceAll` on an address. | `new URL(siteUrl).pathname.startsWith("/kites/")` | the same with `"/api/a2a"` |
| G | Each text of an array, written there or kept in a `const`, also as the argument of `Object.freeze`, whose `includes` or `indexOf` takes an address. | `["/kites/view"].includes(new URL(siteUrl).pathname)` | `["/api/a2a"].includes(new URL(siteUrl).pathname)` |
| H | The text of a `case` in a `switch` over an address. | `switch (siteUrl) { case "/kites/view": }` | the same over `other` |
| I | A regular expression used on an address (`test`, `exec`, `match`, `matchAll`, `search`, `replace`, `replaceAll`, `split`): written there, made with `RegExp` from a text, a template or a `+` chain, or kept in a `const`. | `/\/kites\/view$/.test(siteUrl)` | `siteUrl.replace(/\/+$/, "")` |

Stage 7 also reads a member of a table or a list as the text of E, F and H, and a
list in G that is such a member. The table is an object literal and the list an array
literal, written there or kept in a `const` of the file, also inside one another.

| Member | Refused | Accepted |
|---|---|---|
| By name or place | `url.pathname === PAGES.view`, `=== PAGES["view"]`, `=== LIST[0]` | the same, if the member is `"/api/a2a"` |
| With a known key: the members with its values | `for (const key of ["a", "b"]) url.pathname === PAGES[key]` | the same, if core serves the members `a` and `b` |
| With any other key: each member | `url.pathname === PAGES[kind]` | the same, if core serves each member |
| Each member in turn: the first parameter of a function given to `some`, `every`, `find`, `findIndex`, `findLast`, `findLastIndex`, `filter`, `forEach`, `map` or `flatMap`, and in the body of a `for … of` loop its variable, declared in the loop or before it | `LIST.some((path) => url.pathname.startsWith(path))` | the same, if core serves each member |
| A property of each member | `RULES.some((rule) => url.pathname === rule.path)` | the same, if core serves each path |

Forms of a table that these reads know: `key: value` with a name, a text or a number as
the key, or `[key]`; the short form `{ view }`; and the values of another table of the
file behind `...`.
A key in brackets, `[key]`, has known values only when it is a text or a number written there, or

- a `const` whose start value is a text or a number,
- the variable of `for (const key of X)`, or
- the first parameter of a function written in a list method on X,

where X is a list of one or more texts and numbers, written there or as the start value of
a `const`, also behind brackets and type wrappers, but not behind `Object.freeze`.
Every other key, such as a `let`, a member of a table, a choice, the parameter of a
function given by its name or a loop variable declared before the loop, is not known: in
the use it stands for each member. In a table a key counts as known only with one value.
A parameter that the function sets again still counts as known, and a list that the file
changes later counts with its start value.
Forms of a list: its elements, and those of another list of the file behind `...`.
One rule says which value a read gets:

- A value under a known key stands under that key only. An element in front
  of the first `...` of its list stands at its place only.
- Each other value can stand under every key, and in a list at every place from the first
  `...` on: a value under a key that is not known, such as `[Kind.View]`; a value that comes
  through `...`; and an element behind a `...`. So `{ ...OLD }` read as `.view` gives each
  value of `OLD`.
- A known key of the table itself, not of a table behind `...`, takes the place of the
  same key before it. In
  `{ ...OLD, view: "/boats" }` the `view` of `OLD` no longer counts, and `.view` gives
  `/boats` alone.

What another value behind `...` holds is not read.
Forms of a function for a list method: written in the call, or given by its name, as in
`LIST.some(matches)`. The name is that of a function declaration of the file or of the
variable that holds the function. Only its first parameter counts, as a plain name. Of a
function that calls itself for the members of a member, the first level inside is read.
Forms of a loop: `for (const path of LIST)`, and `for (path of LIST)` with a variable
declared before it, which counts in the body of that loop only. A variable that the body
sets again still counts as each member.

A path table that D finds and whose member is compared gives two findings: the table
and the comparison.

In E to I a text, a list and a regular expression are read behind brackets, `as`,
`satisfies`, `<T>`, `!`, `Object.freeze` and the name of a `const` of the file, in
any order and depth. A text is a literal, a template or a `+` chain. Its parts are
read the same way, such as `` `/kites/${"view"}` ``, and a part that is not written
stands for a value. In A to C the name of a `const` counts in the same way, and no
parts are put together. In I an
expression is read only when its path is plain text from start to end: letters,
digits, `_`, `~`, `%`, `-`, `/` and an escaped `/`, `.`, `-`, `_` or `~`, after an
optional `^` and in front of an optional `$`. A `RegExp` made from a template or a
`+` chain is read when all of it is written. A
path that core serves passes. With `startsWith`, and in a regular expression right
after `^`, the beginning of a route that core serves passes too.

A comparison of an origin says nothing about a path and passes, also when the
origin is kept under a name, as in `const at = new URL(siteUrl).origin`. A name
that is given an origin anywhere in the file counts as one.

A URL counts as an address also when the file compares its `origin` for equality
with the origin of an address, such as
`if (pasted.origin !== new URL(siteUrl).origin)`; `pasted` is then read like the
saved address in every rule of this section. When the two origins are compared through
`toString()`, `toLowerCase()` or `toUpperCase()`, comparisons read it so and joins do not,
on whichever side the change stands. The compared origin can stand under a
name of the file, as in `const incoming = pasted.origin` or
`const { origin } = pasted`, and `raw` of `new URL(raw)` is read the same way.
Only a side that is an address without any such comparison passes this on, and
only what is written in place counts: here a parameter takes neither the
arguments of its calls nor its default, and a URL is followed back through a name
only when the name holds one value. So a chain of comparisons is not read (see the limits). A comparison of the origin of an address with the origin of the product's
own base URL, as a guard against a connection to itself, makes that base count.

Not read: a text without a leading `/`, and a comparison that a function of another file makes.
Not read, a stated limit (no place on main, see "Not read, stated limits"): a `Set` or a `Map`
of paths; a function for a list method with an explicit `this` in front of its first parameter
(`LIST.some(function (this: Kite, path) { … })`); and of the members of a table or a list a
member as a part of a longer text, a member that is a regular expression, a name taken out of a
member or of a table (`({ path }) => …`, `const { view } = PAGES`), a list or a member that a
call gives back (`Object.values(PAGES)`, `LIST.filter(…).some(…)`, `RULES.find(…)?.path`), a
choice between two members as the compared text, a getter, a method given as the function
(`LIST.some(this.matches)`), a text that a call passes to a parameter (`matches(PAGES.view)`),
and a member in a join (`siteUrl + PAGES.view`).
Not read: what a regular expression can match. An expression with
a group, a choice, an optional or repeated part, a class or a wildcard, or made
from a part that is not written, reports nothing, such as `/\/kites\/[^/]+$/`.
A value that changes inside one segment of a compared text ends the
path there, so `` `/kites/v${version}/view` `` is read as `/kites/v`. Not read: an
origin that is looked up in a list or a set instead of compared, such as
`allowed.includes(pasted.origin)`. Not read either: a compared URL that is not
under a name, such as `new URL(req.url)` written twice, an origin that another
function returns, and the text a URL was made from after another step, as in
`new URL(raw.trim())`.

Stage 4 also reads tables of paths. The declaration is a `const` with one plain
name, at the top of a file or in a function. Its value is an object literal, alone
or as the argument of `Object.freeze`. No address has to be near it.

| Position | What the rule reads | Refused | Accepted |
|---|---|---|---|
| D | Each `key: value` property with a written text as its value, also in an object literal that is such a value. The key does not matter. The table, its values and an object inside it are read behind the forms named above. A table is read under the name it is written with; a second name of it adds nothing. | `const PAGES = { kite: { open: "/kites/view" } }` | `const PAGES = { open: "/api/a2a" }` |
| D, core's own path | A path that a page or route file under `src/app` serves, or that is the beginning of such a route, passes. | `{ open: "/api/kites" }` | `{ open: "/api/a2a" }`, and `{ base: "/api/v1" }` when a route is below it |
| D, other texts | The text starts with `/`, has no white space and has at least two path segments. A text below a top folder of a file system is a file path (see below); `.` and `..` are resolved first. | `{ open: "/kites/view?id=1" }` | `{ open: "/kites" }`, `{ out: "/tmp/kites/view" }` |

The top folders are those of the Filesystem Hierarchy Standard 3.0 (`/bin`, `/boot`,
`/dev`, `/etc`, `/home`, `/lib`, `/lib32`, `/lib64`, `/libx32`, `/media`, `/mnt`, `/opt`, `/proc`,
`/root`, `/run`, `/sbin`, `/srv`, `/sys`, `/tmp`, `/usr`, `/var`), those of macOS
(`/Applications`, `/Library`, `/Network`, `/System`, `/Users`, `/Volumes`, `/cores`, `/private`), the two
of the application's own container (`/app`, `/data`) and the working folder of the sandbox
containers (`/workspace`). Upper and lower case count.
No recorded path starts with one of them.

Every template is checked independently against A, even at the start of an excluded chain.
B checks each left spine once. In A–C, an expression after a slash contributes
one marker (shown as `${}`). Elsewhere it ends the read and leaves the prefix.
In A–C, the plain name of a `const` counts as its text if this file declares the
`const` with a written text, or with the name of such a `const` (stage 5): `const VIEW = "/kites/view"`, then
`siteUrl + VIEW`. A value that is put together and an import do not count so.
In A–C, a plain name also counts as each text that this file gives to it (stage 8):

- as the default of a parameter, such as `function open(path = "/kites/view")`, then `siteUrl + path`
- as its start value, such as `let path = "/kites/view"`
- by an assignment with `=`, also to two names at once

The text is written there or stands under another name of the file that has one. A name that comes
out of a list or an object taken apart is not read so (see the limits). The texts of all names in a
join are filled in at once, one reading for each text: after `let prefix = "/api"; let path = "/mcp";`
the join `siteUrl + prefix + path` gives `/api/mcp`. What the join gives without these texts stays a
finding: with `const prefix = "/api"` it gives `/api` too, and for a parameter, a call can pass another text.
A text that begins with `&` goes on with a query and is not read as a path. Each value counts for
itself: after `let path = url.pathname; if (id) path = "/kites/view"`, the join `url.origin + path`
is refused.

When more than one name in a join has several values, their texts are not read: nothing says which of
them belong together (stated limit). So a join has no more readings than the file writes texts for one name.
A name that holds a part of the address in one case and a text in another counts as such a name.
An empty text in the place of a segment, as in `let id = ""` and `siteUrl + "/agents/" + id`, says only
that the name is not set yet: it counts as `${}`.

A and B require the added text to start with `/`. C resolves the first argument
against `http://core.invalid/` and keeps only same-origin results. The URL class
normalizes the pathname. The first nonempty segment must not start with the marker.

Skip paths matched by a `src/app` page or route file in the host scan list (`.ts`, `.tsx`, `.js`,
`.jsx`), client pages included. Ignore empty path segments, route groups and parallel slots. Static
segments must match exactly and cannot match a segment containing `${}`.
Dynamic segments match one segment, catch-alls require at least one remaining
segment and optional catch-alls allow none.

The record key is file, name and pathname. In D the name is the constant's.
In A to C it comes from `enclosingName`, which falls back to `(module)`. A new finding or
a stale record fails the gate.

### Limits

D takes an address of a connected system below one of the top folders above, such as
`/media/kites`, for a file path and does not find it. A to C still read it.

D does not know what a text of this form means. In a table it also refuses:

- a path that a library of core answers below one of core's own routes, written
  without that route
- a path that core answers without a page or route file under `src/app`: its
  execution service (`/exec/v1/rpc`), a file in `public/`, a redirect in `next.config.ts`
- a file path below another folder, such as `/tls/ca.crt`
- a JSON pointer, such as `/form/name`

A file that needs such a table goes on the list `first-party-endpoint-files` with
its reason. No file on main needs this.

The name of an address counts for all its uses. A parameter that gets an address
in one call and another value in a second call counts as an address.

The check treats a page or route file inside a Next.js private folder (a folder
whose name starts with an underscore) as a served route. This can exempt a path
that core does not serve.

Stated limits of the comparisons and of an address handed on, no stages:

- A part of a path compared without its `/`, such as `segments[0] === "kites"`. A bare
  word names no path.
- A word inside a group or a choice of a regular expression.
- A part that changes inside one segment. The path before it is still read.
- An origin that is compared after steps in between, such as a chain of comparisons or
  `new URL(pasted.href).origin`. No place on main does this.
- Of an address handed on: a method of a value whose type is an interface or an imported
  type, a method called in brackets, `super(address)`, a class that takes its constructor
  from another class, a field read other than with `this`, a key in brackets in the
  parameter itself, an object inside an object that is taken out in a parameter, a property
  of a parameter (`this.base = options.base`), the properties of a JSX element, a method
  with overloads, an abstract method, and a function given by its name under a key, such as
  `{ open }`. The name in front of the dot has to be one class or one object of the file. So
  a member of an array, a promise, a name with two classes, a type around the class
  (`Readonly<Kite>`) and an object behind `Object.freeze`, or behind `satisfies` with a type
  that the file does not declare, are not read.

### Not read, stated limits

Next stage: in a join, the texts of a name that comes out of a list or an object taken apart, in a
parameter, a declaration, an assignment or the head of a loop, such as
`function open({ path = "/kites/view" })`, `const [path] = [VIEW]` or `({ path } = row)`. None of its
values counts, also not one that the file gives it later with `=`. Counted on main at 6139cb47b7c4 and
in the 120 extensions pinned there: no join on the address of a connected system holds such a name.
Also a named default in the short form for an address, `({ root = at } = row)`, where `at` holds it.

No other stage of this rule is planned. These forms were counted before that was decided:

- Members of a table or a list in the other forms that the section on comparisons names, such as a
  name taken out of a member, `Object.values(PAGES)`, a getter, a `Set` or a `Map`, or a member in a
  join. Counted on main at 22ec9d201407: the rule knows an address in 42 files, and no written path
  there stands in such a form.
- Address names from record types of another file and from columns of database tables. Counted on
  main at fa25d2d47f2d: of the names that end in `Url`, `Uri` or `Endpoint` and stand in a record
  beside a key or a connection, only `siteUrl` and `serverUrl` hold the address of a connected
  system, and the rule knows both. With every name that ends like an address taken as one, columns
  included, the rule finds no further path of a connected system.
- An address that comes in from another file as a parameter. Counted on main at fa25d2d47f2d: eight
  places hand one over, and none leads to a path that the rule does not already find.

The other limits:

- `new URL(address, base)` with a second argument as an address.
- A path in a plain constant that is joined to no address. Two such constants on main hold
  the path of the WordPress adapter's server, `/mcp/mcp-adapter-default-server`:
  `DEFAULT_SERVER_REST_PATH` (`src/lib/connector-instance-server-store.ts`) and
  `DEFAULT_ADAPTER_SERVER_REST_PATH`
  (`src/lib/connector-instance-site-inventory-contract.ts`). Core compares them with a path
  that the site names, and stores the first one in a table. No code joins the constant itself to an
  address: the stored path comes back from the table, and the rule does not follow a value
  through a table. Paths of core's own services stand in the same form, so the form alone
  does not tell them apart.
- In a join, these texts of a name, although an address of the same form is read: one that a call
  passes, also inside an object; one beside `??` or `||`; one in a field of a class. Also one
  that is given by `?:` or put together, and one given inside the join, such as
  `siteUrl + (path = "/kites/view")`, and the variable of a loop. A name whose value is built from the
  name itself has no text at all, for none of its texts stands for it alone: one changed with `+=`,
  `??=`, `||=` or `&&=`, or set as in `path = path + "/view"`, also over other names of the file, as in
  `const next = path + "/view"; path = next`. So `path = path.trim()` on a default value is not
  reported either. A text that is only kept under another name and set again is read, and so is the
  text of a name that also takes a member (`path = page.next`) or an awaited value. A start value of `null` counts as a
  value that is not known, so such a name has several values as soon as it gets a text. A trial that read those a call
  passes and those beside `??`, `||` and `?:`, and in a field, found no further path on main at
  22ec9d201407. The one call there that passes such a path (`probeWordPressInstanceMcpAdapter`)
  passes the one that the rule finds as a default.
- In a join, `href`, `toString()` and other URL parts such as `hostname`, also an address that is
  put together from `protocol` and `host`.
- A choice between two values before the path, such as `url.pathname === "/" ? "" : url.pathname`.
- Uses of a constant made by appending a path, query, fragment or suffix to
  an address with `+` or a template. This includes uses through a helper.
- Tagged templates.
- In a join, a `+` chain beginning with a template that holds substitutions and text, in any position.
- The operands of a right-side addition as part of the outer path.
- The contents of substitutions after the address in A, or in path templates in B and C.
- `new globalThis.URL` or any constructor expression other than the identifier
  `URL`, and any first argument outside C's forms.
- Without a comparison that takes an address, paths in lists. Paths in `new Map` or `new Set`, in an object literal that is passed
  to another call, returned or exported as default, and in a `let`, a `var`, a
  `using` declaration or a destructured declaration.
- Shorthand, spread and method properties in D, and a path there that is not a
  text or has one segment only.
- The columns of database tables.
- Return values of functions other than the helpers above. The rule does not inspect
  a function's body to decide what its call returns.
- A part of a helper result read with a dot, other than `origin` and `pathname`
  (`parseRoot(siteUrl).root`), and in a join text methods on an address other than `replace`,
  `replaceAll`, `trim`, `trimEnd` and `slice`, such as `split` or `toLowerCase`.
- Arguments of `call`, `apply` and `bind`, of a function
  called from another file, of a function handed to another call (`rows.map((base) => …)`)
  or set later with `=`, and spread arguments.
- Names taken out of a list (`[base] = …`), out of an object inside another object,
  or in a loop; the variable of a loop. In a loop, a property with the name of
  an address still counts.
- The value of a second `var` declaration of the same name.
- Assignments other than `=`, and a value held in a property that is no field of a class, such as
  `url.pathname = "/kites/view"`. A property with the name of an address still counts.
- An address given by `?:`, `&&`, `await` or the right side of `??` and `||`.
- A join made by a method, such as `concat` or `join`.
- Declarations in other files, a path in an imported constant included.
- Address names outside the three listed above, such as those that a record type or a
  database table declares.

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

No call is recorded.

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

`fixed-outside-host-in-shell-script` reads each line of the script rule's `.sh` files under `scripts/` unless the first non-whitespace character is `#`.
After each `http://` or `https://` in any case, it takes the run `[A-Za-z0-9][A-Za-z0-9.-]*` and passes `https://<run>` to `outsideHostOf`.
Each outside host it returns is a finding, keyed by file and lowercase host (`name` in both records and `project-tooling-calls`).

| Case | Example | Findings |
|---|---|---|
| Any command | `git clone https://api.example.com` | `api.example.com` |
| Text for a person | `echo "see https://api.example.com for help"` | `api.example.com` |
| Here-document | `cat <<EOF`<br>`https://api.example.com`<br>`EOF` | `api.example.com` |
| Default | `curl ${URL:-https://api.example.com/a}` | `api.example.com` |
| After a command and # | `echo ok # https://api.example.com` | `api.example.com` |
| Uppercase scheme and host | `curl HTTPS://API.EXAMPLE.COM` | `api.example.com` |
| Port | `curl https://api.example.com:8443` | `api.example.com` |
| Shell sign | `curl https://api.example.com;echo ok` | `api.example.com` |
| Nested variable in the path | `curl https://api.example.com/${ID:-${DEFAULT_ID}}` | `api.example.com` |
| List | `X=http://localhost:3000,https://api.example.com` | `api.example.com` |
| Public IPv4 | `curl http://8.8.8.8` | `8.8.8.8` |
| Two hosts | `curl https://api.example.com https://tools.example.com` | `api.example.com`, `tools.example.com` |
| Comment | `# https://api.example.com` | None |
| Indented comment | `  # https://api.example.com` | None |
| Localhost | `http://localhost:3000` | None |
| Service name | `http://wayflow:3010` | None |
| Loopback IPv4 | `http://127.0.0.1` | None |
| Private IPv4 | `http://192.168.1.1` | None |
| .localhost | `http://app.localhost` | None |
| .invalid | `http://app.invalid` | None |
| .internal | `http://app.internal` | None |
| Variable first | `https://${HOST}/a` | None |
| Bracket first | `http://[::1]:80` | None |
| Wildcard first | `https://*.example.com` | None |
| Variable inside the host | `https://api.${ZONE}/a` | None |
| User part | `https://user@api.example.com` | None |

### Not read

- A host starting with a variable, bracket or other sign gives no run and no finding.
- A character outside the run ends the read. In `https://api.${ZONE}/a` only `api.` is checked.
- The reader does not follow a user part past `@`. In `https://user@api.example.com` only `user` is checked.
- Other schemes, addresses put together from parts and shell files outside `scripts/` are not read.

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
  head must always have that array, even when empty. Its
  `connected-address-path-stage` must equal `PATH_RULE_STAGE` (8).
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
