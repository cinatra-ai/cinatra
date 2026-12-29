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

Three places of `packages/marketplace-mcp-client`, as they are written. It asks
for no type. The only name it looks up is the input type of a function, in one file.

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
   fixtures, stories or generated files. The client package itself is left out. A use is the name of
   the function anywhere in the code, as a name or as a whole text in quotes:
   `client.x(…)`, `client["x"](…)`, `const { x } = client`, `Pick<Client, "x">`, a
   declaration of that name. A comment, a longer name and a longer text are none.

`uses` lists them: each file, the issue that removes it, and how often it uses each
function. A use that is not recorded fails, also one more in a recorded file, and so
does a recorded use that is gone. Against the base branch the list can only shrink.

And it reads where core reaches such a use through the file that holds it, such as a
page with the form of a server action:

5. In each file with a use, the names of the functions, classes and constants at its top
   level that it exports and whose code holds the use, in itself or through helpers at the
   top level of the same file. `export` before the declaration (`export const { x } = …`
   too), `export { x }` and `export { x as y }` are read. A name means what the scopes of
   the language say, so a parameter with the name of a helper is not the helper. A helper
   can be a member of an object (`handlers.send()`), be taken out of one
   (`const { send } = handlers`) or get its value later (`send = …`,
   `({ send } = handlers)`). When the object is
   written in the file, only the member that is named counts; an object that is handed on,
   changed later, a member that uses `this` or that stands before a spread, an object in an
   object that is taken out, a class, a list and what a call returns count as a whole. What stands in a type only, in `implements` too, a type and a type-only export are none,
   and a name that only gets another value is not read.

   Then, in the files of point 4 but not in the file that exports the name, each place that
   reads, at run time, what a module gives out under that name:

   - the name in an import (`import { x }`, `import { x as y }`) and in an export from a file
     (`export { x } from "…"`);
   - a member of a whole module (`m.x`, `m["x"]`), and a name that is taken out of one
     (`const { x } = m`, `({ x } = m)`). A whole module is `import * as m`, `import("…")`,
     `require("…")`, the parameter of the function in `.then(…)` of such an import, an entry of
     `Promise.all([import("…"), …])`, and a constant, a variable or a function of the file that
     holds or returns one;
   - each read of a name that came in by an import or was taken out in a declaration: a call,
     a tag, a value. After `({ x } = m)` only the name in that pattern counts.

   No other place counts: not a name that the file gives itself (a function, a constant, a
   parameter, a prop, a new name in an import), not a field of another object (`props.x`,
   `useActions().x`), not a text, and not a type. A whole module that a function gets as an
   argument, that a list holds or that the function in `.then(…)` returns is not followed,
   and neither is a file that imports itself.

`through` lists these places in the same form and under the same rules as `uses`. The
name is compared, not the file it is imported from.

In both lists a name that is written with an escape (`client.\u0061pprove`) is the name
it stands for.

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
- **A recorded name is gone.** Remove its entry.
- **A new use of a function in `leaving`.** Take it out: the page or the call belongs on
  the marketplace. It is never recorded, also when it only moves to another file. The same
  holds for a new place that reaches a use through its file, such as a page with the form of
  a server action.
- **A recorded place is gone.** Lower its number under `uses` or `through`, or remove its
  entry.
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
- A page that reaches a function in `leaving` over more than one file: a page that draws a
  recorded component, such as the button with the form of a server action.
- A module that a file gets from a function of another file, keeps in a field of an object
  or a class, or passes on as a whole (`export * from "…"`, `run(m)`).
- What a file with a use exports as its default, by `export =`, by `module.exports` or
  `exports.x = …`, and a helper inside a `namespace`.
- A helper that gets its value inside another call, such as `Object.assign(handlers, …)`.
- A function in `leaving` whose name is put together at run time.
- A place where the name `callMarketplaceTool` stands and is not called: a
  declaration, an import, an export, a type, or the function as a value. It is
  not refused either. A value is also the function handed to another function
  or a constructor, or returned by a function, whose answer is then used.
- A private member of that name (`#callMarketplaceTool`).
- What the package exports, its other files, and requests that do not go through
  `callMarketplaceTool`: the public catalog, or a direct `callTool`.
- Another interface with functions of the client, and one that is declared inside a
  module augmentation.
- The type under which a client is passed on.
- Whether a function calls the service that stands beside it in the record.
- A name that left `leaving` in an earlier change and comes back under `stays`:
  it is a new name then, and the review of its reason holds it.
