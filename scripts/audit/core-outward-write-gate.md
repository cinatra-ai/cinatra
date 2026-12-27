# Core puts nothing into an outside system itself

Check: `scripts/audit/core-outward-write-gate.mjs` (cinatra#7962, first stage, part of cinatra#7956).

An agent puts something into an outside system: a step of its flow calls the tool of a
connector. Core asks the person, checks the right and the recorded decision, and carries
that call. Core does not start such a call itself, from a background job, a server action
or a helper.

The check runs in the root suite through `scripts/audit/__tests__/core-outward-write-gate.test.mjs`.
`node scripts/audit/core-outward-write-gate.mjs --census` prints every use it finds.

## What it reads

The tracked `.ts` and `.tsx` files under `src/` and `packages/`, without tests, fixtures and
`.d.ts`, parsed with the TypeScript parser. It compares names from two fixed sets. It does
not read texts.

- **Writers** (`WRITERS`): eight functions of core that write outside. Every use of one as a
  value counts: a call, a member of its module, a hand-over. An import's or a destructuring's
  other name is followed. A use inside a writer's own body does not count, because the
  callers of that writer are judged.
- **Contracts** (`CONTRACTS`): the writing members of nine contracts (mail, content of a
  site, social posts, CRM, project tool, repository). A call of such a member counts in a file
  that names the contract: its type, a function that hands out its client, or its capability id.

A writer that its file no longer declares and a contract that no longer has a listed member
fail the check, so a rename corrects the sets in the same change.

## The lists

`scripts/audit/core-outward-write-gate.recorded.json`. The key of an entry is file, function
and write. `count` is the number of uses (1 when absent).

- `roads`: uses that are fine. Each has a reason and a kind: `agent call` (carries the call of
  an agent's step or a model), `tool list` (reads which tools a site offers), `administrator`
  (an administrator's own act on a settings page), `account mail` (the mail of a person's own
  account). A new road is a reviewed change.
- `recorded`: the places on main where core writes itself, each with the issue that removes
  it. This list only shrinks. Against the base branch a new entry or a higher count fails.

A use on none of the lists fails. A further use in a listed function fails. An entry whose
use is gone fails until it is removed.

## Rows

Each row is one test with the same number.

| Row | Example | Result |
|---|---|---|
| 1 | a helper calls a writer | fails |
| 2 | a background job in the job table calls a writer | fails |
| 3 | a server action calls a writer under an import's other name | fails |
| 4 | a writer from `await import(...)`, destructured | fails |
| 5 | a writer from `import(...).then(({ writer: other }) => other())` | fails |
| 6 | a writer handed on as a value | fails |
| 7 | a writer as a member of its module | fails |
| 8 | a writing member on the client that a function hands out | fails |
| 9 | a writing member, the contract named by its type | fails |
| 10 | a writing member, the contract named by its capability id | fails |
| 11 | a writing member destructured from its client | fails |
| 12 | every writer and every writing member, with every name of its contract | fails |
| 13 | a reading member of a contract | passes |
| 14 | a member of the same name in a file that names another contract only | passes |
| 15 | a writer named in a type only | passes |
| 16 | a writer exported on under its own name | passes |
| 17 | a function of the file's own under a writer's name | passes |
| 18 | a test file | passes |
| 19 | a writer that uses another writer | passes; its callers are judged |
| 20 | a listed road, a recorded place | passes |
| 21 | a further use in a listed function | fails |
| 22 | an entry whose use is gone | fails |
| 23 | an entry without issue, kind or reason, or listed twice | fails |
| 24 | against the base branch: a new recorded place / a removed one | fails / passes |
| 25 | a writer that is no longer in its file | fails |
| 26 | a contract that no longer has a listed member | fails |
| 27 | the real tree | passes |
| 28 | a writer exported under another name | fails |

## Limits and next stage

- A client that one file hands to another file that does not name the contract is not followed.
- Agent-to-agent calls, installs from the marketplace and the traffic to a model provider are
  not read. The skill upload to a model provider is cinatra#5117.
- Core code that builds content for one outside system without sending it is not read.
- A new contract with writing members is added to `CONTRACTS` by the change that brings it.
