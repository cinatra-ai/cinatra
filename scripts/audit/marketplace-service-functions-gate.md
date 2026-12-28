# Core talks to the marketplace only through a recorded list of functions

Check: `scripts/audit/marketplace-service-functions-gate.mjs` (cinatra#7998, part of cinatra#7956).
Record: `scripts/audit/marketplace-service-functions-gate.recorded.json`.
Tests: `scripts/audit/__tests__/marketplace-service-functions-gate.test.mjs`.

Prices, products and the approval of an extension belong on the marketplace.
Core submits an extension and then shows the state, the date and a link. It
holds no page, form field or call that sets a price, describes a product or
approves an extension. The approval of an agent run or of a permission inside
Cinatra is not meant.

Reasons for the check: such places stand in core today, a decided rule needs a
check, and they must not come back once they are removed.

```
node scripts/audit/marketplace-service-functions-gate.mjs            # check (exit 0 clean, 1 findings)
node scripts/audit/marketplace-service-functions-gate.mjs --census   # print what it finds
```

It runs in the root unit suite (`pnpm test:root`) through its tests. The test of
the real tree runs with the environment of the suite, so on a pull request the
record is compared with the one of the base branch.

## What it reads

1. **What the client package offers.** Core reaches the marketplace through one
   package, `packages/marketplace-mcp-client`; that no other file imports it is
   held by `marketplace-mcp-client-banned.mjs`. TypeScript reads the types of
   every entry of its `package.json`: each exported value, each function that an
   export holds or returns (the functions of the client), and the input fields
   of each function, also inside other fields and lists.
2. **Which service each function calls.** Every call goes through
   `callMarketplaceTool`; its first argument names the service.
   Each offered function calls it itself: a helper of the package between the two
   is reported.
3. **Who uses a function that has to leave.** The code files under `src/` and
   `packages/*/src/`, without tests, stories and `.d.ts`. TypeScript resolves
   each import with the repository's `tsconfig.json`. A function or component
   that uses such a function is followed to the files that import it, up to the
   page. A value that is no function, for example a list of sources, ends the
   way: the file with the list is a place, the readers of the list are not.
   Whether `x.approve` is the client's function is read from the type of `x`:
   the member is declared in the client package, or in a type of core that the
   client fits. An object of another kind with a function of that name is none.
4. **Who uses the address of the marketplace**: the exports with `onlyIn` in the
   record.

It reads no words. A use in core is found by its module and its type.

| Written form | Read |
|---|---|
| a new function in the client | yes |
| an optional function, `setPrice?(…)` | yes |
| a function of an object that an export returns, also later, not at all, or one of several (a promise, `null`, a union) | yes |
| a new exported function of the package | yes |
| a function in an exported object | yes |
| a new entry in `exports` of its `package.json` | yes |
| a JavaScript file in the package | yes |
| a new input field, inside another field, or of a list's entries | yes |
| a field of a mapped type, `Record<"price", number>` | yes |
| a field taken over by `extends` from a type in another file | yes |
| `extends` of a type that TypeScript cannot find | yes, as any field |
| an input field of any content, `Record<string, …>` or `unknown` | yes |
| a recorded function that calls another service | yes |
| `callMarketplaceTool("…")` in a function that is not offered | yes |
| the service named by a constant | yes |
| the service named by a parameter | yes, refused |
| `callTool(…)` past `callMarketplaceTool`, also `const { callTool } = …` | yes, refused |
| `callMarketplaceTool` as a value or under another name | yes, refused |
| `callMarketplaceTool` of a whole module, `own.callMarketplaceTool(…)` | yes, refused |
| `client.approve(…)`, `client["approve"](…)` | yes |
| `const { approve } = client`, also renamed | yes |
| the client from another file, `Pick<Client, …>`, an optional client | yes |
| a client typed by an interface of core that the client fits | yes |
| another object with a function of the same name | no, unless the client fits its type |
| `import { action }`, also renamed, or `import * as` | yes |
| a default import, `lazy(() => import(…))` | yes |
| `await import(…)`, `import(…).then(…)` | yes |
| `require(…).action`, `const { action } = require(…)` | yes |
| a loaded module kept in a variable, with any cast or without one | yes |
| `export { x } from`, also renamed, `export * from` | yes |
| a component that uses the action, in another page | yes |
| a function of the file, also through a helper or `memo(…)`, exported in its declaration or in a list | yes |
| a page in a folder named `test` | yes |
| a package of core | yes |
| the address of the marketplace in another file | yes |
| a type, `import type` or `ReturnType<typeof …>` | no, a type calls nothing |
| a comment or a text with such a name | no |
| the given answers of the client's stand-in for tests | no, it sends nothing |

## The record

- `functions`: what stays, with the input fields and the reason core needs it.
  `onlyIn` names the only files that may use it.
- `leaving`: the functions that belong on the marketplace, each with the issue
  that removes it.
- `places`: each file that uses one of them, and what it uses. A second use of
  the same function in the same file is no new place.

A finding is something that is not recorded, and an entry whose code is gone.
Against the base branch `leaving`, `places` and `onlyIn` only shrink, a function
in `leaving` calls the same service, and neither it nor its service moves from
`leaving` to `functions`. A new function that stays is
added to `functions` with its reason; one that sets a price or a product or
decides an approval is never added.

## What it does not read

- Whether the reason of a new entry is true. A person reads that in the review.
- A page or form field that sends nothing to the marketplace.
- What a function of the package does beside its call of a service, and what is
  sent inside a field that is recorded already.
- Other ways to the marketplace: an address written into a file of core is held
  by `core-outside-system-gate.mjs`; an address read from the environment is not
  read here.
- A loaded module with a cast that goes to another function or file before its member
  is read.
- A function deeper in the client than in what an export holds or returns; its call of
  a service is read all the same.
- A client whose type is lost: `any`, or a type that a package outside core gives,
  as in `cache(() => createClient())` of React.
- A client typed by a class or interface of core with a member the client does not
  have, and a member chosen by a variable, `client[key]`.
- What a file hands on as a chosen value, or as an imported name in its own export
  list. That file is a place itself; the files that import from it are not followed.
- A function that reaches a page as a value, through a list, a parameter or a
  field, and `import * as` that is passed on.
- Another repository, and scripts and tests of this one.
