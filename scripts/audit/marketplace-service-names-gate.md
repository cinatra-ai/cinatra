# Core talks to the marketplace only through a recorded list of names

Check: `scripts/audit/marketplace-service-names-gate.mjs` (cinatra#7998, part of cinatra#7956).
Record: `scripts/audit/marketplace-service-names-gate.recorded.json`.
Tests: `scripts/audit/__tests__/marketplace-service-names-gate.test.mjs`.

Prices, products and the approval of an extension belong on the marketplace.
Core submits an extension and then shows the state, the date and a link. The
approval of an agent run or of a permission inside Cinatra is not meant.

The check runs in the root unit suite (`pnpm test:root`) through its tests, and
on its own:

```
node scripts/audit/marketplace-service-names-gate.mjs   # exit 0 clean, 1 findings
```

## What it reads

Three places of `packages/marketplace-mcp-client`, as they are written. For these it asks
for no type. The only name it looks up is the input type of a function, in one file.
What the package gives core is read in a fourth way, at the end of this section.

1. The names of the members in the body of `interface MarketplaceMcpClient` in
   `src/client.ts`.
2. The name of the service in every call of `callMarketplaceTool` in
   `src/http-client.ts`. One form is read:
   `callMarketplaceTool("service", …)`, by the plain name of the function, with
   the service as plain text in the first place. Type arguments and `?.` before
   the bracket are fine.
3. The input fields of every function of `interface MarketplaceMcpClient`. A
   parameter names an interface of `src/types.ts`, whose own
   fields count, or writes its fields in place, such as
   `(input: { limit: number })`.

All are compared by name with the record. `stays` holds what core needs, each
entry with a reason. `leaving` holds what belongs on the marketplace, each entry
with the issue that removes it. A name that is not recorded fails, and so does a
recorded name that is gone. Against the base branch, `leaving` can only shrink,
and no name moves from it to `stays`.

An entry carries the input fields of its function in `fields`. Under `stays` each
field says in a few words what it carries. Under `leaving` it is the number of the
fields, 0 when there are none, and it can only go down. Functions that share an
input type each record its fields.

It also reads where core uses a function in `leaving`:

4. Every `.ts`, `.tsx`, `.mts`, `.cts`, `.mjs`, `.cjs`, `.js` and `.jsx` file under
   `src/` and `packages/` that the core border check takes as product code: no tests,
   fixtures, stories, declarations or generated files. The folders `test`, `testing`,
   `test-support`, `fixtures`, `mocks` and `e2e` are left out as
   `capability-lookup-gate.mjs` leaves them out, and so are the files `fixtures`,
   `conformance-fixtures`, `testing` and `test-host-context`, and each helper of the unit
   tests with a name of the form `…-stub` or `test-…-hook`. A page or route that core
   serves is read in every folder of `src/app` that is not for test doubles (`__tests__`,
   `__mocks__`, `__fixtures__`, `__stubs__`). The pages under `src/app/design-fixtures`
   are left out: they only show the design. A test helper with any other name is read as
   product code. The client package itself is left out. A use is the name of
   the function anywhere in the code, as a name or as a whole text in quotes:
   `client.x(…)`, `client["x"](…)`, `const { x } = client`, `Pick<Client, "x">`, a
   declaration of that name. A comment, a longer name and a longer text are none.

`uses` lists them: each file, the issue that removes it, and how often it uses each
function. A use that is not recorded fails, also one more in a recorded file, and so
does a recorded use that is gone. Against the base branch the list can only shrink.

And it reads which files import from a file with such a use:

5. Among the files of point 4, each one that imports at run time from another file with a
   use: `import … from "…"`, `import "…"`, `export … from "…"`, `import("…")`,
   `require("…")` and `import x = require("…")`, with the name written as a plain text. A
   name counts for the file that TypeScript answers with the options of `tsconfig.json`,
   once with its `paths` and once without them; when the two answers differ, it counts for
   both. Where a package gives one file for types and one for the run, the answer is the one
   for the run. Where it gives one for `import` and one for `require`, the answer is the one
   for the word that is written: `require` in `require("…")` and `import x = require("…")`,
   `import` in all other forms. An import of types only (`import type`, or each name with `type`) is none.

`importers` lists them: each file, the issue that removes it, and under `imports` each file it
imports from with the names it takes from there, as that file gives them:

- `import { a, b as c }` and `export { a, b as c } from` take `a` and `b`; a name with `type`
  before it is none;
- `import x` takes `default`;
- `import * as x`, `export *`, `import("…")`, `require("…")` and `import x = require("…")` take
  all of it, recorded as `*`, whatever is read from it afterwards;
- `import "…"` takes none, and its list is empty.

An import that is not recorded fails, and so does one more name of a recorded import, whatever
the name stands for. A recorded import or name that is gone fails too, also when only the use in
the other file is gone. Against the base branch the list can only shrink, in its files and in
the names.

And it reads what the client package gives core:

6. The names that core can import at run time from the package. The check opens the one file
   that each entry in the `exports` of its `package.json` names, and reads the names written out
   there: a declaration with `export` (a constant, also one taken apart, a function, a class, an
   enum, a namespace), `export { X }`, `export { X } from …`, `export default` and `export =`.
   It opens no other file. An interface, a type, and a name declared, imported or exported only
   as a type do not count. A name from another file counts unless `type` stands there.

`exports` lists them: each entry with its names, and for each name the reason core needs it. A
name that is not recorded fails, and so does a recorded one that is gone.

## What it refuses

- **Every other call with the name `callMarketplaceTool` in what it calls**, also
  for a recorded service and in whatever shape: as a member
  (`sender.callMarketplaceTool(…)`, `sender["callMarketplaceTool"](…)`), in
  brackets, with a cast, through `.call`, `.apply` or `.bind`, or in a larger
  expression. Write the call by the plain name.
- A call that does not write its service out as plain text.
- A member of the interface whose name is not an identifier or a text in
  quotes: a computed name, a number, a call or index signature.
- An interface that extends another type.
- An interface that is not there.
- A parameter of a function of the client that is neither the plain name of such an
  input interface nor written in place: a loose value (`price: number`), a type of
  another file, an alias, a type put together from others, in brackets or with a
  type handed to it, or no type.
- A member of the client that is neither a method nor a field with a function type:
  `submit: SubmitFunction`, a constructor type, a getter, a function type in brackets.
- An input interface that a function names and that extends another type or has a
  field without a written name, and such a field written in place.

- `exports` of the package that do not name one file for each entry.
- An entry that names no file, a folder for example, a file with another ending than those of an
  ES module in TypeScript or JavaScript (so also `.json`, `.css`, `.cjs`, `.cts`), or a file that
  cannot be parsed.
- Every `export * from` and `export * as X from` in the file of an entry, whatever it points to:
  its names stand in another file. Name the exports one by one. `export type * from` gives no
  name at run time and passes.

The input fields are compared with the record when every name can be read. Until
then the check fails, and names only what it cannot read and the functions and
services that differ.

A call whose answer is used at once, such as
`callMarketplaceTool("service", …).then(…)`, is read as the plain call it holds.

Neither read nor refused is the name in what stands before a member other than
`call`, `apply` or `bind` (`callMarketplaceTool.name.trim()`), in an argument list,
in a type, and in an inner call, constructor or function, whose own calls are read
for themselves.

## When it fails

- **A new name.** Does it set a price, describe a product or decide an approval?
  Then it belongs on the marketplace; do not add it. Otherwise record it in
  `stays` with the reason core needs it. A person reads the reason in the review.
- **A new input field.** Does it carry a price, a product or a decision about an
  approval? Then it belongs on the marketplace. Otherwise record it with what it
  says under `fields` of its function in `stays`; a note to the reviewer is such a
  field. A function in `leaving` gets no new field.
- **A new export of the package.** Does it set a price, describe a product or decide an
  approval? Then it belongs on the marketplace. Otherwise record it under `exports` with the
  reason core needs it. A person reads the reason in the review.
- **A recorded name is gone.** Remove its entry.
- **A new use of a function in `leaving`.** Take it out: the page or the call belongs on
  the marketplace. It is never recorded, also when it only moves to another file.
- **A recorded use is gone.** Lower its number under `uses`, or remove its entry.
- **A new import from a file with a use.** Take it out when it is for the function that has
  to leave. When the file needs something else from there, move that into a file without such
  a use, and import it from there. For types write `import type`. It is never recorded,
  also when the importing file only gets another name. So it is with one more name that a
  recorded file takes, also when the name is only changed.
- **A recorded import or name is gone.** Remove it under `importers`.
- **A name cannot be read.** Write it out as the message says.

## What it does not read

- Which fields a function in `leaving` takes: one that replaces another keeps the
  number.
- An input type that no function of the client names.
- A field name that a second parameter of the same function repeats: the names of all
  its parameters count once.
- Fields that an input type gets in another file, by a module augmentation.
- The file that a type of that name is imported from or declared in: the interface of
  that name in `src/types.ts` is read.
- What stands inside an input field, such as `publicContact` of `vendorApply`.
- A field that is added in `src/http-client.ts` where the request is sent.
- Whether what the record says of a field is true: a person reads it in the review.
- The answers of the marketplace.
- Which files and pages of core use a function in `stays`.
- What a file does with a name it takes from a file with a use, and whether that name reaches
  the function that has to leave.
- Which names are read from an import that takes all of the file.
- A page that reaches a use over more than one file: one that draws a recorded button, or
  imports from a file that gives the function on, such as the index file of a package.
- An import whose path is put together, or that goes through another function than
  `import` and `require`.
- A function in `leaving` whose name is put together at run time.
- A place where the name `callMarketplaceTool` stands and is not called: a
  declaration, an import, an export, a type, or the function as a value. It is
  not refused either. A value is also the function handed to another function
  or a constructor, or returned by a function, whose answer is then used.
- A private member of that name (`#callMarketplaceTool`).
- What an exported function outside the interface takes and does: the fields of its input, and
  a request it sends without `callMarketplaceTool`, such as the ones for the public catalog. Its
  name is recorded.
- What the methods of an exported class or the members of an exported object do.
- A file of the package that core imports by its path instead of by the name of the package,
  and one that only `paths` of `tsconfig.json` names.
- A direct `callTool` in the client package.
- Another interface with functions of the client, and one that is declared inside a
  module augmentation.
- The type under which a client is passed on.
- Whether a function calls the service that stands beside it in the record.
- A name that left `leaving` in an earlier change and comes back under `stays`:
  it is a new name then, and the review of its reason holds it.
