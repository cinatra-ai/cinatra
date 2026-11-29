# Core names no outside host and depends on no vendor SDK

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

## Rule

Talking to an outside system is connector work. Core may name only the hosts and the
dependencies that its committed allow list holds. Everything else fails. The check uses
no list of vendors or words. It lists what core MAY name, so it holds for any vendor and
any extension.

The outside hosts and vendor SDKs that are on main when the check lands are recorded
once. Each record names the issue that removes it. The record can only shrink.

## Data files

| File | Holds |
|---|---|
| `core-outside-system-gate.allow.json` | `hosts`: a host, mapped to a reason category. A key is a whole host and nothing else: a key that holds a `/` (a path or a scheme) makes the list malformed, and the check fails. `dependencies`: a package mapped to a category. Each category is named and explained in `categories`. |
| `core-outside-system-gate.recorded.json` | `hosts`: `{ host, file, count, issue }`, with an optional `note` that says why the entry is there. `dependencies`: `{ name, manifest, issue }`. |

## What the check reads

### Host rule

- **Files.** Every `.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`, `.cjs`, `.js` and `.jsx` file under
  `src/` and under `packages/<name>/src/`. The check walks them with the product-file walker
  of `scripts/ci/core-extension-border-gate.mjs` (`walkProductFiles`, `isProductFile`). These
  are left out:
  - the directories `node_modules`, `.git`, `.next`, `.turbo`, `dist`, `build`, `coverage`,
    `__tests__`, `tests`, `__stubs__`, `__mocks__`, `__fixtures__` and `__snapshots__`;
  - the generated trees `src/lib/generated`, `src/lib/authz/__generated__` and
    `src/lib/object-history/__generated__`, and the design fixture tree
    `src/app/design-fixtures`;
  - test, spec, fixture and story files and test runner configuration (by file name);
  - declaration files (`.d.ts`, `.d.mts`, `.d.cts`);
  - the fixture and test helper modules `fixtures.*`, `conformance-fixtures.*` and
    `testing.*`;
  - documents (`.md`, `.mdx`) and every other kind of file.
- **Positions**, read with the TypeScript parser:
  - every string literal, JSX attribute strings included;
  - every template literal without a substitution;
  - every literal span of a template with substitutions (head, middle and tail);
  - JSX text between tags.

  The check reads the **host** of each URL in that text, and nothing else of the URL. A
  regular expression finds only where a URL starts: `http://`, `https://`, `ws://` or
  `wss://`, with the scheme in any letter case (`HTTPS://`). The candidate runs from the
  start to the first whitespace, to the next URL start, or to the end of the literal span.
  A host never holds `://`, so the next URL start never cuts a host. No list of characters
  decides where a host ends: the WHATWG `URL` parser separates the host from port, path,
  query and fragment. The host is `url.hostname` (lower case; an internationalised name in
  its ASCII form; percent-escapes in the host decoded, so `a%5fb.net` is `a_b.net`), without
  the user part, the port and a trailing dot.
- **Prose around a URL.** The check handles only what the parser does not. The parser
  drops a trailing `?` or `:` itself and keeps a trailing `.` (the check removes it from
  the host). It keeps `,`, `;`, `!`, `'`, `"`, a backtick, `)` and `}` in the host, so
  `(https://host)` would give the host `host)`, and it rejects a trailing `]` or `>`. So the
  characters `.` `,` `;` `:` `!` `?` `'` `"` backtick `)` `]` `}` `>` are cut from the end
  of the candidate only, one at a time, before it is parsed. A character the URL needs is
  never cut: a closing `)` `]` `}` `>` is cut only when the candidate holds no matching
  opener (`(` `[` `{` `<`) after the scheme. So `http://[::1]` keeps its bracket, and
  `(https://host)` and `https://host].` lose theirs. A character inside the candidate is never
  cut: `https://own.net'.outside.net` is the host `own.net'.outside.net`, not `own.net`.
- **A candidate the parser rejects** (a port above 65535, `%2F` in the host) is never
  skipped and never guessed. It is its own finding, "a URL the parser cannot read: <the
  candidate, cut to 80 characters>", and fails unless that exact text is recorded for its
  file in `core-outside-system-gate.recorded.json`. The real tree holds no such candidate
  today.
- **No host named.** These are not reported: a candidate with nothing after `://`
  (`"https://"` as a prefix, `https://...` in prose); a placeholder that starts the host
  (`https://<host>`, `https://{tenant}.x`); in a template head or middle, a candidate that
  reaches the end of the span inside its authority, because the substitution cuts it
  (`https://api.${region}.x`). A host that is complete before a port is read
  (`http://127.0.0.1:${port}`).
