# Core puts nothing into an outside system itself

Check: `scripts/audit/core-outward-write-gate.mjs` (cinatra#7962 and cinatra#8001, first stage, part of cinatra#7956).

An agent puts something into an outside system: a step of its flow calls the tool of a
connector. Core asks the person, checks the right and the recorded decision, and carries that
call. Core does not start such a write itself.

Why it exists: core wrote outside by itself in the places the list records, and a new one must be
stopped before it lands. Row 9 writes that violation out as code. The same check holds that core
has no project logic (rows 10 and 11): a project tool is changed and read by its agent.

The check runs in the root suite through `scripts/audit/__tests__/core-outward-write-gate.test.mjs`.
`node scripts/audit/core-outward-write-gate.mjs --census` prints every import it finds.

## What it judges

Files, by the module they import, by two written-out ids, by four table names, by the columns of a
table for tasks, the fields of a type or a zod schema for them and the operations on them, and by two members of a client. It reads the tracked `.ts`, `.tsx` and `.d.ts` files under
`src/` and `packages/`, without tests, and without `packages/sdk-extensions`, which declares the
contracts. In a `.d.ts` file it reads all of this but the tables. TypeScript resolves each import with the paths of `tsconfig.json` and the installed
workspace packages.

- **Writers** (`WRITERS`): seven functions of core that write outside or queue such a
  write. They count by value.
  A type-only import or export is no use, wherever on its way the name became a type.
- **Contracts** (`CONTRACTS`): the connector contracts that can write, with their types, their
  capability ids and the functions that hand out a client, and the two services of the host that
  carry a call to a connected site or to Google. They count as a type and as a value.
- **Project tools and project templates** (`PROJECT_FILES`, `PROJECT_NAMES`): every export of the
  SDK's five contract files for them, the two capability ids, and the function that reads a task
  back. They count like contracts, but an entry can only stand under `recorded`, never `allowed`.
  The same holds for the whole file that declares one of them.
- **Members that change a connected site** (`MEMBERS`): `webhookSubscriptions.register` and
  `webhookSubscriptions.remove`, reached through the client that manages the connection of a WordPress
  site (`WordPressInstanceAdminClient`) or through the service core offers to connectors
  (`HostWordPressMcpService`). They put a webhook on the site or take it away. The other members of that
  client, and all members of the client of a Drupal site, change only what core keeps about the
  connection, so a file may use them freely. See below.
- **Written-out ids** (`PROJECT_IDS`): a string that is exactly `pm-provider` or `pm-work-store`, the
  capability ids of the project tools, wherever it stands in the code. A comment is not read. The list
  holds the id in its quotes, and only under `recorded`.

- **Tables of a project tool** (`PROJECT_TABLES`): a table with the database name
  `agent_run_pm_links`, `project_instances`, `project_leases` or `project_dispatch_attempts`, declared
  through drizzle or made by SQL text (see below). Through drizzle: a call of
  `pgTable`, or of `table` on `pgSchema(...)` or on a `const` that holds it. What these names stand for is
  read in the scope of the call (`tablesOf`), so the same name elsewhere in the file changes
  nothing. The list holds it as `table <name>`, only under `recorded`. Each
  declaration counts: a further one of the same name in a file is `table <name> #2`.
- **A table for tasks** (`TASK_NAMES`, `TASK_FIELDS`): a table declared through drizzle or made by SQL text that has `title` or
  `name` together with one of the planning fields `dueDate`, `dueAt`, `dueOn`, `deadline`, `startDate`,
  `assignee`, `assignees`, `assigneeId`, `assigneeIds`, `dependsOn`. `due_date` is read as `dueDate`. The
  keys of its columns and their database names are read. In drizzle the columns are read where they are written in
  the declaration: braces, or the braces that an arrow function or an ordinary function expression returns, each also in
  brackets or with `as` (`as const`) or `satisfies` behind it. The list holds it as `task table <name>`.
  Tables, by drizzle or by SQL text, are read in `.ts` and `.tsx` files only, not in `.d.ts` files: such a file only declares and runs nothing.
- **SQL text** (`textTablesOf`): each text and each template of a file that holds
  `CREATE TABLE <name> (...)`, in any place of the text, also with `TEMP` or `UNLOGGED`, `IF NOT EXISTS`, a schema,
  and names with or without quotes. The columns are the first name of each part between the brackets. A
  comment in the SQL, also one that holds another comment, and a text in single quotes are left out. A `const` of the file with a written-out text that is
  put into a template is read as that text. Any other value put in stands as the file writes it, so such a table for
  tasks is named `task table ${...}`. `ALTER TABLE`, an index and a query make no table.
- **An operation on tasks** (`TASK_OPERATIONS`): `createWorkItem`, `updateWorkItem`, `closeWorkItem`,
  `getWorkItem`, `getWorkItemByKey`, `listWorkItems`, `upsertTriggerTask`, `readTriggerTask` and
  `deleteTriggerTask`, the operations of the SDK's contracts for project tools. Each place counts that
  declares a function, a method, a member or a variable that holds a function (`const b = async () => ...`)
  with this exact name, each that assigns a function to such a variable later (`b = () => ...`, also `??=`,
  `||=` and `&&=`), and each that takes it out of an
  object (`a.b`, `a["b"]`, `const { b } = a`), whatever the type of the object. A variable in brackets
  (`rows[b]`) names no member. Any other variable is not read,
  and neither is a parameter, a rest element, a loop or `catch` variable or an import. A parameter taken
  apart in a function type or in a declaration without a body takes nothing. The list holds it as
  `operation <name>`.

Both stand only under `recorded`, and a further place of the same name in a file is `#2`.

- **A type for tasks**: an `interface`, a `type` or a `class`, or a type without a name, at any place in a
  `.ts`, `.tsx` or `.d.ts` file, that has one of `TASK_NAMES` together with one of `TASK_FIELDS`, spelled
  as for a table. TypeScript says which members it has, those it takes from another type or from another file of
  core among them, with the options of the product's `tsconfig.json`. Of a type that is one of several (`A | B`),
  each is read by itself. A member counts when it can hold a value: a method, a member whose type is only ever a
  function signature, a `static` member and one that is never there or only `null` (`dueDate?: never`) do not. Neither does a member of one of TypeScript's
  own types (`name` of an `Error`), nor one whose type is `any` or comes from an outside package.
  A declaration with type parameters (`interface Page<X> { title: string; dueDate: string; body: X }`) is read by its
  members, and a type that takes one in (`Page<Task>`) by the members it then has. A member counts when its own type does not
  depend on a type parameter: `title: string` does, `title: X`, `title: keyof X` and `title: X[]` do not.
  A type that takes in the type of a value (`typeof x`) is read when core writes that value out or declares it with a type, see
  "The type of a value". Not read is one that takes in a part from an outside package or the type of any other
  value, and one that is itself made of a type parameter (`X & { ... }`), see "Next stage".
  An `interface` or a `class`, with a name or without one, is always read by what its own body writes: one that writes a title or
  a name and a planning field there fails, whatever its base or its type parameters are
  (`interface Row extends React.ComponentProps<"li"> { title: string; assignee: string }`). What an unread base has is not added.
  A type without a name is one written in braces (`tasks: { title: string; dueDate: string }[]`), put together with `&` or given by a condition (`A extends B ? ... : ...`),
  at a parameter, a result, a variable, a member or as what is given to another type (`useState<{ ... }[]>`), a mapped type
  there, and a class without a name. Of an `A & B` that is read, and of a condition that is decided, the whole counts and not its parts; beside a part that is not
  read, braces that hold a title and a planning field count by themselves
  (`React.HTMLAttributes<HTMLElement> & { title: string; dueDate: string }`), and so do those in a condition that names a type
  parameter (`X extends true ? { title: string; dueDate: string } : { error: string }`). One that stands inside a type for tasks is not
  counted again. The failure names a type as `type <name>`, or as `type without a name in line <n>`. It cannot be put on the list, so nothing is compared with the base branch.
- **A zod schema for tasks**: a schema whose list of fields has one of `TASK_NAMES` together with one of `TASK_FIELDS`, spelled as for a table
  (`z.object({ title: z.string(), dueDate: z.string() })`). It fails by itself, with or without a `z.infer`, as `schema in line <n>`. It cannot be put on
  the list either. Read are these forms, at any place in such a file, and no others:
  - the calls `z.object`, `z.strictObject` and `z.looseObject`, whatever is called on them (`.strict()`). zod is known by the import from `zod` or
    `zod/...`: `import { z }`, `import { z as x }`, `import * as z`, `import z`;
  - the fields in the braces of the call, also one whose name is a constant with a written-out text (`[DUE]`);
  - a list of fields that a `const` holds, in the same file or in another one of core, spread into the braces or given as the argument
    (`z.object({ ...DUE_FIELD, title: z.string() })`, `z.object(TASK_FIELDS)`). Its value is written in braces, also with `as const` or `satisfies` behind them, in
    `Object.freeze(...)`, or with a written type of the `const`. What is spread into these braces is read the same way;
  - a choice between such lists (`wide ? A : B`, `A ?? B`, `wide && A`). Each is read by itself, and the condition adds no field. Of several choices in
    one list every combination counts.

  A spread from an outside package adds no field and hides none that core writes beside it. What a field holds is not asked, so one that is never there
  (`dueDate: z.never()`) counts too. A nested schema counts only by its own fields, and one inside a schema for tasks is not counted again.
  Every other way to a schema or to its fields is out, see "Next stage".

**The type of a value** (`valueUnread`). `typeof x` is read, at each place of a type and also in `(typeof LIST)[number]`,
`keyof typeof x`, `(typeof x)["a"]`, `typeof x.a`, `ReturnType<typeof f>` and `Parameters<typeof f>`, when `x` is one of these, in the same
file or in another one of core:

- a variable (`const`, `let`) or a parameter with a written type. That type is then read as anywhere else;
- a variable without one whose value is written out: a text, a number, `true`, `null`, `undefined`, a template, an object
  in braces, a list, the name of another such variable or a member of it, each also in brackets, with `as`, `as const`, `as const satisfies` or `!` behind it, or in
  `Object.freeze(...)`. With `as Row` and with `Object.freeze<Row>(...)` the written type is read, not the value. What is spread into an object or a list (`...due`), and each element of a list, has to be such a value too. What a member of an
  object holds is asked for only when the member is taken out, as in a type in braces: `{ title: "", dueDate: load() }` has both fields;
- a function whose parameters and result have written types, or one without a written result that gives such a value directly
  (`() => ({ title: "", dueDate: "" })`).

A member is taken out of a value as `held.row`, `held?.row`, `held["row"]` or `held[KEY]`, where the type of `KEY` is a text or a number that is
written out. Then only that member counts, not those beside it. That is so for a value written out and for one with a written type:
braces, an interface, a `Record` or a mapped type with written keys, `Readonly`. An element of a list (`LIST[0]`, `LIST[at]`) counts as the
whole list. TypeScript can give several values one type (`[{ row: a }, { row: b }]`): the member is then looked for in each of them. Of a written tuple (`[A, B]`)
the member of the element that is taken counts; when the tuple stands in a member itself (`held.list[0].row`), that of each element. A key that no member has is given by the index signature (`[id: string]: Row`, `Record<string, Row>`), and then only that counts, not the
members beside it. So it is with a key that is only known as a `string` or a `number`, also in one dictionary inside another one
(`held[group][id]`, `held.groups["row"]`) and in a type (`Held[string]["row"]`). For a key that is a number, an index signature
for a `string` and one for a `number` both count, and so does each member of an object with a key that is put together (`{ [at]: row, other }`). A key with another type than a text (`typeof KEY`, `keyof typeof held`, a member of an enum) counts
as the texts and numbers that its type names, and each member that they name counts.

`Parameters` reads only the parameters of a function, and `ReturnType` only its result. Where a condition or `Extract` chooses the function,
all of its parts are read.
The type behind `satisfies` says whether a text in the value stays that text and whether a list has fixed places. So a value with `satisfies` is
not read, unless `as const` stands before it and no function or call in it. Each part of a template counts
where its text can stay what is put together: with `as const`, as a key in brackets, or in what is given to a call (`Object.freeze`). As the value
of a name, a member or a list, or as what an arrow function gives, it is any `string`. A key that takes a member out is no known key when it is
such a value, or one that is not written out; only a number that takes an element out of a list without fixed places may be any. A name of a member that is put together from such
a value (`[KEY]: string`, with `const { KEY } = NAMES`) is not known either, also in a written type; a member of an enum and a static field of a class that is written as a text are.

A variable whose written type gives a choice (`const key: "a" | "b" = field`) has the one that its first value has, so that value counts beside the type. `null`,
`undefined` and `boolean` are no choice.

A field of a class without a written type (`row = { ... }`) is read by its value in the same way when it is taken out (`Props["row"]`).
The value itself is no type: it counts where a type is made of it.

A table or a type with a title or a name and one of these planning fields can have nothing to do with a project tool. Core has none today.
If one is needed, name it to the maintainers: `TASK_FIELDS` is then made narrower. It is not recorded.

A file must be on the list when it takes one of them in one of these ways:

- **By name** from any module: `import { a }`, `export { a } from`, `import("...").A` as a type,
  `const { a } = await import("...")`, `({ a } = await import("..."))`, `(await import("...")).a`, the
  same with `require`, `import("...").then(({ a }) => ...)` and
  `const [{ a }] = await Promise.all([import("...")])`. What counts is the declaration behind the name. Another name, a subpath or a file in between changes
  nothing. A harmless function of the same module does not count, and neither does a function of the
  same name declared elsewhere.
- **A file that declares it or passes it on, as a whole**: `import * as m`, `import("...")`, `require("...")`,
  `import m = require("...")`, `export * as m from`. This counts whatever the file then does with it;
  a file that needs a harmless function takes it by name. The list says `* from <file>`, the file that is
  taken. A file passes a name on with `export { a } from`, `export * from` or `import { a }` and `export { a }`, over
  as many files as there are. A writer that is passed on as a type does not count.
- **`export * from`** such a file: each writer and contract that it gives counts.

A member of `MEMBERS` counts at each place that takes it out of its object: `a.b`, `a?.b`, `a["b"]`,
`a?.["b"]`, `const { b } = a` and `const { ["b"]: c } = a`, also under another name, in a parameter or in a nested pattern, whether it is called there
or handed on. TypeScript says which declaration the member has, so it makes no difference where the file got
the client from, and a `register` of another object does not count. Neither does a use as a type, or a
parameter taken apart in a function type or in a declaration without a body: nothing runs there. The list
holds the member once for each place: the second one in a file is `webhookSubscriptions.register #2`. So the
one file that passes the connector's own call on is listed, and a call that core adds to that file fails.

A watched name or member that its file no longer declares, or a contract file that is gone, fails the check. So
does a source file that git tracks and the working tree does not hold: the failure names it.

## The list

`scripts/audit/core-outward-write-gate.recorded.json`. An entry names a file and what it takes: its
imports, and its uses of a member of `MEMBERS`.

- `allowed`: the file may hold the import. Each entry has a reason and a kind: `agent call`,
  `core function`, `administrator`, `account mail`, `hands out a client`, `reads only`.
- `recorded`: core writes itself there today. Each entry names the issue that removes it. This part
  may only shrink: against the base branch a new import fails. The record of a table or
  of an operation is no growth only when the base file holds it that often; the base's list alone does
  not count for them.

An import that is not listed fails. A listed import that is gone fails until its entry is corrected.

## Rows

Each row is one test with the same number.

| Row | Case | Result |
|---|---|---|
| 1 | a file imports a writer by value, also under another name or over another file, or passes it on | fails |
| 2 | a file takes the file of a writer or a contract, or a file that passes one on, as a whole / names a harmless function of it | fails / passes |
| 3 | a file imports a contract, as a type or a value, also in a declaration file | fails |
| 4 | a type-only use of a writer, in each form and also over a file in between; another function of the same name, the file's own or imported; a test | passes |
| 5 | a listed import / one that is gone, or an entry without its issue or reason | passes / fails |
| 6 | against the base branch: a new recorded import / a removed one | fails / passes |
| 7 | a watched name is no longer in its file; a tracked source file is missing from the working tree | fails |
| 8 | the real tree | passes |
| 9 | core puts an approved text into an outside system by itself: through a connector's client, a tool of the website, a publishing function core has already, the service core offers to connectors, the client of a repository, or a request to Google | fails |
| 10 | a file imports a contract of a project tool or a project template / a type of core's own with the same name | fails / passes |
| 11 | such an import, or the whole file that declares one, under `recorded` / under `allowed` | passes / fails |
| 12 | the id of a project tool's capability written out in core; other ids and a comment / under `recorded`, under `allowed` | fails, passes / passes, fails |
| 13 | a declaration of one of the four tables / under `recorded` / under `allowed`, another table name, a record whose declaration is gone | fails / passes / fails, passes, fails |
| 14 | against the base branch: a table record for a declaration the base holds / does not hold | passes / fails |
| 15 | a second declaration of a table in one file / a second record with one declaration / both recorded against a base that declares one, two | fails / fails / fails, passes |
| 16 | the base's list records a table that the base's source does not declare, and the change declares it | fails |
| 17 | core registers or removes a webhook of a connected site by itself, in each form in which the member is taken; beside a function type with the same parameter it counts once | fails |
| 18 | the other members of the client, those of a Drupal site, a use as a type, a parameter taken apart in a function type or a declaration without a body, a function of core's own with the same name | passes |
| 19 | the listed file that passes the connector's call on / a further call in that file / a listed one that is gone | passes / fails / fails |
| 20 | a contract no longer declares a watched member | fails |
| 21 | core declares a table for the tasks of a project tool | fails |
| 22 | each written form of such a table | fails |
| 23 | a table with a name and no planning field; a table with a planning field and no title or name; a value with such fields; a table in a `.d.ts` file | passes |
| 24 | core declares an operation on tasks, each of the nine and in each written form | fails |
| 25 | core takes such an operation out of an object / another name, a comment, a text, a binding of any other kind | fails / passes |
| 26 | such places under `recorded` / without an issue, under `allowed`, a record whose place is gone | passes / fails |
| 27 | against the base branch, for a table for tasks and an operation: as many places as the base's source holds, or fewer / one more | passes / fails |
| 28 | a table whose schema, `pgTable` or `pgSchema` has a namesake elsewhere in the file | fails |
| 29 | a call of a parameter that has the name of the schema or of `pgTable` | passes |
| 30 | a file with a table that does not parse | fails |
| 31 | core makes one of the four tables, or a table for tasks, by SQL text | fails |
| 32 | each written form of such a text | fails |
| 33 | other tables made by SQL text, other statements on those tables, a comment, a message | passes |
| 34 | such a table under `recorded` / under `allowed`, beside the same table through drizzle in one file; against the base branch as many places as its source holds, or fewer / one more | passes / fails; passes / fails |
| 35 | core declares a type for the tasks of a project tool, also when a list names it | fails |
| 36 | each written form of such a type | fails |
| 37 | other types; a type whose title, name or planning field is only a method, a function, `static`, never there or not known; a test, the SDK | passes |
| 38 | a type that takes in a part from an outside package / the same one with a part of core, or with a generic type of TypeScript's own, in its place | passes / fails |
| 39 | a type that takes in the type of a value that is not written out / the same one written down as a type | passes / fails |
| 40 | a type with type parameters, or that takes in such a type of core / one that is no type for tasks | fails / passes |
| 41 | a member with a part from an outside package / of core, taken out with one computed key after another, out of what a `Record` or a mapped type holds with a computed one, or out of a class with a computed one | passes / fails |
| 42 | a title or a planning field whose own type depends on a type parameter / the same one written down | passes / fails |
| 43 | a type that is itself made of a type parameter / the same one with that part written down | passes / fails |
| 44 | a type for tasks without a name, at each place where a type can stand, and a class without a name | fails |
| 45 | other types without a name, a decided condition that gives no type for tasks among them; one that has neither braces, `&` nor a condition, and one that has a title or a planning field only from a part that is not read | passes |
| 46 | an interface or a class, with a name or without one, whose own body writes a title and a planning field, beside a base or a type parameter that is not read | fails |
| 47 | beside such a base, a body that writes only one of them, or one of them not as a value | passes |
| 48 | a type that takes in the type of a value that is written out, or that is declared with a type | fails |
| 49 | other types of such values: the names or the texts in them, a list as a whole, a function, two choices | passes |
| 50 | for each way a value gets its type: with a part from an outside package / the same value with a part of core | passes / fails |
| 51 | the same for a member taken out of a value, for each way to take it and each way the value gets its type | passes / fails |
| 52 | the same for a member taken with a key that is not known, or out of a class field or a module | passes / fails |
| 53 | the same for an element of a list | passes / fails |
| 56 | the same for each of several values that TypeScript gives one type, whichever stands first | passes / fails |
| 57 | the same for a key that is a number, by all that can give it | passes / fails |
| 58 | the same for what `Parameters` and `ReturnType` take of a function | passes / fails |
| 55 | each written form of a value, `undefined`, `null` and `-1` among them, beside a type for tasks in a list | fails |
| 54 | the same for each way a key is given: a declared member, an index signature alone or beside members, a dictionary in another one, in a member or in a list | passes / fails |
| 59 | a value with `satisfies`, taken as a key, by its place in a list or by its names, or a template with an outside part as a key / with `as const` before `satisfies`, or with known parts | passes / fails |
| 60 | `Parameters` or `ReturnType` of a function that a condition or `Extract` chooses by a type from an outside package / of core | passes / fails |
| 61 | the name of a member, or a key, that is a member of an enum or a static field of a class written as a text / a field of an instance that a key with an outside part picks | fails / passes |
| 62 | a variable whose written type gives a choice, with a first value that has a part from an outside package / of core, or with `null` as the only other choice | passes / fails |
| 63 | a zod schema that lists a title or a name and a planning field, for each way to list them and each name of zod | fails |
| 64 | other schemas, a field in a nested schema, a part from an outside package | passes |
| 65 | `.extend`, `.merge`, `.shape`, a function taken out of zod, a list of fields given to something else, a JSON Schema | passes (a stated limit) |

## Forms left out on purpose

These forms were looked at one by one, and no rule was built for them (cinatra#8772). Each was counted in the 7797 TypeScript and
JavaScript files under `src/` and `packages/`, tests included, on 2026-12-31 at commit `2ae7ba0ed3b0`. There is none of them.

| Form | What the check does | Places |
|---|---|---|
| A variable with the name of an operation whose function another call makes: `const createWorkItem = wrap(async () => ...)` | not read | 0 |
| In SQL text a `CREATE TABLE` in a literal between dollar signs that is no `DO` block: `$$ CREATE TABLE ... $$` | counts, also when it is only a text | 0 |
| A template whose words `CREATE TABLE` come from a constant: `${CREATE} tasks (...)` | not read, unless the rest of the template holds both words too (`created_at`, `my_table`) | 0 |
| A mapped type whose type parameter stands only in the renamed key: `{ [K in 'value' as X]: string }` | read, although it is made of a type parameter | 0 |
| A table in a `.d.ts` file, by drizzle or by SQL text: `export const tasks = pgTable("tasks", { ... })` | not read. Such a file only declares and runs nothing: the language allows no such call there, and a text in it runs nowhere | 0, in the 2 such files the check reads |
| A list around braces that hold both fields, in a branch of a condition that is never reached: `A extends B ? { title: string; dueDate: string }[] : ...` | counts, although the type never becomes that branch | 0 |

The first one has no rule because the rule would refuse work that is fine. `const getWorkItem = rows.find((r) => ...)` holds an
item and `wrap(async () => ...)` a function, and both are a call that takes in a function. The check does not know what a call gives back.

## Next stage

- A name that a file takes from a module by a computed text (`const { ["a"]: b } = await import("...")`) is
  not read as a name: the module counts as taken as a whole.
- In SQL text these are not read: a table made by `CREATE TABLE ... AS`, `PARTITION OF` or `OF`, a column that
  `ALTER TABLE` adds, a statement that is itself a text in SQL (`EXECUTE '...'`), and a text that is put together with
  `+` or `join`. A name from another file or from a call (`${quoteIdent(NAME)}`) is not known, so one of the four tables written that way is
  not seen; a table for tasks is. The `.mjs` files, the migrations among them, are no source the check reads.
- What a member itself is comes from what core writes of it, in a written type and in the type of a value alike. An interface of core
  with an outside base (`interface Renderer extends React.FC { label: string }`) could be a function, which the check does not see, so
  `{ title: string; assignee: Renderer }` fails. Core has no planning field of such a type. Passing each one would also pass an
  `assignee` whose type is a person with an outside base. The same holds where the content of a member decides which type is taken:
  `Extract<Entry, { value: string }>` also keeps a choice whose `value` comes from an outside package, so the `title` of that choice counts.
  Not reading such a choice would also pass a type for tasks that is taken by its `kind` and holds an outside icon beside it.
- A type that takes in a part from an outside package is not read as one for tasks, also when one of the two fields stands in core's own
  base: `interface Row extends Dated { title: string }`, where `Dated` writes `dueDate` and has an outside base. The check does not read those
  packages, so it does not know what such a type holds. Only braces, or the body of an interface or a class, that hold both by themselves are read there. A `.mjs` file of core is not read either and counts the same.
  So a title or a planning field that only the outside part has is not seen either; no test shows that case.
- The type of a value that is not written out is not read: what a call gives (`const task = loadTask()`; only `Object.freeze` is known), a choice
  or a fallback (`a ? b : c`, `a ?? b`), what `await` or `new` gives, what is left or taken when a value is taken apart
  (`const { ...rest } = task`, `const { row } = held`), the variable of a loop,
  a name to which a condition gives a type it was not declared with (`isDated(x)`), an object that a file gives as its default (`export default { ... }`), and a
  parameter without a written type.
  Not read is also a function without a written result whose body is in braces (`() => { return { ... }; }`), nor one with a parameter without a written type.
  A class as a value (`InstanceType<typeof Task>`), a class whose base is a value, an enum, a module
  (`typeof import("...")`, also with a member of it) are not read either.
- Of a value that gets its type later nothing is read: a list that is written empty and filled (`const list = []; list.push(task)`), a variable that is
  declared without a type and assigned later (`let task; task = due`), and a member that is added to a function (`make.task = due`). Neither is a
  `static` field (`Task.first`), a member of `this` (`typeof this.task`), nor a function with several signatures of which the one with the body has no written result.
- `z.infer<typeof schema>` and the row of a drizzle table (`typeof tasks.$inferSelect`) need the outside package, so a type that takes one in
  (`z.infer<typeof schema> & { dueDate: string }`) is not read. The schema and the table themselves are.
- Of a zod schema only the forms named above are read. Out are, one by one:
  - fields that another schema gives or that are added later: `.extend`, `.safeExtend`, `.merge`, `z.intersection`, `...other.shape`. `.pick`, `.omit` and `.partial` are
    not followed either: the schema they start from counts as it stands. Core uses none of these;
  - a list of fields that is taken out of a dictionary of lists (`...FIELDS.due`), that a function gives, that a `let`, a parameter, a pattern (`const { due } = FIELDS`), a class or the
    default of a file holds, or that has no value in core. Some of them are found when their type or their value is plain, but the check does not promise it. Core uses none of these;
  - a list of fields that is filled or put together at run time (`shape[key] = ...`, `Object.fromEntries(...)`), which core does in three calls;
  - a function that is taken out of zod (`const { object } = z`), `zod.z.object`, and a `z` that a file of core passes on;
  - a list of fields that is given to something else than the three calls (`{ inputSchema: TASK_FIELDS }`);
  - a JSON Schema that is written out (`{ type: "object", properties: { ... } }`), which core does write.

  No other schema library is used in core.
- A type that is itself made of a type parameter is not read, also when another type gives it later: `X & { ... }`,
  `type Id<X> = X`, a mapped type over it (`{ [K in X]: ... }`, `Readonly<X>`), a member that is given by it
  (`Box<Task>["data"]`) or taken out of it (`X["row"]`), `infer`, a call signature with it
  (`{ title: string; dueDate: string; (x: X): void }`), the result of a function type that gives back just it
  (`type Fn<X> = () => X`, `ReturnType<Fn<Task>>`), and a condition that names it
  (`X extends true ? Task : { error: string }`). Only braces in it, or the body of an interface or a class, that hold both by themselves are read.
- A title or a planning field whose own type depends on a type parameter does not count, also when it holds a value
  whatever is given (`assignees: X[]`), or when the parameter is only given to a type that makes nothing of it
  (`assignees: Ref<X>[]`). The type parameters of a function around the type count the same way; inside the parts of the field
  (`dueDate: Due[]`) a name that such a function declares is taken as it stands, and
  so is an interface or a class it declares (`dueDate: Due`).
- TypeScript's own types (`Partial`, `Pick`, `Promise`, a list) are read with what they are given. Of a `Record` only the
  keys count; what it holds stands in its members. When a member is taken out by its written name, a `Record` or a mapped
  type whose keys cannot be that name says nothing about it: other names, `never`, `number`, `${string}-id`
  (`(Record<"meta", X> & { row: Task })["row"]` is read). One that has the name, has any text as key, or renames its keys
  counts with all it is written with.
- Such a part can come in directly, through a name, a base (`extends`) or an argument of a generic type. When it is not
  clear, the type is not read. What a member holds (`{ icon: React.ReactNode; page: Page<string> }`) is no such part.
  When a member is taken out by its written name (`Props["row"]`, `Props["row" | "note"]`), that member counts and
  those beside it do not. When `Props` has an outside part or a value in a base, this holds for a member that `Props`
  writes itself as an interface or a class, not for one that comes from its base or through another type
  (`Partial<Props>["row"]`). Of a method the parameters and the result count together, except in `Parameters` and `ReturnType`. An element (`Rows[number]`,
  `Rows[0]`) and what a `Record` holds (`Rows[string]`) count as a whole, with all that the list or the `Record` is
  written with. A mapped type is followed with the key that is taken out: `{ [K in keyof Props]: Props[K] }["row"]` is
  read as `Props["row"]`. When it renames its keys (`as`), each member counts, and so it does for
  a member below that key (`{ [K in keyof Props]: { value: Props[K] } }["row"]["value"]`).
  Inside another type (`Partial`, an intersection) the member that `Props` writes counts too. A dictionary put beside a member with `&`
  (`Record<string, Row> & { row: Task }`) counts with it: it can give the key as well.
  With another key (`Props[keyof Props]`) each member that it names counts. A key that stands for a type parameter names none: then every member counts, and
  a class with such a key, and one such key after another, are not read.
- When this was built, 319 of the 6841 declarations in core were not read in full for one of these reasons: 244 of them only
  because of an outside package, 36 only because they are made of a type parameter, and 39 mostly because of a value that is not written out. Of an
  interface or a class among them the own body is read.
- A type without a name that has neither braces, `&` nor a condition is not read: `Record<"title" | "dueDate", string>` or
  `Omit<Props["task"], "id">` at a parameter. Neither is the type TypeScript finds for a value (`const task = { title, dueDate }`),
  nor a member with a `#` before its name.
- Braces that are given to a type of TypeScript's own count as they stand: `Omit<{ title: string; dueDate: string }, "dueDate">` fails.
- A table for tasks with none of the planning fields, for example only an id, a title and a status, is not
  seen. Neither is a function for tasks under a name of its own, such as `createProjectTask`, when it uses
  no contract of the SDK.
- `externalTaskId` is no mark of a project tool: in `packages/agents/src/a2a-actions.ts` it is the id of an
  agent-to-agent task.
- A variable with the name of an operation is read only where it gets a function that is written there
  (`const createWorkItem = async () => ...`), also in brackets, with `as` or `satisfies` behind it, or behind a
  fallback or a choice (`options.create ?? (async () => ...)`, `on ? () => ... : other`). Not read is a function
  that a call makes or takes in (`wrap(async () => ...)`, `useCallback(async () => ...)`), one that is the default of a parameter
  (`(createWorkItem = () => ...) => ...`), of a list taken apart (`const [createWorkItem = () => ...] = handlers`) or of a member taken
  under another name (`const { make: createWorkItem = () => ... } = handlers`), and a variable that only its type calls a function
  (`declare const createWorkItem: () => ...`). Neither is a member named in a type
  (`Store["createWorkItem"]`), an attribute of an element, a member of an enum, nor an export that gives a
  function the name of an operation (`export { a as createWorkItem }`).
- Columns that a table takes from another object and the migration files are not read for these fields. Of a function that
  gives the columns only the first `return` that stands directly in its body is read. A table whose name is not written out in the
  declaration, or whose schema is a parameter or comes from another file, is not seen. Neither is one of a `drizzle-orm/pg-core` taken as a
  whole (`import * as pg`), one whose schema is held by a `let` or by a second name.
- A writer imported by value counts also when the file uses it only as a type; `import type` does not.
- A recorded file that is renamed counts as new. Its write is removed first, by the issue it names.
- A listed file can add a further write without a change of the list. The check does not
  read calls of writers and contracts. A further use of a member of `MEMBERS` is seen.
- A client or a module that a listed file hands to another file is not followed.
- A job put on the queue directly, not through a function of `WRITERS`, is seen at the worker, not
  where it is queued.
- Of the capabilities asked for by a written-out id, only the two of the project tools are read (core
  has none today). Neither is a
  service of the host taken by an id of `HOST_CONNECTOR_SERVICE_CAPABILITIES` without its type.
- `import("...").catch(...)`, `await Promise.all([import("...")] as const)` and an assignment
  `[{ a }] = await Promise.all([import("...")])` count as the whole module, also when a name is taken
  from the result.
- A module path that is put together at run time is not read, and neither is a `require` under
  another name, made with `createRequire`.
- A member of `MEMBERS` is not seen when the check does not know the type of the object: a client that is
  `any`, that is cast to a type written out in the file, that is given to a function whose parameter has a
  type of its own, or that comes back from a function of an outside package. Neither is one taken by an assignment to a
  pattern (`({ register } = a)`), by a rest element, or by a name that is held in a constant or put together at run time.
- In the listed file the check counts the uses of a member. It does not judge whether that one call still
  carries what the connector gave.
- A new member that changes the site has to be added to `MEMBERS` by hand.
- Agent-to-agent calls, installs from the marketplace and the traffic to a model provider are not
  read. The skill upload to a model provider is cinatra#5117.
