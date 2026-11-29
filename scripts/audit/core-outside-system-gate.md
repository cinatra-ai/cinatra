# Core depends on no vendor SDK

Check: `scripts/audit/core-outside-system-gate.mjs` (cinatra#5059, part of cinatra#5056).

The host rule (core names no outside host) is not part of this check yet. It stays open on
cinatra#5059 and comes back in another form. The script and file names stay for that reason.

## Rule

Talking to an outside system is connector work. Core may depend only on the packages that
its committed allow list holds. Everything else fails. The check uses no list of vendors or
words. It lists what core MAY depend on, so it holds for any vendor and any extension.

The vendor SDKs that are on main when the check lands are recorded once. Each record names
its manifest and the issue that removes it. The record can only shrink.

## Data files

| File | Holds |
|---|---|
| `core-outside-system-gate.allow.json` | `dependencies`: a package mapped to a category. Each category is named and explained in `categories`. |
| `core-outside-system-gate.recorded.json` | `dependencies`: `{ name, manifest, issue }`. |

The recorded dependencies today:

| Package | Manifest | Issue |
|---|---|---|
| `@anthropic-ai/sdk` | `packages/llm/package.json` | cinatra#4525 |
| `@google/genai` | `packages/llm/package.json` | cinatra#4525 |
| `openai` | `packages/llm/package.json` | cinatra#4525 |
| `@nangohq/node` | `package.json` | cinatra#5067 |
| `@nangohq/frontend` | `packages/sdk-ui/package.json` | cinatra#5067 |
| `octokit` | `packages/skills/package.json` | cinatra#5069 |

## What the check reads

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

### Base guard

The recorded list only shrinks against the base branch. A new recorded dependency fails.

The guard is `scripts/audit/lib/floor-base-guard.mjs`, the same guard as the other floors.
It finds the base in this order:

1. `CORE_OUTSIDE_SYSTEM_BASE`;
2. else the pull request's base branch. If the checkout does not have it, the guard fetches
   it one commit deep;
3. else (a push, a merge group or a local run) there is no base, and nothing is compared.

Special cases:

- If the base holds neither the script nor the list, this is the change that introduces
  the check, and nothing is compared.
- If the base holds the script but not the list, or the list cannot be read, the check fails
  closed.

The allow list is not guarded against the base. A dependency of core's own is added in the
pull request that needs it, and the reviewer sees it there.

## What the check does not read (stated limits)

- Dev, peer and optional dependencies, and every other manifest field. No core manifest lists
  a vendor SDK under `peerDependencies` or `optionalDependencies` today. Reading those fields
  is a next stage.
- An alias (`"name": "npm:other@1"`) or a `git:`, `file:` or URL value. The check judges the
  key, which is the name the code imports. The package behind an alias is not read.
- What a dependency pulls in transitively (the lockfile).
- Manifests other than the root and `packages/<name>/package.json`. The extension packages
  under `extensions/` are held by the extension gates.
- The host rule (see the top).
- Deliberate evasion.

## Running it

```sh
node scripts/audit/core-outside-system-gate.mjs            # the check over this tree
node scripts/audit/core-outside-system-gate.mjs --root DIR # the check over another tree
node scripts/audit/core-outside-system-gate.mjs --census   # every dependency per manifest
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
