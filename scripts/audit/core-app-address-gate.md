# Lists of app addresses in core, stage 1

Run `node scripts/audit/core-app-address-gate.mjs`. The root Vitest suite also
runs the gate on the checkout (cinatra#8996).

A list of app addresses in core may name only addresses that the app serves.

## What is read

The gate reads core's JavaScript and TypeScript product files under `src/` and
`packages/`. It takes the file filter and the list of test-only modules from
`capability-lookup-gate.mjs`, so both checks read the same files.

| Left out | Decided by |
|---|---|
| Tests, specs, mocks, fixtures, stories and test configuration | the file name |
| Declarations (`.d.ts`, `.d.mts`, `.d.cts`) | the file name |
| Helper modules of tests (`fixtures`, `conformance-fixtures`, `testing`, `test-host-context`) | the file name |
| Folders of tests, test doubles, fixtures, end-to-end tests and build output | the folder name |
| `src/app/design-fixtures` | the path |
| Modules that only tests load | `testOnly` in `capability-lookup-gate.recorded.json` |

A `page` or `route` file under `src/app` is read whatever its folder is called, except in
a test double folder. The generated maps in `src/lib/generated/` are read as the commit
holds them, because a run with only the required extensions writes shorter maps into the
checkout.

An address is a text that starts with one `/` and holds no space.

| Form | Read as |
|---|---|
| A top-level `const` that holds an array of addresses, also in `new Set([...])` or `Object.freeze([...])` | list |
| A top-level `const` whose name ends in `route` or `routes` that holds names joined by a bar (`"campaigns\|content"`) | list |
| The text of `href` or `url` in an object that is an element of an array, anywhere in a file | link |

A type annotation, `as const`, `satisfies` and parentheses change nothing. An array is
a list of addresses only if every text in it is an address. A name, a spread and a
template with a substitution may stand beside the texts; they are not read. An array
with any other element, such as a call, is not a list of addresses.

## What counts as served

- the address of a `page` or `route` file under `src/app`. A route group and a slot add
  no segment. `[id]` takes any one segment, `[...rest]` one or more, `[[...rest]]` none
  or more. A file in a private folder or an intercepting route opens no address.
- the `source` of a redirect or rewrite in `next.config.ts`. `:name` takes any one
  segment. `:name+` takes one or more and `:name*` none or more, each as the last segment.
  A source with any other pattern, such as `:name?`, fails by name.
  The redirects are read where the function returns them: in arrays, spread arrays and both
  sides of a choice (`on ? [...] : []`). Redirects that a name, a call or another form brings
  in fail by name.
- a file in `public/`
- an icon, an image for links, `robots`, `sitemap` or `manifest` in the root of `src/app`, as a
  file or as code (`icon.tsx` opens `/icon`)
- every address below `/_next`

The gate drops the query and the hash before it compares.

An entry of a **list** may also name the start of a served address, because such lists
hold prefixes. The start ends at a whole segment: `/campaigns` is a start of
`/campaigns/1`, `/camp` is not. A folder in `public/` is a start too. A closing `*`, `**`, `:name*` or `(.*)` is dropped first.
A **link** opens one page, so its whole address must be served.

## The recorded list

`core-app-address-gate.recorded.json` holds two parts.

- `entries`: the dead addresses of today, each with its file, the name of the constant or
  property, the issue that removes it and a reason. One entry stands for one place. An
  entry that is no longer found must go, and the part may only shrink against the base.
- `notAppAddresses`: lists whose texts look like app addresses and belong to something
  else, such as the endpoints of a library. Each names the constant and a reason. For a
  link it names the address too. A new one may be added in review. An entry that hides
  nothing must go.

## Stated limits and next stages

These places are not read yet:

- bare names in an array (`["submissions"]`), and names joined by a bar in a constant
  of another name
- an array inside an object or a function, the keys and values of an object, a `switch`
  and a regular expression
- a link outside an array, a property other than `href` and `url`, and a template with a
  substitution
- the destination of a redirect

A dynamic segment takes any text. A dead address that a dynamic page takes, such as
`/configuration/llm/<any name>`, passes. The gate does not know which values the page
accepts.
