# Core puts nothing into an outside system itself

Check: `scripts/audit/core-outward-write-gate.mjs` (cinatra#7962, first stage, part of cinatra#7956).

An agent puts something into an outside system: a step of its flow calls the tool of a
connector. Core asks the person, checks the right and the recorded decision, and carries that
call. Core does not start such a write itself.

The check runs in the root suite through `scripts/audit/__tests__/core-outward-write-gate.test.mjs`.
`node scripts/audit/core-outward-write-gate.mjs --census` prints every import it finds.

## What it judges

Files, by what they import. It reads the tracked `.ts` and `.tsx` files under `src/` and
`packages/`, without tests, and without `packages/sdk-extensions`, which declares the contracts.

- **Writers** (`WRITERS`): eight functions of core that write outside. A file that imports one by
  value, or passes it on by value, must be on the list. A type-only import or re-export is no use.
- **Contracts** (`CONTRACTS`): the connector contracts that can write, with their types, their
  capability ids and the functions that hand out a client. A file that imports one, as a type or
  a value, must be on the list.
- **A module taken as a whole** (`import * as`, `import(...)`, `export * from`): counts for the
  watched names of that module. The first two count only when the file also names them.

A watched name that its file no longer declares fails the check, so a rename corrects the sets.

## The list

`scripts/audit/core-outward-write-gate.recorded.json`. An entry names a file and its watched imports.

- `allowed`: the file may hold the import. Each entry has a reason and a kind: `agent call`,
  `core function`, `administrator`, `account mail`, `hands out a client`, `reads only`.
- `recorded`: core writes itself there today. Each entry names the issue that removes it. This part
  may only shrink: against the base branch a new import fails.

An import that is not listed fails. A listed import that is gone fails until its entry is corrected.

## Rows

Each row is one test with the same number.

| Row | Case | Result |
|---|---|---|
| 1 | a file imports a writer by value, also under another name, or passes it on | fails |
| 2 | a file takes the module of a writer as a whole | fails |
| 3 | a file imports a contract, as a type or a value | fails |
| 4 | a type-only import or re-export of a writer; a function of the file's own under its name; a test | passes |
| 5 | a listed import / one that is gone, or an entry without its issue or reason | passes / fails |
| 6 | against the base branch: a new recorded import / a removed one | fails / passes |
| 7 | a watched name is no longer in its file | fails |
| 8 | the real tree | passes |

## Next stage

- A listed file can add a further write without a change of the list. The check does not read calls.
- A client handed to a file that imports none of the watched names is not followed.
- A capability asked for by a written-out id is not read.
- Agent-to-agent calls, installs from the marketplace and the traffic to a model provider are not
  read. The skill upload to a model provider is cinatra#5117.
