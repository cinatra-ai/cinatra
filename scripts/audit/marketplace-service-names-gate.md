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
for no type and looks nothing up from a name.

1. The names of the members in the body of `interface MarketplaceMcpClient` in
   `src/client.ts`.
2. The name of the service in every call of `callMarketplaceTool` in
   `src/http-client.ts`. One form is read:
   `callMarketplaceTool("service", …)`, by the plain name of the function, with
   the service as plain text in the first place. Type arguments and `?.` before
   the bracket are fine.
3. The input fields: the own fields of every `interface Marketplace…Input` in
   `src/types.ts`, and the fields of a parameter that is written in place in
   `interface MarketplaceMcpClient`, such as `(input: { limit: number })`.

All are compared by name with the record. `stays` holds what core needs, each
entry with a reason. `leaving` holds what belongs on the marketplace, each entry
with the issue that removes it. A name that is not recorded fails, and so does a
recorded name that is gone. Against the base branch, `leaving` can only shrink,
and no name moves from it to `stays`.

An entry carries the input fields of its function in `fields`, and the type they
stand in as `input`; fields written in place have no `input`. Under `stays` each
field says in a few words what it carries. Under `leaving` it is the number of the
fields, which can only go down. A
type that two functions share is recorded once, under one of them. An entry holds
one place of fields, so a function writes all its fields in one place.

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
  another name or put together from others, or no type.
- A member of the client that is not written out as a function, such as
  `submit: SubmitFunction`.
- An input interface that extends another type, and a field without a written name.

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
- **A name cannot be read.** Write it out as the message says.

## What it does not read

- Which fields a function in `leaving` takes: one that replaces another keeps the
  number.
- What stands inside an input field, such as `publicContact` of `vendorApply`.
- A field that is added in `src/http-client.ts` where the request is sent.
- Whether what the record says of a field is true: a person reads it in the review.
- The answers of the marketplace.
- Which files and pages of core use a function.
- A place where the name `callMarketplaceTool` stands and is not called: a
  declaration, an import, an export, a type, or the function as a value. It is
  not refused either. A value is also the function handed to another function
  or a constructor, or returned by a function, whose answer is then used.
- A private member of that name (`#callMarketplaceTool`).
- What the package exports, its other files, and requests that do not go through
  `callMarketplaceTool`: the public catalog, or a direct `callTool`.
- An interface of the client that is declared inside a module augmentation.
- The type under which a client is passed on.
- Whether a function calls the service that stands beside it in the record.
- A name that left `leaving` in an earlier change and comes back under `stays`:
  it is a new name then, and the review of its reason holds it.