- **User part in a template.** A template literal is a sequence of literal spans separated
  by substitutions. When a candidate reaches the end of a span without a `/`, `?` or `#`,
  its authority may continue after the substitution, so the check looks at the following
  spans of the same template, each up to its first `/`, `?`, `#` or whitespace. The first
  stretch that holds an `@` decides: the host is the part after the last `@` (with an
  optional `:port`), taken from the URL parser as `scheme://` + that part. The text before
  the substitution was user information and is not a host. So `https://user:${pw}@host.net/x`
  and `https://${u}:${p}@host.net` are the host `host.net`. If no span holds an `@` before
  a delimiter, the rule above applies unchanged.
- **Judgment.**
  - A URL is allowed when its host is an allow-list key: the exact, whole host.
  - A host that is not allowed and not recorded for its file fails.
  - A recorded host fails when its count in that file differs from the record. If the count
    went down, write the lower count. If the host is gone, remove its entry.
  - An allow-list key that no URL uses fails.

### Dependency rule

- **Files.** The root `package.json` and every `packages/<name>/package.json`.
- **Positions.** The keys of `dependencies`. The check does not read `devDependencies`,
  `peerDependencies`, `optionalDependencies` or any other field.
- **Judgment.**
  - A dependency that is not allowed and not recorded for its manifest fails.
  - A recorded dependency that is no longer in its manifest fails.
  - An allowed dependency that no manifest declares fails.

### Base guard

The recorded list only shrinks against the base branch. A new recorded host, a raised
count or a new recorded dependency fails.

The guard is `scripts/audit/lib/floor-base-guard.mjs`, the same guard as the other floors.
It finds the base in this order:

1. `CORE_OUTSIDE_SYSTEM_BASE`;
2. else the pull request's base branch. If the checkout does not have it, the guard fetches
   it one commit deep;
3. else (a push, a merge group or a local run) there is no base, and nothing is compared.

Special cases:

- If the base holds neither the script nor the list, this is the change that introduces
  the check, and nothing is compared.
- If the base holds the script but not the list, the check fails closed.

The allow list is not guarded against the base. A host of core's own is added in the pull
request that needs it, and the reviewer sees it there.

## What the check does not read (stated limits)

- The path of a URL, and its query and fragment. A host is allowed or it is not. So a host
  that serves both core's own pages and an outside API cannot be split by path. Such a host
  is not on the allow list, and each file that names it is recorded. `github.com` is one:
  the files that only link to core's own repository or documentation are recorded with
  cinatra#5059 and the note "a link to core's own repository; an allow-list entry scoped by
  a path is a later stage".
- A host built at run time from variables, configuration or environment values
  (`https://${host}/x`).
- A host that runs into a substitution (`https://api.${region}.x`,
  `https://svc.example${path}`). The same holds for a host that is cut by a substitution
  after user information (`https://${u}@api.${region}.net`). A host that follows user
  information is read (`https://user:${pw}@host.net`).
- A host that the parser writes in another form (`127.1` is `127.0.0.1`, `0x7f.1`, a
  full-width letter, a soft hyphen). The check judges the form the parser gives, which is the
  one `fetch` connects to, so an allow-list key uses that form.
- A URL without one of the four schemes (`//host/x`, `ftp://`, `mailto:`), and a bare host
  name without a scheme.
- A placeholder at the start of the host (`https://<host>`, `https://{tenant}.x`).
- Comments, regular expression literals, and number or identifier positions.
- Files outside `src/` and `packages/<name>/src/`. This covers `scripts/`, `config/`,
  `docker/`, root files, and the parts of `packages/<name>/` outside `src/`.
- JSON and other data files.
- Symbolic links to files or directories.
- Dev, peer and optional dependencies, and the dependencies a dependency pulls in.
- Deliberate evasion, such as a host joined from pieces, a scheme split from its host, or a
  tab or line break written inside a host.

## Running it

```sh
node scripts/audit/core-outside-system-gate.mjs            # the check over this tree
node scripts/audit/core-outside-system-gate.mjs --root DIR # the check over another tree
node scripts/audit/core-outside-system-gate.mjs --census   # every host per file and every dependency
```

Tests:

- `scripts/audit/__tests__/core-outside-system-gate.test.mjs` covers the rules on fixture
  trees, plus one run over the real tree.
- `scripts/audit/__tests__/core-outside-system-gate-base.test.mjs` covers the base guard in
  git fixtures.

Both run in CI through the root Vitest include `scripts/audit/__tests__/**/*.test.{ts,mjs}`
(`vitest.config.ts`). The step "Root Vitest suite (wholesale — gate of record)"
(`pnpm test:root`) runs that include, in the job `perpetual-core` of
`.github/workflows/build-image.yml`. That job checks out with `fetch-depth: 0`, so on a pull
request `origin/<base>` is there for the base guard.
