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

Two places of `packages/marketplace-mcp-client`, as they are written. It asks
for no type.

1. The names of the members in the body of `interface MarketplaceMcpClient` in
   `src/client.ts`.
2. The first argument of every call `callMarketplaceTool(…)` in
   `src/http-client.ts`: the name of the service on the marketplace. The call
   is read as an optional call, as a call of a member of that name
   (`send.callMarketplaceTool(…)`), and with brackets, `!`, a cast, `satisfies`
   or type arguments around the function too.

Both are compared by name with the record. `stays` holds what core needs, each
entry with a reason. `leaving` holds what belongs on the marketplace, each entry
with the issue that removes it. A name that is not recorded fails, and so does a
recorded name that is gone. Against the base branch, `leaving` can only shrink,
and no name moves from it to `stays`.

## What it refuses

Four forms it cannot read by name:

- a service that is not written out as plain text in the call,
- a member without a written name (a computed name, an index signature),
- an interface that extends another type,
- an interface that is not there.

## When it fails

- **A new name.** Does it set a price, describe a product or decide an approval?
  Then it belongs on the marketplace; do not add it. Otherwise record it in
  `stays` with the reason core needs it. A person reads the reason in the review.
- **A recorded name is gone.** Remove its entry.
- **A name cannot be read.** Write it out as the message says.

## What it does not read

- The input fields of a function. A price field added to a recorded function,
  for example to the submission, is not found.
- Which files and pages of core use a function.
- Any place where the name `callMarketplaceTool` stands and is not called: a
  declaration, an import, an export, a type, or the function as a value. The
  same holds for a call in another form than those named above. They are not
  refused either.
- What the package exports, its other files, and requests that do not go through
  `callMarketplaceTool`: the public catalog, or a direct `callTool`.
- An interface of the client that is declared inside a module augmentation.
- The type under which a client is passed on.
- Whether a function calls the service that stands beside it in the record.
- A name that left `leaving` in an earlier change and comes back under `stays`:
  it is a new name then, and the review of its reason holds it.
