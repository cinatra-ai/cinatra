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
| `core-outside-system-gate.allow.json` | `hosts`: a host, or a host with a path prefix (`code.example/our-org`), mapped to a reason category. `dependencies`: a package mapped to a category. Each category is named and explained in `categories`. |
| `core-outside-system-gate.recorded.json` | `hosts`: `{ host, file, count, issue }`. `dependencies`: `{ name, manifest, issue }`. |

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

  In that text, the check reads every `http://`, `https://`, `ws://` or `wss://` URL, with
  the scheme in any letter case (`HTTPS://`). It parses the URL with the WHATWG `URL` and
  takes the host the parser gives (lower case; an internationalised name in its ASCII
  form), without the user part, the port and a trailing dot. It also takes the path. A
  candidate that the parser rejects (for example a port above 65535) is still read: its
  host is the text host in lower case.
- **Judgment.**
  - A URL is allowed when its host is an allow-list key. It is also allowed when host plus
    path is a path-prefix key, or starts with that key followed by `/`, so the prefix ends
    at a path-segment border. The comparison is in lower case, on the path that the `URL`
    parser returns: `.`, `..` and `%2e` segments are resolved first, so
    `code.example/our-org/../other` is outside the prefix `code.example/our-org`.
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

- A host built at run time from variables, configuration or environment values
  (`https://${host}/x`).
- A host that runs into a substitution (`https://api.${region}.x`,
  `https://svc.example${path}`).
- A URL without one of the four schemes (`//host/x`, `ftp://`, `mailto:`), and a bare host
  name without a scheme.
- A placeholder at the start of the host (`https://<host>`, `https://{tenant}.x`).
- Comments, regular expression literals, and number or identifier positions.
- Files outside `src/` and `packages/<name>/src/`. This covers `scripts/`, `config/`,
  `docker/`, root files, and the parts of `packages/<name>/` outside `src/`.
- JSON and other data files.
- Symbolic links to files or directories.
- Dev, peer and optional dependencies, and the dependencies a dependency pulls in.
- Deliberate evasion, such as a host joined from pieces or a scheme split from its host.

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
